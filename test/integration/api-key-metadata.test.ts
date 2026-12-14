import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import { PgServiceStore } from '../../src/db/service/store.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const schema = readFileSync(path.join(dirname, '..', '..', 'src', 'db', 'service', 'schema.sql'), 'utf-8');

const logger = createLoggerFactory({
  level: 'error',
  environment: 'test',
  version: 'test',
  transports: [createMemoryTransport()],
}).create();

let pool: pg.Pool;

before(async () => {
  const baseUrl = await localTestDatabase();
  const adminPool = new pg.Pool({ connectionString: baseUrl.replace('/supermarket_api_test', '/postgres'), max: 1 });
  try {
    await adminPool.query('CREATE DATABASE supermarket_api_test_key_metadata');
  } finally {
    await adminPool.end();
  }
  const url = baseUrl.replace('/supermarket_api_test', '/supermarket_api_test_key_metadata');
  pool = new pg.Pool({ connectionString: url, max: 2 });
});

after(async () => {
  await pool.end();
  await stopLocalTestDatabase();
});

async function columnDefinitions(): Promise<Array<{ column_name: string; is_nullable: string; data_type: string }>> {
  const result = await pool.query(
    `SELECT column_name, is_nullable, data_type
     FROM information_schema.columns
     WHERE table_name = 'api_keys' AND column_name IN ('label', 'description')
     ORDER BY column_name`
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
  const user = await store.createUser(`meta-${suffix}@example.com`, 'hashed-password');

  const plain = await store.createApiKey(user.id, `plain${suffix}`, 'live', 'abcd', 'hash-plain', null);
  assert.equal(plain.label, null);
  assert.equal(plain.description, null);

  const labelled = await store.createApiKey(user.id, `named${suffix}`, 'test', 'wxyz', 'hash-named', null, {
    label: 'Production',
    description: 'Used by the checkout service',
  });
  assert.equal(labelled.label, 'Production');
  assert.equal(labelled.description, 'Used by the checkout service');

  const byKeyId = await store.withSnapshot(async (reader) => reader.findApiKeyByKeyId(labelled.keyId));
  assert.equal(byKeyId?.label, 'Production');
  const listed = await store.withSnapshot(async (reader) => reader.findApiKeysByUserId(user.id));
  assert.deepEqual(
    listed.map((key) => [key.keyId, key.label, key.description]).sort(),
    [
      [`named${suffix}`, 'Production', 'Used by the checkout service'],
      [`plain${suffix}`, null, null],
    ]
  );
});

test('reapplying the schema to a retained database adds the columns and keeps existing keys null', async () => {
  await pool.query('ALTER TABLE api_keys DROP COLUMN label, DROP COLUMN description');
  assert.deepEqual(await columnDefinitions(), []);

  const suffix = randomUUID().slice(0, 8);
  const user = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash) VALUES ($1, 'hashed-password') RETURNING id`,
    [`retained-${suffix}@example.com`]
  );
  await pool.query(
    `INSERT INTO api_keys (user_id, key_id, key_type, key_last4, key_hash)
     VALUES ($1, $2, 'live', 'abcd', 'hash-retained')`,
    [user.rows[0]?.id, `old${suffix}`]
  );

  await pool.query(schema);
  await pool.query(schema);
  assert.equal((await columnDefinitions()).length, 2);

  const store = new PgServiceStore(pool, logger);
  const retained = await store.withSnapshot(async (reader) => reader.findApiKeyByKeyId(`old${suffix}`));
  assert.equal(retained?.keyHash, 'hash-retained');
  assert.equal(retained?.label, null);
  assert.equal(retained?.description, null);
});