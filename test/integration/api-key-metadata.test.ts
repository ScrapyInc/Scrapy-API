import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { z } from 'zod';

import { buildApp } from '../../src/app.ts';
import { csrfProof } from '../../src/auth/csrf.ts';
import { SessionService } from '../../src/auth/session.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { createTestConfig } from '../fixtures/config.ts';
import {
  must,
  readError,
  readJson,
  readJsonObject,
} from '../helpers/assert.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const ApiKeyResponseSchema = z.object({
  id: z.string(),
  plaintext: z.string(),
  expires_at: z.string().nullable(),
});

const dirname = path.dirname(fileURLToPath(import.meta.url));
const schema = readFileSync(
  path.join(dirname, '..', '..', 'src', 'db', 'service', 'schema.sql'),
  'utf-8',
);
const NOW = new Date('2026-12-09T10:00:00.000Z');

const logger = createLoggerFactory({
  level: 'error',
  environment: 'test',
  version: 'test',
  transports: [createMemoryTransport()],
}).create();

let pool: pg.Pool;

before(async () => {
  const baseUrl = await localTestDatabase();
  const adminPool = new pg.Pool({
    connectionString: baseUrl.replace('/supermarket_api_test', '/postgres'),
    max: 1,
  });
  try {
    await adminPool.query('CREATE DATABASE supermarket_api_test_key_metadata');
  } finally {
    await adminPool.end();
  }
  const url = baseUrl.replace(
    '/supermarket_api_test',
    '/supermarket_api_test_key_metadata',
  );
  pool = new pg.Pool({ connectionString: url, max: 4 });
});

after(async () => {
  await pool.end();
  await stopLocalTestDatabase();
});

async function columnDefinitions(): Promise<
  Array<{ column_name: string; is_nullable: string; data_type: string }>
> {
  const result = await pool.query<{
    column_name: string;
    is_nullable: string;
    data_type: string;
  }>(
    `SELECT column_name, is_nullable, data_type
     FROM information_schema.columns
     WHERE table_name = 'api_keys' AND column_name IN ('label', 'description')
     ORDER BY column_name`,
  );
  return result.rows;
}

test('a fresh schema has nullable text label and description columns and stores metadata', async () => {
  await pool.query(schema);
  assert.deepEqual(await columnDefinitions(), [
    { column_name: 'description', is_nullable: 'YES', data_type: 'text' },
    { column_name: 'label', is_nullable: 'YES', data_type: 'text' },
  ]);

  const store = new PgServiceStore(pool, logger);
  const suffix = randomUUID().slice(0, 8);
  const user = await store.createUser(
    `meta-${suffix}@example.com`,
    'hashed-password',
  );

  const plain = await store.createApiKey(
    user.id,
    `plain${suffix}`,
    'live',
    'abcd',
    'hash-plain',
    null,
  );
  assert.equal(plain.label, null);
  assert.equal(plain.description, null);

  const labelled = await store.createApiKey(
    user.id,
    `named${suffix}`,
    'test',
    'wxyz',
    'hash-named',
    null,
    {
      label: 'Production',
      description: 'Used by the checkout service',
    },
  );
  assert.equal(labelled.label, 'Production');
  assert.equal(labelled.description, 'Used by the checkout service');

  const byKeyId = await store.withSnapshot(async (reader) =>
    reader.findApiKeyByKeyId(labelled.keyId),
  );
  assert.equal(byKeyId?.label, 'Production');
  const listed = await store.withSnapshot(async (reader) =>
    reader.findApiKeysByUserId(user.id),
  );
  assert.deepEqual(
    listed.map((key) => [key.keyId, key.label, key.description]).sort(),
    [
      [`named${suffix}`, 'Production', 'Used by the checkout service'],
      [`plain${suffix}`, null, null],
    ],
  );
});

