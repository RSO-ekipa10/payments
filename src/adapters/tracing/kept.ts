import { trace } from "@opentelemetry/api";
import { contextOf } from "./consumed.js";
import { currentTraceparent } from "./events.js";
import { inSpan } from "./span.js";

/** A row that keeps the trace of the request that made it. */
interface Kept {
  tenantId: string;
  traceparent: string | null;
}

/** For work that a request leaves to a background loop: its trace is kept with the row, and the loop goes on with it. */
export const keptTraces = {
  /** What to keep: the `traceparent` of the work at hand; null outside a trace. */
  current: currentTraceparent,

  /**
   * Runs one step of the row's work as a span in the trace that was kept, however much later. Work that is in a trace
   * already stays there, and without a kept one it runs without.
   */
  resume<T>({ tenantId, traceparent }: Kept, step: string, work: () => Promise<T>): Promise<T> {
    const parent = trace.getActiveSpan() === undefined ? contextOf(traceparent) : null;
    return parent === null ? work() : inSpan(step, { attributes: { "tenant.id": tenantId } }, work, parent);
  },
};
