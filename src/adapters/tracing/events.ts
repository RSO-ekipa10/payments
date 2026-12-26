import { ROOT_CONTEXT, SpanKind, context, propagation } from "@opentelemetry/api";
import { inSpan } from "./span.js";

/** The `traceparent` of the work at hand, to be kept with an event in the outbox; null outside a trace. */
export function currentTraceparent(): string | null {
  const carrier: { traceparent?: string } = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent ?? null;
}

export interface OutgoingEvent {
  id: string;
  type: string;
  /** The NATS subject. */
  subject: string;
  /** What the outbox kept of the trace of the request that wrote the event. */
  traceparent: string | null;
}

/**
 * Publishes an event in the trace of the request that wrote it, however much later that is, and not in one of the relay.
 * `publish` gets the headers for the message: with the `traceparent` in them a consumer's work hangs on this span. An
 * event without a trace gets neither a span nor a header.
 */
export function publishInTrace({ id, type, subject, traceparent }: OutgoingEvent, publish: (headers: Record<string, string>) => Promise<void>): Promise<void> {
  if (traceparent === null) return publish({});
  const attributes = {
    "messaging.system": "nats",
    "messaging.operation.name": "publish",
    "messaging.operation.type": "send",
    "messaging.destination.name": subject,
    "messaging.message.id": id,
  };
  const work = () => {
    const headers: Record<string, string> = {};
    propagation.inject(context.active(), headers);
    return publish(headers);
  };
  return inSpan(`publish ${type}`, { kind: SpanKind.PRODUCER, attributes }, work, propagation.extract(ROOT_CONTEXT, { traceparent }));
}
