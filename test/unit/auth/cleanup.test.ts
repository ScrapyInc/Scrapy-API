import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  cleanupExpiredAuthRows,
  SESSION_CLEANUP_BATCH,
  SESSION_CLEANUP_INTERVAL_MS,
  startSessionCleanup,
} from '../../../src/auth/cleanup.ts';
import type { SqlPool } from '../../../src/db/rows.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';

interface Query {
  sql: string;
  params: readonly unknown[] | undefined;
}

function fakePool(failOn: string | null = null): {
  pool: SqlPool;
  queries: Query[];
} {
  const queries: Query[] = [];
  const client = {
    query(sql: string, params?: readonly unknown[]) {
      queries.push({ sql, params });
      if (failOn !== null && sql.includes(failOn)) {
        return Promise.reject(new Error('cleanup query failed'));
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    release() {
      return undefined;
    },
  };
  const pool: SqlPool = {
    query: (sql, params) => client.query(sql, params),
    connect: () => Promise.resolve(client),
  };
  return { pool, queries };
}

test('cleanup deletes expired sessions, contexts, and attempts in one locked batch', async () => {
  const now = new Date('2026-12-09T10:00:00.000Z');
  const { pool, queries } = fakePool();
  await cleanupExpiredAuthRows(pool, now);

  const sql = queries.map((query) => query.sql).join('\n');
  assert.match(sql, /BEGIN/);
  assert.match(sql, /DELETE FROM user_sessions/);
  assert.match(
    sql,
    /LEAST\(idle_expires_at, absolute_expires_at, revoked_at\)/,
  );
  assert.match(sql, /interval '30 days'/);
  assert.match(sql, /DELETE FROM pre_auth_contexts/);
  assert.match(sql, /DELETE FROM google_attempts/);
  assert.match(sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(sql, new RegExp(`LIMIT ${SESSION_CLEANUP_BATCH}`));
  assert.match(sql, /COMMIT/);
  assert.equal(queries.filter((query) => query.sql === 'ROLLBACK').length, 0);
  assert.equal(queries[1]?.params?.[0], now);
});

test('a cleanup failure rolls back and the timer logs session_cleanup_failed', async () => {
  const { pool, queries } = fakePool('google_attempts');
  await assert.rejects(
    () => cleanupExpiredAuthRows(pool),
    /cleanup query failed/,
  );
  assert.equal(
    queries.some((query) => query.sql === 'ROLLBACK'),
    true,
  );
  assert.equal(
    queries.some((query) => query.sql === 'COMMIT'),
    false,
  );

  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();

  const original = globalThis.setInterval;
  const state: {
    delay: number;
    unref: boolean;
    tick: (() => void) | undefined;
  } = {
    delay: 0,
    unref: false,
    tick: undefined,
  };
  Object.defineProperty(globalThis, 'setInterval', {
    configurable: true,
    writable: true,
    value: (callback: () => void, ms?: number) => {
      state.delay = ms ?? 0;
      state.tick = callback;
      const timer = original(() => undefined, 2 ** 30);
      const originalUnref = timer.unref.bind(timer);
      timer.unref = () => {
        state.unref = true;
        return originalUnref();
      };
      return timer;
    },
  });
  try {
    const stop = startSessionCleanup(pool, logger);
    assert.equal(state.delay, SESSION_CLEANUP_INTERVAL_MS);
    assert.equal(state.unref, true);
    state.tick?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const failed = transport.records.some(
      (record) => record.meta.event === 'session_cleanup_failed',
    );
    assert.equal(failed, true);
    stop();
  } finally {
    Object.defineProperty(globalThis, 'setInterval', {
      configurable: true,
      writable: true,
      value: original,
    });
  }
});
