import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import {
  digestSessionSecret,
  generateSessionSecret,
  SessionService,
  sessionTimes,
} from '../../src/auth/session.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { must } from '../helpers/assert.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const NOW = new Date('2026-01-01T00:00:00.000Z');
const HASH_1 =
  '$argon2id$v=19$m=19456,t=3,p=1$c29tZXNhbHRzb21lc2FsdA$ZmFrZS1oYXNoLWZvci1kYXRhYmFzZS10ZXN0cw';
const HASH_2 =
  '$argon2id$v=19$m=19456,t=3,p=1$b3RoZXJzYWx0c29tZXNhbHQ$b3RoZXItZmFrZS1oYXNoLXZhbHVl';
const HASH_3 =
  '$argon2id$v=19$m=19456,t=3,p=1$dGhpcmRzYWx0c29tZXNhbHQ$dGhpcmQtZmFrZS1oYXNoLXZhbHVl';
const logger = createLoggerFactory({
  level: 'error',
  environment: 'test',
  version: 'test',
  transports: [createMemoryTransport()],
}).create();

let servicePool: pg.Pool;
let store: PgServiceStore;
let sessions: SessionService;
let counter = 0;

function uniqueEmail(label: string): string {
  counter += 1;
  return `password-db-${process.pid}-${counter}-${label}@example.com`;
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
  sessions = new SessionService(store, () => NOW);
});

after(async () => {
  await servicePool.end();
  await stopLocalTestDatabase();
});

test('addPassword sets the first password once under concurrency and preserves sessions', async () => {
  const user = await store.createUser(uniqueEmail('add-race'), null);
  const first = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'google',
  });
  const second = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'google',
  });

  const outcomes = await Promise.all([
    store.addPassword({
      userId: user.id,
      sessionId: first.session.id,
      securityVersion: user.securityVersion,
      passwordHash: HASH_1,
      now: NOW,
    }),
    store.addPassword({
      userId: user.id,
      sessionId: second.session.id,
      securityVersion: user.securityVersion,
      passwordHash: HASH_2,
      now: NOW,
    }),
  ]);

  assert.deepEqual(outcomes.map((result) => result.outcome).sort(), [
    'added',
    'password_already_set',
  ]);

  const row = await servicePool.query<{
    password_hash: string | null;
    security_version: number;
  }>('SELECT password_hash, security_version FROM users WHERE id = $1', [
    user.id,
  ]);
  const userRow = must(row.rows[0], 'expected user row');
  assert.ok(
    userRow.password_hash === HASH_1 || userRow.password_hash === HASH_2,
  );
  assert.equal(userRow.security_version, 0);
  assert.ok(await sessions.resolve(first.secret));
  assert.ok(await sessions.resolve(second.secret));
});

test('addPassword detects a session revoked while waiting', async () => {
  const user = await store.createUser(uniqueEmail('add-revoked'), null);
  const issued = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'google',
  });
  await sessions.revokeCurrent(issued.session);

  const outcome = await store.addPassword({
    userId: user.id,
    sessionId: issued.session.id,
    securityVersion: user.securityVersion,
    passwordHash: HASH_1,
    now: NOW,
  });
  assert.deepEqual(outcome, { outcome: 'session_changed' });
});

test('changePassword rotates security_version, revokes old sessions, and issues one winner under concurrency', async () => {
  const user = await store.createUser(uniqueEmail('change-race'), HASH_1);
  const first = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'google',
  });
  const second = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });
  const times = sessionTimes(NOW);
  const secretA = generateSessionSecret();
  const secretB = generateSessionSecret();

  const outcomes = await Promise.all([
    store.changePassword({
      userId: user.id,
      sessionId: first.session.id,
      securityVersion: user.securityVersion,
      observedPasswordHash: HASH_1,
      passwordHash: HASH_2,
      secretDigest: digestSessionSecret(secretA),
      deviceLabel: 'Windows',
      now: NOW,
      idleExpiresAt: times.idleExpiresAt,
      absoluteExpiresAt: times.absoluteExpiresAt,
    }),
    store.changePassword({
      userId: user.id,
      sessionId: second.session.id,
      securityVersion: user.securityVersion,
      observedPasswordHash: HASH_1,
      passwordHash: HASH_3,
      secretDigest: digestSessionSecret(secretB),
      deviceLabel: 'Linux',
      now: NOW,
      idleExpiresAt: times.idleExpiresAt,
      absoluteExpiresAt: times.absoluteExpiresAt,
    }),
  ]);

  assert.deepEqual(outcomes.map((result) => result.outcome).sort(), [
    'changed',
    'password_changed',
  ]);

  const winnerIndex = outcomes.findIndex(
    (result) => result.outcome === 'changed',
  );
  const winnerSecret = winnerIndex === 0 ? secretA : secretB;
  const loserSecret = winnerIndex === 0 ? secretB : secretA;

  assert.equal(await sessions.resolve(first.secret), null);
  assert.equal(await sessions.resolve(second.secret), null);
  assert.equal(await sessions.resolve(loserSecret), null);
  const resolved = await sessions.resolve(winnerSecret);
  assert.ok(resolved);
  assert.equal(resolved.session.signInMethod, 'password');
  assert.equal(resolved.user.securityVersion, 1);

  const oldRows = await servicePool.query<{ revocation_reason: string | null }>(
    'SELECT revocation_reason FROM user_sessions WHERE id IN ($1, $2)',
    [first.session.id, second.session.id],
  );
  assert.deepEqual(
    oldRows.rows.map((row) => row.revocation_reason),
    ['password_change', 'password_change'],
  );
});

test('changePassword detects logout-all version bump separately from password change', async () => {
  const user = await store.createUser(uniqueEmail('change-logout-all'), HASH_1);
  const issued = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });
  await sessions.revokeAll(user.id, 'sign_out_all');

  const times = sessionTimes(NOW);
  const outcome = await store.changePassword({
    userId: user.id,
    sessionId: issued.session.id,
    securityVersion: 0,
    observedPasswordHash: HASH_1,
    passwordHash: HASH_2,
    secretDigest: digestSessionSecret(generateSessionSecret()),
    deviceLabel: 'Windows',
    now: NOW,
    idleExpiresAt: times.idleExpiresAt,
    absoluteExpiresAt: times.absoluteExpiresAt,
  });
  assert.deepEqual(outcome, { outcome: 'session_changed' });
});
