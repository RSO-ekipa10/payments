import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { JWTVerifyGetKey } from "jose";
import { createLogger } from "../../src/logger.js";
import type { Logger } from "../../src/usecases/ports.js";
import { parseAmount } from "../../src/domain/amount.js";
import { Conflict, NotFound, Unavailable, ValidationFailed, guardDomain } from "../../src/usecases/errors.js";
import { authenticate, requireAuth, requireTenantUser } from "../../src/web/auth.js";
import type { AuthOptions } from "../../src/web/auth.js";
import { buildApp } from "../../src/web/app.js";
import { AUDIENCE, ISSUER, createTestKeys } from "./tokens.js";

/** Keeps every log call, so a test can look at what was logged. */
export class RecordingLogger implements Logger {
  readonly lines: Array<{ level: string; fields: object; message: string | undefined }> = [];
  info(fields: object, message?: string): void {
    this.lines.push({ level: "info", fields, message });
  }
  warn(fields: object, message?: string): void {
    this.lines.push({ level: "warn", fields, message });
  }
  error(fields: object, message?: string): void {
    this.lines.push({ level: "error", fields, message });
  }
}

export const TENANT_A = "018f3c1e-7a00-7000-8000-0000000000aa";
export const TENANT_B = "018f3c1e-7a00-7000-8000-0000000000bb";

/**
 * Routes that exist only in tests: they exercise the guards and the error mapping of the web layer before the real
 * routes exist. Registered on the application before it is ready.
 */
export function addProbeRoutes(app: FastifyInstance, auth: AuthOptions): void {
  const onRequest = authenticate(auth);
  app.get("/_probe/whoami", { onRequest }, (request) => ({ userId: requireAuth(request).userId }));
  app.get("/_probe/me", { onRequest }, (request) => requireTenantUser(request));
  app.get("/_probe/unavailable", { onRequest }, () => {
    throw new Unavailable("provider_unavailable", "The payment provider is down", 7);
  });
  app.get("/_probe/conflict", { onRequest }, () => {
    throw new Conflict("idempotency_key_reused", "The key was used with another body");
  });
  app.get("/_probe/not-found", { onRequest }, () => {
    throw new NotFound("deposit_not_found", "Deposit not found");
  });
  app.get("/_probe/invalid", { onRequest }, () => {
    throw new ValidationFailed([{ field: "amount", message: "is required" }]);
  });
  // ?amount=... as a string on purpose: the domain refuses anything but a number.
  app.get<{ Querystring: { amount?: string } }>("/_probe/amount", { onRequest }, (request) => ({
    amount: guardDomain(() => parseAmount(request.query.amount === undefined ? undefined : Number(request.query.amount))),
  }));
  app.get("/_probe/boom", { onRequest }, () => {
    throw new Error("something unexpected");
  });
}

/** The web application with real JWT verification against a local key. */
export async function createHarness(options: { probes?: boolean } = {}) {
  const keys = await createTestKeys();
  const logLines: string[] = [];
  // The key resolver can be made to fail like a JWKS download that does not work (see failKeys).
  let keyFailure: unknown = null;
  const getKey: JWTVerifyGetKey = async (header, token) => {
    // Some tests reject with something that is no Error (a string), as a misbehaving key resolver could.
    if (keyFailure !== null) throw keyFailure as Error;
    return await keys.getKey(header, token);
  };
  let draining = false;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logLines.push(chunk.toString("utf8"));
      callback();
    },
  });
  const auth: AuthOptions = { issuer: ISSUER, audience: AUDIENCE, getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" };
  const app = buildApp({
    logger: createLogger("info", sink),
    auth,
    health: { ping: () => Promise.resolve(), isDraining: () => draining },
  });
  if (options.probes) addProbeRoutes(app, auth);
  await app.ready();

  /** Authorization header with a token of the given claims. */
  async function bearer(tokenOptions?: Parameters<typeof keys.sign>[0]) {
    return { authorization: `Bearer ${await keys.sign(tokenOptions)}` };
  }

  /** From now on the key resolver rejects with this error; null makes it work again. */
  const failKeys = (error: unknown): void => {
    keyFailure = error;
  };
  /** Acts as if the process got SIGTERM and is in the drain delay (or runs normally again). */
  const setDraining = (value: boolean): void => {
    draining = value;
  };

  return { app, keys, bearer, logLines, failKeys, setDraining };
}
