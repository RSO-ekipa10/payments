# payments

The payments service of **Chance**: deposits and withdrawals of credits through an external payment API, and the
withdrawal saga with its refund. It starts from the tenants service's template: the same layout and tooling, token
checks, RFC 9457 errors, health probes, and Clean Architecture layers that ESLint enforces.

The contracts come first and are in [`contracts/`](contracts/README.md): the API, the events, and two proposals for the
owner of trading.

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
| `POST /v1/webhooks/payment-provider` | The provider's events, without a user token: the `Provider-Signature` must hold; the object is then read back from the provider and its state settles the deposit or withdrawal |
| `GET /health/startup`, `/health/ready`, `/health/live` | Probes, without a token; ready means the database answers |

- `POST` needs an `Idempotency-Key` header (1 to 255 of `A-Z a-z 0-9 . _ : -`). The same key and body answer `200`
  with what the first call made; the same key with another body is `409`. The deposit is committed before the
  provider is asked, and the provider gets the deposit id as its own Idempotency-Key, so a retry never makes a second
  payment. When the provider cannot be reached, the answer is `503` with `Retry-After` and the deposit waits; the
  same key finishes it. The payment page sends the buyer back to `DEPOSIT_SUCCESS_URL` or `DEPOSIT_CANCEL_URL`, which
  are settings, never anything a request names.
- A withdrawal is committed as `requested` before trading is asked to debit it (`POST /v1/internal/debits` of the
  proposal `contracts/trading-debit.openapi.yaml`, idempotent by withdrawal id, with the service token of the Keycloak
  client `payments`). Debited: `202`. Too few credits: the withdrawal is `rejected` and the answer `409`
  `insufficient_credits`. Trading's circuit open before anything was sent: `rejected` as well, `503`
  `trading_unavailable` with `Retry-After`. Both rejections name the stored withdrawal (`withdrawalId`, `Location`).
- No final answer from trading (a timeout, a lost answer, `5xx`): the withdrawal stays `requested`, the answer is
  `202`, and the debit is repeated with the same withdrawal id until trading answers. A repeated request answers `202`
  while the saga runs and `200` once it has ended.

## Flows

**Deposit (FL-B):** `pending` -> `succeeded`, or `failed` with a reason.
- The buyer pays on the provider's page. The provider then posts a thin, signed webhook, and payments reads the
  session back: the state it reads decides, never the event's type.
- If that webhook is lost, a background job reads the session back itself. It looks after 1, 2, 5 and 10 minutes,
  then every 20, and just after the session's own end when that comes first.
- A completed session always wins. Declined or expired fails the deposit, and so does a session the provider no
  longer knows. An open session keeps it pending, whatever payments' own clock says.
- A deposit whose request never reached the provider gets its session from the job (same Idempotency-Key). If it
  still has none after 30 minutes, it fails with `provider_unavailable`: the buyer never had a link.

**Withdrawal (FL-C, a saga):** `requested` -> `debited` (`POST /v1/internal/debits` at trading, idempotent by
withdrawal id) -> `paid_out`.
- `rejected`: trading answered too few credits, or its circuit was open before anything was sent.
- `debited` -> `failed` -> `refunded`: the payout fails, `WithdrawalFailed` asks trading for the credits back, and
  trading's `WithdrawalRefunded` ends the saga.
- A job repeats debits that got no final answer.
- A second job sends the payouts: the withdrawal id is the provider's Idempotency-Key and the user id the payout's
  destination (no bank data). It reads each payout back until the provider settles it.
- A payout whose create may have reached the provider is never given up, only retried, with an error line after many
  tries: failing it could pay the user twice. A payout the provider no longer knows counts as lost and fails.

Every job claims its rows under a short lease (`FOR UPDATE SKIP LOCKED`), calls out with no transaction open, and
stores the result only if nothing else got there first, so replicas never act twice.

**Failing payouts on purpose.** The runtime key `forcePayoutFailure` (ADR-037) makes payments decline a new payout
itself, before the provider hears of it (reason `forced`), to show the compensation on demand. It never applies to a
withdrawal whose payout may already exist. The provider's own `declinePayouts` test mode is a second, independent
way.

## Events

The contract is [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml).

| Direction | Event | Stream |
|---|---|---|
| publishes | `DepositSucceeded`, `DepositFailed`, `WithdrawalSucceeded`, `WithdrawalFailed` | `PAYMENTS`, subject `chance.payments.<Event>.<tenantId>` |
| consumes | `TenantCreated`: the tenant gets its schema | `TENANTS` |
| consumes | `WithdrawalRefunded`: the failed withdrawal becomes `refunded` | `TRADING`, subject `chance.trading.WithdrawalRefunded.<tenantId>` |

The debit call (`contracts/trading-debit.openapi.yaml`) and `WithdrawalRefunded` (in `contracts/asyncapi.yaml`) are
proposals to trading's owner; until trading has them, payments is tested against a fake trading that does exactly
what they say.

Events are written to an outbox in the transaction of the change they report, and a relay publishes them in order
(transactional outbox); one relay publishes at a time, even with several replicas. A consumed event is acknowledged
only after its change and its id in the inbox have committed together, so a redelivery changes nothing. The stream and
the outbox keep events `STREAM_MAX_AGE_DAYS` (30 days).

