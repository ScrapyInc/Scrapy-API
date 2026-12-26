import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';

import pg from 'pg';
import { z } from 'zod';

import {
  attachDatabaseErrorMeta,
  classifyDatabaseError,
  createEvalsPool,
  createPool,
  createServicePool,
  logIdleDatabaseErrors,
  queryPool,
  readDatabaseErrorMeta,
} from '../../src/db/pool.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { must } from '../helpers/assert.ts';

const SslOptionsSchema = z.looseObject({
  ca: z.string().optional(),
  rejectUnauthorized: z.boolean().optional(),
});

function readSslOptions(client: pg.Client) {
  const parsed = SslOptionsSchema.safeParse(client.ssl);
  if (!parsed.success) {
    assert.fail('Expected client.ssl to be an SSL options object');
  }
  return parsed.data;
}

test('remote connections use the configured CA even with sslmode in DATABASE_URL', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'api-ca-'));
  const caPath = path.join(dir, 'database.crt');
  const ca = must(rootCertificates[0], 'root certificate');
  writeFileSync(caPath, ca);
  const pool = createPool(
    'postgresql://app:password@db.example/postgres?sslmode=require',
    15000,
    caPath,
  );
  try {
    const client = new pg.Client(pool.options);
    assert.ok(client.ssl);
    const ssl = readSslOptions(client);
    assert.equal(ssl.ca, ca);
    assert.notEqual(ssl.rejectUnauthorized, false);
  } finally {
    await pool.end();
    rmSync(dir, { recursive: true });
  }
});

test('remote URL options cannot disable certificate verification', async () => {
  const pool = createPool(
    'postgresql://app:password@db.example/postgres?sslmode=no-verify',
    15000,
  );
  try {
    const client = new pg.Client(pool.options);
    const ssl = readSslOptions(client);
    assert.notEqual(ssl.rejectUnauthorized, false);
  } finally {
    await pool.end();
  }
});

test('createServicePool uses the same SSL configuration for remote Neon', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'api-ca-'));
  const caPath = path.join(dir, 'database.crt');
  const ca = must(rootCertificates[0], 'root certificate');
  writeFileSync(caPath, ca);
  const pool = createServicePool(
    'postgresql://app:password@db.example/service_db?sslmode=require',
    15000,
  );
  try {
    const client = new pg.Client(pool.options);
    assert.ok(client.ssl);
    const ssl = readSslOptions(client);
    assert.notEqual(ssl.rejectUnauthorized, false);
  } finally {
    await pool.end();
    rmSync(dir, { recursive: true });
  }
});

test('createServicePool has correct pool options for Neon free tier', async () => {
  const pool = createServicePool(
    'postgresql://app@127.0.0.1:5432/service_db',
    15000,
  );
  try {
    assert.equal(pool.options.max, 4);
    assert.equal(pool.options.connectionTimeoutMillis, 5_000);
    assert.equal(pool.options.statement_timeout, 15000);
  } finally {
    await pool.end();
  }
});

test('createServicePool uses SSL for remote connections', async () => {
  const pool = createServicePool(
    'postgresql://app:password@db.example:5432/service_db?sslmode=no-verify',
    15000,
  );
  try {
    const client = new pg.Client(pool.options);
    assert.ok(client.ssl);
    const ssl = readSslOptions(client);
    assert.notEqual(ssl.rejectUnauthorized, false);
  } finally {
    await pool.end();
  }
});

test('catalog and service pools accept sizing overrides and keep their defaults', async () => {
  const url = 'postgresql://app@localhost/catalog';
  const catalog = createPool(url, 15_000);
  const options = { max: 12, min: 1, connectionTimeoutMillis: 900 };
  const customCatalog = createPool(url, 15_000, undefined, options);
  const customService = createServicePool(url, 15_000, options);
  const legacyService = createServicePool(url, 15_000, 700);
  try {
    assert.equal(catalog.options.max, 5);
    assert.equal(catalog.options.min, 0);
    assert.equal(catalog.options.connectionTimeoutMillis, 5_000);
    for (const pool of [customCatalog, customService]) {
      assert.equal(pool.options.max, 12);
      assert.equal(pool.options.min, 1);
      assert.equal(pool.options.connectionTimeoutMillis, 900);
    }
    assert.equal(legacyService.options.connectionTimeoutMillis, 700);
  } finally {
    await Promise.all([
      catalog.end(),
      customCatalog.end(),
      customService.end(),
      legacyService.end(),
    ]);
  }
});

test('queryPool preserves the result and releases the client', async () => {
  const result = { rows: [{ value: 1 }], rowCount: 1 };
  const query = test.mock.fn(() => Promise.resolve(result));
  const release = test.mock.fn();
  const pool = { connect: () => Promise.resolve({ query, release }) };
  assert.equal(await queryPool(pool, 'SELECT $1', [1]), result);
  assert.deepEqual(query.mock.calls[0]?.arguments, ['SELECT $1', [1]]);
  assert.deepEqual(release.mock.calls[0]?.arguments, [false]);
});

