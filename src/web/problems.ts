import { STATUS_CODES } from "node:http";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { InsufficientCredits, Paused, TooManyInAnHour, TradingUnavailable, Unavailable, UseCaseError } from "../usecases/errors.js";
import type { FieldError, UseCaseErrorKind } from "../usecases/errors.js";

// RFC 9457 problem details. Use-case errors become HTTP answers here and nowhere else.
export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** An error that already is an HTTP answer: authentication, authorization, a missing route. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  errors?: FieldError[];
  /** The stored withdrawal a rejection is about. */
  withdrawalId?: string;
}

const STATUS_BY_KIND: Record<UseCaseErrorKind, number> = {
  validation: 400,
  not_found: 404,
  conflict: 409,
  unprocessable: 422,
  too_many: 429,
  unavailable: 503,
};

/** Codes of the 4xx Fastify raises on a matched route (a body too large, a media type without a parser), by status; any other is bad_request. */
const CODE_BY_STATUS: Readonly<Record<number, string>> = {
  405: "method_not_allowed",
  413: "payload_too_large",
  415: "unsupported_media_type",
};

const clientErrorCode = (status: number): string => CODE_BY_STATUS[status] ?? "bad_request";

function problem(request: FastifyRequest, status: number, code: string, detail: string, errors?: FieldError[]): Problem {
  return {
    type: `urn:chance:problem:${code.replaceAll("_", "-")}`,
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    // The path only: a query string may hold anything the caller sent.
    instance: request.url.split("?")[0] ?? request.url,
    code,
    ...(errors ? { errors } : {}),
  };
}

function send(reply: FastifyReply, body: Problem, headers: Record<string, string> = {}): FastifyReply {
  return reply.code(body.status).headers(headers).type(PROBLEM_CONTENT_TYPE).send(body);
}

/** Field errors of a failed JSON schema check, named after the field the caller sent. */
function validationErrors(error: FastifyError): FieldError[] {
  return (error.validation ?? []).map((issue) => {
    const params = issue.params as { missingProperty?: string; additionalProperty?: string };
    const path = issue.instancePath.replace(/^\//, "").replaceAll("/", ".");
    const field = [path, params.missingProperty ?? params.additionalProperty].filter(Boolean).join(".");
    return { field: field || error.validationContext || "request", message: issue.message ?? "is invalid" };
  });
}

/**
 * Errors Fastify raises before a route matches (a path parameter over the limit, a malformed URL) become problem
 * details too, with a fixed text: Fastify's own message repeats the whole URL.
 */
export function frameworkErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  const status = typeof error.statusCode === "number" ? error.statusCode : 500;
  if (status === 414) {
    send(reply, problem(request, 414, "uri_too_long", "A path parameter is too long"));
  } else if (status >= 400 && status < 500) {
    send(reply, problem(request, status, "bad_request", "The request URL is invalid"));
  } else {
    send(reply, problem(request, 500, "internal_error", "The service failed to handle the request"));
  }
  // No hook runs for this answer, so nothing else would count it.
  request.server.recordFrameworkError?.(request, reply);
}

const DATABASE_RETRY_AFTER_SECONDS = "5";

const paused = new WeakSet<FastifyRequest>();

/** Whether the request was refused by a flag somebody switched off: a 503 for the caller, and no failure of the service. */
export const refusedByFlag = (request: FastifyRequest): boolean => paused.has(request);

/** `isUnavailable` tells the errors of a store that is out of reach or too busy from those of the service itself. */
export function registerProblemHandlers(app: FastifyInstance, isUnavailable: (error: unknown) => boolean = () => false): void {
  app.setNotFoundHandler((request, reply) => send(reply, problem(request, 404, "not_found", "No such resource")));

  app.setErrorHandler((error: FastifyError | HttpError | UseCaseError, request, reply) => {
    if (error instanceof HttpError) {
      return send(reply, problem(request, error.status, error.code, error.message), error.headers);
    }
    if (error instanceof UseCaseError) {
      if (error instanceof Paused) paused.add(request);
      const body = problem(request, STATUS_BY_KIND[error.kind], error.code, error.message, error.fields.length ? [...error.fields] : undefined);
      // A 503 and a 429 tell the caller when to come back.
      const headers: Record<string, string> = error instanceof Unavailable || error instanceof TooManyInAnHour ? { "retry-after": String(error.retryAfterSeconds) } : {};
      // A rejected withdrawal exists: the answer names it and links to it.
      if (error instanceof InsufficientCredits || error instanceof TradingUnavailable) {
        body.withdrawalId = error.withdrawalId;
        headers["location"] = `/v1/withdrawals/${error.withdrawalId}`;
      }
      return send(reply, body, headers);
    }
    if ("validation" in error && error.validation) {
      const errors = validationErrors(error);
      const detail = `The request is invalid: ${errors.map((issue) => `${issue.field} ${issue.message}`).join("; ")}`;
      return send(reply, problem(request, 400, "validation_failed", detail, errors));
    }
    const status = typeof error.statusCode === "number" ? error.statusCode : 500;
    if (status >= 400 && status < 500) {
      return send(reply, problem(request, status, clientErrorCode(status), error.message));
    }
    // The cause goes to the log only; the caller never sees internals.
    if (isUnavailable(error)) {
      request.log.warn({ err: error }, "The database cannot be used right now");
      return send(reply, problem(request, 503, "database_unavailable", "The service's database is out of reach or too busy; try again shortly"), {
        "retry-after": DATABASE_RETRY_AFTER_SECONDS,
      });
    }
    request.log.error({ err: error }, "Unhandled error");
    return send(reply, problem(request, 500, "internal_error", "The service failed to handle the request"));
  });
}
