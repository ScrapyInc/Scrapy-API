import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { PreAuthContextService } from '../../src/auth/pre-auth-context.ts';
import {
  digestSessionSecret,
  generateSessionSecret,
  SessionService,
  sessionTimes,
} from '../../src/auth/session.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import type { User } from '../../src/db/service/types.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { must } from '../helpers/assert.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BASE = new Date('2026-01-01T00:00:00.000Z');
const logger = createLoggerFactory({
  level: 'error',
  environment: 'test',
  version: 'test',
  transports: [createMemoryTransport()],
}).create();

let servicePool: pg.Pool;
let store: PgServiceStore;
let now: Date;
let service: SessionService;
let counter = 0;

async function newUser(): Promise<User> {
  counter += 1;
  return store.createUser(
    `session-db-${process.pid}-${counter}@example.com`,
    null,
  );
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
  now = BASE;
  service = new SessionService(store, () => now);
});

after(async () => {
  await servicePool.end();
  await stopLocalTestDatabase();
});

test('a session resolves only with its own secret and stores a digest', async () => {
  const user = await newUser();
  const issued = await service.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  });

  const resolved = must(
    await service.resolve(issued.secret),
    'expected resolved session',
  );
  assert.equal(resolved.user.id, user.id);
  assert.equal(resolved.session.id, issued.session.id);
  assert.equal(resolved.session.deviceLabel, 'Windows');
  assert.equal(
    resolved.session.idleExpiresAt.getTime(),
    BASE.getTime() + 7 * 24 * 60 * 60 * 1000,
  );
  assert.equal(
    resolved.session.absoluteExpiresAt.getTime(),
    BASE.getTime() + 30 * 24 * 60 * 60 * 1000,
  );

  assert.equal(await service.resolve(generateSessionSecret()), null);
  assert.equal(await service.resolve('not-a-session-secret'), null);

  const stored = await servicePool.query<{ secret_digest: string }>(
    'SELECT secret_digest FROM user_sessions WHERE id = $1',
    [issued.session.id],
  );
  const storedDigest = must(
    stored.rows[0],
    'expected session digest row',
  ).secret_digest;
  assert.equal(storedDigest, digestSessionSecret(issued.secret));
  assert.equal(storedDigest.length, 64);
  assert.notEqual(storedDigest, issued.secret);
});

test('idle and absolute expiry both invalidate resolution', async () => {
  now = BASE;
  const user = await newUser();
  const issued = await service.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });

  now = new Date(BASE.getTime() + 7 * 24 * 60 * 60 * 1000 - 1);
  assert.ok(await service.resolve(issued.secret));

  now = new Date(BASE.getTime() + 7 * 24 * 60 * 60 * 1000);
  assert.equal(await service.resolve(issued.secret), null);

  const absoluteSecret = generateSessionSecret();
  await store.createSession({
    userId: user.id,
    secretDigest: digestSessionSecret(absoluteSecret),
    securityVersion: user.securityVersion,
    signInMethod: 'password',
    deviceLabel: null,
    createdAt: BASE,
    lastActivityAt: BASE,
    idleExpiresAt: new Date(BASE.getTime() + 31 * 24 * 60 * 60 * 1000),
    absoluteExpiresAt: new Date(BASE.getTime() + 30 * 24 * 60 * 60 * 1000),
  });
  now = new Date(BASE.getTime() + 30 * 24 * 60 * 60 * 1000);
  assert.equal(await service.resolve(absoluteSecret), null);

  now = BASE;
});

test('a security-version mismatch hides the session and its listing', async () => {
  now = BASE;
  const user = await newUser();
  const issued = await service.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });

  await servicePool.query(
    'UPDATE users SET security_version = security_version + 1 WHERE id = $1',
    [user.id],
  );
  assert.equal(await service.resolve(issued.secret), null);
  assert.deepEqual(await service.list(user.id), []);
});

test('renewal is throttled, extends idle, and caps at the absolute deadline', async () => {
  now = BASE;
  const user = await newUser();
  const issued = await service.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });

  now = new Date(BASE.getTime() + 60_000);
  const throttled = await service.renew(issued.session);
  assert.equal(throttled?.extended, false);

  now = new Date(BASE.getTime() + 5 * 60 * 1000);
  const resolved = await service.resolve(issued.secret);
  assert.ok(resolved);
  const renewed = must(
    await service.renew(resolved.session),
    'expected renewed session',
  );
  assert.equal(renewed.extended, true);
  assert.equal(renewed.session.lastActivityAt.getTime(), now.getTime());
  assert.equal(
    renewed.session.idleExpiresAt.getTime(),
    now.getTime() + 7 * 24 * 60 * 60 * 1000,
  );

  // A row whose absolute deadline is closer than the next idle window.
  const secret = generateSessionSecret();
  const near = new Date(now.getTime() + 60_000);
  const direct = await store.createSession({
    userId: user.id,
    secretDigest: digestSessionSecret(secret),
    securityVersion: user.securityVersion,
    signInMethod: 'password',
    deviceLabel: 'Linux',
    createdAt: BASE,
    lastActivityAt: new Date(now.getTime() - 5 * 60 * 1000),
    idleExpiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    absoluteExpiresAt: near,
  });
  const capped = must(await service.renew(direct), 'expected capped session');
  assert.equal(capped.extended, true);
  assert.equal(capped.session.idleExpiresAt.getTime(), near.getTime());
});

