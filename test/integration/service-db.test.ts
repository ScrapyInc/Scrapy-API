import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

import { cleanupExpiredAuthRows } from '../../src/auth/cleanup.ts';
import { createServicePool } from '../../src/db/pool.ts';
import {
  createRedisClient,
  validateRedisConnection,
} from '../../src/db/redis.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { must } from '../helpers/assert.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let catalogUrl: string;
let serviceUrl: string;
let redisClient: ReturnType<typeof createRedisClient>;
let servicePool: pg.Pool;

const logger = createLoggerFactory({
  level: 'error',
  environment: 'test',
  version: 'test',
  transports: [createMemoryTransport()],
}).create();

before(async () => {
  catalogUrl = await localTestDatabase();
  serviceUrl = catalogUrl.replace(
    '/supermarket_api_test',
    '/supermarket_api_test_service',
  );

  // Create service database
  const adminPool = new pg.Pool({
    connectionString: catalogUrl.replace('/supermarket_api_test', '/postgres'),
    max: 1,
  });
  try {
    await adminPool.query('CREATE DATABASE supermarket_api_test_service');
  } catch {
    // Database might already exist
  } finally {
    await adminPool.end();
  }

  // Apply schema to service database
  const schemaPool = new pg.Pool({ connectionString: serviceUrl, max: 1 });
  const schemaPath = path.join(
    __dirname,
    '..',
    '..',
    'src',
    'db',
    'service',
    'schema.sql',
  );
  const { readFileSync } = await import('node:fs');
  const schema = readFileSync(schemaPath, 'utf-8');
  try {
    await schemaPool.query(schema);
  } finally {
    await schemaPool.end();
  }

  servicePool = createServicePool(serviceUrl, 15000);
  redisClient = createRedisClient('redis://localhost:6379');
});

after(async () => {
  await servicePool.end();
  await redisClient.quit();
  await stopLocalTestDatabase();
});

test('PgServiceStore creates and finds a user', async () => {
  const store = new PgServiceStore(servicePool, logger);
  const user = await store.createUser('test@example.com', 'hashed-password');
  assert.equal(user.email, 'test@example.com');
  assert.equal(user.passwordHash, 'hashed-password');
  assert.ok(user.id);
  assert.ok(user.createdAt);
  assert.ok(user.updatedAt);

  const found = must(
    await store.withSnapshot(async (reader) =>
      reader.findUserByEmail('test@example.com'),
    ),
    'expected user',
  );
  assert.equal(found.email, 'test@example.com');
});

test('PgServiceStore creates and finds an API key', async () => {
  const store = new PgServiceStore(servicePool, logger);
  const user = await store.createUser('api@example.com', 'hashed-password');
  const apiKey = await store.createApiKey(
    user.id,
    'key123',
    'live',
    'abcd',
    'hash123',
    null,
  );
  assert.equal(apiKey.keyId, 'key123');
  assert.equal(apiKey.keyType, 'live');
  assert.equal(apiKey.keyLast4, 'abcd');
  assert.equal(apiKey.keyHash, 'hash123');
  assert.equal(apiKey.isActive, true);
  assert.ok(apiKey.createdAt);

  const found = must(
    await store.withSnapshot(async (reader) =>
      reader.findApiKeyByKeyId('key123'),
    ),
    'expected api key',
  );
  assert.equal(found.keyId, 'key123');

  const userKeys = await store.withSnapshot(async (reader) =>
    reader.findApiKeysByUserId(user.id),
  );
  assert.equal(userKeys.length, 1);
  assert.equal(must(userKeys[0], 'expected first user key').keyId, 'key123');
});

