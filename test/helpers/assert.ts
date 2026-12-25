import assert from 'node:assert/strict';

import { z } from 'zod';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export const JsonPrimitiveSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    JsonPrimitiveSchema,
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const JsonObjectSchema: z.ZodType<JsonObject> = z.record(
  z.string(),
  JsonValueSchema,
);

const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
    details: z.array(z.unknown()).optional(),
  }),
});

export function must<T>(
  value: T | null | undefined,
  label = 'Expected value to be defined',
): T {
  if (value === null || value === undefined) {
    assert.fail(label);
  }
  return value;
}

export function parseJson<T>(raw: string, schema: z.ZodType<T>): T {
  const parsedValue: unknown = JSON.parse(raw);
  const result = schema.safeParse(parsedValue);
  if (!result.success) {
    assert.fail(`JSON did not match expected schema: ${result.error.message}`);
  }
  return result.data;
}

export function parseJsonObject(raw: string): JsonObject {
  return parseJson(raw, JsonObjectSchema);
}

export function parseErrorBody(raw: string) {
  return parseJson(raw, ErrorEnvelopeSchema);
}

export function readJson<T>(
  response: { body: string },
  schema: z.ZodType<T>,
): T {
  return parseJson(response.body, schema);
}

export function readJsonObject(response: { body: string }): JsonObject {
  return parseJsonObject(response.body);
}

export function readError(response: { body: string }) {
  return parseErrorBody(response.body);
}

export function fetchInputUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}