## Configuration

Environment variables, checked at start (`src/config.ts`): a production run stops with a message that names every
missing or wrong setting (values are never printed). Only `APP_ENV=local` may leave the infrastructure ones out; it
then keeps data in memory and logs events.

| Variable | Secret | Meaning |
|---|---|---|
| `APP_ENV` | no | `local` allows in-memory fallbacks; anything else requires every setting |
| `PORT`, `LOG_LEVEL` | no | HTTP port (8080), log level |
| `DATABASE_URL`, `DATABASE_POOL_MAX` | URL: yes | PostgreSQL of the service |
| `NATS_URL` | no | NATS server with JetStream |
| `PROVIDER_BASE_URL` | no | The payment provider's API, e.g. `http://payment-provider:8080`. Set, it needs the two below; `APP_ENV=local` without it uses an in-memory provider |
| `PROVIDER_API_KEY` | yes | The merchant's key, sent only as `Authorization: Bearer` |
| `WEBHOOK_SECRET` | yes | The secret the provider signs its webhooks with |
| `TRADING_BASE_URL` | no | Trading's base URL for the debit; the chart uses `http://trading:8081`, trading's internal port. Set together with `KEYCLOAK_TOKEN_URL`; `APP_ENV=local` without both uses an in-memory trading |
| `KEYCLOAK_TOKEN_URL`, `KEYCLOAK_CLIENT_ID` | no | The realm's token endpoint and the client (`payments`) whose client-credentials token goes to trading |
| `KEYCLOAK_CLIENT_SECRET` | yes | That client's secret |
| `DEPOSIT_SUCCESS_URL`, `DEPOSIT_CANCEL_URL` | no | Where the payment page sends the buyer back (the web app's pages); a local run defaults to the web app's dev server on port 5173 |
| `AUTH_JWKS_URL`, `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_ROLES_CLAIM`, `AUTH_TENANT_CLAIM` | no | Verification of user tokens (always verified). The token holds exactly one organization (`AUTH_TENANT_CLAIM`); its group `/tenant-admin` or `/trader` in `organization.<alias>.groups` is the role, and a `trader` or `tenant-admin` realm role (`AUTH_ROLES_CLAIM`) is ignored (token contract v2) |
| `RUNTIME_CONFIG_DIR` | no | The mounted directory of `runtime.json` (ADR-037); the chart sets it. Unset, no file is watched |
| `RUNTIME_CONFIG_POLL_MS` | no | How often the runtime file is read besides the watch (10000; 1000 to 3600000) |
| `FORCE_PAYOUT_FAILURE` | no | Runtime key: `true` makes payments decline new payouts itself (the refund path). In the cluster it is `runtime.forcePayoutFailure` of the chart, never an environment variable |
| `OUTBOX_POLL_MS` | no | How long the relay waits before it looks at an empty outbox again (300; 50 to 60000) |
| `JOB_POLL_MS` | no | How long the background jobs (deposit checks, debit retries, payouts) wait when nothing more is due (1000; 50 to 60000) |
| `STREAM_MAX_AGE_DAYS` | no | How long the PAYMENTS stream keeps a message and the outbox a published row (30; 1 to 365), the same in every service |
| `LOCAL_TENANT_IDS` | no | `APP_ENV=local` only: tenant ids (comma-separated UUIDs) that get their schema at start, since no broker delivers their TenantCreated |
| `SHUTDOWN_DELAY_MS` | no | Drain delay after SIGTERM, 0 to 15000 ms |

In the cluster the Secret `payments-env` holds `DATABASE_URL`, `PROVIDER_API_KEY`, `WEBHOOK_SECRET` and
`KEYCLOAK_CLIENT_SECRET`; the other settings are in the chart's ConfigMap, and the runtime keys (`LOG_LEVEL`,
`FORCE_PAYOUT_FAILURE`) in `runtime.json` of a second ConfigMap that is mounted as a directory and watched, so they
change without a restart. Their order is defaults, then the file, then the environment.

`AUTH_ISSUER`, `DEPOSIT_SUCCESS_URL` and `DEPOSIT_CANCEL_URL` in `helm/values-prod.yaml` are empty on purpose: their
values (`https://<public host>/realms/chance`, `https://<public host>/deposits/success` and `.../deposits/cancelled`)
come from the pipeline's public host. A deploy without them stops at start with "... is required" instead of
answering every token with 401 or sending buyers back to localhost.

## Run and test

```bash
npm ci
npm run lint
npm run typecheck
npm test                      # unit and web tests; npm test -- --coverage for the 80 % gate
npm run test:integration      # PostgreSQL 18 and NATS in Testcontainers (needs Docker): migrations, stores, consumers, relay, races
npm run build && APP_ENV=local npm start   # without DATABASE_URL everything stays in memory
docker build -t payments .
helm lint helm -f helm/values-prod.yaml && helm template payments helm -f helm/values-prod.yaml | kubeconform -strict
```

## Delivery

Pull requests run lint, type check, tests with coverage and the chart checks; a push to `main` also builds the image
once and pushes it to Docker Hub. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). The Helm deploy to the prod namespace, with its smoke
test and automatic rollback, is switched off for now (`deploy: false`).
