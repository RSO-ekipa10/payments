# Contracts of the payments service

These files come first and the code follows them; the tests fail where the two part ways.

| File | What it says |
|---|---|
| `openapi.yaml` | OpenAPI 3.1: deposits, withdrawals, the provider webhook, the health probes, the bearer JWT scheme, `application/problem+json` errors, `Idempotency-Key`, and the `201`, `202`, `409`, `413`, `414`, `415` and `503` (with `Retry-After`) cases |
| `asyncapi.yaml` | AsyncAPI 3.0: the four events payments publishes (DepositSucceeded, DepositFailed, WithdrawalSucceeded, WithdrawalFailed) and the two it consumes (TenantCreated, WithdrawalRefunded) |
| `trading-debit.openapi.yaml` | **Proposal.** The debit that payments asks of trading in the withdrawal saga |
| `external/trading-debit.proto` | Trading's own contract of the same debit over gRPC, the way payments debits by default; a copy (below), which the service loads at start |

## Copies of other services' contracts

The files in `external/` belong to another service. They are byte copies from the `main` branch of its repository and
are never edited here.

| Copy | Origin | SHA-256 |
|---|---|---|
| `external/trading-debit.proto` | `trading`, `contracts/trading-debit.proto` | `d68e53f40184b1edf6eb2fb1c062c1e84987392bd3f1ff986ac437cb95de3cbd` |

To take a newer version, download the file again and replace its checksum; a test fails when the two do not belong
together:

```bash
gh api -H "Accept: application/vnd.github.raw" repos/RSO-ekipa10/trading/contents/contracts/trading-debit.proto
```

## Money

**1 credit = 1 EUR cent.** Every amount, wherever it appears (the API, the database, the events, the debit call to
trading and the call to the payment provider), is one positive integer called `amount`, from 1 to 1 000 000. No
currency field, no conversion: the provider is always called in `EUR`, and its cents are our credits.

## For the authors of consuming services

- **Where.** NATS JetStream, stream `PAYMENTS` (subjects `chance.payments.>`), one subject per event and tenant:
  `chance.payments.<Event>.<tenantId>`, e.g. `chance.payments.DepositSucceeded.<tenantId>`. Subscribe per event type,
  with a wildcard such as `chance.payments.DepositSucceeded.*`.
- **Format.** CloudEvents 1.0 in structured JSON mode: the message body is the whole event (`specversion`, `id`,
  `source`, `type`, `subject`, `time`, `datacontenttype`, `data`) with the extension attributes `tenantid`,
  `correlationid` and `causationid`. `correlationid` is the one of the request that made the deposit or withdrawal;
  an event published in answer (such as `WithdrawalRefunded`) keeps it, so one id follows the whole saga.
- **At least once.** Drop duplicates by the event `id` (a UUIDv7, also in the NATS header `Nats-Msg-Id`): store it in
  the transaction of your change and skip a repeat.
- **Order.** In writing order per publisher. Nothing is promised across tenants.
- **Tenant.** From `tenantid`, never from the payload alone.
- **Unknown fields are ignored.** New fields arrive as optional ones. A breaking change gets a new type
  (`...DepositSucceeded.v2`), published next to the old one for a while.
- **Types.** `si.chance.payments.DepositSucceeded.v1`, `si.chance.payments.DepositFailed.v1`,
  `si.chance.payments.WithdrawalSucceeded.v1`, `si.chance.payments.WithdrawalFailed.v1`.
- **No personal data.** Ids and amounts only, never names or e-mails.

| Event | Acted on by | What to do |
|---|---|---|
| `DepositSucceeded` (`depositId`, `tenantId`, `userId`, `amount`, `succeededAt`) | trading, audit | Add `amount` to the user's balance, once per `depositId` |
| `DepositFailed` (`..., reason`: `declined`, `expired` or `provider_unavailable`) | audit | Record it |
| `WithdrawalSucceeded` (`withdrawalId`, `tenantId`, `userId`, `amount`, `paidOutAt`) | audit | Record the payout |
| `WithdrawalFailed` (`..., reason`: `forced`, `declined` or `payout_lost`) | trading, audit | The compensation: give the debited `amount` back to the user in one local transaction, once per `withdrawalId`, and publish `WithdrawalRefunded` |

## Proposals for the owner of trading

Two things payments needs from trading were written down here first, as **proposals**. Trading has built both and
tests itself against copies of the two files, so they change on both sides together or not at all.

### Proposal 1: the debit call (`trading-debit.openapi.yaml`)

`POST /v1/internal/debits` with `{withdrawalId, tenantId, userId, amount}`.

- **Idempotent by `withdrawalId`:** a repeat answers the same and debits nothing more. Payments repeats the call after
  a timeout until it gets a final answer.
- `200` once the credits are debited, `409` (code `insufficient_credits`) when the user has too few. A later repeat
  never turns a debit that happened into a `409`.
- The caller authenticates with the Keycloak client-credentials token of the client `payments` (audience `chance`).
- The route is internal; the gateway does not route `/v1/internal`.

### Proposal 2: the event WithdrawalRefunded (`asyncapi.yaml`)

Once trading has given back the credits of a withdrawal that payments reported as failed, it publishes
`WithdrawalRefunded`:

| | |
|---|---|
| Stream | `TRADING` (subjects `chance.trading.>`) |
| Subject | `chance.trading.WithdrawalRefunded.<tenantId>` |
| Type | `si.chance.trading.WithdrawalRefunded.v1` |
| Data | `{withdrawalId, userId, amount}` |

Payments reads it with a durable consumer and an inbox and marks the withdrawal `refunded`. It starts while there is no
stream `TRADING` yet (it retries and logs), so the two deployments may come in either order.

## The payment provider

The provider's own contract lives in the repository of the mock payment provider (its `contracts/README.md`): checkout
sessions, payouts, the thin signed webhook and the signature test vector. Payments calls it with the API key from its
Secret, an `Idempotency-Key` equal to the deposit or withdrawal id, and its own fixed return addresses only.
