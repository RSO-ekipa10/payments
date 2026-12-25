import { fileURLToPath } from "node:url";
import { Metadata, Server, ServerCredentials, status } from "@grpc/grpc-js";
import type { ServerUnaryCall, ServiceDefinition, sendUnaryData } from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import { freePort } from "./ports.js";

const PROTO = fileURLToPath(new URL("../../contracts/external/trading-debit.proto", import.meta.url));
const Debits = loadSync(PROTO, { keepCase: true, enums: String, defaults: true })["chance.trading.v1.Debits"] as ServiceDefinition;

export interface DebitMessage {
  withdrawal_id: string;
  tenant_id: string;
  user_id: string;
  amount: number;
}

export interface ReceivedDebit {
  message: DebitMessage;
  /** A metadata entry; undefined without it. */
  metadata: (name: string) => string | undefined;
  /** How long the caller still waited for the answer when the call came. */
  deadlineInMs: number;
  /** The caller gave up before it had an answer. */
  cancelled: boolean;
}

interface Refusal {
  code: status;
  details?: string;
  /** Trailing metadata. */
  trailers?: Record<string, string>;
}

/** An answer in place of the ledger's: a reply as it is, or another status than OK. */
export type GrpcAnswer = { reply: Record<string, unknown> } | Refusal;

/** A refusal of trading itself, which names the problem. */
export const problem = (code: status, name: string, trailers: Record<string, string> = {}): Refusal => ({ code, details: `about ${name}`, trailers: { "chance-problem-code": name, ...trailers } });

/** Trading's gRPC port as its proto has it: one debit per withdrawal id, as long as the credits last. */
export class GrpcTrading {
  readonly received: ReceivedDebit[] = [];
  credits = 1000;
  /** Takes calls and does nothing with them. */
  silent = false;
  /** For the next calls, in order; then the ledger answers again. */
  answers: GrpcAnswer[] = [];
  /** Runs, and is waited for, once the ledger has debited and before the answer leaves. */
  beforeAnswer: () => void | Promise<void> = () => undefined;
  port = 0;
  private readonly debited = new Set<string>();
  private server: Server | null = null;

  constructor(private readonly host = "127.0.0.1") {}

  /** On `port`, or on the one it had before, or on a free one. */
  async start(port = this.port): Promise<void> {
    this.port = port === 0 ? await freePort() : port;
    const server = new Server();
    server.addService(Debits, { DebitCredits: (call: ServerUnaryCall<DebitMessage, unknown>, done: sendUnaryData<unknown>) => void this.debit(call, done) });
    await new Promise<void>((resolve, reject) => {
      server.bindAsync(`${this.host}:${this.port}`, ServerCredentials.createInsecure(), (error) => (error === null ? resolve() : reject(error)));
    });
    this.server = server;
  }

  /** Tells the clients to go elsewhere, as trading does with every connection after a while; calls under way go on. */
  drain(): void {
    this.server?.tryShutdown(() => undefined);
  }

  /** Cuts every connection. */
  stop(): void {
    this.server?.forceShutdown();
    this.server = null;
  }

  private async debit(call: ServerUnaryCall<DebitMessage, unknown>, done: sendUnaryData<unknown>): Promise<void> {
    const received: ReceivedDebit = {
      message: call.request,
      metadata: (name) => call.metadata.get(name)[0]?.toString(),
      deadlineInMs: Number(call.getDeadline()) - Date.now(),
      cancelled: false,
    };
    call.on("cancelled", () => (received.cancelled = true));
    this.received.push(received);

    if (this.silent) return;
    const answer = this.answers.shift() ?? this.ledger(call.request);
    await this.beforeAnswer();
    if ("reply" in answer) return done(null, answer.reply);
    const metadata = new Metadata();
    for (const [name, value] of Object.entries(answer.trailers ?? {})) metadata.set(name, value);
    done({ code: answer.code, details: answer.details ?? "", metadata });
  }

  private ledger({ withdrawal_id: id, amount }: DebitMessage): GrpcAnswer {
    if (!this.debited.has(id)) {
      if (this.credits < amount) return problem(status.FAILED_PRECONDITION, "insufficient_credits");
      this.credits -= amount;
      this.debited.add(id);
    }
    return { reply: { withdrawal_id: id.toLowerCase(), status: "DEBIT_STATUS_DEBITED", amount } };
  }
}