test('PgServiceStore revokes and rotates only the owning user, and rolls a failed rotation back', async () => {
  const store = new PgServiceStore(servicePool, logger);
  const suffix = randomUUID().slice(0, 8);
  const owner = await store.createUser(
    `keys-${suffix}-owner@example.com`,
    'hashed-password',
  );
  const other = await store.createUser(
    `keys-${suffix}-other@example.com`,
    'hashed-password',
  );
  const now = new Date('2026-12-09T10:00:00.000Z');
  const storedExpiry = '2027-01-01T00:00:00.000321Z';
  const expiresAt = new Date(storedExpiry);
  const original = await store.createApiKey(
    owner.id,
    `own${suffix}`,
    'live',
    'abcd',
    'hash-old',
    expiresAt,
  );
  await servicePool.query('UPDATE api_keys SET expires_at = $2 WHERE id = $1', [
    original.id,
    storedExpiry,
  ]);

  assert.equal(
    await store.revokeOwnedApiKey(other.id, original.id),
    'not_found',
  );
  assert.equal(
    await store.revokeOwnedApiKey(owner.id, 'not-a-uuid'),
    'not_found',
  );
  const stillActive = await store.withSnapshot(async (reader) =>
    reader.findApiKeyByKeyId(original.keyId),
  );
  assert.equal(stillActive?.isActive, true);

  await assert.rejects(
    () =>
      store.rotateOwnedApiKey(owner.id, original.id, { now }, () => {
        throw new Error('issue failed');
      }),
    (error: unknown) => error instanceof HttpError && error.statusCode === 503,
  );
  const afterFailure = must(
    await store.withSnapshot(async (reader) =>
      reader.findApiKeyByKeyId(original.keyId),
    ),
    'expected original api key',
  );
  assert.equal(afterFailure.isActive, true);
  assert.equal(afterFailure.revokedAt, null);

  const rotated = await store.rotateOwnedApiKey(
    owner.id,
    original.id,
    { now },
    () => ({
      keyId: `rot${suffix}`,
      keyLast4: 'wxyz',
      keyHash: 'hash-new',
    }),
  );
  assert.equal(rotated.outcome, 'rotated');
  assert.equal(rotated.key.keyType, 'live');
  assert.equal(rotated.key.expiresAt?.toISOString(), expiresAt.toISOString());
  assert.equal(rotated.key.userId, owner.id);
  assert.equal(rotated.key.isActive, true);
  const retired = must(
    await store.withSnapshot(async (reader) =>
      reader.findApiKeyByKeyId(original.keyId),
    ),
    'expected retired api key',
  );
  assert.equal(retired.isActive, false);
  assert.ok(retired.revokedAt);
  const matchingExpiries = await servicePool.query(
    'SELECT id FROM api_keys WHERE user_id = $1 AND expires_at = $2',
    [owner.id, storedExpiry],
  );
  assert.equal(matchingExpiries.rowCount, 2);
});

test('cleanup deletes expired auth rows and keeps live ones', async () => {
  const store = new PgServiceStore(servicePool, logger);
  const suffix = randomUUID().replaceAll('-', '');
  const user = await store.createUser(
    `cleanup-${suffix.slice(0, 8)}@example.com`,
    null,
  );
  const now = new Date('2026-12-09T00:00:00.000Z');
  const old = new Date('2020-01-01T00:00:00.000Z');
  const liveUntil = new Date('2099-01-01T00:00:00.000Z');
  const expiredContext = suffix.slice(0, 64).padEnd(64, 'a');
  const liveContext = suffix.slice(0, 64).padEnd(64, 'b');
  const oldSession = suffix.slice(0, 64).padEnd(64, 'c');
  const liveSession = suffix.slice(0, 64).padEnd(64, 'd');
  const expiredAttempt = suffix.slice(0, 64).padEnd(64, 'e');

  await servicePool.query(
    `INSERT INTO user_sessions (
       user_id, secret_digest, security_version, sign_in_method,
       created_at, last_activity_at, idle_expires_at, absolute_expires_at
     ) VALUES
       ($1, $2, 0, 'password', $3, $3, $3, $3),
       ($1, $4, 0, 'password', $5, $5, $6, $6)`,
    [user.id, oldSession, old, liveSession, now, liveUntil],
  );
  await servicePool.query(
    `INSERT INTO pre_auth_contexts (secret_digest, expires_at) VALUES ($1, $2), ($3, $4)`,
    [expiredContext, old, liveContext, liveUntil],
  );
  await servicePool.query(
    `INSERT INTO google_attempts (
       state_digest, context_digest, nonce, encrypted_verifier, expires_at
     ) VALUES ($1, $2, $3, $4, $5)`,
    [expiredAttempt, liveContext, 'n'.repeat(43), 'verifier', old],
  );

  await cleanupExpiredAuthRows(servicePool, now);

  const sessions = await servicePool.query<{ secret_digest: string }>(
    'SELECT secret_digest FROM user_sessions WHERE user_id = $1',
    [user.id],
  );
  assert.deepEqual(
    sessions.rows.map((row) => row.secret_digest),
    [liveSession],
  );
  const contexts = await servicePool.query<{ secret_digest: string }>(
    'SELECT secret_digest FROM pre_auth_contexts WHERE secret_digest = ANY($1) ORDER BY secret_digest',
    [[expiredContext, liveContext]],
  );
  assert.deepEqual(
    contexts.rows.map((row) => row.secret_digest),
    [liveContext],
  );
  const attempts = await servicePool.query(
    'SELECT 1 FROM google_attempts WHERE state_digest = $1',
    [expiredAttempt],
  );
  assert.equal(attempts.rowCount, 0);
});

