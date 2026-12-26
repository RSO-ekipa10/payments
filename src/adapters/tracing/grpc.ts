import { SpanKind, context, propagation, trace } from "@opentelemetry/api";
import { inSpan, inTrace } from "./span.js";

export interface OutgoingCall {
  /** With its package, as in the proto. */
  service: string;
  method: string;
  /** The call's metadata, which takes the `traceparent`. */
  metadata: { set(name: string, value: string): void };
}

/**
 * What fetch.ts does for HTTP, for one gRPC call: the call carries the trace at hand on in its metadata and, if the trace
 * is kept, gets a span with the method and the status, which `call` tells by its number. The error that `call` ends with
 * should have the status by name as its `code`. Outside a trace nothing happens.
 */
export function callInTrace<T>({ service, method, metadata }: OutgoingCall, call: (ended: (status: number) => void) => Promise<T>): Promise<T> {
  const work = () => {
    propagation.inject(context.active(), metadata, { set: (to, name, value) => to.set(name, value) });
    // Taken now: the library reports the end in a context of its own.
    const span = trace.getActiveSpan();
    return call((status) => void span?.setAttribute("rpc.grpc.status_code", status));
  };
  if (!inTrace()) return work();
  const attributes = { "rpc.system": "grpc", "rpc.service": service, "rpc.method": method };
  return inSpan(`${service}/${method}`, { kind: SpanKind.CLIENT, attributes }, work);
}