test('a pooled client can emit a connection error without crashing while checked out', async () => {
  const pool = createServicePool(
    'postgresql://app@127.0.0.1/service_db',
    15_000,
  );
  const client = new pg.Client(pool.options);
  const error = Object.assign(new Error('read ECONNRESET'), {
    code: 'ECONNRESET',
  });

  try {
    pool.emit('connect', client);
    assert.doesNotThrow(() => client.emit('error', error));
  } finally {
    await pool.end();
  }
});

test('idle pool errors are reported with a database label and a safe code', async () => {
  const pool = createServicePool(
    'postgresql://app@127.0.0.1/service_db',
    15_000,
  );
  const transport = createMemoryTransport();
  const logger = createLoggerFactory({
    level: 'warn',
    environment: 'test',
    version: 'test',
    transports: [transport],
  }).create();
  const error = Object.assign(new Error('private connection detail'), {
    code: 'ECONNRESET',
  });

  try {
    logIdleDatabaseErrors(pool, logger, 'service');
    pool.emit('error', error);
    const [record] = transport.records;
    assert.ok(record);
    assert.equal(record.message, 'Idle database connection failed');
    assert.equal(record.meta.database, 'service');
    assert.equal(record.meta.databaseCode, 'ECONNRESET');
    assert.equal(record.meta.errorKind, 'connection_error');
    assert.doesNotMatch(
      JSON.stringify(transport.records),
      /private connection detail/,
    );
  } finally {
    await pool.end();
  }
});

test('queryPool records connect and query failures on the original errors', async () => {
  const acquireError = Object.assign(
    new Error('timeout exceeded when trying to connect'),
    { code: 'ETIMEDOUT' },
  );
  const queryError = Object.assign(new Error('private database detail'), {
    code: '57014',
  });
  const release = test.mock.fn();
  await assert.rejects(
    queryPool(
      {
        connect: () => Promise.reject(acquireError),
      },
      'SELECT 1',
    ),
    (error: unknown) => error === acquireError,
  );
  await assert.rejects(
    queryPool(
      {
        connect: () =>
          Promise.resolve({
            query: () => Promise.reject(queryError),
            release,
          }),
      },
      'SELECT 1',
    ),
    (error: unknown) => error === queryError,
  );
  assert.deepEqual(release.mock.calls[0]?.arguments, [true]);
  const acquireMeta = must(readDatabaseErrorMeta(acquireError));
  assert.equal(acquireMeta.phase, 'connect');
  assert.equal(acquireMeta.errorKind, 'connect_timeout');
  assert.equal(acquireMeta.queryMs, 0);
  const queryMeta = must(readDatabaseErrorMeta(queryError));
  assert.equal(queryMeta.phase, 'query');
  assert.equal(queryMeta.errorKind, 'statement_timeout');
  assert.equal(queryMeta.databaseCode, '57014');
  assert.ok(queryMeta.connectMs >= 0 && queryMeta.queryMs >= 0);
});

test('database error classification uses gate tags and SQLSTATE precedence', () => {
  const error = Object.assign(
    new Error('timeout exceeded when trying to connect'),
    { code: '57014' },
  );
  assert.equal(classifyDatabaseError(error), 'connect_timeout');
  for (const errorKind of ['concurrency_limit', 'queue_timeout'] as const) {
    attachDatabaseErrorMeta(error, {
      phase: 'admission',
      errorKind,
      databaseCode: 'UNKNOWN',
      admissionWaitMs: 0,
      connectMs: 0,
      queryMs: 0,
    });
    assert.equal(classifyDatabaseError(error), errorKind);
  }
  for (const code of [
    '53300',
    '08006',
    '57P03',
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EPIPE',
  ]) {
    assert.equal(classifyDatabaseError({ code }), 'connection_error');
  }
  assert.equal(classifyDatabaseError({ code: 'XX000' }), 'query_error');
  assert.equal(classifyDatabaseError('db failure'), 'query_error');
});

test('createEvalsPool uses small dedicated pool limits and local SSL disabled', async () => {
  const pool = createEvalsPool(
    'postgresql://app@127.0.0.1:5432/evals_db',
    3_000,
  );
  try {
    assert.equal(pool.options.max, 2);
    assert.equal(pool.options.connectionTimeoutMillis, 3_000);
    assert.equal(pool.options.statement_timeout, 3_000);
    assert.equal(pool.options.ssl, undefined);
  } finally {
    await pool.end();
  }
});

test('createEvalsPool enforces certificate verification for remote URLs', async () => {
  const pool = createEvalsPool(
    'postgresql://app:password@db.example:5432/evals_db?sslmode=no-verify',
    2_500,
  );
  try {
    assert.equal(pool.options.max, 2);
    assert.equal(pool.options.connectionTimeoutMillis, 3_000);
    assert.equal(pool.options.statement_timeout, 2_500);
    const client = new pg.Client(pool.options);
    const ssl = readSslOptions(client);
    assert.notEqual(ssl.rejectUnauthorized, false);
  } finally {
    await pool.end();
  }
});
