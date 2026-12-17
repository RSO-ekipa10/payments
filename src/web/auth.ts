import { errors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { FastifyReply, FastifyRequest } from "fastify";
import { isUuid } from "../domain/ids.js";
import { HttpError } from "./problems.js";

export interface AuthOptions {
  issuer: string;
  audience: string;
  /** Resolves a token's signing key: the identity provider's JWKS in production, a local key in tests. */
  getKey: JWTVerifyGetKey;
  /** Dot path of the realm roles in the token, e.g. "realm_access.roles". Only "platform-admin" is read from there. */
  rolesClaim: string;
  /** Dot path of the organization claim, e.g. "organization"; its one entry holds the group "/trader" or "/tenant-admin". */
  tenantClaim: string;
}

export interface AuthContext {
  userId: string;
  /**
   * Effective roles: "platform-admin" (and any other realm role) from the realm roles, "tenant-admin" or "trader" only
   * from the group of the token's organization, never from the realm roles (token contract v2).
   */
  roles: readonly string[];
  /** The token's tenant: the alias of its one organization, or null when there is none. */
  tenantId: string | null;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext | null;
    correlationId: string;
  }
}

// Asymmetric algorithms only: no token is ever accepted with a shared secret or without a signature.
const ALGORITHMS = ["RS256", "RS384", "RS512", "ES256", "ES384", "PS256", "PS384", "PS512", "EdDSA"];

function unauthorized(detail: string, challenge: string): HttpError {
  return new HttpError(401, "unauthorized", detail, { "www-authenticate": challenge });
}

/** Seconds a client waits when the signing keys cannot be fetched; the key fetch has a timeout of its own. */
export const KEYS_RETRY_AFTER_SECONDS = 5;

/** The tokens cannot be checked because the signing keys are not available: 503, not 401. */
function keysUnavailable(): HttpError {
  return new HttpError(
    503,
    "identity_provider_unavailable",
    "The signing keys of the identity provider cannot be fetched; try again shortly",
    { "retry-after": String(KEYS_RETRY_AFTER_SECONDS) },
  );
}

/** The key resolver could not fetch the keys, as opposed to a wrong token. */
class SigningKeysUnavailable extends Error {
  constructor(cause: unknown) {
    super("The signing keys cannot be fetched", { cause });
    this.name = "SigningKeysUnavailable";
  }
}

/**
 * Whether an error of the key resolver means the key set could not be fetched or read: a timeout, a malformed key set,
 * a bad HTTP status or body (jose throws the plain JOSEError, no subclass, for these two only), or anything that is no
 * jose error at all (a network error is a TypeError). An unknown or ambiguous key id is a JOSEError subclass: the
 * token is at fault, so it stays 401.
 */
function isKeyFetchFailure(error: unknown): boolean {
  if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid) return true;
  if (!(error instanceof errors.JOSEError)) return true;
  return error.code === errors.JOSEError.code;
}

/** Wraps the key resolver so its fetch failures can be told apart from errors about the token. */
function marked(getKey: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (protectedHeader, token) => {
    try {
      return await getKey(protectedHeader, token);
    } catch (error) {
      throw isKeyFetchFailure(error) ? new SigningKeysUnavailable(error) : error;
    }
  };
}

