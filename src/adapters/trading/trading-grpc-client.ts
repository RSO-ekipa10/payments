import { fileURLToPath } from "node:url";
import { Client, Metadata, credentials, status } from "@grpc/grpc-js";
import type { ChannelOptions, MethodDefinition, ServiceError } from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { AMOUNT_MAX, AMOUNT_MIN, isValidAmount } from "../../domain/amount.js";
import type { DebitOutcome, DebitRequest, Trading } from "../../usecases/ports.js";
import { FailedCall, retryAfterMs } from "../http/resilience.js";
import { DebitPolicy } from "./debit-policy.js";
import type { DebitPolicySettings } from "./debit-policy.js";

/** The copy of trading's contract, read at start: three levels up from src/adapters/trading and dist/adapters/trading alike. */
const PROTO_FILE = fileURLToPath(new URL("../../../contracts/external/trading-debit.proto", import.meta.url));
const SERVICE = "chance.trading.v1.Debits";

const CHANNEL_OPTIONS: ChannelOptions = {
  // The debit policy repeats the calls; repeats of the library would multiply with its attempts.
  "grpc.enable_retries": 0,
  // One connection to each address of the name, used in turn. The library would also ask the DNS for such settings.
  "grpc.service_config": JSON.stringify({ loadBalancingConfig: [{ round_robin: {} }] }),
  "grpc.service_config_disable_resolution": 1,
};

/** `DebitRequest` of the proto. */
interface DebitRequestMessage {
  withdrawal_id: string;
  tenant_id: string;
  user_id: string;
  amount: number;
}

/** `DebitReply` of the proto; a field the answer leaves out reads as "", 0 or DEBIT_STATUS_UNSPECIFIED. */
interface DebitReplyMessage {
  withdrawal_id: string;
  status: string;
  amount: number;
}

type DebitCredits = MethodDefinition<DebitRequestMessage, DebitReplyMessage>;

function loadDebitCredits(): DebitCredits {
  const service = protoLoader.loadSync(PROTO_FILE, { keepCase: true, enums: String, defaults: true })[SERVICE];
  // A message has `format`; a service is the map of its methods.
  const method = service === undefined || "format" in service ? undefined : service["DebitCredits"];
  if (method === undefined) throw new Error(`${PROTO_FILE} has no ${SERVICE}/DebitCredits`);
  return method as DebitCredits;
}

// The counterparts of what is worth another attempt over HTTP: no connection, a timeout, 429 and 5xx.
const TEMPORARY: ReadonlySet<status> = new Set([
  status.UNAVAILABLE,
  status.DEADLINE_EXCEEDED,
  status.CANCELLED,
  status.RESOURCE_EXHAUSTED,
  status.INTERNAL,
  status.UNKNOWN,
]);

/** A call that ended with another status than OK. `problem` is trading's own code for it; the library's statuses have none. */
class UnexpectedGrpcStatus extends FailedCall {
  readonly status: status;
  readonly problem: string | null;

  constructor({ code, details, metadata }: ServiceError) {
    const trailer = (name: string): string | null => metadata.get(name)[0]?.toString() ?? null;
    const problem = trailer("chance-problem-code");
    super(`${status[code]}${problem === null ? "" : ` ${problem}`}: ${details.slice(0, 200)}`, TEMPORARY.has(code), retryAfterMs({ get: trailer }));
    this.name = "UnexpectedGrpcStatus";
    this.status = code;
    this.problem = problem;
  }
}

const refusesToken = (error: unknown): boolean => error instanceof UnexpectedGrpcStatus && error.status === status.UNAUTHENTICATED;

// Without trading's own code the status may come from anything on the way, and says nothing about the credits.
const saysInsufficient = (error: unknown): boolean =>
  error instanceof UnexpectedGrpcStatus && error.status === status.FAILED_PRECONDITION && error.problem === "insufficient_credits";

export interface TradingGrpcClientSettings extends DebitPolicySettings {
  /** host:port, or dns:///host:port. */
  address: string;
}

/**
 * Trading's debit over gRPC, chance.trading.v1.Debits/DebitCredits, with the service token and the correlation id as
 * metadata and the attempt's timeout as deadline. The withdrawal id is the idempotency key, shared with the REST debit.
 */
export class TradingGrpcClient implements Trading {
  private readonly method = loadDebitCredits();
  private readonly policy: DebitPolicy;
  private readonly timeoutMs: number;
  private readonly client: Client;

  constructor(settings: TradingGrpcClientSettings) {
    this.policy = new DebitPolicy(settings, refusesToken);
    this.timeoutMs = settings.timeoutMs ?? 3000;
    this.client = new Client(settings.address, credentials.createInsecure(), CHANNEL_OPTIONS);
  }

  async debit(request: DebitRequest): Promise<DebitOutcome> {
    const { withdrawalId, tenantId, userId, amount } = request;
    // The int32 of the message would make 10 of 10.5 and 100 of 4294967396, and trading would debit that.
    if (!isValidAmount(amount)) return { kind: "not_sent", reason: `the amount is no whole number from ${AMOUNT_MIN} to ${AMOUNT_MAX}` };
    const message: DebitRequestMessage = { withdrawal_id: withdrawalId, tenant_id: tenantId, user_id: userId, amount };
    return this.policy.run(async (token) => {
      try {
        return outcomeOf(await this.send(message, metadataOf(token, request.correlationId)), message);
      } catch (error) {
        if (saysInsufficient(error)) return { kind: "insufficient" };
        throw error;
      }
    });
  }

  /** Lets the calls under way finish and takes no new ones. */
  close(): void {
    this.client.close();
  }

  private send(message: DebitRequestMessage, metadata: Metadata): Promise<DebitReplyMessage | undefined> {
    const { path, requestSerialize, responseDeserialize } = this.method;
    // The deadline ends the call at both ends, so the timeout of the attempt has nothing left to cancel.
    const options = { deadline: Date.now() + this.timeoutMs };
    return new Promise((resolve, reject) => {
      this.client.makeUnaryRequest(path, requestSerialize, responseDeserialize, message, metadata, options, (error, reply) => {
        if (error === null) resolve(reply);
        else reject(new UnexpectedGrpcStatus(error));
      });
    });
  }
}

function metadataOf(token: string, correlationId: string | undefined): Metadata {
  const metadata = new Metadata();
  metadata.set("authorization", `Bearer ${token}`);
  if (correlationId !== undefined) metadata.set("x-correlation-id", correlationId);
  return metadata;
}

function outcomeOf(reply: DebitReplyMessage | undefined, asked: DebitRequestMessage): DebitOutcome {
  const ours = reply?.withdrawal_id.toLowerCase() === asked.withdrawal_id.toLowerCase() && reply.amount === asked.amount;
  if (ours && reply.status === "DEBIT_STATUS_DEBITED") return { kind: "debited" };
  return { kind: "unknown", reason: "trading's answer is no debit result" };
}
