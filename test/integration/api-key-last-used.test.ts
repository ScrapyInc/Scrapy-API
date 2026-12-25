import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { must } from '../helpers/assert.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let serviceUrl: string;
let servicePool: pg.Pool;

const logger = createLoggerFactory({
  level: 'error',
  environment: 'test',
  version: 'test',
  transports: [createMemoryTransport()],
}).create();

before(async () => {
  const catalogUrl = await localTestDatabase();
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
});

after(async () => {
  await servicePool.end();
  await stopLocalTestDatabase();
});

describe('touchApiKeyLastUsed SQL guard', () => {
  test('updates last_used_at when null', async () => {
    const store = new PgServiceStore(servicePool, logger);
    const user = await store.createUser(
      'test-last-used-null@example.com',
      'hashed-password',
    );
    const apiKey = await store.createApiKey(
      user.id,
      'keynull',
      'live',
      'abcd',
      'hash123',
      null,
    );
    assert.equal(apiKey.lastUsedAt, null);

    const now = new Date('2026-12-14T12:00:00.000Z');
    await store.touchApiKeyLastUsed(apiKey.id, now, 60_000);

    const found = must(
      await store.withSnapshot(async (reader) =>
        reader.findApiKeyByKeyId('keynull'),
      ),
      'expected api key',
    );
    assert.equal(found.lastUsedAt?.toISOString(), now.toISOString());
  });

  test('updates last_used_at when older than spacer', async () => {
    const store = new PgServiceStore(servicePool, logger);
    const user = await store.createUser(
      'test-last-used-old@example.com',
      'hashed-password',
    );
    const apiKey = await store.createApiKey(
      user.id,
      'keyold',
      'live',
      'abcd',
      'hash123',
      null,
    );
    assert.equal(apiKey.lastUsedAt, null);

    const firstUsed = new Date('2026-12-14T10:00:00.000Z');
    await servicePool.query(
      'UPDATE api_keys SET last_used_at = $2 WHERE id = $1',
      [apiKey.id, firstUsed],
    );

    const now = new Date('2026-12-14T12:00:00.000Z'); // 2 hours later
    await store.touchApiKeyLastUsed(apiKey.id, now, 60_000); // 60 second spacer

    const found = must(
      await store.withSnapshot(async (reader) =>
        reader.findApiKeyByKeyId('keyold'),
      ),
      'expected api key',
    );
    assert.equal(found.lastUsedAt?.toISOString(), now.toISOString());
  });

  test('does NOT update last_used_at when within spacer (SQL guard)', async () => {
    const store = new PgServiceStore(servicePool, logger);
    const user = await store.createUser(
      'test-last-used-within@example.com',
      'hashed-password',
    );
    const apiKey = await store.createApiKey(
      user.id,
      'keywithin',
      'live',
      'abcd',
      'hash123',
      null,
    );

    const recent = new Date('2026-12-14T12:00:00.000Z');
    await servicePool.query(
      'UPDATE api_keys SET last_used_at = $2 WHERE id = $1',
      [apiKey.id, recent],
    );

    const now = new Date('2026-12-14T12:00:30.000Z'); // 30 seconds later
    await store.touchApiKeyLastUsed(apiKey.id, now, 60_000); // 60 second spacer

    const found = must(
      await store.withSnapshot(async (reader) =>
        reader.findApiKeyByKeyId('keywithin'),
      ),
      'expected api key',
    );
    // Should still be the original recent timestamp, not updated
    assert.equal(found.lastUsedAt?.toISOString(), recent.toISOString());
  });

  test('updates last_used_at when exactly at spacer boundary', async () => {
    const store = new PgServiceStore(servicePool, logger);
    const user = await store.createUser(
      'test-last-used-boundary@example.com',
      'hashed-password',
    );
    const apiKey = await store.createApiKey(
      user.id,
      'keyboundary',
      'live',
      'abcd',
      'hash123',
      null,
    );

    const recent = new Date('2026-12-14T12:00:00.000Z');
    await servicePool.query(
      'UPDATE api_keys SET last_used_at = $2 WHERE id = $1',
      [apiKey.id, recent],
    );

    const now = new Date('2026-12-14T12:01:00.000Z'); // Exactly 60 seconds later
    await store.touchApiKeyLastUsed(apiKey.id, now, 60_000); // 60 second spacer

    const found = must(
      await store.withSnapshot(async (reader) =>
        reader.findApiKeyByKeyId('keyboundary'),
      ),
      'expected api key',
    );
    // Should be updated because now - last_used_at >= spacerMs
    assert.equal(found.lastUsedAt?.toISOString(), now.toISOString());
  });

  test('spacerMs === 0 updates every call', async () => {
    const store = new PgServiceStore(servicePool, logger);
    const user = await store.createUser(
      'test-last-used-zero@example.com',
      'hashed-password',
    );
    const apiKey = await store.createApiKey(
      user.id,
      'keyzero',
      'live',
      'abcd',
      'hash123',
      null,
    );

    const first = new Date('2026-12-14T10:00:00.000Z');
    await store.touchApiKeyLastUsed(apiKey.id, first, 0);
    let found = await store.withSnapshot(async (reader) =>
      reader.findApiKeyByKeyId('keyzero'),
    );
    assert.equal(found?.lastUsedAt?.toISOString(), first.toISOString());

    const second = new Date('2026-12-14T10:00:00.001Z'); // 1ms later
    await store.touchApiKeyLastUsed(apiKey.id, second, 0);
    found = await store.withSnapshot(async (reader) =>
      reader.findApiKeyByKeyId('keyzero'),
    );
    assert.equal(found?.lastUsedAt?.toISOString(), second.toISOString());
  });
});
