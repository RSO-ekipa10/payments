import { createHmac, timingSafeEqual } from "node:crypto";

// The payment provider's webhook signature: "Provider-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>...]", where v1 is
// HMAC-SHA256 with the webhook secret over "<t>." followed by the raw body, byte for byte. It is the only proof of
// origin the public webhook route has, so it is checked on the bytes that arrived, before anything parses them.

/** How far `t` may be from now: an old recording cannot be replayed later. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureVerdict = "valid" | "missing" | "malformed" | "outside_tolerance" | "mismatch";

export interface SignatureHeader {
  timestamp: string;
  /** The v1 values that can be signatures at all: 64 lower-case hex digits. */
  candidates: Buffer[];
}

const TIMESTAMP = /^\d{1,12}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

/**
 * `t` and the usable `v1` values. Null without exactly one `t` of digits, or without any `v1`. A malformed `v1` is
 * skipped (another may match), and keys of other schemes are ignored.
 */
export function readSignatureHeader(header: string): SignatureHeader | null {
  const timestamps: string[] = [];
  const candidates: Buffer[] = [];
  let v1Seen = false;
  for (const field of header.split(",")) {
    const at = field.indexOf("=");
    if (at < 0) return null;
    const name = field.slice(0, at).trim();
    const value = field.slice(at + 1).trim();
    if (name === "t") timestamps.push(value);
    if (name !== "v1") continue;
    v1Seen = true;
    if (HEX_SHA256.test(value)) candidates.push(Buffer.from(value, "hex"));
  }
  const [timestamp] = timestamps;
  if (timestamps.length !== 1 || timestamp === undefined || !TIMESTAMP.test(timestamp) || !v1Seen) return null;
  return { timestamp, candidates };
}

/** The `v1` the provider sends for this body at time `timestamp`, as bytes. */
export const webhookSignature = (secret: string, timestamp: string, rawBody: Buffer | string): Buffer =>
  createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest();

export interface SignedRequest {
  secret: string;
  /** The Provider-Signature header; undefined when there was none. */
  header: string | undefined;
  /** The body as it arrived, never a parsed and serialized copy. */
  rawBody: Buffer | string;
  nowSeconds: number;
  toleranceSeconds?: number;
}

export function checkWebhookSignature(request: SignedRequest): SignatureVerdict {
  if (request.header === undefined || request.header.trim() === "") return "missing";
  const header = readSignatureHeader(request.header);
  if (header === null) return "malformed";
  if (Math.abs(request.nowSeconds - Number(header.timestamp)) > (request.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS)) return "outside_tolerance";
  const expected = webhookSignature(request.secret, header.timestamp, request.rawBody);
  // Every candidate is compared, each in constant time: when a match comes must not show in the timing.
  const matched = header.candidates.reduce((found, candidate) => timingSafeEqual(candidate, expected) || found, false);
  return matched ? "valid" : "mismatch";
}
