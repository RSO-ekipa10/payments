import { parseReceivedEvent } from "../../domain/consumed-events.js";
import { UnprocessableEvent } from "../../usecases/errors.js";
import type { ConsumedEventHandler, Logger } from "../../usecases/ports.js";
import { processInTrace } from "../tracing/consumed.js";

// One message from the broker, whatever the broker: parse it, hand it to the use case, and acknowledge only once the use
// case is done, i.e. its transaction committed. Nothing gets lost that way: a crash between the commit and the ack means a
// redelivery, and the inbox record written with the change makes that redelivery change nothing.

/** What this module needs of a JetStream message. */
export interface Delivery {
  data: Uint8Array;
  subject: string;
  /** The header of that name; null without one. */
  traceparent: string | null;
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

/** Every so many deliveries, about once an hour at the longest wait, a person is called: the broker keeps no event for ever. */
export const PERSON_EVERY = 120;

/** The wait before the next delivery after the n-th failed one: 1 s, 2 s, 4 s ... at most 30 s. */
export const retryDelayMs = (deliveryCount: number): number => Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(Math.max(deliveryCount - 1, 0), 10));

export function handleDelivery(delivery: Delivery, handler: ConsumedEventHandler, logger: Logger): Promise<DeliveryResult> {
  const { subject, deliveryCount } = delivery;
  // The trace is around the log lines and the acknowledgement too, not only around the handler.
  return processInTrace(delivery, async (handling) => {
    const drop = (why: string, error = new UnprocessableEvent(why), fields: object = {}): DeliveryResult => {
      handling.failed(error);
      logger.error({ needsPerson: true, subject, ...fields }, `${why}; dropping it`);
      delivery.term(why);
      return "dropped";
    };

    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(delivery.data));
    } catch {
      return drop("A consumed message is no JSON");
    }
    const event = parseReceivedEvent(json);
    if (event === null) return drop("A consumed message is no CloudEvent with an id, a type, a tenant and storable text");
    handling.event(event);
    try {
      await handler(event);
    } catch (error) {
      if (error instanceof UnprocessableEvent) return drop("A consumed event can never be handled", error, { eventId: event.id, err: error });
      // Never given up: a database outage or a tenant without its schema yet passes. Later messages wait their turn. What
      // does not pass would be lost without a word when the event gets too old for its stream.
      handling.failed(error);
      const about = { eventId: event.id, subject, deliveryCount, err: error };
      if (deliveryCount > 0 && deliveryCount % PERSON_EVERY === 0) {
        logger.error({ needsPerson: true, ...about }, "A consumed event cannot be handled for hours; it is lost once its stream no longer keeps it");
      } else {
        logger.warn(about, "Handling a consumed event failed; it comes again");
      }
      delivery.nak(retryDelayMs(deliveryCount));
      return "retry";
    }
    delivery.ack();
    return "acked";
  });
}
