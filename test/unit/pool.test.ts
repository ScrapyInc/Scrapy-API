import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';

import pg from 'pg';
import { z } from 'zod';

import {
  createEvalsPool,
  createPool,
  createServicePool,
} from '../../src/db/pool.ts';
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
    'postgresql://app:password@db.example:5432/service_db?sslmode=require',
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
