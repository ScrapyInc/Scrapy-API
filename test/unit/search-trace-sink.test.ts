import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import {
  createPgSearchTraceSink,
  type SearchTracePool,
} from '../../src/search/trace-sink.ts';
import {
  emptyStageOutputs,
  type SearchTraceRecord,
} from '../../src/search/trace-types.ts';
import { must } from '../helpers/assert.ts';

function mockTracePool({
  query,
  on,
}: {
  query: (sql: string, values?: readonly unknown[]) => Promise<void>;
  on?: SearchTracePool['on'];
}): SearchTracePool {
  return {
    connect: () =>
      Promise.resolve({
        async query(sql, values) {
          await query(sql, values);
          return { rows: [], rowCount: 1 };
        },
        release: () => undefined,
      }),
    ...(on ? { on } : {}),
  };
}

function makeTrace(requestId: string): SearchTraceRecord {
  return {
    requestId,
    createdAt: '2026-12-20T12:00:00.000Z',
    source: 'search',
    country: 'IL',
    queryType: 'name',
    q: 'oat milk',
    alternativeQuery: 'barista milk',
    searchMode: 'hybrid',
    status: 'ok',
    errorStage: null,
    errorCode: null,
    configSnapshot: {
      appVersion: 'dev',
      chainShortlistCap: 6,
      rerankLenCap: 60,
      rerankResultLimit: 10,
      rrfK: 60,
      embeddingModel: 'nvidia/nemotron-3.5-embed-8b',
      vectorDimensions: 768,
      vectorTopK: 100,
      similarityThreshold: 0.45,
      zillizCollection: 'products_v1',
      rerankModel: 'rerank-v5.0-fast',
    },
    timingsMs: {
      totalMs: 412,
      semanticMs: 145,
      localDbMs: 38,
      liveMs: 0,
      fusionMs: 2,
      rerankMs: 225,
    },
    stageOutputs: emptyStageOutputs(),
    candidatesScored: 12,
    shortlistCount: 6,
    resultCount: 2,
  };
}

function makeLogger() {
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'debug',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  return { logger, transport };
}

test('record returns synchronously and inserts all 17 columns with parameterized JSONB', async () => {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const pool = mockTracePool({
    query: (sql, values = []) => {
      calls.push({ sql, values });
      return Promise.resolve();
    },
  });
  const { logger, transport } = makeLogger();
  const sink = createPgSearchTraceSink(pool, logger);
  const trace = makeTrace('00000000-0000-4000-8000-000000000001');

  const invoke = (fn: () => unknown): unknown => fn();
  const returnValue = invoke(sink.record.bind(sink, trace));
  assert.equal(returnValue, undefined);
  await sink.drain();

  assert.equal(calls.length, 1);
  const call = must(calls[0], 'expected insert call');
  assert.match(call.sql, /INSERT INTO public\.search_traces/);
  assert.match(call.sql, /ON CONFLICT \(request_id\) DO NOTHING/);
  assert.equal(call.values.length, 17);
  assert.deepEqual(call.values, [
    trace.requestId,
    trace.createdAt,
    trace.source,
    trace.country,
    trace.queryType,
    trace.q,
    trace.alternativeQuery,
    trace.searchMode,
    trace.status,
    trace.errorStage,
    trace.errorCode,
    JSON.stringify(trace.configSnapshot),
    JSON.stringify(trace.timingsMs),
    JSON.stringify(trace.stageOutputs),
    trace.candidatesScored,
    trace.shortlistCount,
    trace.resultCount,
  ]);
  assert.equal(transport.records.length, 0);
});

