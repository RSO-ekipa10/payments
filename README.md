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

## Events

The contract is [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml).

| Direction | Event | Stream |
|---|---|---|
| publishes | `DepositSucceeded`, `DepositFailed`, `WithdrawalSucceeded`, `WithdrawalFailed` | `PAYMENTS`, subject `chance.payments.<Event>.<tenantId>` |
| consumes | `TenantCreated`: the tenant gets its schema | `TENANTS` |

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
| `AUTH_JWKS_URL`, `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_ROLES_CLAIM`, `AUTH_TENANT_CLAIM` | no | Verification of user tokens (always verified). The token holds exactly one organization (`AUTH_TENANT_CLAIM`); its group `/tenant-admin` or `/trader` in `organization.<alias>.groups` is the role, and a `trader` or `tenant-admin` realm role (`AUTH_ROLES_CLAIM`) is ignored (token contract v2) |
| `RUNTIME_CONFIG_DIR` | no | The mounted directory of `runtime.json` (ADR-037); the chart sets it. Unset, no file is watched |
| `RUNTIME_CONFIG_POLL_MS` | no | How often the runtime file is read besides the watch (10000; 1000 to 3600000) |
| `FORCE_PAYOUT_FAILURE` | no | Runtime key: `true` makes payments decline new payouts itself (the refund path). In the cluster it is `runtime.forcePayoutFailure` of the chart, never an environment variable |
| `OUTBOX_POLL_MS` | no | How long the relay waits before it looks at an empty outbox again (300; 50 to 60000) |
| `STREAM_MAX_AGE_DAYS` | no | How long the PAYMENTS stream keeps a message and the outbox a published row (30; 1 to 365), the same in every service |
| `LOCAL_TENANT_IDS` | no | `APP_ENV=local` only: tenant ids (comma-separated UUIDs) that get their schema at start, since no broker delivers their TenantCreated |
| `SHUTDOWN_DELAY_MS` | no | Drain delay after SIGTERM, 0 to 15000 ms |

In the cluster the Secret `payments-env` holds `DATABASE_URL`; the other settings are in the chart's ConfigMap, and
the runtime keys (`LOG_LEVEL`, `FORCE_PAYOUT_FAILURE`) in `runtime.json` of a second ConfigMap that is mounted as a
directory and watched, so they change without a restart. Their order is defaults, then the file, then the environment.

`AUTH_ISSUER` in `helm/values-prod.yaml` is empty on purpose: its value, `https://<public host>/realms/chance`, comes
from the pipeline's public host. A deploy without it stops at start with "AUTH_ISSUER is required" instead of
answering every token with 401.

## Run and test

```bash
npm ci
npm run lint
npm run typecheck
npm test                      # unit and web tests; npm test -- --coverage for the 80 % gate
npm run test:integration      # PostgreSQL 18 in Testcontainers (needs Docker): migrations, constraints, tenant schemas
npm run build && APP_ENV=local npm start   # without DATABASE_URL everything stays in memory
docker build -t payments .
helm lint helm -f helm/values-prod.yaml && helm template payments helm -f helm/values-prod.yaml | kubeconform -strict
```

## Delivery

Pull requests run lint, type check, tests with coverage and the chart checks; a push to `main` also builds the image
once and pushes it to Docker Hub. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). The Helm deploy to the prod namespace, with its smoke
test and automatic rollback, is switched off for now (`deploy: false`).
