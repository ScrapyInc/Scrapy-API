import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';

import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createConsoleTransport } from '../../src/logger/transports/console.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { must, parseJson } from '../helpers/assert.ts';

function factory(level: 'debug' | 'info' = 'debug') {
  const memory = createMemoryTransport();
  const loggers = createLoggerFactory({
    level,
    environment: 'test',
    version: 'v-test',
    transports: [memory],
  });
  return { memory, logger: loggers.create(), loggers };
}

test('accepts message-first, meta-first, and error-first calls', () => {
  const { memory, logger } = factory();
  logger.info('hello', { requestId: '1' });
  logger.info({ requestId: '2' }, 'again');
  logger.error(new Error('boom'), { requestId: '3' });

  const record0 = must(memory.records[0], 'expected record 0');
  const record1 = must(memory.records[1], 'expected record 1');
  const record2 = must(memory.records[2], 'expected record 2');
  assert.equal(record0.message, 'hello');
  assert.equal(record0.meta.requestId, '1');
  assert.equal(record1.message, 'again');
  assert.equal(record1.meta.requestId, '2');
  assert.equal(record2.message, 'boom');
  assert.deepEqual(record2.meta.err, {
    name: 'Error',
    message: 'boom',
  });
  assert.equal(JSON.stringify(record2.meta).includes('stack'), false);
});

test('serializes error code and cause recursively while scrubbing credentials', () => {
  const { memory, logger } = factory();
  const rootCause = Object.assign(
    new Error('connect failed postgresql://user:secret@db.example/postgres'),
    { code: 'ECONNREFUSED' },
  );
  const outer = new Error('Search source unavailable', { cause: rootCause });
  logger.error(outer, { requestId: '4', stage: 'semantic' });

  const record = must(memory.records[0], 'expected record');
  assert.deepEqual(record.meta.err, {
    name: 'Error',
    message: 'Search source unavailable',
    cause: {
      name: 'Error',
      message: 'connect failed postgresql://[redacted]@db.example/postgres',
      code: 'ECONNREFUSED',
    },
  });
  assert.equal(JSON.stringify(record.meta).includes('stack'), false);
});

test('stamps service identity and merges child context', () => {
  const { memory, logger } = factory();
  logger.child({ requestId: 'req-1', service: 'worker' }).info('child');
  const meta = must(memory.records[0], 'expected record').meta;
  assert.equal(meta.service, 'api');
  assert.equal(meta.environment, 'test');
  assert.equal(meta.version, 'v-test');
  assert.equal(meta.requestId, 'req-1');
});

test('drops query text and redacts credentials before the transport', () => {
  const { memory, logger } = factory();
  logger.info('search', {
    q: 'milk',
    query: 'milk',
    nested: {
      authorization: 'Bearer secret',
      cookie: 'sid',
      password: 'pw',
      token: 't',
    },
    note: 'postgresql://user:secret@db.example/postgres',
  });
  const meta = must(memory.records[0], 'expected record').meta;
  assert.equal('q' in meta, false);
  assert.equal('query' in meta, false);
  assert.deepEqual(meta.nested, {
    authorization: '[redacted]',
    cookie: '[redacted]',
    password: '[redacted]',
    token: '[redacted]',
  });
  assert.equal(meta.note, 'postgresql://[redacted]@db.example/postgres');
});

test('filters records below the configured level', () => {
  const { memory, logger } = factory('info');
  logger.debug('hidden');
  logger.info('visible');
  assert.deepEqual(
    memory.records.map((record) => record.message),
    ['visible'],
  );
});

test('fatal uses console.error and console flush is a no-op', async () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (line?: unknown) => {
    lines.push(String(line));
  };
  try {
    const transport = createConsoleTransport();
    const loggers = createLoggerFactory({
      level: 'debug',
      environment: 'test',
      version: 'v-test',
      transports: [transport],
    });
    loggers.create().fatal('down', { token: 'secret' });
    await transport.flush?.();
    await loggers.shutdown();
    await loggers.shutdown();
    assert.equal(lines.length, 1);
    const parsed = parseJson(
      must(lines[0], 'expected fatal log line'),
      z.object({ level: z.string(), token: z.string() }),
    );
    assert.equal(parsed.level, 'fatal');
    assert.equal(parsed.token, '[redacted]');
  } finally {
    console.error = original;
  }
});