test('PgServiceStore revokes an API key', async () => {
  const store = new PgServiceStore(servicePool, logger);
  const user = await store.createUser('revoke@example.com', 'hashed-password');
  await store.createApiKey(user.id, 'key456', 'test', 'efgh', 'hash456', null);

  await store.revokeApiKey('key456');

  const found = must(
    await store.withSnapshot(async (reader) =>
      reader.findApiKeyByKeyId('key456'),
    ),
    'expected revoked key',
  );
  assert.equal(found.isActive, false);
  assert.ok(found.revokedAt);
});

test('PgServiceStore manages credit transactions and balance', async () => {
  const store = new PgServiceStore(servicePool, logger);
  const user = await store.createUser('credit@example.com', 'hashed-password');

  // Initial balance should be 0
  let balance = await store.withSnapshot(async (reader) =>
    reader.findCreditBalanceByUserId(user.id),
  );
  assert.ok(balance === null || balance.balance === 0);

  // Add credits (top-up)
  await store.createCreditTransaction(user.id, 1000, 'topup', 'payment_123');
  await store.updateCreditBalance(user.id, 1000);

  balance = must(
    await store.withSnapshot(async (reader) =>
      reader.findCreditBalanceByUserId(user.id),
    ),
    'expected balance after topup',
  );
  assert.equal(balance.balance, 1000);

  // Deduct credits (api call)
  await store.createCreditTransaction(user.id, -1, 'api_call', 'key123');
  await store.updateCreditBalance(user.id, -1);

  balance = must(
    await store.withSnapshot(async (reader) =>
      reader.findCreditBalanceByUserId(user.id),
    ),
    'expected balance after debit',
  );
  assert.equal(balance.balance, 999);

  // Check transaction history
  const transactions = await store.withSnapshot(async (reader) =>
    reader.findCreditTransactionsByUserId(user.id, 10),
  );
  assert.equal(transactions.length, 2);
  const firstTx = must(transactions[0], 'expected first transaction');
  const secondTx = must(transactions[1], 'expected second transaction');
  assert.equal(firstTx.amount, -1);
  assert.equal(firstTx.amountCents, null);
  assert.equal(firstTx.reason, 'api_call');
  assert.equal(secondTx.amount, 1000);
  assert.equal(secondTx.amountCents, null);
  assert.equal(secondTx.reason, 'topup');
});

