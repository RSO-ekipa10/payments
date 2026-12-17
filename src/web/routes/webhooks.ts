import type { FastifyInstance } from "fastify";
import { checkWebhookSignature } from "../../domain/webhook-signature.js";
import type { UseCases } from "../../usecases/application.js";
import { HttpError } from "../problems.js";
import { providerEventOf, schemas } from "../schemas.js";

export interface WebhookOptions {
  /** Signs the provider's webhooks. Null in a local run without a provider: every webhook is refused. */
  secret: string | null;
  /** Whole seconds since 1970. */
  nowSeconds: () => number;
}

/**
 * POST /v1/webhooks/payment-provider, public: the signature is the only proof of where a call comes from. It covers the
 * body byte for byte, so this route reads the body as bytes, in a scope of its own that leaves the JSON parsing of the
 * other routes alone. The signature is checked before the body is parsed: an unsigned caller learns nothing about it.
 */
export function registerWebhookRoutes(app: FastifyInstance, useCases: UseCases, options: WebhookOptions): void {
  void app.register((scope, _options, done) => {
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, parsed) => parsed(null, body));

    scope.post("/v1/webhooks/payment-provider", { schema: schemas.webhook }, async (request) => {
      // No body at all leaves request.body undefined, and the HMAC throws on that: zero bytes instead.
      const rawBody = (request.body ?? Buffer.alloc(0)) as Buffer;
      const header = request.headers["provider-signature"];
      const verdict =
        options.secret === null
          ? "no_secret"
          : checkWebhookSignature({ secret: options.secret, header: typeof header === "string" ? header : undefined, rawBody, nowSeconds: options.nowSeconds() });
      if (verdict !== "valid") {
        request.log.warn({ verdict }, "A webhook was refused");
        throw new HttpError(401, "invalid_signature", "The webhook's signature is missing, wrong or too old");
      }
      const status = await useCases.handleProviderEvent({ ...providerEventOf(rawBody), correlationId: request.correlationId });
      return { status };
    });
    done();
  });
}
