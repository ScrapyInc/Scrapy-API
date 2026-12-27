import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readDatabaseErrorMeta } from '../../../src/db/pool.ts';
import type { SqlClient, SqlPool } from '../../../src/db/rows.ts';
import { PgServiceStore } from '../../../src/db/service/store.ts';
import { HttpError } from '../../../src/http/errors.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';

function createTestLogger() {
  return createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
}

function joinedRow(overrides: { [key: string]: unknown } = {}) {
  const now = new Date('2026-12-27T07:00:00.000Z');
  return {
    id: '00000000-0000-4000-8000-000000000001',
    user_id: '00000000-0000-4000-8000-000000000002',
    key_id: 'abcd1234',
    key_type: 'live',
    key_last4: 'wxyz',
    key_hash: 'hash-value',
    is_active: true,
    revoked_at: null,
    expires_at: null,
    created_at: now,
    label: 'Primary',
    description: null,
    allowed_ips: null,
    allowed_origins: null,
    restriction_mode: 'none',
    last_used_at: null,
    user_row_id: '00000000-0000-4000-8000-000000000002',
    user_email: 'dev@example.com',
    user_tier_id: 'paid_starter',
    user_password_hash: 'pw-hash',
    user_security_version: 2,
    user_google_link_revision: 1,
    user_full_name: 'Dev User',
    user_avatar_url: null,
    user_created_at: now,
    user_updated_at: now,
    tier_row_id: 'paid_starter',
    tier_name: 'Starter',
    tier_daily_search_cap: 100,
    tier_monthly_search_cap: 3000,
    tier_credit_per_search: 2,
    tier_monthly_price_cents: 1900,
    tier_created_at: now,
    credit_balance: '229973',
    ...overrides,
  };
}

test('resolveApiKeyContext runs a single SQL query without BEGIN or COMMIT', async () => {
  const statements: string[] = [];
  const client: SqlClient = {
    query(sql: string) {
      statements.push(sql);
      return Promise.resolve({ rows: [joinedRow()], rowCount: 1 });
    },
    release: () => undefined,
  };
  const pool: SqlPool = {
    connect: () => Promise.resolve(client),
    query: () => Promise.reject(new Error('pool.query must not be called')),
  };

  const store = new PgServiceStore(pool, createTestLogger());
  const resolved = await store.resolveApiKeyContext('abcd1234');

  assert.equal(statements.length, 1);
  const firstStatement = statements[0];
  assert.ok(firstStatement);
  assert.equal(firstStatement.includes('BEGIN'), false);
  assert.equal(firstStatement.includes('COMMIT'), false);
  assert.ok(resolved);
  assert.equal(resolved.apiKey.keyId, 'abcd1234');
  assert.ok(resolved.user);
  assert.equal(resolved.user.email, 'dev@example.com');
  assert.equal(resolved.user.tierId, 'paid_starter');
  assert.ok(resolved.tier);
  assert.equal(resolved.tier.id, 'paid_starter');
  assert.equal(resolved.tier.dailySearchCap, 100);
  assert.equal(resolved.creditBalance, 229973);
});

test('resolveApiKeyContext defaults null credit_balance to 0 and handles missing joins', async () => {
  const client: SqlClient = {
    query() {
      return Promise.resolve({
        rows: [
          joinedRow({
            user_row_id: null,
            tier_row_id: null,
            credit_balance: null,
          }),
        ],
        rowCount: 1,
      });
    },
    release: () => undefined,
  };
  const pool: SqlPool = {
    connect: () => Promise.resolve(client),
    query: () => Promise.reject(new Error('pool.query must not be called')),
  };

  const store = new PgServiceStore(pool, createTestLogger());
  const resolved = await store.resolveApiKeyContext('abcd1234');

  assert.ok(resolved);
  assert.equal(resolved.user, null);
  assert.equal(resolved.tier, null);
  assert.equal(resolved.creditBalance, 0);
});

test('resolveApiKeyContext returns null when key_id does not exist', async () => {
  const client: SqlClient = {
    query: () => Promise.resolve({ rows: [], rowCount: 0 }),
    release: () => undefined,
  };
  const pool: SqlPool = {
    connect: () => Promise.resolve(client),
    query: () => Promise.reject(new Error('pool.query must not be called')),
  };

  const store = new PgServiceStore(pool, createTestLogger());
  const resolved = await store.resolveApiKeyContext('missing');

  assert.equal(resolved, null);
});

test('resolveApiKeyContext wraps connect timeout in 503 with database error meta', async () => {
  const pool: SqlPool = {
    connect: () =>
      Promise.reject(new Error('timeout exceeded when trying to connect')),
    query: () => Promise.reject(new Error('pool.query must not be called')),
  };

  const store = new PgServiceStore(pool, createTestLogger());
  let caught: unknown;
  try {
    await store.resolveApiKeyContext('abcd1234');
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof HttpError);
  assert.equal(caught.statusCode, 503);
  assert.equal(readDatabaseErrorMeta(caught)?.errorKind, 'connect_timeout');
});
