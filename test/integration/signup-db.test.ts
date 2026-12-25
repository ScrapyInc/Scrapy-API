import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import {
  digestSessionSecret,
  generateSessionSecret,
  sessionTimes,
} from '../../src/auth/session.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import type { SignupPasswordInput } from '../../src/db/service/types.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { must } from '../helpers/assert.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const NOW = new Date('2026-01-01T00:00:00.000Z');
const HASH =
  '$argon2id$v=19$m=19456,t=3,p=1$c29tZXNhbHRzb21lc2FsdA$ZmFrZS1oYXNoLWZvci1kYXRhYmFzZS10ZXN0cw';
const logger = createLoggerFactory({
  level: 'error',
  environment: 'test',
  version: 'test',
  transports: [createMemoryTransport()],
}).create();

let servicePool: pg.Pool;
let store: PgServiceStore;
let counter = 0;

function uniqueEmail(label: string): string {
  counter += 1;
  return `signup-db-${process.pid}-${counter}-${label}@example.com`;
}

async function newContext(): Promise<{ secret: string; digest: string }> {
  const secret = generateSessionSecret();
  const digest = digestSessionSecret(secret);
  await store.createPreAuthContext(
    digest,
    new Date(NOW.getTime() + 30 * 60 * 1000),
  );
  return { secret, digest };
}

function signupInput(
  email: string,
  contextDigest: string | null,
  overrides: Partial<SignupPasswordInput> = {},
): SignupPasswordInput {
  const times = sessionTimes(NOW);
  return {
    email,
    passwordHash: HASH,
    fullName: null,
    contextDigest,
    secretDigest: digestSessionSecret(generateSessionSecret()),
    deviceLabel: 'Windows',
    now: NOW,
    idleExpiresAt: times.idleExpiresAt,
    absoluteExpiresAt: times.absoluteExpiresAt,
    ...overrides,
  };
}

before(async () => {
  const catalogUrl = await localTestDatabase();
  const serviceUrl = catalogUrl.replace(
    '/supermarket_api_test',
    '/supermarket_api_test_service',
  );

  const adminPool = new pg.Pool({
    connectionString: catalogUrl.replace('/supermarket_api_test', '/postgres'),
    max: 1,
  });
  try {
    await adminPool.query('CREATE DATABASE supermarket_api_test_service');
  } finally {
    await adminPool.end();
  }

  const schemaPool = new pg.Pool({ connectionString: serviceUrl, max: 1 });
  try {
    await schemaPool.query(
      readFileSync(
        path.join(__dirname, '..', '..', 'src', 'db', 'service', 'schema.sql'),
        'utf-8',
      ),
    );
  } finally {
    await schemaPool.end();
  }

  servicePool = createServicePool(serviceUrl, 15_000);
  store = new PgServiceStore(servicePool, logger);
});

after(async () => {
  await servicePool.end();
  await stopLocalTestDatabase();
});

test('signup creates the user and password session and consumes the context', async () => {
  const email = uniqueEmail('happy');
  const context = await newContext();

  const result = await store.signupWithPassword(
    signupInput(email, context.digest),
  );
  assert.equal(result.outcome, 'created');

  assert.equal(result.user.email, email);
  assert.equal(result.user.passwordHash, HASH);
  assert.equal(result.user.fullName, null);
  assert.equal(result.session.userId, result.user.id);
  assert.equal(result.session.signInMethod, 'password');
  assert.equal(result.session.deviceLabel, 'Windows');
  assert.equal(result.session.createdAt.getTime(), NOW.getTime());
  assert.equal(
    result.session.idleExpiresAt.getTime(),
    NOW.getTime() + 7 * 24 * 60 * 60 * 1000,
  );

  const contexts = await servicePool.query(
    'SELECT 1 FROM pre_auth_contexts WHERE secret_digest = $1',
    [context.digest],
  );
  assert.equal(contexts.rowCount, 0);

  const storedSession = await servicePool.query<{ sign_in_method: string }>(
    'SELECT sign_in_method FROM user_sessions WHERE id = $1',
    [result.session.id],
  );
  const stored = must(storedSession.rows[0], 'expected stored session');
  assert.equal(stored.sign_in_method, 'password');
});

test('a duplicate email rolls back without consuming the context or adding a session', async () => {
  const email = uniqueEmail('duplicate');
  const first = await newContext();
  const created = await store.signupWithPassword(
    signupInput(email, first.digest),
  );
  assert.equal(created.outcome, 'created');

  const second = await newContext();
  const duplicate = await store.signupWithPassword(
    signupInput(email, second.digest),
  );
  assert.equal(duplicate.outcome, 'email_conflict');

  const users = await servicePool.query(
    'SELECT 1 FROM users WHERE email = $1',
    [email],
  );
  assert.equal(users.rowCount, 1);

  const sessions = await servicePool.query(
    `SELECT 1 FROM user_sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1`,
    [email],
  );
  assert.equal(sessions.rowCount, 1);

  const contexts = await servicePool.query(
    'SELECT 1 FROM pre_auth_contexts WHERE secret_digest = $1',
    [second.digest],
  );
  assert.equal(contexts.rowCount, 1);
});

test('concurrent signup with one context has exactly one winner', async () => {
  const email = uniqueEmail('race');
  const context = await newContext();

  const results = await Promise.all([
    store.signupWithPassword(signupInput(email, context.digest)),
    store.signupWithPassword(signupInput(email, context.digest)),
  ]);

  const created = results.filter((result) => result.outcome === 'created');
  assert.equal(created.length, 1);
  assert.ok(
    results.every(
      (result) =>
        result.outcome === 'created' || result.outcome === 'context_changed',
    ),
  );

  const users = await servicePool.query(
    'SELECT 1 FROM users WHERE email = $1',
    [email],
  );
  assert.equal(users.rowCount, 1);

  const sessions = await servicePool.query(
    `SELECT 1 FROM user_sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1`,
    [email],
  );
  assert.equal(sessions.rowCount, 1);

  const contexts = await servicePool.query(
    'SELECT 1 FROM pre_auth_contexts WHERE secret_digest = $1',
    [context.digest],
  );
  assert.equal(contexts.rowCount, 0);
});

test('a missing context changes nothing', async () => {
  const email = uniqueEmail('missing-context');
  const absent = digestSessionSecret(generateSessionSecret());

  const result = await store.signupWithPassword(signupInput(email, absent));
  assert.equal(result.outcome, 'context_changed');

  const users = await servicePool.query(
    'SELECT 1 FROM users WHERE email = $1',
    [email],
  );
  assert.equal(users.rowCount, 0);
});
