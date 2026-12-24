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
import type { SignInPasswordInput, User } from '../../src/db/service/types.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const NOW = new Date('2026-01-01T00:00:00.000Z');
const HASH =
  '$argon2id$v=19$m=19456,t=3,p=1$c29tZXNhbHRzb21lc2FsdA$ZmFrZS1oYXNoLWZvci1kYXRhYmFzZS10ZXN0cw';
const OTHER_HASH =
  '$argon2id$v=19$m=19456,t=3,p=1$b3RoZXJzYWx0c29tZXNhbHQ$b3RoZXItZmFrZS1oYXNoLXZhbHVl';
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
  return `signin-db-${process.pid}-${counter}-${label}@example.com`;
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

function signinInput(
  email: string,
  contextDigest: string | null,
  overrides: Partial<SignInPasswordInput> = {},
): SignInPasswordInput {
  const times = sessionTimes(NOW);
  return {
    email,
    passwordHash: HASH,
    securityVersion: 0,
    contextDigest,
    secretDigest: digestSessionSecret(generateSessionSecret()),
    deviceLabel: 'Windows',
    now: NOW,
    idleExpiresAt: times.idleExpiresAt,
    absoluteExpiresAt: times.absoluteExpiresAt,
    ...overrides,
  };
}

async function newAccount(label: string): Promise<User> {
  return store.createUser(uniqueEmail(label), HASH);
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

test('sign-in inserts a password session and consumes the context', async () => {
  const user = await newAccount('happy');
  const context = await newContext();

  const result = await store.signinWithPassword(
    signinInput(user.email, context.digest),
  );
  assert.equal(result.outcome, 'signed_in');
  if (result.outcome !== 'signed_in') return;

  assert.equal(result.user.id, user.id);
  assert.equal(result.session.userId, user.id);
  assert.equal(result.session.signInMethod, 'password');
  assert.equal(result.session.deviceLabel, 'Windows');

  const contexts = await servicePool.query(
    'SELECT 1 FROM pre_auth_contexts WHERE secret_digest = $1',
    [context.digest],
  );
  assert.equal(contexts.rowCount, 0);

  const sessions = await servicePool.query(
    'SELECT 1 FROM user_sessions WHERE user_id = $1',
    [user.id],
  );
  assert.equal(sessions.rowCount, 1);
});

test('replaying a consumed context changes nothing', async () => {
  const user = await newAccount('replay');
  const context = await newContext();

  const first = await store.signinWithPassword(
    signinInput(user.email, context.digest),
  );
  assert.equal(first.outcome, 'signed_in');

  const replay = await store.signinWithPassword(
    signinInput(user.email, context.digest),
  );
  assert.equal(replay.outcome, 'context_changed');

  const sessions = await servicePool.query(
    'SELECT 1 FROM user_sessions WHERE user_id = $1',
    [user.id],
  );
  assert.equal(sessions.rowCount, 1);
});

test('credentials observed before hashing must be unchanged', async () => {
  const user = await newAccount('changed');
  const context = await newContext();

  const changedHash = await store.signinWithPassword(
    signinInput(user.email, context.digest, { passwordHash: OTHER_HASH }),
  );
  assert.equal(changedHash.outcome, 'credentials_changed');

  const changedVersion = await store.signinWithPassword(
    signinInput(user.email, context.digest, { securityVersion: 1 }),
  );
  assert.equal(changedVersion.outcome, 'credentials_changed');

  const sessions = await servicePool.query(
    'SELECT 1 FROM user_sessions WHERE user_id = $1',
    [user.id],
  );
  assert.equal(sessions.rowCount, 0);

  const contexts = await servicePool.query(
    'SELECT 1 FROM pre_auth_contexts WHERE secret_digest = $1',
    [context.digest],
  );
  assert.equal(contexts.rowCount, 1);
});

test('a missing context is not consumed and issues no session', async () => {
  const user = await newAccount('missing');
  const absent = digestSessionSecret(generateSessionSecret());

  const result = await store.signinWithPassword(
    signinInput(user.email, absent),
  );
  assert.equal(result.outcome, 'context_changed');

  const sessions = await servicePool.query(
    'SELECT 1 FROM user_sessions WHERE user_id = $1',
    [user.id],
  );
  assert.equal(sessions.rowCount, 0);
});

test('concurrent sign-in with one context has exactly one winner', async () => {
  const user = await newAccount('race');
  const context = await newContext();

  const results = await Promise.all([
    store.signinWithPassword(signinInput(user.email, context.digest)),
    store.signinWithPassword(signinInput(user.email, context.digest)),
  ]);
  assert.equal(
    results.filter((result) => result.outcome === 'signed_in').length,
    1,
  );
  assert.ok(
    results.every((result) => result.outcome !== 'credentials_changed'),
  );

  const sessions = await servicePool.query(
    'SELECT 1 FROM user_sessions WHERE user_id = $1',
    [user.id],
  );
  assert.equal(sessions.rowCount, 1);

  const contexts = await servicePool.query(
    'SELECT 1 FROM pre_auth_contexts WHERE secret_digest = $1',
    [context.digest],
  );
  assert.equal(contexts.rowCount, 0);
});
