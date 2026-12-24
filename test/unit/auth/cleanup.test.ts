import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';

import {
  cleanupExpiredAuthRows,
  SESSION_CLEANUP_BATCH,
  SESSION_CLEANUP_INTERVAL_MS,
  startSessionCleanup,
} from '../../../src/auth/cleanup.ts';
import type { Logger } from '../../../src/logger/types.ts';

interface Query {
  sql: string;
  params: unknown[] | undefined;
}

function fakePool(failOn: string | null = null): {
  pool: pg.Pool;
  queries: Query[];
} {
  const queries: Query[] = [];
  const client = {
    async query(sql: string, params?: unknown[]) {
      queries.push({ sql, params });
      if (failOn !== null && sql.includes(failOn)) {
        throw new Error('cleanup query failed');
      }
      return { rows: [], rowCount: 0 };
    },
    release() {
      return undefined;
    },
  };
  const pool = {
    async connect() {
      return client;
    },
  } as unknown as pg.Pool;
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

  const events: string[] = [];
  const logger = {
    error(error: Error, meta?: { event?: string }) {
      events.push(meta?.event ?? error.message);
    },
  } as unknown as Logger;

  const original = globalThis.setInterval;
  let delay = 0;
  let unref = false;
  let tick: (() => void) | undefined;
  globalThis.setInterval = ((callback: () => void, ms?: number) => {
    delay = ms ?? 0;
    tick = callback;
    const timer = original(() => undefined, 2 ** 30);
    const originalUnref = timer.unref.bind(timer);
    timer.unref = () => {
      unref = true;
      return originalUnref();
    };
    return timer;
  }) as typeof setInterval;
  try {
    const stop = startSessionCleanup(pool, logger);
    assert.equal(delay, SESSION_CLEANUP_INTERVAL_MS);
    assert.equal(unref, true);
    tick?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(events.includes('session_cleanup_failed'), true);
    stop();
  } finally {
    globalThis.setInterval = original;
  }
});
