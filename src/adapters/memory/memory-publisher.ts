import type { CloudEvent } from "../../domain/events.js";
import type { EventPublisher, Logger } from "../../usecases/ports.js";

export interface PublishedMessage {
  subject: string;
  event: CloudEvent<unknown>;
  messageId: string;
  headers: Readonly<Record<string, string>>;
}

/** Keeps what it is given, for the tests; a local run without a broker passes a logger and sees each event logged. */
export class MemoryEventPublisher implements EventPublisher {
  readonly published: PublishedMessage[] = [];
  /** How many of the next publishes fail, as if the broker were down. */
  failNext = 0;

  constructor(private readonly logger?: Logger) {}

  publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      return Promise.reject(new Error("The broker is unavailable"));
    }
    this.published.push({ subject, event, messageId, headers });
    this.logger?.info({ subject, eventId: messageId, type: event.type }, "Published an event in memory");
    return Promise.resolve();
  }
}