test('reapplying the schema to a retained database adds the columns and keeps existing keys null', async () => {
  await pool.query(
    'ALTER TABLE api_keys DROP COLUMN label, DROP COLUMN description',
  );
  assert.deepEqual(await columnDefinitions(), []);

  const suffix = randomUUID().slice(0, 8);
  const user = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash) VALUES ($1, 'hashed-password') RETURNING id`,
    [`retained-${suffix}@example.com`],
  );
  await pool.query(
    `INSERT INTO api_keys (user_id, key_id, key_type, key_last4, key_hash)
     VALUES ($1, $2, 'live', 'abcd', 'hash-retained')`,
    [user.rows[0]?.id, `old${suffix}`],
  );

  await pool.query(schema);
  await pool.query(schema);
  assert.equal((await columnDefinitions()).length, 2);

  const store = new PgServiceStore(pool, logger);
  const retained = must(
    await store.withSnapshot(async (reader) =>
      reader.findApiKeyByKeyId(`old${suffix}`),
    ),
    'expected retained key',
  );
  assert.equal(retained.keyHash, 'hash-retained');
  assert.equal(retained.label, null);
  assert.equal(retained.description, null);
});

test('a failed replacement insert rolls back revocation and leaves the original row intact', async () => {
  await pool.query(schema);
  const store = new PgServiceStore(pool, logger);
  const suffix = randomUUID().slice(0, 8);
  const owner = await store.createUser(`rollback-${suffix}@example.com`, null);
  const expiresAt = new Date('2027-01-01T00:00:00.000Z');
  const original = await store.createApiKey(
    owner.id,
    `rollback-${suffix}`,
    'test',
    'abcd',
    'old-hash',
    expiresAt,
    {
      label: 'Inventory',
      description: 'Used by the importer',
    },
  );

  await assert.rejects(
    store.rotateOwnedApiKey(
      owner.id,
      original.id,
      { now: NOW, expiresAt: null },
      () => ({
        keyId: original.keyId,
        keyLast4: 'efgh',
        keyHash: 'replacement-hash',
      }),
    ),
    (error: unknown) => error instanceof HttpError && error.statusCode === 503,
  );
  const keys = await store.withSnapshot((reader) =>
    reader.findApiKeysByUserId(owner.id),
  );
  assert.deepEqual(keys, [original]);
});

test('concurrent rotation of an expired key creates one replacement and reveals one plaintext secret', async (t) => {
  await pool.query(schema);
  const store = new PgServiceStore(pool, logger);
  const suffix = randomUUID().slice(0, 8);
  const owner = await store.createUser(`race-${suffix}@example.com`, null);
  const original = await store.createApiKey(
    owner.id,
    `race-${suffix}`,
    'test',
    'abcd',
    'old-hash',
    NOW,
    {
      label: 'Inventory',
      description: 'Used by the importer',
    },
  );
  const config = createTestConfig();
  process.env.API_KEY_PEPPER ??= config.apiKeyPepper;
  const { secret } = await new SessionService(store, () => NOW).issue({
    userId: owner.id,
    securityVersion: owner.securityVersion,
    signInMethod: 'password',
  });
  const app = buildApp({ config, logger, serviceStore: store, now: () => NOW });
  t.after(() => app.close());
  const request = {
    method: 'POST',
    url: `/v1/auth/keys/${original.id}/rotate`,
    headers: {
      origin: config.auth.appOrigin,
      cookie: `scrapy-session-local=${secret}`,
      'x-csrf-token': csrfProof(secret, 'session'),
    },
  } as const;

  const omitted = await app.inject(request);
  assert.equal(omitted.statusCode, 400);
  const choices = [null, '2027-01-01T00:00:00.000Z'];
  const blocker = await pool.connect();
  let responses: Awaited<ReturnType<typeof app.inject>>[];
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM api_keys WHERE id = $1 FOR UPDATE', [
      original.id,
    ]);
    const rotations = Promise.all(
      choices.map((expires_at) =>
        app.inject({ ...request, payload: { expires_at } }),
      ),
    );
    try {
      const deadline = Date.now() + 5_000;
      let waiting = 0;
      while (waiting < 2 && Date.now() < deadline) {
        const result = await pool.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'
             AND query LIKE 'SELECT%FROM api_keys%FOR UPDATE%'`,
        );
        waiting = must(result.rows[0], 'expected waiting count').waiting;
        if (waiting < 2) await delay(20);
      }
      assert.equal(
        waiting,
        2,
        'Both rotations should be waiting for the original row lock',
      );
    } finally {
      await blocker.query('ROLLBACK');
      responses = await rotations;
    }
  } finally {
    blocker.release();
  }

  assert.deepEqual(
    responses.map(({ statusCode }) => statusCode).sort(),
    [201, 404],
  );
  const winner = responses.findIndex(({ statusCode }) => statusCode === 201);
  const winnerResponse = must(responses[winner], 'expected winning response');
  const replacement = readJson(winnerResponse, ApiKeyResponseSchema);
  assert.match(replacement.plaintext, /^sk_test_[a-z0-9]{8}_[A-Za-z0-9_-]+$/);
  assert.equal(replacement.expires_at, choices[winner]);
  const loserResponse = must(
    responses.find(({ statusCode }) => statusCode === 404),
    'expected losing response',
  );
  assert.equal(readError(loserResponse).error.code, 'KEY_NOT_FOUND');
  assert.equal(readJsonObject(loserResponse).plaintext, undefined);

  const keys = await store.withSnapshot((reader) =>
    reader.findApiKeysByUserId(owner.id),
  );
  assert.equal(keys.length, 2);
  const retired = must(
    keys.find(({ id }) => id === original.id),
    'expected retired key',
  );
  assert.equal(retired.isActive, false);
  assert.ok(retired.revokedAt);
  assert.deepEqual(retired.expiresAt, NOW);
  const issued = must(
    keys.find(({ id }) => id === replacement.id),
    'expected issued key',
  );
  assert.equal(issued.keyType, original.keyType);
  assert.equal(issued.label, original.label);
  assert.equal(issued.description, original.description);
  assert.equal(issued.expiresAt?.toISOString() ?? null, choices[winner]);
  assert.equal(issued.revokedAt, null);
});
