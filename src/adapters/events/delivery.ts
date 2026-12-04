import { parseReceivedEvent } from "../../domain/consumed-events.js";
import { UnprocessableEvent } from "../../usecases/errors.js";
import type { ConsumedEventHandler, Logger } from "../../usecases/ports.js";

// One message from the broker, whatever the broker: parse it, hand it to the use case, and acknowledge only once the use
// case is done, i.e. its transaction committed. Nothing gets lost that way: a crash between the commit and the ack means a
// redelivery, and the inbox record written with the change makes that redelivery change nothing.

/** What this module needs of a JetStream message. */
export interface Delivery {
  data: Uint8Array;
  subject: string;
  /** 1 on the first delivery. */
  deliveryCount: number;
  ack(): void;
  nak(delayMs?: number): void;
  term(reason?: string): void;
}

/** acked: handled. retry: the handler failed; the broker delivers it again later. dropped: it can never be handled. */
export type DeliveryResult = "acked" | "retry" | "dropped";

export const RETRY_BASE_MS = 1000;
export const RETRY_MAX_MS = 30_000;

/** The wait before the next delivery after the n-th failed one: 1 s, 2 s, 4 s ... at most 30 s. */
export const retryDelayMs = (deliveryCount: number): number => Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(Math.max(deliveryCount - 1, 0), 10));

function drop(delivery: Delivery, logger: Logger, fields: object, why: string): DeliveryResult {
  logger.error({ subject: delivery.subject, ...fields }, `${why}; dropping it`);
  delivery.term(why);
  return "dropped";
}

export async function handleDelivery(delivery: Delivery, handler: ConsumedEventHandler, logger: Logger): Promise<DeliveryResult> {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(delivery.data));
  } catch {
    return drop(delivery, logger, {}, "A consumed message is no JSON");
  }
  const event = parseReceivedEvent(json);
  if (event === null) return drop(delivery, logger, {}, "A consumed message is no CloudEvent with an id, a type, a tenant and storable text");
  try {
    await handler(event);
  } catch (error) {
    if (error instanceof UnprocessableEvent) return drop(delivery, logger, { eventId: event.id, err: error }, "A consumed event can never be handled");
    // Never given up: a database outage or a tenant without its schema yet passes. Later messages wait their turn.
    logger.warn({ eventId: event.id, subject: delivery.subject, deliveryCount: delivery.deliveryCount, err: error }, "Handling a consumed event failed; it comes again");
    delivery.nak(retryDelayMs(delivery.deliveryCount));
    return "retry";
  }
  delivery.ack();
  return "acked";
}
