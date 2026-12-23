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

/** An answer of an operation, or the one of the components it points at. */
const answerOf = (declared: Document, document: Document): Document =>
  declared["$ref"] ? document["components"].responses[String(declared["$ref"]).split("/").at(-1) ?? ""] : declared;

/** What is wrong with a value as a schema of an OpenAPI document. */
export function schemaErrors(schema: Document, value: unknown, document: Document = openapi): string[] {
  const validate = openapiAjv.compile({ components: document["components"], ...schema });
  return validate(value) ? [] : messages(validate.errors);
}

/** What is wrong with a body as the answer `status` of `method path` in an OpenAPI document; empty when nothing. */
export function responseErrors(path: string, method: string, status: number, body: unknown, document: Document = openapi): string[] {
  const declared = document["paths"][path]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (!declared) return [`${method} ${path} has no ${status} answer in the contract`];
  const response = answerOf(declared, document);
  const content = response["content"]?.["application/json"] ?? response["content"]?.["application/problem+json"];
  return content ? schemaErrors(content.schema, body, document) : [];
}

export interface DescribedBody {
  /** The operation with "request" or the status of the answer, e.g. "createDeposit 201". */
  where: string;
  /** Null for a request. */
  status: number | null;
  schema: Document;
  /** The single `example`, or the values of the named `examples`. */
  examples: unknown[];
}

/** Every JSON body contracts/openapi.yaml describes; a shared answer counts at each operation that gives it. */
export function describedBodies(): DescribedBody[] {
  const bodies = (where: string, status: number | null, holder: Document | undefined): DescribedBody[] =>
    Object.entries((holder?.["content"] ?? {}) as Record<string, Document>)
      .filter(([type]) => type.endsWith("json"))
      .map(([, { schema, example, examples }]) => {
        const named = Object.values((examples ?? {}) as Record<string, { value: unknown }>).map(({ value }) => value);
        return { where, status, schema, examples: example === undefined ? named : [example, ...named] };
      });
  const operations = Object.values(openapi["paths"] as Record<string, Record<string, Document>>).flatMap((item) => Object.values(item));
  return operations.flatMap(({ operationId, requestBody, responses }) => [
    ...bodies(`${operationId} request`, null, requestBody),
    ...Object.entries(responses as Record<string, Document>).flatMap(([status, declared]) => bodies(`${operationId} ${status}`, Number(status), answerOf(declared, openapi))),
  ]);
}

/** What is wrong with an event as the schema `schemaName` of contracts/asyncapi.yaml (e.g. "DepositFailedEvent"). */
export function eventErrors(schemaName: string, event: unknown): string[] {
  const validate = asyncapiAjv.compile({ components: asyncapi["components"], $ref: `#/components/schemas/${schemaName}` });
  return validate(event) ? [] : messages(validate.errors);
}
