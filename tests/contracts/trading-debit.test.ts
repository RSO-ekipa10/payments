import { fileURLToPath } from "node:url";
import { loadSync } from "@grpc/proto-loader";
import { describe, expect, it } from "vitest";
import { AMOUNT_MAX, AMOUNT_MIN } from "../../src/domain/amount.js";
import { tradingDebit } from "../support/contracts.js";

const proto = loadSync(fileURLToPath(new URL("../../contracts/external/trading-debit.proto", import.meta.url)), { keepCase: true });
const restBody = tradingDebit["components"].schemas.DebitRequest.properties;

describe("the debit at trading", () => {
  it("asks for the same over REST and over gRPC", () => {
    const message = proto["chance.trading.v1.DebitRequest"] as unknown as { type: { field: { name: string }[] } };
    const inSnakeCase = (name: string): string => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    expect(message.type.field.map(({ name }) => name).sort()).toEqual(Object.keys(restBody).map(inSnakeCase).sort());
  });

  it("takes every amount a withdrawal can have", () => {
    expect(restBody.amount).toMatchObject({ type: "integer", minimum: AMOUNT_MIN, maximum: AMOUNT_MAX });
  });
});
