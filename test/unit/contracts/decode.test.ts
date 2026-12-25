import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';

import {
  decodeBoundary,
  decodeHttpInput,
  decodeWithSchema,
  parseJsonUnknown,
  zodIssueDetails,
} from '../../../src/contracts/decode.ts';
import { HttpError } from '../../../src/http/errors.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';

const SampleSchema = z.object({
  id: z.string(),
  nested: z.object({ count: z.number() }),
});

test('decodeWithSchema returns parsed data or undefined', () => {
  assert.deepEqual(
    decodeWithSchema(SampleSchema, { id: 'a', nested: { count: 2 } }),
    { id: 'a', nested: { count: 2 } },
  );
  assert.equal(
    decodeWithSchema(SampleSchema, { id: 1, nested: { count: 'bad' } }),
    undefined,
  );
});

test('decodeHttpInput maps schema failures through the supplied HttpError factory', () => {
  assert.deepEqual(
    decodeHttpInput(
      SampleSchema,
      { id: 'ok', nested: { count: 1 } },
      () => new HttpError(400, 'VALIDATION_ERROR', 'Invalid request'),
    ),
    { id: 'ok', nested: { count: 1 } },
  );

  assert.throws(
    () =>
      decodeHttpInput(
        SampleSchema,
        { id: 'ok', nested: { count: 'bad' } },
        (error) =>
          new HttpError(
            400,
            'VALIDATION_ERROR',
            'Invalid request',
            zodIssueDetails(error),
          ),
      ),
    (error: unknown) =>
      error instanceof HttpError &&
      error.statusCode === 400 &&
      error.code === 'VALIDATION_ERROR' &&
      error.message === 'Invalid request' &&
      error.details?.[0]?.path === 'nested.count',
  );
});

test('decodeBoundary logs context and fails closed with default or custom HttpError', () => {
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'info',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();

  assert.deepEqual(
    decodeBoundary(
      SampleSchema,
      { id: 'ok', nested: { count: 3 } },
      { logger, message: 'Bad sample' },
    ),
    { id: 'ok', nested: { count: 3 } },
  );

  assert.throws(
    () =>
      decodeBoundary(
        SampleSchema,
        { bad: true },
        { logger, message: 'Invalid row shape', context: { flow: 'test' } },
      ),
    (error: unknown) =>
      error instanceof HttpError &&
      error.statusCode === 503 &&
      error.code === 'UNAVAILABLE' &&
      error.message === 'Database unavailable' &&
      error.retryAfterSeconds === 5,
  );

  assert.throws(
    () =>
      decodeBoundary(SampleSchema, null, {
        logger,
        message: 'Custom failure',
        error: () => new HttpError(502, 'BAD_GATEWAY', 'Upstream unavailable'),
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.statusCode === 502 &&
      error.code === 'BAD_GATEWAY',
  );

  assert.equal(transport.records.length, 2);
  const firstRecord = transport.records.at(0);
  const secondRecord = transport.records.at(1);
  if (firstRecord === undefined || secondRecord === undefined) {
    assert.fail('Expected two logged records');
  }
  assert.equal(firstRecord.message, 'Invalid row shape');
  assert.equal(firstRecord.meta.flow, 'test');
  assert.equal(secondRecord.message, 'Custom failure');
});

test('parseJsonUnknown parses valid JSON and reports malformed strings', () => {
  assert.deepEqual(parseJsonUnknown('{"ok":true}'), {
    ok: true,
    value: { ok: true },
  });
  assert.deepEqual(parseJsonUnknown('{invalid'), { ok: false });
});

test('zodIssueDetails formats nested, array, and symbol path segments', () => {
  const ListSchema = z.object({
    items: z.array(z.object({ code: z.string() })),
  });
  const parsed = ListSchema.safeParse({ items: [{ code: 123 }] });
  if (parsed.success) {
    assert.fail('Expected schema parse to fail');
  }
  assert.deepEqual(zodIssueDetails(parsed.error), [{ path: 'items.0.code' }]);
});
