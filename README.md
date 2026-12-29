# payments

The payments service of **Chance**: deposits and withdrawals of credits through an external payment API, and the
withdrawal saga with its refund. It starts from the tenants service's template: the same layout and tooling, token
checks, RFC 9457 errors, health probes, and Clean Architecture layers that ESLint enforces.

The contracts come first and are in [`contracts/`](contracts/README.md): the API, the events, and what payments
needs from trading.

## Money

1 credit is 1 EUR cent, everywhere: in the API, the tables, the events, the debit at trading and the calls to the
payment provider. An amount is always one integer called `amount`, from 1 to 1 000 000 (the provider's own limits), so
nothing converts between units. Anything else (a string, a fraction, 0, a negative number) is a `400` that names the
field (`src/domain/amount.ts`).

## API

The contract is [`contracts/openapi.yaml`](contracts/openapi.yaml); the tests check every answer against it. Every
money route needs a user token with the role `trader` or `tenant-admin` of a tenant, and the tenant and the user come
from that token only. Another user's or tenant's deposit or withdrawal is a `404`, as if it did not exist.

| Route | What it does |
|---|---|
| `POST /v1/deposits` | Starts a deposit of `{"amount": ...}` and answers `201` with the provider's payment page in `checkoutUrl` |
| `GET /v1/deposits/{id}` | The caller's deposit as it is now: `pending`, `succeeded` or `failed` with its reason |
| `POST /v1/withdrawals` | Requests a withdrawal of `{"amount": ...}`: trading debits the credits, and the answer is `202` with the status link |
| `GET /v1/withdrawals/{id}` | The caller's withdrawal as it is now, from `requested` to `paid_out`, `rejected`, `failed` or `refunded` |
| `GET /v1/exchange-rates` | What one euro is worth in USD, GBP and CHF, for the wallet to show beside an amount; `404` while there are no rates (see "Exchange rates") |
| `POST /v1/webhooks/payment-provider` | The provider's events, without a user token: the `Provider-Signature` must hold; the object is then read back from the provider and its state settles the deposit or withdrawal |
| `GET /health/startup`, `/health/ready`, `/health/live` | Probes, without a token; ready means the database answers and the broker takes the event consumers (one that is away does not count) |

- Both `POST`s need an `Idempotency-Key` header (1 to 255 of `A-Z a-z 0-9 . _ : -`). The same key and body answer
  with what the first call made, as it is now; the same key with another body is `422` `idempotency_key_reused`.
- `POST /v1/deposits` answers `201`, or `503` `provider_unavailable` with `Retry-After` while the provider cannot be
  reached or has too many of our calls: the deposit then waits, and the same key finishes it. The payment page sends the
  buyer back to `DEPOSIT_SUCCESS_URL` or `DEPOSIT_CANCEL_URL`, settings that no request can change.
- It answers `409` `too_many_open_deposits`, and stores nothing, while the user has 5 deposits that are not paid yet, or
  the organization 200. Each keeps a session open at the provider, which has room for a certain number of them; without
  the limit one user could take them all, and nobody could pay in any more.
- Both `POST`s answer `429` with `Retry-After`, and store nothing, once the user has made 50 deposits (or withdrawals) in
  the last 24 hours, or the organization 500: `too_many_deposits`, `too_many_withdrawals`. Those that ended count too,
  and so do rejected withdrawals: each is a row here and at trading, and most are an event that the stream keeps for 30
  days. It has room for a certain number, and when it is full nobody's deposit is credited any more. A withdrawal that
  could not be sent to trading is neither, so it counts for one hour only: a short outage uses up nobody's day.
- `POST /v1/withdrawals` answers `202` once the withdrawal is stored and trading was asked (debited, or no final
  answer yet), `409` `insufficient_credits`, or `503` `trading_unavailable` with `Retry-After` when nothing could be
  sent to trading. A rejection names the stored withdrawal (`withdrawalId`, `Location`) and is final: the same key
  answers it again, and another try needs a new key. Any other repeat answers `202` while the saga runs and `200` once
  it has ended.
- Both answer `503` with `Retry-After` while new ones are paused by their feature flag (below): `deposits_paused` or
  `withdrawals_paused`. Nothing is stored and nobody is called, so the same key works once the flag is on again. A
  repeat of a request that got through before is answered as always, and what has begun goes on: webhooks, jobs, payouts
  and refunds.
- Errors are RFC 9457 problems whose `code` names the problem. What the HTTP layer refuses by itself has codes of its
  own: `413` `payload_too_large` (a body over 16 KiB), `415` `unsupported_media_type` (a body of a media type the
  service does not read, a form for example) and `414` `uri_too_long` (an id over 100 characters).
- `503` `identity_provider_unavailable` with `Retry-After`: the token's signing key is not at hand and the identity
  provider's keys cannot be fetched. The token may be fine, so it is no `401`. The keys are fetched again after 10
  minutes, in the background: those fetched within the last hour go on checking the tokens they fit
  (`src/web/signing-keys.ts`). An outage shows only after that, on a replica that never had the keys, or for a token
  with a new key id.
- `503` `database_unavailable` with `Retry-After`: no connection within 3 s (the database is down, starting or its pool
  is full), or a statement over `DATABASE_STATEMENT_TIMEOUT_MS`. PostgreSQL ends such a statement itself; when it says
  nothing at all (it hangs, or the network is gone), the service gives up a second later and closes the connection. The
  deposit or withdrawal may have been stored all the same, so repeat the `POST` with the same `Idempotency-Key`, never
  with a new one. The jobs go on with what was stored. One of two transactions that wait for each other, which PostgreSQL
  ends, is answered in the same way.
- `503` `overloaded` with `Retry-After`: `MAX_REQUESTS_IN_FLIGHT` requests are in progress, or the event loop lags more
  than `MAX_EVENT_LOOP_DELAY_MS`. Nothing was stored or sent, and the provider sends a refused webhook again. A request
  counts from the moment its body has arrived, so a client that never sends one holds no place. The probes are never
  refused: a service restarted for being busy only gets busier (`src/web/load-shedding.ts`).
- `429` `tenant_busy` with `Retry-After`: `MAX_REQUESTS_IN_FLIGHT_PER_TENANT` requests of the caller's organization are in
  progress. Nothing was stored or sent. The other places stay free, so one busy organization cannot shut out the rest;
  the provider's webhook belongs to no organization and counts only towards the limit above.

## Flows

**Deposit:** `pending` -> `succeeded`, or `failed` with a reason.
- The buyer pays on the provider's page. The provider then posts a thin, signed webhook, and payments reads the
  session back: the state it reads decides, never the event's type.
- If that webhook is lost, a background job reads the session back itself. It looks after 1, 2, 5 and 10 minutes,
  then every 20, and just after the session's own end when that comes first.
- A completed session always wins. Declined or expired fails the deposit, and so does a session the provider no
  longer knows, with a line for a person: nobody can say any more whether it was paid. An open session keeps the deposit
  pending, whatever payments' own clock says.
- A deposit whose request never reached the provider gets its session from the job (same Idempotency-Key). If it
  still has none after 30 minutes, it fails with `provider_unavailable`: the buyer never had a link.

**Withdrawal (a saga):** `requested` -> `debited` (at trading, over gRPC or REST, idempotent by withdrawal id) ->
`paid_out`.
- `rejected`: trading answered too few credits, or nothing could be sent to it (an open circuit, too many debits under
  way), so nothing was debited.
- `debited` -> `failed` -> `refunded`: the payout fails, `WithdrawalFailed` asks trading for the credits back, and
  trading's `WithdrawalRefunded` ends the saga.
- A job repeats debits that got no final answer.
- A second job sends the payouts: the withdrawal id is the provider's Idempotency-Key and the user id the payout's
  destination (no bank data). It reads each payout back until the provider settles it.
- While the provider does not take payouts, they queue up here: the withdrawal stays `debited`, and the job tries again
  after 5 s, then twice as long each time up to 5 minutes, always with the same Idempotency-Key. The user has no error,
  only a later payout.
- A payout whose create may have reached the provider is never given up, only retried, with an error line after many
  tries: failing it could pay the user twice. A payout the provider no longer knows counts as lost and fails; only the
  provider's own `payout_not_found` says so, not any `404` on the way there.
- Once a day it logs the withdrawals that have had neither their money nor their refund for over an hour, for a person
  (`needsPerson`): a payout that the provider keeps `pending`, or a refund whose event got lost between here and trading,
  fails at nothing and would otherwise cost the user the credits without a trace. The first look comes ten minutes after a
  start, when what only waited for this service has been paid; one that fails is repeated after ten minutes. It names up
  to 100 of an organization and says when there are more.

Every job claims its rows under a short lease (`FOR UPDATE SKIP LOCKED`), calls out with no transaction open, and
stores the result only if nothing else got there first. Two replicas can still ask for the same thing, when a batch takes
longer than its lease; every call carries the id, so that changes nothing.

**Failing payouts on purpose.** The runtime key `FORCE_PAYOUT_FAILURE` (ADR-037) makes payments decline a new payout
itself, before the provider hears of it (reason `forced`), to show the compensation on demand. It never applies to a
withdrawal whose payout may already exist. The provider's own `declinePayouts` test mode is a second, independent
way.

## Exchange rates

Credits are EUR cents and every payment is in euros. For whoever thinks in another currency, the wallet also shows what
an amount is about worth in dollars, pounds and francs. The rates come from an outside service,
[ExchangeRate-API](https://www.exchangerate-api.com), the only one of the platform that is not ours, so nothing may
depend on it:

- No request waits for it. A loop of its own asks for the rates about once a day and stores them in
  `shared.exchange_rates`; `GET /v1/exchange-rates` reads that one row. All Pods share it, so a month takes about 30 of
  the 1,500 calls the free plan allows.
- Its calls run under the policy of "Outgoing calls" with a limit and a circuit of their own. After a failure the last
  rates stay, a warning is logged, and the loop asks again after 10 to 20 minutes, then ever later, up to half a day.
- Rates over a week old are shown no more: the answer is then `404` `exchange_rates_unknown`, as before the first ones,
  and the wallet shows euros alone.
- An answer counts only if it is for the euro, has all three currencies, every rate is between 0.2 and 5 and its date is
  not in the future, so a mistake over there does not reach the page. Older rates never replace newer ones, and the loop
  asks again after two days at the latest, whatever the answer promises. It is never followed to another address.
- A shutdown does not wait for a call to it.
- The key goes in the `Authorization` header, only over https, and never into the address, which logs and traces keep.
  Nothing about a user or an organization is sent.

It is off without `EXCHANGE_RATE_API_KEY`. The free plan gives a key for an e-mail address and asks for no mention of the
service, but its rates are for information only and may not be passed on as a service of our own.

## Outgoing calls

The calls to the provider, to trading and for the exchange rates run under one policy per side (`src/adapters/http/resilience.ts`, cockatiel),
from the outside in:

1. **Concurrency limit:** `OUTGOING_CONCURRENCY` calls at the same time (20), without a queue. A slow side takes these
   at most, never every request, and one organization half of them (`OUTGOING_CONCURRENCY_PER_TENANT`), so that it cannot
   shut the others out.
2. **Retry:** up to `OUTGOING_ATTEMPTS` (3) for what may pass soon: a network error, a timeout, `429` and `5xx`. The
   pauses grow from `OUTGOING_RETRY_INITIAL_MS` to `OUTGOING_RETRY_MAX_MS` with jitter and are never shorter than the
   answer's `Retry-After`. No attempt starts later than `OUTGOING_BUDGET_MS` (6 s) after the call began, so a silent
   side gets two attempts of 3 s and only fast failures get all three. Any other refusal is a result and is never
   repeated.
3. **Circuit breaker:** it opens when more than half of the last 20 attempts failed (from the fifth on). For
   `OUTGOING_CIRCUIT_OPEN_MS` (10 s) every call then fails at once; after that two trial calls have to pass.
4. **Timeout per attempt:** `PROVIDER_TIMEOUT_MS`, `TRADING_TIMEOUT_MS` or `EXCHANGE_RATE_TIMEOUT_MS`; it ends the
   request itself.

This names HTTP's answers; the debit at trading usually goes over gRPC, where the same rules hold (below).

The service token for trading comes from the cache or, when it is about to expire, from Keycloak before the attempt. All
debits share that one request, which has `KEYCLOAK_TIMEOUT_MS` and a circuit of Keycloak's own. So a Keycloak that is
slow or down never opens trading's circuit, and trading is asked again with the first token there is. Without one the
withdrawal stays `requested` for the job, or is `rejected` at once while Keycloak's circuit is open.

Every attempt that creates something carries the deposit's or withdrawal's id as its `Idempotency-Key`, and so does the
job that goes on with it later: the other side makes one checkout session, one debit and one payout, however often it is
asked. The gateway never repeats a request, so attempts do not multiply.

A call that the limit or an open circuit refuses before its first attempt has sent nothing, and someone can always go on
from what is stored:

| Refused | What is left | Who goes on |
|---|---|---|
| Checkout session of a new deposit | `503`; the deposit is `pending` without a link | The user with the same key, or the job a minute later |
| Debit of a new withdrawal | `503`; the withdrawal is `rejected`, nothing was debited | The user with a new key |
| Debit repeated by the job | The withdrawal stays `requested` | The job, 2 s to a minute later |
| Payout | The withdrawal stays `debited` | The job, 5 s to 5 minutes later |
| Reading back the object of a webhook | `503`, and the event is not recorded | The provider, which sends it again, or the job |

A debit refused after an attempt that got no answer is another matter: trading may have made it, so the withdrawal stays
`requested` and the job asks again.

### The debit over gRPC

Payments debits a withdrawal with `chance.trading.v1.Debits/DebitCredits` at `TRADING_GRPC_URL`, plain HTTP/2 inside the
cluster. The contract is trading's own proto; the copy in [`contracts/external/`](contracts/README.md) is in the image,
and `src/adapters/trading/trading-grpc-client.ts` loads it at start. `TRADING_DEBIT_TRANSPORT=rest` goes back to
`POST /v1/internal/debits` at `TRADING_BASE_URL`. Trading keeps one record per withdrawal id for both, so switching in
the middle of a withdrawal debits nothing twice.

The policy above is the same for both, down to the token and the outcomes (`debit-policy.ts`). In gRPC's terms:

| Trading's answer | What payments makes of it |
|---|---|
| `OK`, `DEBITED`, with this withdrawal's id and amount | `debited` |
| `FAILED_PRECONDITION` with `chance-problem-code: insufficient_credits` | `rejected` |
| `UNAVAILABLE`, `DEADLINE_EXCEEDED`, `CANCELLED`, `RESOURCE_EXHAUSTED`, `INTERNAL`, `UNKNOWN` | Another attempt, not sooner than the trailing `retry-after`; counts for the circuit |
| `UNAUTHENTICATED` | One more attempt with a new token |
| Anything else, also `OK` for another debit | No final answer: the withdrawal stays `requested` for the job |

- **Deadline:** `TRADING_TIMEOUT_MS` per attempt. Trading learns it with the call and starts no debit after it.
- **Amount:** checked again before the call, since the message's `int32` would turn 10.5 into 10 without an error.
- **Attempts:** only those of the policy; the library's own retries are off.
- **Connections:** one to each address the name has, used in turn (`round_robin`). In the cluster the name is trading's
  headless Service `trading-grpc`, so that is one to every ready Pod. Through the Service `trading` a client would have a
  single connection, and all its debits would go to one Pod, however many there are. Trading ends a connection after
  about five minutes; the client then looks the name up again and finds Pods that were added.
- **After an outage** the library would wait up to two minutes before it connects again. Here a call that failed without a
  connection leaves a new channel to the next one, which looks the name up and connects at once, also when trading has
  moved. So the first debit after trading's return works, or the first that the circuit lets through, up to 10 s later.
- **A connection whose other end is gone** without a word is found by a ping: every 10 s while calls are under way, with
  2 s for the answer.

## Events

The contract is [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml).

| Direction | Event | Stream |
|---|---|---|
| publishes | `DepositSucceeded`, `DepositFailed`, `WithdrawalSucceeded`, `WithdrawalFailed` | `PAYMENTS`, subject `chance.payments.<Event>.<tenantId>` |
| consumes | `TenantCreated`: the tenant gets its schema | `TENANTS` |
| consumes | `WithdrawalRefunded`: the failed withdrawal becomes `refunded` | `TRADING`, subject `chance.trading.WithdrawalRefunded.<tenantId>` |

The debit call (`contracts/trading-debit.openapi.yaml`) and `WithdrawalRefunded` (in `contracts/asyncapi.yaml`) were
written down here and built by trading. The tests here run against a fake trading that does exactly what they say.

Events are written to an outbox in the transaction of the change they report, and a relay publishes them in order
(transactional outbox); one relay publishes at a time, even with several replicas. A consumed event is acknowledged
only after its change and its id in the inbox have committed together, so a redelivery changes nothing. The stream and
the outbox keep events `STREAM_MAX_AGE_DAYS` (30 days). The stream has a size of its own (`STREAM_MAX_MIB`): a flood of
events stops this service's publishing at most, not everybody's, and what no longer fits waits in the outbox. A stream that
is gone, because the broker came back without its disk, is made again at the next event. While NATS is away a publish fails after 3 s without a
connection or 5 s without an acknowledgement: the events wait in the outbox, and the relay tries again after a growing
pause of up to 30 s, as the consumers do. A consumer that stops finishes the event in hand and gives the ones it had
fetched back to NATS, so the next instance gets them at once.

A deposit or withdrawal keeps the correlation id of the request that made it (the caller's `X-Correlation-Id`, or one
made for the request). The debit at trading and the event that ends it carry that id as `correlationid`, also when a
webhook or a job ends it minutes later, so one id ties the request, the debit and the event together. `causationid`
names what ended it: the provider's event id, or the job (`deposit-check`, `payout`).

## Layout

| Path | What it holds |
|---|---|
| `src/domain` | Amounts, the deposit and withdrawal state machines, the events, the webhook signature; no framework |
| `src/usecases` | The ports, the errors and the use cases, which know nothing but the ports |
| `src/adapters` | PostgreSQL (migrations, tenant scope, store), the NATS publisher and consumers, the outbox relay and the job runner on one polling loop, the clients of the provider, trading, Keycloak and the exchange rates with the policy of their calls, the watcher of the mounted files, the feature flags, the metrics, the traces, in-memory stores and fakes |
| `src/web` | Fastify routes, token checks, RFC 9457 problems, health probes |
| `src/main.ts` | The composition root |
| `migrations/shared`, `migrations/tenant` | The shared schema (outbox, inbox, provider events, tenant registry, exchange rates) and each tenant's (deposits, withdrawals) |
| `contracts` | OpenAPI, AsyncAPI, the debit over REST and the copy of trading's proto; contract tests hold the code to them |
| `helm`, `Dockerfile`, `compose.yaml`, `.github` | Delivery and the local run |
| `scripts/e2e-local.mjs` | The end-to-end run against `compose.yaml` (below) |

The migrations run at start under an advisory lock: the shared ones once, then the tenant ones in every schema the
registry lists, so no tenant's schema falls behind. A file waits no longer than 2 s for a table that the version before
still works with, because everybody else at that table waits behind it; the start then tries again. A registered tenant
whose schema is gone gets no empty one, since the loss has to show: an error in the log names it. What fails for one
tenant holds up no other.

A new tenant's schema is made and migrated in the transaction that records its `TenantCreated` in the inbox. During an
update that may be the version before, which does not know the newest files, so all schemas are looked through again 30 s,
2 min and 10 min after the start (`schema-recheck.ts`). One function picks a tenant's schema (`tenant-scope.ts`); until a
tenant has one, its requests answer `503` with `Retry-After`.

## Configuration

Environment variables, and files for the secrets, checked at start (`src/config.ts`): a production run stops with a
message that names every missing or wrong setting (values are never printed). Only `APP_ENV=local` may leave the
infrastructure ones out; it then keeps data in memory and logs events.

| Variable | Secret | Meaning |
|---|---|---|
| `SECRETS_DIR` | no | The directory with the secret settings as files, one per key (see below); the chart sets it. Without it they are environment variables too, as in a local run |
| `APP_ENV` | no | `local` allows in-memory fallbacks; anything else requires every setting |
| `PORT` | no | HTTP port (8080) |
| `LOG_LEVEL` | no | Runtime key: `fatal`, `error`, `warn`, `info` (the default), `debug`, `trace` or `silent`. In the cluster it is `runtime.LOG_LEVEL` of the chart; a variable is for a local run and wins over the file |
| `METRICS_PORT` | no | Port of the listener that serves `GET /metrics` (9464; 1 to 65535); never the same as `PORT` (see "Metrics") |
| `SERVICE_VERSION` | no | The running version, in every log line (`version`), in the metric `service_info` and in the traces (`unknown`). The image sets it itself, from its build argument `VERSION` (the commit) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no | Where the traces go, e.g. `http://tempo:4318`: the base address of a receiver of OTLP over HTTP. Without it none are sent (see "Traces") |
| `DATABASE_URL`, `DATABASE_POOL_MAX` | URL: yes | PostgreSQL of the service, and the connections in its pool (5; 1 to 50) |
| `DATABASE_STATEMENT_TIMEOUT_MS` | no | The longest one statement may take, waits for a row lock included (5000; 100 to 60000). A transaction that stands still is ended after twice as long, at least 10 s. The migrations at start have none, except that a file waits no longer than 2 s for a table; a new tenant's schema waits for them for up to 50 s |
| `MAX_REQUESTS_IN_FLIGHT` | no | Requests in progress at the same time; one more is refused (100; 1 to 10000) |
| `MAX_REQUESTS_IN_FLIGHT_PER_TENANT` | no | How many of those may belong to one organization; one more is answered `429` (half of them; 1 to `MAX_REQUESTS_IN_FLIGHT`) |
| `MAX_OPEN_DEPOSITS_PER_USER`, `MAX_OPEN_DEPOSITS_PER_TENANT` | no | How many deposits of one user and of one organization may wait for their payment at the same time (5 and 200; 1 to 1000 and 1 to 10000) |
| `MAX_PER_DAY_PER_USER`, `MAX_PER_DAY_PER_TENANT` | no | How many deposits, and as many withdrawals, one user and one organization may make in 24 hours (50 and 500; 1 to 100000 and 1 to 1000000) |
| `MAX_EVENT_LOOP_DELAY_MS` | no | The mean event-loop delay of the last second above which every request but a probe is refused (500; 20 to 10000) |
| `NATS_URL` | no | NATS server with JetStream |
| `PROVIDER_BASE_URL` | no | The payment provider's API, e.g. `http://payment-provider:8080`. Set, it needs the two below; `APP_ENV=local` without it uses an in-memory provider |
| `PROVIDER_API_KEY` | yes | The merchant's key, sent only as `Authorization: Bearer` |
| `WEBHOOK_SECRET` | yes | The secret the provider signs its webhooks with |
| `TRADING_DEBIT_TRANSPORT` | no | How the debit reaches trading: `grpc` (the default) or `rest`. Each has its own address, and both may be set |
| `TRADING_GRPC_URL` | no | Trading's gRPC port, as `host:port` or `dns:///host:port`; needed for `grpc`. The chart uses `dns:///trading-grpc:8082`, trading's headless Service in the namespace of this release |
| `TRADING_BASE_URL` | no | Trading's base URL for the debit over REST; the chart uses `http://trading:8081`, trading's internal port; needed for `rest`. The address in use is set together with `KEYCLOAK_TOKEN_URL`; `APP_ENV=local` without both uses an in-memory trading |
| `KEYCLOAK_TOKEN_URL`, `KEYCLOAK_CLIENT_ID` | no | The realm's token endpoint and the client (`payments`) whose client-credentials token goes to trading |
| `KEYCLOAK_CLIENT_SECRET` | yes | That client's secret |
| `EXCHANGE_RATE_API_KEY` | yes | The key of the service with the exchange rates. Optional: without it the service is never asked, and the wallet shows euros alone |
| `EXCHANGE_RATE_API_URL` | no | Its address (`https://v6.exchangerate-api.com`); only `https`, except with `APP_ENV=local` |
| `PROVIDER_TIMEOUT_MS`, `TRADING_TIMEOUT_MS`, `KEYCLOAK_TIMEOUT_MS`, `EXCHANGE_RATE_TIMEOUT_MS` | no | One attempt of a call to each (3000; 100 to 60000); this and the next five: see "Outgoing calls" |
| `OUTGOING_CONCURRENCY` | no | Calls to the provider, and as many to trading, at the same time (20; 1 to 1000) |
| `OUTGOING_CONCURRENCY_PER_TENANT` | no | How many of those one organization may have (half of them; 1 to `OUTGOING_CONCURRENCY`) |
| `OUTGOING_ATTEMPTS` | no | Attempts per call, the first one included (3; 1 to 10) |
| `OUTGOING_RETRY_INITIAL_MS`, `OUTGOING_RETRY_MAX_MS` | no | The first and the longest pause between attempts (250 and 2000; 1 to 10000 and 1 to 60000) |
| `OUTGOING_BUDGET_MS` | no | How long after its start a call may begin another attempt (6000; 0 to 60000) |
| `OUTGOING_CIRCUIT_OPEN_MS` | no | How long an open circuit refuses every call (10000; 100 to 600000) |
| `DEPOSIT_SUCCESS_URL`, `DEPOSIT_CANCEL_URL` | no | Where the payment page sends the buyer back (the web app's pages); a local run defaults to the web app's dev server on port 5173 |
| `AUTH_JWKS_URL`, `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_ROLES_CLAIM`, `AUTH_TENANT_CLAIM` | no | Verification of user tokens (always verified). The token holds exactly one organization (`AUTH_TENANT_CLAIM`); its group `/tenant-admin` or `/trader` in `organization.<alias>.groups` is the role, and a `trader` or `tenant-admin` realm role (`AUTH_ROLES_CLAIM`) is ignored (token contract v2) |
| `RUNTIME_CONFIG_DIR` | no | The mounted directory of `runtime.json` (ADR-037) and `flags.json` (see "Feature flags"); the chart sets it. Unset, no file is watched |
| `RUNTIME_CONFIG_POLL_MS` | no | How often the two files are read besides the watch (10000; 1000 to 3600000) |
| `FORCE_PAYOUT_FAILURE` | no | Runtime key: `true` makes payments decline new payouts itself (the refund path). In the cluster it is `runtime.FORCE_PAYOUT_FAILURE` of the chart, never an environment variable |
| `OUTBOX_POLL_MS` | no | How long the relay waits before it looks at an empty outbox again (300; 50 to 60000) |
| `JOB_POLL_MS` | no | How long the background jobs (deposit checks, debit retries, payouts) wait when nothing more is due (1000; 50 to 60000) |
| `STREAM_MAX_MIB` | no | The room of the PAYMENTS stream in the broker's store, in MiB (192; 1 to 1024). The broker reserves it, so the streams of all services have to fit into the store together |
| `STREAM_MAX_AGE_DAYS` | no | How long the PAYMENTS stream keeps a message and the outbox a published row (30; 1 to 365), the same in every service |
| `LOCAL_TENANT_IDS` | no | `APP_ENV=local` only: tenant ids (comma-separated UUIDs) that get their schema at start, since no broker delivers their TenantCreated |
| `SHUTDOWN_DELAY_MS` | no | Drain delay after SIGTERM (5000, with `APP_ENV=local` 0; 0 to 15000) |

**Secrets are files in the cluster** (ADR-064): the Secret `payments-env` with `DATABASE_URL`, `PROVIDER_API_KEY`,
`WEBHOOK_SECRET` and `KEYCLOAK_CLIENT_SECRET` is mounted read-only at `/run/secrets/app`, so child processes and anything
that prints the environment never see them. Each file is a setting, its name the variable and its content the value, and it
wins over a variable of the same name ([`src/secret-files.ts`](src/secret-files.ts), the same in every Node service). They
are read once, at start: the workflow `cluster` of [`deployments`](https://github.com/RSO-ekipa10/deployments), which makes
the Secret from the organization secret `PAYMENTS_ENV`, restarts the Pods when a value has changed. A key that is not needed
in every environment, `EXCHANGE_RATE_API_KEY`, is simply one file more.

The other settings are in the chart's ConfigMap, and the runtime keys (`LOG_LEVEL`, `FORCE_PAYOUT_FAILURE`) in
`runtime.json` of a second ConfigMap, with the feature flags beside them in `flags.json`. It is mounted as a directory and
watched, so both change without a restart. For the runtime keys the order is defaults, then the file, then the
environment, so the chart refuses them in `env`: there they could never change.

**Changing a runtime key in the cluster** is a pull request in the repository `deployments`: `settings` of payments gets
`"runtime.FORCE_PAYOUT_FAILURE": "true"` or `"runtime.LOG_LEVEL": debug`. The Pods read the new value within about a
minute and log it. A ConfigMap changed by hand is put back, since Argo CD keeps the cluster as Git says. A wrong value or
an unknown name changes nothing and is logged as a warning.

`AUTH_ISSUER`, `DEPOSIT_SUCCESS_URL` and `DEPOSIT_CANCEL_URL` in `helm/values-prod.yaml` are empty on purpose: their
values (`https://<public host>/realms/chance`, `https://<public host>/deposits/success` and `.../deposits/cancelled`)
come from the pipeline's public host. A version without them stops at start with "... is required" instead of
answering every token with 401 or sending buyers back to localhost.

## Feature flags

| Flag | Off means | Default |
|---|---|---|
| `deposits` | A new deposit is refused with `503` `deposits_paused` | on |
| `withdrawals` | A new withdrawal is refused with `503` `withdrawals_paused` | on |

Both are switches for operations: they stop what misbehaves without going back to an older version. The use cases ask one
port, "is this on for this user in this organization?", with both from the verified token. Behind it is
[OpenFeature](https://openfeature.dev) with a file in [flagd's format](https://flagd.dev/reference/flag-definitions/),
read and decided inside the process (ADR-073), so no request depends on another service.

**Switching one off.** The file is the chart's value `flags`. Override it where the chart is deployed, as values or as
Helm parameters (the `settings` of payments in the repository `deployments`), and the Pods keep running:

| | As values | As parameters (texts, like `--set-string`) |
|---|---|---|
| For everybody | `flags: { deposits: { defaultVariant: "off" } }` | `flags.deposits.defaultVariant` = `off` |
| For one organization | `flags: { deposits: { targeting: { if: [{ in: [{ var: tenant }, ["<its id>"]] }, "off"] } } }` | `flags.deposits.targeting.if[0].in[0].var` = `tenant`<br>`flags.deposits.targeting.if[0].in[1][0]` = `<its id>`<br>`flags.deposits.targeting.if[1]` = `off` |

More organizations go into the same list. Taking the lines out again switches the flag on. `"off"` needs its quotes: YAML
reads it as `false` without them, and the chart refuses that, like any flag, variant, rule or id it does not know.

- **When it counts:** Kubernetes brings a changed ConfigMap into the Pod within about a minute; the service reads the file
  at once, or after `RUNTIME_CONFIG_POLL_MS` when the watch misses the change. One log line per flag says what it was and
  what it is now (`A feature flag changed`), and `flag_refusals_total` counts what it refuses.
- **When the file is broken, missing or lacks a flag,** the last valid one stays, with one line in the log. A service that
  starts without a valid file takes the defaults above.
- **Every flag has** a `kind` (`ops`, `release`, `experiment` or `permission`) and an `owner`, and a release or experiment
  flag also `expires`, the day by which it is gone from the code. `helm template` refuses one without them.
- **A new flag** is a line in `src/usecases/flags.ts`, the question in its use case, and its definition in
  `helm/values.yaml` and `helm/values.schema.json`; tests hold the three together.

`state: DISABLED` is flagd's word for "the default in the code", so it would switch a flag on; the chart refuses it.

## Metrics

The service counts and times its requests: rate, errors and duration of the HTTP API in the Prometheus text format.
The names, the labels and the port are the same in every Node service of the platform, so one dashboard reads them
all; they come from one module, [`src/adapters/metrics/metrics.ts`](src/adapters/metrics/metrics.ts) (prom-client 15).

| Series | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status_code`, `tenant` |
| `http_request_duration_seconds` | histogram, prom-client's default buckets (5 ms to 10 s) | `method`, `route`, `status_code`; no `tenant`, since each combination is 14 series and anybody can create a tenant |
| `db_pool_connections` | gauge | `state`: `total` (all the pool holds, at most `DATABASE_POOL_MAX`) or `idle` (not in use) |
| `db_pool_waiting_clients` | gauge | none |
| `service_info` | gauge, always 1 | `version`: the commit that runs, or `unknown` |
| `process_*`, `nodejs_*` | prom-client's default process metrics | |

- **Where.** `GET /metrics` on `METRICS_PORT` (9464), a listener of its own that answers `404` to every other path.
  The API port never serves `/metrics`, so the gateway cannot route to it. The listener starts before the API does
  and closes after it. Every service has the same default, so two of them started on one machine need different
  ports.
- **`route`** is the route's template (`/v1/deposits/:id`), or `unmatched` for a path no route matches and for the
  `400` and `414` that Fastify answers before it looks for a route: a URL that does not decode, an id over 100
  characters. Those two have a duration of 0 and no tenant. The id of a deposit or withdrawal never becomes a label
  value, so the number of series stays bounded.
- **`tenant`** is the tenant of the token the service verified, or `none`: no token, a token that was turned down, or
  one that names no organization. The provider's webhook is `none` as well, also when it settles a tenant's deposit:
  its proof is a signature, not a user's token. The label is never read from a header or the body.
- **Errors** are the `status_code` values from 400 up. The duration runs from the arrival of the request to the end
  of its answer, the token check included.
- **`499`** is a request whose connection closed before its answer was complete, with the time until then: the user
  closed the page, or the gateway or the provider stopped waiting. The work goes on: a deposit whose client is gone is
  made all the same, and a repeat with the same `Idempotency-Key` gets it.
- **The database pool** is read at every scrape, so the three series show it as it is at that moment. Waiting clients
  above 0 mean that requests and jobs queue for a connection: the pool is the bottleneck, too small or its
  connections held too long. Without a database (`APP_ENV=local` and no `DATABASE_URL`) the series are absent.
- **In the chart** the port is the value `metrics.port`: rendered as `METRICS_PORT`, as the container port `metrics`
  and into the Pod annotations `prometheus.io/scrape: "true"`, `prometheus.io/port` and `prometheus.io/path: /metrics`,
  where Prometheus finds its target. The Service does not expose it, and rendering fails when it equals
  `service.port`. With `networkPolicy.enabled`, only the namespace `networkPolicy.metrics.namespace` (`monitoring`)
  reaches the port. The same policy lets the service itself open connections only to what `networkPolicy.egress` lists:
  the database, the broker, the identity provider, the payment provider, trading, the store of the traces and, for the
  exchange rates, public addresses over HTTPS. A new neighbour needs a line there. `podAnnotations` adds further annotations to the Pods and refuses the `prometheus.io/` ones.

### What becomes of the money

A request can answer `201` and its deposit still come to nothing. These series are this service's own
(`money-counters.ts` and `outbox-age.ts` beside the shared module) and follow what the use cases decide:

| Series | Label values | Good for |
|---|---|---|
| `deposits_total` | `outcome`: `started`, `paid`, `expired` (nobody paid in time), `failed` (declined, or the provider was never reached) | Many started and few paid: the way to the payment page or back is broken, though every request succeeds |
| `withdrawals_total` | `outcome`: `requested`, `rejected` (nothing was debited), `paid`, `refunded` (the payout failed and the credits are back) | The share that ends paid, below |
| `credits_moved_total` | `direction`: `in` (paid deposits), `out` (paid withdrawals) | How much money goes through, in credits, which are EUR cents |
| `flag_refusals_total` | `flag`: `deposits`, `withdrawals` | How many requests a switched-off flag refuses, and whether it is still off |
| `outbox_oldest_event_age_seconds` | none; a gauge | Whether the events get out. It is 0 or below a second as a rule; while it grows, trading and audit hear nothing of deposits and refunds that are due |

Each counter counts once, after the transaction that decided it has committed. A repeated request, a webhook or event that
comes again and a job's next try decide nothing, so they count nothing. There is no tenant label: `http_requests_total`
has it. A new Pod starts from 0, which `rate` and `increase` allow for; the exact numbers are in the database.

The age of the oldest event is read from the database at every scrape, so it also grows while the relay itself hangs.
Every replica reports the same one: take the `max`. A scrape waits a second for it at most. While the database does not
answer, this one series is missing and the others are still there.

The share of the withdrawals of the last day that ended paid:

```promql
sum(increase(withdrawals_total{outcome="paid"}[1d]))
  / sum(increase(withdrawals_total{outcome=~"paid|rejected|refunded"}[1d]))
```

## Traces

A trace shows one request on its way through the services and where its time went. The service takes part with
OpenTelemetry (ADR-072); the folder [`src/adapters/tracing`](src/adapters/tracing/tracing.ts) is the same in every Node
service of the platform.

| Span | Made for | Attributes besides the status |
|---|---|---|
| `POST /v1/withdrawals` | each request, from its arrival to the end of its answer; one that Fastify refuses before it looks for a route (a URL that does not decode, an id that is too long) is named `POST` alone | `http.request.method`, `http.route`, `http.response.status_code`, `tenant.id` (of the checked token) |
| `POST payment-provider` | each attempt of an HTTP call: to the provider, to Keycloak, to trading over REST | `http.request.method`, `server.address`, `server.port`, `http.response.status_code` |
| `chance.trading.v1.Debits/DebitCredits` | each attempt of a debit over gRPC | `rpc.system`, `rpc.service`, `rpc.method`, `rpc.grpc.status_code` |
| `INSERT deposits`, `SELECT set_config`, `COMMIT` | each statement: what it does and to which table, or which function it calls | `db.system.name`, `db.operation.name`, `db.collection.name` |
| `pool.connect` | the wait for a connection of the pool before a transaction; long ones mean that the pool is the bottleneck | `db.system.name` |
| `publish si.chance.payments.DepositSucceeded.v1` | each attempt to publish an event, in the trace of the work that wrote it | `messaging.system`, `messaging.operation.name`, `messaging.operation.type`, `messaging.destination.name` (the subject), `messaging.message.id` (the event's) |
| `process si.chance.trading.WithdrawalRefunded.v1` | each delivery of a consumed event, in the trace that the message names; one in which there is no event is named `process` alone | the same |
| `deposit check`, `debit retry`, `payout`, `refund` | each step of a deposit or withdrawal after the answer, in the trace of the request that made it | `tenant.id` |

- **Where they go.** To `OTEL_EXPORTER_OTLP_ENDPOINT` with OTLP over HTTP, in batches every 2 s and beside the requests.
  Without it nothing is sent and the SDK is not loaded, but the trace of a caller (the W3C header `traceparent`) still
  goes on to the next service, so payments leaves no hole between two others.
- **The debit** carries the trace on to trading over both transports, as a header or in the call's metadata; the proto and
  the message know nothing of it. Trading's refusal for too few credits is a call that failed (`409`,
  `FAILED_PRECONDITION`), and the request it belongs to is not.
- **After the answer.** A deposit or withdrawal keeps the `traceparent` of its request, and each step of a job is a span in
  that trace: the repeated debits, the payout and every look at it, the look for a lost webhook. So is the refund when
  trading's event names no trace. A row made without a trace, or by a version before the column, is finished without one.
- **The provider's webhook** continues the trace that its request brings, like any other request.
- **Through the outbox.** The table keeps the `traceparent` of the work that wrote the event, and the relay publishes the
  event in that trace, whenever it gets to it. The message has a `traceparent` of its own as a header beside
  `Nats-Msg-Id`, never in the event, so a consumer can go on with the trace and none has to. An event written without a
  trace, or by a version before the column, goes out without the header.
- **Consumed events** are handled in the trace that this header of the message names. An event that comes again has a span
  for each delivery. A message without the header is handled without a span.
- **From the log to the trace.** Every log line of a request, a consumed event or a step of a job has `trace_id` and
  `span_id`; the logger adds them, not the code that logs.
- **What counts as failed.** An answer of `5xx`, a call that got none or `4xx` and up, a caller that hung up, an event that
  is given back or dropped. A new deposit or withdrawal that a flag refuses has its `503` in the span but no failure:
  somebody meant it, and `flag_refusals_total` counts it.
- **All are kept**, unless the caller's `traceparent` says that its trace is not (the sampled flag).
- **A store that is slow or gone** costs no request anything: at most 2048 spans wait, a batch is given up after 5 s and
  the shutdown waits 2 s for the last one. The log has one line when it starts and one when it is over, with the number of
  spans in the batches that were lost.
- **What is left out.** A failed span has the code or the class of the error (`error.type`), never its message: PostgreSQL
  repeats the value it could not read. No span has a statement or its values, a URL, a header, a user, an amount or an
  idempotency key. The ready-made instrumentations record some of these by themselves, which is why the few hooks here are
  the service's own.
- **No span** for the probes, for `/metrics` and for the polls of the background loops.
- **In the chart** the address is the value `tracing.endpoint`, empty by default and rendered as
  `OTEL_EXPORTER_OTLP_ENDPOINT` when it is not. `networkPolicy.egress.traces` names the namespace and the port of the
  store, which may need a rule of its own that lets this namespace in.

## Lines that need a person

`needsPerson: true` stands in every error line about something the service will not repair by itself: a payment that does not
fit its deposit or withdrawal, a payout that may have been paid twice, a payout or a checkout session that the provider has
lost, credits given back for a withdrawal that is not `failed` here, a debit, a payout or the check of a deposit that keeps failing, an event that is dropped or has failed for an hour, a schema that is gone. Such
a line may come only once, so one is enough for an alert.

## Run and test

```bash
npm ci
npm run lint
npm run typecheck
npm test                      # unit, web and chart tests; npm test -- --coverage for the 80 % gate
npm run test:integration      # PostgreSQL 18 and NATS in Testcontainers (needs Docker): migrations, stores, consumers, relay, races, traces
npm run build && APP_ENV=local npm start   # without DATABASE_URL everything stays in memory
docker build -t payments .
docker compose up -d --build  # PostgreSQL, NATS, the mock provider (from ../payment-provider) and payments
helm lint helm -f helm/values-prod.yaml && helm template payments helm -f helm/values-prod.yaml | kubeconform -strict
```

The pipeline runs the integration tests on every pull request too.

`tests/outages.test.ts` starts the service itself (`src/main.ts`) while its neighbours hang, fail or come late: the
database, NATS, Keycloak, trading, the provider and the store for the traces are small servers on local ports, so it needs
no Docker. A deposit and a withdrawal have to come to their end there, and every limit and timeout has to arrive from its
setting.

Two things are checked by their text only. `tests/web/metrics-wiring.test.ts` reads the metrics lines of `src/main.ts`.
`tests/chart.test.ts` reads the chart's files for the metrics port, the address of the traces and the limits: the chart
lints and renders without the scrape annotations, the port name, the NetworkPolicy rule or the variable, and nothing else
would notice that Prometheus has stopped scraping or that the traces go nowhere.

**Run it end to end** (needs `../payment-provider` checked out beside this repository):

```bash
AUTH_JWKS_URL=http://host.docker.internal:8099/ docker compose up -d --build
npm run e2e:local
```

The script stands in for the identity provider (it serves the key set on port 8099 and signs the tokens), for tenants
(`TenantCreated`), for the buyer (the pay button) and for trading (`WithdrawalRefunded`; the debit is the in-memory
trading). It walks through a deposit, a withdrawal that is paid out, and a withdrawal that fails because the script
switches `FORCE_PAYOUT_FAILURE` on in `local-runtime/runtime.json`, followed by its refund. Before the deposit is paid, the
script switches new ones off for its organization in `local-runtime/flags.json` and says how long that took; the paid one
succeeds all the same. Nothing restarts, and both files are as before at the end. The script prints each step and ends
with `END TO END OK`, or exit code 1 at the first step that goes wrong.

## Delivery

Pull requests run lint, type check, tests with coverage and the chart checks; a push to `main` also builds the image
once and pushes it to Docker Hub. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). A push to `main` also releases the version: the pipeline writes the commit and the image digest into the repository
[`deployments`](https://github.com/RSO-ekipa10/deployments), from where Argo CD brings them into the namespace `prod`, runs
the smoke test and has a failed version taken back.

An update begins with a canary (`templates/canary.yaml`, ADR-075; `deployments` turns it on): one Pod of the new version gets a
share of the real requests for a minute. A judge beside the service repeats the smoke test and counts the answers with 5xx,
except the `503` of a feature flag that is off.
Only then does the Deployment get the version; when the canary fails, it stays as it was. A Pod whose smoke test fails from
the start gets no request at all, since the Service sends them only to Pods whose containers are all ready.
