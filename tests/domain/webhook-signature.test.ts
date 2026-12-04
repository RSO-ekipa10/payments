import { describe, expect, it } from "vitest";
import { SIGNATURE_TOLERANCE_SECONDS, checkWebhookSignature, readSignatureHeader, webhookSignature } from "../../src/domain/webhook-signature.js";

// The provider's worked example (its contract, "Worked test vector"); the secret is made up there.
const SECRET = "webhook-signing-example-secret";
const T = 1767225600;
const BODY =
  '{"id":"evt_ZXhhbXBsZS1ldmVudC0wMDAx","type":"checkout.session.completed","created":"2026-01-01T00:00:00.000Z","data":{"object":"checkout_session","id":"cs_ZXhhbXBsZS1zZXNzaW9uLTAx"}}';
const V1 = "5571621af9b88abb4290b6bce6594f86ca46f6ce5140f5d346e4107b68a1a2c7";
const HEADER = `t=${T},v1=${V1}`;

const check = (changes: { secret?: string; header?: string | undefined; rawBody?: Buffer | string; nowSeconds?: number } = {}) =>
  checkWebhookSignature({ secret: SECRET, header: HEADER, rawBody: BODY, nowSeconds: T, ...changes });

describe("the provider's test vector", () => {
  it("is 182 bytes and signs to the stated v1", () => {
    expect(Buffer.byteLength(BODY)).toBe(182);
    expect(webhookSignature(SECRET, String(T), BODY).toString("hex")).toBe(V1);
  });

  it("is valid with the body as text and as the bytes that arrived", () => {
    expect(check()).toBe("valid");
    expect(check({ rawBody: Buffer.from(BODY) })).toBe("valid");
  });

  it("is valid up to the tolerance on either side of now, and not a second beyond", () => {
    expect(check({ nowSeconds: T + SIGNATURE_TOLERANCE_SECONDS })).toBe("valid");
    expect(check({ nowSeconds: T - SIGNATURE_TOLERANCE_SECONDS })).toBe("valid");
    expect(check({ nowSeconds: T + SIGNATURE_TOLERANCE_SECONDS + 1 })).toBe("outside_tolerance");
    expect(check({ nowSeconds: T - SIGNATURE_TOLERANCE_SECONDS - 1 })).toBe("outside_tolerance");
  });
});

describe("a signature that does not hold", () => {
  it("under another secret", () => {
    expect(check({ secret: "another-secret" })).toBe("mismatch");
  });

  it("over a body changed by one byte, or parsed and written again", () => {
    expect(check({ rawBody: BODY.replace("completed", "completeD") })).toBe("mismatch");
    expect(check({ rawBody: JSON.stringify(JSON.parse(BODY), null, 1) })).toBe("mismatch");
  });

  it("with its t moved to now: t is part of what is signed", () => {
    expect(check({ header: `t=${T + 60},v1=${V1}`, nowSeconds: T + 60 })).toBe("mismatch");
  });

  it.each([undefined, "", "   "])("without a header (%j)", (header) => {
    expect(check({ header })).toBe("missing");
  });

  it.each([
    ["no v1", `t=${T}`],
    ["no t", `v1=${V1}`],
    ["two t", `t=${T},t=${T},v1=${V1}`],
    ["a t that is no number", `t=soon,v1=${V1}`],
    ["a field without =", `t=${T},${V1}`],
  ])("in a header with %s", (_case, header) => {
    expect(check({ header })).toBe("malformed");
  });

  it("whose v1 is upper case, short or no hex", () => {
    for (const v1 of [V1.toUpperCase(), V1.slice(2), "z".repeat(64)]) expect(check({ header: `t=${T},v1=${v1}` })).toBe("mismatch");
  });
});

describe("several v1 values", () => {
  const other = "0".repeat(64);

  it("hold when any one of them matches, wherever it stands", () => {
    expect(check({ header: `t=${T},v1=${other},v1=${V1}` })).toBe("valid");
    expect(check({ header: `t=${T},v1=${V1},v1=${other}` })).toBe("valid");
  });

  it("hold next to a malformed one, and fail when none matches", () => {
    expect(check({ header: `t=${T},v1=nonsense,v1=${V1}` })).toBe("valid");
    expect(check({ header: `t=${T},v1=${other},v1=${"1".repeat(64)}` })).toBe("mismatch");
  });

  it("may come with spaces after the commas and with keys of another scheme", () => {
    expect(check({ header: `t=${T}, v0=abc, v1=${V1}` })).toBe("valid");
  });
});

describe("readSignatureHeader", () => {
  it("gives t and the usable signatures as bytes", () => {
    expect(readSignatureHeader(`t=${T},v1=${V1},v1=short`)).toEqual({ timestamp: String(T), candidates: [Buffer.from(V1, "hex")] });
  });
});