test('revocation is idempotent and never crosses users', async () => {
  now = BASE;
  const user = await newUser();
  const other = await newUser();
  const issued = await service.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });

  assert.equal(
    await service.revokeOwned(issued.session.id, other.id),
    'not_found',
  );
  assert.deepEqual(await service.list(user.id), [issued.session]);

  assert.equal(await service.revokeCurrent(issued.session), 'revoked');
  assert.equal(await service.resolve(issued.secret), null);
  assert.equal(await service.revokeCurrent(issued.session), 'already_revoked');
  assert.equal(await service.revokeOwned(randomUUID(), user.id), 'not_found');
});

test('revokeAll bumps the version and invalidates every cookie', async () => {
  now = BASE;
  const user = await newUser();
  const first = await service.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });
  const second = await service.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'google',
  });

  await service.revokeAll(user.id, 'password_change');

  assert.equal(await service.resolve(first.secret), null);
  assert.equal(await service.resolve(second.secret), null);
  assert.deepEqual(await service.list(user.id), []);

  const updated = await servicePool.query<{ security_version: number }>(
    'SELECT security_version FROM users WHERE id = $1',
    [user.id],
  );
  const updatedUser = must(updated.rows[0], 'expected updated user row');
  assert.equal(updatedUser.security_version, 1);
});

test('the live device list is ordered by latest activity and excludes dead sessions', async () => {
  now = BASE;
  const user = await newUser();
  const first = await service.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0)',
  });
  now = new Date(BASE.getTime() + 60_000);
  const second = await service.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'google',
    userAgent: 'Mozilla/5.0 (iPhone)',
  });
  now = new Date(BASE.getTime() + 120_000);
  const third = await service.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
  });

  const listed = await service.list(user.id);
  assert.deepEqual(
    listed.map((session) => session.id),
    [third.session.id, second.session.id, first.session.id],
  );
  assert.deepEqual(
    listed.map((session) => session.deviceLabel),
    ['Linux', 'iPhone', 'Windows'],
  );

  await service.revokeCurrent(first.session);
  const afterRevoke = await service.list(user.id);
  assert.equal(afterRevoke.length, 2);
  assert.equal(
    afterRevoke.some((session) => session.id === first.session.id),
    false,
  );
});

test('session times stay fixed for direct inserts', () => {
  const times = sessionTimes(BASE);
  assert.equal(
    times.idleExpiresAt.getTime() - times.createdAt.getTime(),
    7 * 24 * 60 * 60 * 1000,
  );
  assert.equal(
    times.absoluteExpiresAt.getTime() - times.createdAt.getTime(),
    30 * 24 * 60 * 60 * 1000,
  );
});

test('a pre-auth context lives for 30 minutes and is consumed once', async () => {
  now = BASE;
  const contexts = new PreAuthContextService(store, () => now);
  const created = await contexts.create();

  const stored = await servicePool.query<{
    secret_digest: string;
    expires_at: Date;
  }>(
    'SELECT secret_digest, expires_at FROM pre_auth_contexts WHERE secret_digest = $1',
    [digestSessionSecret(created.secret)],
  );
  assert.equal(stored.rowCount, 1);
  const storedContext = must(stored.rows[0], 'expected stored context');
  assert.equal(
    storedContext.secret_digest,
    digestSessionSecret(created.secret),
  );
  assert.equal(
    new Date(storedContext.expires_at).getTime(),
    BASE.getTime() + 30 * 60 * 1000,
  );

  now = new Date(BASE.getTime() + 29 * 60 * 1000);
  assert.equal(await contexts.isLive(created.secret), true);
  assert.equal(await contexts.consume(created.secret), true);
  assert.equal(await contexts.isLive(created.secret), false);
  assert.equal(await contexts.consume(created.secret), false);

  const remaining = await servicePool.query(
    'SELECT 1 FROM pre_auth_contexts WHERE secret_digest = $1',
    [digestSessionSecret(created.secret)],
  );
  assert.equal(remaining.rowCount, 0);
});

test('an expired pre-auth context is neither live nor consumable', async () => {
  now = BASE;
  const contexts = new PreAuthContextService(store, () => now);
  const expired = await contexts.create();

  now = new Date(BASE.getTime() + 30 * 60 * 1000);
  assert.equal(await contexts.isLive(expired.secret), false);
  assert.equal(await contexts.consume(expired.secret), false);

  const stored = await servicePool.query(
    'SELECT 1 FROM pre_auth_contexts WHERE secret_digest = $1',
    [digestSessionSecret(expired.secret)],
  );
  assert.equal(stored.rowCount, 1);

  now = BASE;
});

test('hasGoogleIdentity reflects the unique identity row', async () => {
  const user = await newUser();
  assert.equal(await store.hasGoogleIdentity(user.id), false);

  await servicePool.query(
    `INSERT INTO google_identities (user_id, issuer, subject)
     VALUES ($1, 'https://accounts.google.com', $2)`,
    [user.id, `subject-${user.id}`],
  );
  assert.equal(await store.hasGoogleIdentity(user.id), true);

  const other = await newUser();
  assert.equal(await store.hasGoogleIdentity(other.id), false);
});