function readPath(source: unknown, path: string): unknown {
  let current: unknown = source;
  for (const part of path.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * Token contract v2: the tenant role is the group of the token's one organization, "/tenant-admin" or "/trader" in
 * `organization.<alias>.groups`. Keycloak copies the roles of an organization group into the realm roles of every
 * organization, so those groups carry no role mappings and the realm roles hold no tenant role.
 */
const TENANT_GROUPS: ReadonlyMap<string, string> = new Map([
  ["/tenant-admin", "tenant-admin"],
  ["/trader", "trader"],
]);
const TENANT_ROLES: ReadonlySet<string> = new Set(TENANT_GROUPS.values());

/** The token's realm roles without the tenant roles: those count only as a group of the organization. */
function realmRolesOf(payload: JWTPayload, claim: string): string[] {
  const value = readPath(payload, claim);
  return Array.isArray(value) ? value.filter((role): role is string => typeof role === "string" && !TENANT_ROLES.has(role)) : [];
}

interface TokenOrganization {
  alias: string;
  groups: string[];
}

function groupsOf(entry: unknown): string[] {
  const groups = readPath(entry, "groups");
  return Array.isArray(groups) ? groups.filter((group): group is string => typeof group === "string") : [];
}

/**
 * The organization claim is an object keyed by alias, each value holding the organization's groups; a list of aliases
 * or a single alias as text is accepted too, without groups. More than one organization is refused.
 */
function organizationOf(payload: JWTPayload, claim: string): TokenOrganization | null {
  const value = readPath(payload, claim);
  const found: TokenOrganization[] = [];
  if (typeof value === "string") {
    found.push({ alias: value, groups: [] });
  } else if (Array.isArray(value)) {
    for (const alias of value) if (typeof alias === "string") found.push({ alias, groups: [] });
  } else if (typeof value === "object" && value !== null) {
    for (const [alias, entry] of Object.entries(value)) found.push({ alias, groups: groupsOf(entry) });
  }
  if (found.length > 1) {
    throw unauthorized("The token belongs to more than one organization", 'Bearer error="invalid_token"');
  }
  return found[0] ?? null;
}

/** The tenant role behind a list of groups, only when exactly one tenant role is among them. */
function tenantRolesOf(groups: readonly string[]): string[] {
  const roles = new Set<string>();
  for (const group of groups) {
    const role = TENANT_GROUPS.get(group);
    if (role !== undefined) roles.add(role);
  }
  return roles.size === 1 ? [...roles] : [];
}

/** onRequest hook: verifies the bearer token and puts the caller on the request. */
export function authenticate(options: AuthOptions) {
  const getKey = marked(options.getKey);
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const header = request.headers.authorization;
    if (!header) throw unauthorized("A bearer token is required", "Bearer");
    const [scheme, token, ...rest] = header.split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token || rest.length > 0) {
      throw unauthorized("The Authorization header must be: Bearer <token>", "Bearer");
    }

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, getKey, {
        issuer: options.issuer,
        audience: options.audience,
        algorithms: ALGORITHMS,
      }));
    } catch (error) {
      if (error instanceof SigningKeysUnavailable) {
        request.log.warn({ err: error.cause }, "The signing keys of the identity provider cannot be fetched");
        throw keysUnavailable();
      }
      request.log.info({ reason: error instanceof Error ? error.name : "unknown" }, "A token was rejected");
      throw unauthorized("The token is not valid", 'Bearer error="invalid_token"');
    }
    if (!payload.sub) throw unauthorized("The token has no subject", 'Bearer error="invalid_token"');

    const organization = organizationOf(payload, options.tenantClaim);
    const auth: AuthContext = {
      userId: payload.sub,
      roles: [...realmRolesOf(payload, options.rolesClaim), ...tenantRolesOf(organization?.groups ?? [])],
      tenantId: organization?.alias ?? null,
    };
    request.auth = auth;
    request.log = reply.log = request.log.child({ userId: auth.userId, tenantId: auth.tenantId });
  };
}

export function requireAuth(request: FastifyRequest): AuthContext {
  if (!request.auth) throw unauthorized("A bearer token is required", "Bearer");
  return request.auth;
}

/**
 * The tenant label of the request metrics: the tenant of the token this service verified, or null. `request.auth` is
 * set only by a token check that passed, so the webhook, a request without a token and one whose token was turned
 * down have no tenant.
 */
export function tenantOfRequest(request: FastifyRequest): string | null {
  return request.auth?.tenantId ?? null;
}

/** The roles that may deposit and withdraw. */
export const MONEY_ROLES: ReadonlySet<string> = new Set(["trader", "tenant-admin"]);

export interface TenantUser {
  /** The token's tenant (a UUID), lower case. */
  tenantId: string;
  userId: string;
}

/**
 * Who may move money: a trader or tenant admin whose token names a tenant. Tenant and user come from the verified
 * token only, never from the path, the query or the body; another tenant's or user's resource is a 404 from the use
 * case, so whether it exists stays hidden.
 */
export function tenantUserOf(auth: AuthContext | null): TenantUser {
  if (auth === null) throw unauthorized("A bearer token is required", "Bearer");
  if (!auth.roles.some((role) => MONEY_ROLES.has(role))) throw new HttpError(403, "forbidden", "The trader or tenant-admin role is required");
  if (auth.tenantId === null || !isUuid(auth.tenantId)) throw new HttpError(403, "no_tenant", "The token does not belong to a tenant");
  return { tenantId: auth.tenantId.toLowerCase(), userId: auth.userId };
}

export type RequestHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * `authenticate` and the money guard as one onRequest hook: anyone else is turned away before the body is even
 * parsed, so a caller without the role learns nothing about what the body should hold.
 */
export function authenticateTenantUser(options: AuthOptions): RequestHook {
  const verify = authenticate(options);
  return async (request, reply) => {
    await verify(request, reply);
    tenantUserOf(request.auth);
  };
}
