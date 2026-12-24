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
  const pool: SearchTracePool = {
    async query(sql, values = []) {
      calls.push({ sql, values });
    },
  };
  const { logger, transport } = makeLogger();
  const sink = createPgSearchTraceSink(pool, logger);
  const trace = makeTrace('00000000-0000-4000-8000-000000000001');

  const returnValue: unknown = sink.record(trace);
  assert.equal(returnValue, undefined);
  await sink.drain();

  assert.equal(calls.length, 1);
  assert.match(calls[0]!.sql, /INSERT INTO public\.search_traces/);
  assert.match(calls[0]!.sql, /ON CONFLICT \(request_id\) DO NOTHING/);
  assert.equal(calls[0]!.values.length, 17);
  assert.deepEqual(calls[0]!.values, [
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
  const pool: SearchTracePool = {
    query() {
      attempt += 1;
      if (attempt === 1) {
        const failure = new Error(
          'postgresql://user:super-secret@db.example/evals failed',
        );
        (failure as { code?: string }).code = 'ECONNREFUSED';
        return Promise.reject(failure);
      }
      throw new Error(
        'postgresql://user:another-secret@db.example/evals exploded',
      );
    },
  };
  const { logger, transport } = makeLogger();
  const sink = createPgSearchTraceSink(pool, logger);

  sink.record(makeTrace('00000000-0000-4000-8000-000000000002'));
  sink.record(makeTrace('00000000-0000-4000-8000-000000000003'));
  await sink.drain();

  assert.equal(transport.records.length, 2);
  assert.equal(transport.records[0]?.level, 'warn');
  assert.equal(transport.records[0]?.message, 'search trace write failed');
  assert.equal(
    transport.records[0]?.meta.requestId,
    '00000000-0000-4000-8000-000000000002',
  );
  assert.equal(transport.records[0]?.meta.code, 'ECONNREFUSED');
  assert.equal(transport.records[1]?.meta.code, 'UNKNOWN');

  const serialized = JSON.stringify(transport.records);
  assert.equal(serialized.includes('super-secret'), false);
  assert.equal(serialized.includes('another-secret'), false);
  assert.equal(serialized.includes('db.example'), false);
});

test('backpressure cap drops excess traces with throttled warnings and recovers once drained', async () => {
  let currentTime = 1_000;
  const resolvers: Array<() => void> = [];
  let executed = 0;
  const pool: SearchTracePool = {
    query() {
      executed += 1;
      return new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    },
  };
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
  assert.equal(transport.records[0]?.meta.reason, 'backpressure');
  assert.equal(transport.records[0]?.meta.requestId, 'req-3');
  assert.equal(transport.records[0]?.meta.droppedCount, 1);
  assert.equal(transport.records[1]?.meta.requestId, 'req-5');
  assert.equal(transport.records[1]?.meta.droppedCount, 2);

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
  const pool: SearchTracePool = {
    query() {
      return new Promise(() => undefined);
    },
  };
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
  let listener: ((error: unknown) => void) | undefined;
  const pool: SearchTracePool = {
    query() {
      return Promise.resolve();
    },
    on(event, fn) {
      if (event === 'error') {
        listener = fn;
      }
    },
  };
  const { logger, transport } = makeLogger();
  createPgSearchTraceSink(pool, logger);

  assert.ok(listener);
  const error = new Error(
    'connection terminated postgresql://u:secret@db.example/evals',
  );
  (error as { code?: string }).code = '57P01';
  listener(error);

  assert.equal(transport.records.length, 1);
  assert.equal(transport.records[0]?.level, 'warn');
  assert.equal(transport.records[0]?.message, 'search trace pool error');
  assert.equal(transport.records[0]?.meta.code, '57P01');
  assert.equal(JSON.stringify(transport.records).includes('secret'), false);
});
