import { DiscardPolicy, jetstream, jetstreamManager, JetStreamApiCodes, JetStreamApiError, RetentionPolicy, StorageType } from "@nats-io/jetstream";
import type { JetStreamClient } from "@nats-io/jetstream";
import { connect, deadline, headers as messageHeaders, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import { SUBJECT_PREFIX } from "../../domain/events.js";
import type { CloudEvent } from "../../domain/events.js";
import type { EventPublisher, Logger } from "../../usecases/ports.js";
import { DEFAULT_STREAM_MAX_MIB, PUBLISHED_RETENTION_MS } from "../retention.js";

export const STREAM_NAME = "PAYMENTS";
// Within this window JetStream drops a message whose Nats-Msg-Id it has stored already.
const DUPLICATE_WINDOW_MS = 2 * 60_000;
// The relay publishes inside a transaction, and the database ends one that stands still for 10 s (createPool). A first
// connection may take 20 s; this wait and the one for the acknowledgement together stay below the limit.
export const CONNECTION_WAIT_MS = 3000;
export const ACKNOWLEDGEMENT_WAIT_MS = 5000;
const CLOSE_WAIT_MS = 2000;
const MIB = 1024 * 1024;

export interface NatsEventPublisherOptions {
  /** The stream's max age: STREAM_MAX_AGE_DAYS, the same in every service, and the outbox keeps rows as long. */
  maxAgeMs?: number;
  /**
   * What the stream may take of the store that all streams share. When it is full, new events are refused and wait in the
   * outbox, instead of pushing out old ones that a consumer may not have read, or taking the room of the other services.
   */
  maxMib?: number;
  /** How long a publish waits for a connection. */
  connectionWaitMs?: number;
}

interface Connection {
  nc: NatsConnection;
  js: JetStreamClient;
}

const isStreamMissing = (error: unknown): boolean =>
  error instanceof JetStreamApiError && error.apiError().err_code === JetStreamApiCodes.StreamNotFound;

/**
 * Publishes to NATS JetStream (ADR-030). It connects when it is first needed and again once the connection is gone, so
 * the service starts and serves requests while the broker is down; the events wait in the outbox meanwhile. Every new
 * connection creates the stream or brings its limits up to date, and so does the first try after a failed publish: a
 * broker that lost its disk comes back on the same connection, without the stream.
 */
export class NatsEventPublisher implements EventPublisher {
  private connection: Connection | null = null;
  private streamInPlace = false;
  private connecting: Promise<Connection> | null = null;
  private readonly encoder = new TextEncoder();

  private readonly settings: Required<NatsEventPublisherOptions>;

  constructor(
    private readonly url: string,
    private readonly logger: Logger,
    options: NatsEventPublisherOptions = {},
  ) {
    this.settings = { maxAgeMs: PUBLISHED_RETENTION_MS, maxMib: DEFAULT_STREAM_MAX_MIB, connectionWaitMs: CONNECTION_WAIT_MS, ...options };
  }

  /** Fails when there is no connection in time; the attempt to connect goes on, and the next publish joins it. */
  async publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
    const { js } = await deadline(this.ready(), this.settings.connectionWaitMs);
    const sent = messageHeaders();
    for (const [name, value] of Object.entries(headers)) sent.set(name, value);
    try {
      await js.publish(subject, this.encoder.encode(JSON.stringify(event)), { msgID: messageId, headers: sent, timeout: ACKNOWLEDGEMENT_WAIT_MS });
    } catch (error) {
      this.streamInPlace = false;
      throw error;
    }
  }

  /** A connection with the stream in place: the open one, or a new one. One attempt at a time, however many callers wait. */
  ready(): Promise<Connection> {
    const open = this.connection !== null && !this.connection.nc.isClosed() ? this.connection : null;
    if (open !== null && this.streamInPlace) return Promise.resolve(open);
    this.connecting ??= (open === null ? this.open() : this.withStream(open)).finally(() => {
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
      this.connection = await this.withStream({ nc, js: jetstream(nc) });
    } catch (error) {
      await nc.close().catch(() => undefined);
      throw error;
    }
    this.logger.info({ stream: STREAM_NAME }, "Connected to NATS, the stream is in place");
    return this.connection;
  }

  private async withStream(connection: Connection): Promise<Connection> {
    await this.ensureStream(connection.nc);
    this.streamInPlace = true;
    return connection;
  }

  private async ensureStream(nc: NatsConnection): Promise<void> {
    const streams = (await jetstreamManager(nc)).streams;
    const limits = {
      subjects: [`${SUBJECT_PREFIX}.>`],
      max_age: nanos(this.settings.maxAgeMs),
      max_bytes: this.settings.maxMib * MIB,
      discard: DiscardPolicy.New,
      duplicate_window: nanos(DUPLICATE_WINDOW_MS),
    };
    try {
      await streams.update(STREAM_NAME, limits);
    } catch (error) {
      if (!isStreamMissing(error)) throw error;
      await streams.add({ name: STREAM_NAME, retention: RetentionPolicy.Limits, storage: StorageType.File, ...limits });
    }
  }
}
