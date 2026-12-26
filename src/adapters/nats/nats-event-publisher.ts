import { jetstream, jetstreamManager, JetStreamApiCodes, JetStreamApiError, RetentionPolicy, StorageType } from "@nats-io/jetstream";
import type { JetStreamClient } from "@nats-io/jetstream";
import { connect, deadline, headers as messageHeaders, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import { SUBJECT_PREFIX } from "../../domain/events.js";
import type { CloudEvent } from "../../domain/events.js";
import type { EventPublisher, Logger } from "../../usecases/ports.js";
import { PUBLISHED_RETENTION_MS } from "../retention.js";

export const STREAM_NAME = "PAYMENTS";
// Within this window JetStream drops a message whose Nats-Msg-Id it has stored already.
const DUPLICATE_WINDOW_MS = 2 * 60_000;
// The relay publishes inside a transaction, and the database ends one that stands still for 10 s (createPool). A first
// connection may take 20 s; this wait and the one for the acknowledgement together stay below the limit.
export const CONNECTION_WAIT_MS = 3000;
export const ACKNOWLEDGEMENT_WAIT_MS = 5000;
const CLOSE_WAIT_MS = 2000;

interface Connection {
  nc: NatsConnection;
  js: JetStreamClient;
}

const isStreamMissing = (error: unknown): boolean =>
  error instanceof JetStreamApiError && error.apiError().err_code === JetStreamApiCodes.StreamNotFound;

/**
 * Publishes to NATS JetStream (ADR-030). It connects when it is first needed and again once the connection is gone, so
 * the service starts and serves requests while the broker is down; the events wait in the outbox meanwhile. Every new
 * connection creates the stream or brings its limits up to date.
 */
export class NatsEventPublisher implements EventPublisher {
  private connection: Connection | null = null;
  private connecting: Promise<Connection> | null = null;
  private readonly encoder = new TextEncoder();

  constructor(
    private readonly url: string,
    private readonly logger: Logger,
    /** The stream's max age: STREAM_MAX_AGE_DAYS, the same in every service, and the outbox keeps rows as long. */
    private readonly maxAgeMs: number = PUBLISHED_RETENTION_MS,
    private readonly connectionWaitMs: number = CONNECTION_WAIT_MS,
  ) {}

  /** Fails when there is no connection in time; the attempt to connect goes on, and the next publish joins it. */
  async publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
    const { js } = await deadline(this.ready(), this.connectionWaitMs);
    const sent = messageHeaders();
    for (const [name, value] of Object.entries(headers)) sent.set(name, value);
    await js.publish(subject, this.encoder.encode(JSON.stringify(event)), { msgID: messageId, headers: sent, timeout: ACKNOWLEDGEMENT_WAIT_MS });
  }

  /** The open connection, or a new one with the stream in place. One attempt at a time, however many callers wait. */
  ready(): Promise<Connection> {
    if (this.connection !== null && !this.connection.nc.isClosed()) return Promise.resolve(this.connection);
    this.connecting ??= this.open().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** Sends what is still buffered, then closes; a broker that hangs gets 2 s for it, since the client would wait for ever. */
  async close(): Promise<void> {
    const open = this.connection;
    this.connection = null;
    if (open !== null && !open.nc.isClosed()) await deadline(open.nc.drain(), CLOSE_WAIT_MS).catch(() => open.nc.close());
  }

  private async open(): Promise<Connection> {
    const nc = await connect({ servers: this.url, name: "payments", maxReconnectAttempts: -1 });
    try {
      await this.ensureStream(nc);
    } catch (error) {
      await nc.close().catch(() => undefined);
      throw error;
    }
    this.connection = { nc, js: jetstream(nc) };
    this.logger.info({ stream: STREAM_NAME }, "Connected to NATS, the stream is in place");
    return this.connection;
  }

  private async ensureStream(nc: NatsConnection): Promise<void> {
    const streams = (await jetstreamManager(nc)).streams;
    const limits = { subjects: [`${SUBJECT_PREFIX}.>`], max_age: nanos(this.maxAgeMs), duplicate_window: nanos(DUPLICATE_WINDOW_MS) };
    try {
      await streams.update(STREAM_NAME, limits);
    } catch (error) {
      if (!isStreamMissing(error)) throw error;
      await streams.add({ name: STREAM_NAME, retention: RetentionPolicy.Limits, storage: StorageType.File, ...limits });
    }
  }
}
