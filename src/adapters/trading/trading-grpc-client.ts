import { fileURLToPath } from "node:url";
import { Client, Metadata, connectivityState, credentials, status } from "@grpc/grpc-js";
import type { ChannelOptions, MethodDefinition, ServiceError } from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { AMOUNT_MAX, AMOUNT_MIN, isValidAmount } from "../../domain/amount.js";
import type { DebitOutcome, DebitRequest, Trading } from "../../usecases/ports.js";
import { FailedCall, retryAfterMs } from "../http/resilience.js";
import { callInTrace } from "../tracing/grpc.js";
import { DebitPolicy } from "./debit-policy.js";
import type { DebitPolicySettings } from "./debit-policy.js";

/** The copy of trading's contract, read at start: three levels up from src/adapters/trading and dist/adapters/trading alike. */
const PROTO_FILE = fileURLToPath(new URL("../../../contracts/external/trading-debit.proto", import.meta.url));
const SERVICE = "chance.trading.v1.Debits";
const METHOD = "DebitCredits";

const CHANNEL_OPTIONS: ChannelOptions = {
  // The debit policy repeats the calls; repeats of the library would multiply with its attempts.
  "grpc.enable_retries": 0,
  // One connection to each address of the name, used in turn. The library would also ask the DNS for such settings.
  "grpc.service_config": JSON.stringify({ loadBalancingConfig: [{ round_robin: {} }] }),
  "grpc.service_config_disable_resolution": 1,
  // Until the next connection to an address and the next look at the name. By itself the library lets these grow to 120 s
  // and 30 s, and for that long an address that works again, or a new one, would get no debits.
  "grpc.initial_reconnect_backoff_ms": 250,
  "grpc.max_reconnect_backoff_ms": 2000,
  "grpc.dns_min_time_between_resolutions_ms": 2000,
  // Else a new channel would share the connection attempt of the one it replaces, and its pause.
  "grpc.use_local_subchannel_pool": 1,
  // A machine that is gone closes no connection; only a ping without an answer tells. None is sent while no call is under
  // way. The answer has less time than an attempt (3 s), so the next attempt finds a new connection.
  "grpc.keepalive_time_ms": 10_000,
  "grpc.keepalive_timeout_ms": 2000,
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
  const method = service === undefined || "format" in service ? undefined : service[METHOD];
  if (method === undefined) throw new Error(`${PROTO_FILE} has no ${SERVICE}/${METHOD}`);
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
  /** The status by name, for the traces. */
  readonly code: string;
  readonly problem: string | null;

  constructor({ code, details, metadata }: ServiceError) {
    const trailer = (name: string): string | null => metadata.get(name)[0]?.toString() ?? null;
    const problem = trailer("chance-problem-code");
    super(`${status[code]}${problem === null ? "" : ` ${problem}`}: ${details.slice(0, 200)}`, TEMPORARY.has(code), retryAfterMs({ get: trailer }));
    this.name = "UnexpectedGrpcStatus";
    this.status = code;
    this.code = status[code];
    this.problem = problem;
  }
}

/** The library's own statuses for a call that found no connection, or lost it. Trading's answers name a problem. */
const lostConnection = ({ status: code, problem }: UnexpectedGrpcStatus): boolean => problem === null && (code === status.UNAVAILABLE || code === status.DEADLINE_EXCEEDED);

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
  private client: Client;

  constructor(private readonly settings: TradingGrpcClientSettings) {
    this.policy = new DebitPolicy(settings, refusesToken);
    this.timeoutMs = settings.timeoutMs ?? 3000;
    this.client = this.connect();
  }

  async debit(request: DebitRequest): Promise<DebitOutcome> {
    const { withdrawalId, tenantId, userId, amount } = request;
    // The int32 of the message would make 10 of 10.5 and 100 of 4294967396, and trading would debit that.
    if (!isValidAmount(amount)) return { kind: "not_sent", reason: `the amount is no whole number from ${AMOUNT_MIN} to ${AMOUNT_MAX}` };
    const message: DebitRequestMessage = { withdrawal_id: withdrawalId, tenant_id: tenantId, user_id: userId, amount };
    return this.policy.run(tenantId, async (token) => {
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

  private connect(): Client {
    return new Client(this.settings.address, credentials.createInsecure(), CHANNEL_OPTIONS);
  }

  private send(message: DebitRequestMessage, metadata: Metadata): Promise<DebitReplyMessage | undefined> {
    const { path, requestSerialize, responseDeserialize } = this.method;
    // The deadline ends the call at both ends, so the timeout of the attempt has nothing left to cancel.
    const options = { deadline: Date.now() + this.timeoutMs };
    const { client } = this;
    const call = (ended: (code: status) => void) =>
      new Promise<DebitReplyMessage | undefined>((resolve, reject) => {
        client.makeUnaryRequest(path, requestSerialize, responseDeserialize, message, metadata, options, (error, reply) => {
          ended(error === null ? status.OK : error.code);
          if (error === null) return resolve(reply);
          const failure = new UnexpectedGrpcStatus(error);
          if (lostConnection(failure)) this.replaceUnconnected(client);
          reject(failure);
        });
      });
    return callInTrace({ service: SERVICE, method: METHOD, metadata }, call);
  }

  /**
   * After a call that failed without a connection the next one gets a new channel, which looks the name up and connects at
   * once. The old one would first sit out a pause, or two minutes at the address of a machine that is gone, or let the
   * next call fail before it looked up again a name that had led nowhere. If that call is the trial of an open circuit,
   * debits are refused for another 10 s, with trading back at work.
   */
  private replaceUnconnected(client: Client): void {
    const state = client.getChannel().getConnectivityState(false);
    if (client !== this.client || state === connectivityState.READY || state === connectivityState.SHUTDOWN) return;
    this.client = this.connect();
    // Closing fails the calls that still wait for a connection there, and one may come. None of them outlives its deadline.
    setTimeout(() => client.close(), this.timeoutMs).unref();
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
