import type { FastifyInstance, FastifyRequest } from "fastify";
import type { UseCases } from "../../usecases/application.js";
import type { TenantCaller } from "../../usecases/support.js";
import { authenticateTenantUser, tenantUserOf } from "../auth.js";
import type { AuthOptions } from "../auth.js";
import { amountOf, depositView, resourceId, schemas } from "../schemas.js";

const callerOf = (request: FastifyRequest): TenantCaller => ({
  ...tenantUserOf(request.auth),
  correlationId: request.correlationId,
  causationId: request.id,
});

/**
 * The money API of a trader or tenant admin (plan 6.6). The hook checks the token, the role and the tenant before the
 * body is parsed; another user's or tenant's resource answers 404 from the use case.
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
}