test('rejected and synchronously throwing queries are isolated and log sanitized error codes', async () => {
  let attempt = 0;
  const pool = mockTracePool({
    query() {
      attempt += 1;
      if (attempt === 1) {
        const failure = Object.assign(
          new Error('postgresql://user:super-secret@db.example/evals failed'),
          { code: 'ECONNREFUSED' },
        );
        return Promise.reject(failure);
      }
      throw new Error(
        'postgresql://user:another-secret@db.example/evals exploded',
      );
    },
  });
  const { logger, transport } = makeLogger();
  const sink = createPgSearchTraceSink(pool, logger);

  sink.record(makeTrace('00000000-0000-4000-8000-000000000002'));
  sink.record(makeTrace('00000000-0000-4000-8000-000000000003'));
  await sink.drain();

  assert.equal(transport.records.length, 2);
  const first = must(
    transport.records.find(
      ({ meta }) => meta.requestId === '00000000-0000-4000-8000-000000000002',
    ),
  );
  const second = must(
    transport.records.find(
      ({ meta }) => meta.requestId === '00000000-0000-4000-8000-000000000003',
    ),
  );
  assert.equal(first.level, 'warn');
  assert.equal(first.message, 'search trace write failed');
  assert.equal(first.meta.requestId, '00000000-0000-4000-8000-000000000002');
  assert.equal(first.meta.code, 'ECONNREFUSED');
  assert.equal(second.meta.code, 'UNKNOWN');

  const serialized = JSON.stringify(transport.records);
  assert.equal(serialized.includes('super-secret'), false);
  assert.equal(serialized.includes('another-secret'), false);
  assert.equal(serialized.includes('db.example'), false);
});

test('backpressure cap drops excess traces with throttled warnings and recovers once drained', async () => {
  let currentTime = 1_000;
  const resolvers: Array<() => void> = [];
  let executed = 0;
  const pool = mockTracePool({
    query() {
      executed += 1;
      return new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    },
  });
  const { logger, transport } = makeLogger();
  const sink = createPgSearchTraceSink(pool, logger, {
    maxPending: 2,
    backpressureLogIntervalMs: 5_000,
    now: () => currentTime,
  });

  sink.record(makeTrace('req-1'));
  sink.record(makeTrace('req-2'));
  sink.record(makeTrace('req-3'));
  currentTime = 2_000;
  sink.record(makeTrace('req-4'));
  currentTime = 7_000;
  sink.record(makeTrace('req-5'));

  assert.equal(transport.records.length, 2);
  const first = must(transport.records[0], 'record 0');
  const second = must(transport.records[1], 'record 1');
  assert.equal(first.meta.reason, 'backpressure');
  assert.equal(first.meta.requestId, 'req-3');
  assert.equal(first.meta.droppedCount, 1);
  assert.equal(second.meta.requestId, 'req-5');
  assert.equal(second.meta.droppedCount, 2);

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(executed, 2);

  for (const resolve of resolvers) {
    resolve();
  }
  await sink.drain();

  sink.record(makeTrace('req-6'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(executed, 3);
  for (const resolve of resolvers) {
    resolve();
  }
  await sink.drain();
});

test('drain returns immediately when idle and stops waiting after timeoutMs for hanging writes', async () => {
  const { logger } = makeLogger();
  const pool = mockTracePool({
    query() {
      return new Promise(() => undefined);
    },
  });
  const sink = createPgSearchTraceSink(pool, logger);

  const idleStart = performance.now();
  await sink.drain(500);
  assert.ok(performance.now() - idleStart < 100);

  sink.record(makeTrace('hang-1'));
  const hangStart = performance.now();
  await sink.drain(40);
  const elapsed = performance.now() - hangStart;
  assert.ok(
    elapsed >= 30 && elapsed < 400,
    `unexpected drain duration: ${elapsed}`,
  );
});

test('pool error events are handled with a sanitized warn log', () => {
  const captured: { listener: ((error: unknown) => void) | undefined } = {
    listener: undefined,
  };
  const pool = mockTracePool({
    query() {
      return Promise.resolve();
    },
    on(_event, fn) {
      captured.listener = fn;
    },
  });
  const { logger, transport } = makeLogger();
  createPgSearchTraceSink(pool, logger);

  const listener = captured.listener;
  assert.ok(listener);
  const error = Object.assign(
    new Error('connection terminated postgresql://u:secret@db.example/evals'),
    { code: '57P01' },
  );
  listener(error);

  assert.equal(transport.records.length, 1);
  const record = must(transport.records[0], 'expected warn log');
  assert.equal(record.level, 'warn');
  assert.equal(record.message, 'search trace pool error');
  assert.equal(record.meta.code, '57P01');
  assert.equal(JSON.stringify(transport.records).includes('secret'), false);
});
