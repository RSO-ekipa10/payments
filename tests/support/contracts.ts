import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { parse } from "yaml";

// Parsed YAML: the tests walk it by key.
type Document = Record<string, any>;

const contract = (file: string): Document => parse(readFileSync(new URL(`../../contracts/${file}`, import.meta.url), "utf8")) as Document;

export const openapi = contract("openapi.yaml");
export const asyncapi = contract("asyncapi.yaml");
/** The debit endpoint payments proposes to trading. */
export const tradingDebit = contract("trading-debit.openapi.yaml");

// OpenAPI 3.1 schemas are JSON Schema 2020-12; AsyncAPI 3.0 ones default to (a superset of) draft-07.
const openapiAjv = new Ajv2020({ strict: false, allErrors: true });
const asyncapiAjv = new Ajv({ strict: false, allErrors: true });
addFormats.default(openapiAjv);
addFormats.default(asyncapiAjv);

const messages = (errors: ErrorObject[] | null | undefined): string[] => (errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ""}`);

/** What is wrong with a body as the answer `status` of `method path` in an OpenAPI document; empty when nothing. */
export function responseErrors(path: string, method: string, status: number, body: unknown, document: Document = openapi): string[] {
  const declared = document["paths"][path]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (!declared) return [`${method} ${path} has no ${status} answer in the contract`];
  const response = declared.$ref ? document["components"].responses[String(declared.$ref).split("/").at(-1) ?? ""] : declared;
  const content = response.content?.["application/json"] ?? response.content?.["application/problem+json"];
  if (!content) return [];
  const validate = openapiAjv.compile({ components: document["components"], ...content.schema });
  return validate(body) ? [] : messages(validate.errors);
}

/** What is wrong with an event as the schema `schemaName` of contracts/asyncapi.yaml (e.g. "DepositFailedEvent"). */
export function eventErrors(schemaName: string, event: unknown): string[] {
  const validate = asyncapiAjv.compile({ components: asyncapi["components"], $ref: `#/components/schemas/${schemaName}` });
  return validate(event) ? [] : messages(validate.errors);
}
