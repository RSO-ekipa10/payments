import type { FastifyInstance, FastifyRequest } from "fastify";
import type { UseCases } from "../../usecases/application.js";
import type { TenantCaller } from "../../usecases/support.js";
import { authenticateTenantUser, tenantUserOf } from "../auth.js";
import type { AuthOptions } from "../auth.js";
import { amountOf, depositView, exchangeRatesView, resourceId, schemas, withdrawalView } from "../schemas.js";

// Nothing more will happen to these but a refund of a failed one; a repeat that finds one answers 200, not 202.
const SETTLED: ReadonlySet<string> = new Set(["paid_out", "failed", "refunded"]);

const callerOf = (request: FastifyRequest): TenantCaller => ({
  ...tenantUserOf(request.auth),
  correlationId: request.correlationId,
  causationId: request.id,
});

/**
 * The money API of a trader or tenant admin: deposits, withdrawals and the exchange rates of the wallet. The hook checks the
 * token, the role and the tenant before the body is parsed; another user's or tenant's resource answers 404 from the use
 * case.
 */
export function registerMoneyRoutes(app: FastifyInstance, useCases: UseCases, auth: AuthOptions): void {
  const onRequest = authenticateTenantUser(auth);

  app.post("/v1/deposits", { onRequest, schema: schemas.deposit }, async (request, reply) => {
    const input = { idempotencyKey: request.headers["idempotency-key"], amount: amountOf(request.body) };
    const { deposit, created } = await useCases.createDeposit(callerOf(request), input);
    // A repeat answers 200 with the deposit as it is now.
    if (created) void reply.code(201).header("location", `/v1/deposits/${deposit.id}`);
    return depositView(deposit);
  });

  app.get<{ Params: { id: string } }>("/v1/deposits/:id", { onRequest, schema: schemas.deposit }, async (request) =>
    depositView(await useCases.getDeposit(callerOf(request), resourceId(request.params.id))),
  );

  app.post("/v1/withdrawals", { onRequest, schema: schemas.withdrawal }, async (request, reply) => {
    const input = { idempotencyKey: request.headers["idempotency-key"], amount: amountOf(request.body) };
    const { withdrawal } = await useCases.requestWithdrawal(callerOf(request), input);
    // The saga goes on in the background: the status link tells the rest.
    void reply.code(SETTLED.has(withdrawal.status) ? 200 : 202).header("location", `/v1/withdrawals/${withdrawal.id}`);
    return withdrawalView(withdrawal);
  });

  app.get<{ Params: { id: string } }>("/v1/withdrawals/:id", { onRequest, schema: schemas.withdrawal }, async (request) =>
    withdrawalView(await useCases.getWithdrawal(callerOf(request), resourceId(request.params.id))),
  );

  // The same for every tenant.
  app.get("/v1/exchange-rates", { onRequest, schema: schemas.exchangeRates }, async () => exchangeRatesView(await useCases.getExchangeRates()));
}