test('service schema adds nullable credit_transactions.amount_cents on both fresh and retained databases', async () => {
  const { readFileSync } = await import('node:fs');
  const schemaPath = path.join(
    __dirname,
    '..',
    '..',
    'src',
    'db',
    'service',
    'schema.sql',
  );
  const schema = readFileSync(schemaPath, 'utf-8');

  // Verify the fresh service database column definition.
  const freshColumn = await servicePool.query(
    `SELECT data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'credit_transactions'
       AND column_name = 'amount_cents'`,
  );
  assert.deepEqual(freshColumn.rows, [
    { data_type: 'bigint', is_nullable: 'YES' },
  ]);

  // Simulate a retained database created before amount_cents existed.
  const retainedDbName = `supermarket_api_test_retained_${randomUUID().slice(0, 8)}`;
  const adminPool = new pg.Pool({
    connectionString: catalogUrl.replace('/supermarket_api_test', '/postgres'),
    max: 1,
  });
  await adminPool.query(`CREATE DATABASE ${retainedDbName}`);

  const retainedUrl = catalogUrl.replace(
    '/supermarket_api_test',
    `/${retainedDbName}`,
  );
  const retainedPool = createServicePool(retainedUrl, 15000);
  try {
    await retainedPool.query(`
      CREATE TABLE tiers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        daily_search_cap INTEGER,
        monthly_search_cap INTEGER,
        credit_per_search INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      INSERT INTO tiers (id, name, daily_search_cap, monthly_search_cap, credit_per_search)
      VALUES ('free', 'Free', 100, NULL, 1);
      CREATE TABLE users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT,
        security_version INTEGER NOT NULL DEFAULT 0,
        google_link_revision INTEGER NOT NULL DEFAULT 0,
        full_name TEXT,
        avatar_url TEXT,
        tier_id TEXT NOT NULL DEFAULT 'free' REFERENCES tiers(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT users_email_normalized CHECK (email = lower(btrim(email)))
      );
      CREATE TABLE credit_balances (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        balance BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE credit_transactions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount BIGINT NOT NULL,
        reason TEXT NOT NULL,
        reference_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const userRow = await retainedPool.query<{ id: string }>(
      `INSERT INTO users (email) VALUES ('retained@example.com') RETURNING id`,
    );
    const userId = must(userRow.rows[0], 'expected inserted user id').id;
    await retainedPool.query(
      `INSERT INTO credit_balances (user_id, balance) VALUES ($1, 10000)`,
      [userId],
    );
    await retainedPool.query(
      `INSERT INTO credit_transactions (user_id, amount, reason, reference_id)
       VALUES ($1, 10000, 'topup', 'legacy-topup-1')`,
      [userId],
    );

    // Apply the current schema migration script to the populated retained database.
    await retainedPool.query(schema);

    const retainedColumn = await retainedPool.query(
      `SELECT data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'credit_transactions'
         AND column_name = 'amount_cents'`,
    );
    assert.deepEqual(retainedColumn.rows, [
      { data_type: 'bigint', is_nullable: 'YES' },
    ]);

    const retainedStore = new PgServiceStore(retainedPool, logger);
    const priced = await retainedStore.applyCreditTransaction(
      userId,
      55000,
      'topup',
      'pack_50usd:migrated',
      5000,
    );
    assert.equal(priced.previousBalance, 10000);
    assert.equal(priced.newBalance, 65000);
    assert.equal(priced.transaction.amount, 55000);
    assert.equal(priced.transaction.amountCents, 5000);

    // Re-applying the schema must be idempotent and leave existing rows untouched.
    await retainedPool.query(schema);

    const history = await retainedStore.withSnapshot((reader) =>
      reader.findCreditTransactionsByUser(userId, 10, 0),
    );
    assert.equal(history.length, 2);
    const firstHistory = must(history[0], 'expected first history row');
    const secondHistory = must(history[1], 'expected second history row');
    assert.equal(firstHistory.referenceId, 'pack_50usd:migrated');
    assert.equal(firstHistory.amount, 55000);
    assert.equal(firstHistory.amountCents, 5000);
    assert.equal(secondHistory.referenceId, 'legacy-topup-1');
    assert.equal(secondHistory.amount, 10000);
    assert.equal(secondHistory.amountCents, null);
  } finally {
    await retainedPool.end();
    await adminPool.query(`DROP DATABASE IF EXISTS ${retainedDbName}`);
    await adminPool.end();
  }
});

test('PgServiceStore finds tier by id', async () => {
  const store = new PgServiceStore(servicePool, logger);
  const tier = must(
    await store.withSnapshot(async (reader) => reader.findTierById('free')),
    'expected free tier',
  );
  assert.equal(tier.id, 'free');
  assert.equal(tier.name, 'Free');
  assert.equal(tier.dailySearchCap, 100);
  assert.equal(tier.monthlySearchCap, null);
  assert.equal(tier.creditPerSearch, 1);

  const proTier = must(
    await store.withSnapshot(async (reader) => reader.findTierById('paid_pro')),
    'expected paid_pro tier',
  );
  assert.equal(proTier.dailySearchCap, null);
  assert.equal(proTier.monthlySearchCap, null);
});

test('health check validates service database connection', async () => {
  const store = new PgServiceStore(servicePool, logger);
  await store.withSnapshot(async (reader) => {
    const user = await reader.findUserById(
      '00000000-0000-0000-0000-000000000000',
    );
    assert.equal(user, null);
  });
});

test('Redis connection validation works', async () => {
  const mockRedis = { ping: () => Promise.resolve('PONG') };

  const result = await validateRedisConnection(mockRedis);
  assert.equal(result, true);
});

test('Redis connection validation fails for unavailable Redis', async () => {
  const mockRedis = {
    ping: () => Promise.reject(new Error('Connection refused')),
  };

  const result = await validateRedisConnection(mockRedis);
  assert.equal(result, false);
});
