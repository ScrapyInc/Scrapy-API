import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import { GoogleAttemptService } from '../../src/auth/google-attempts.ts';
import type { GoogleIdentity } from '../../src/auth/google-oidc.ts';
import { PreAuthContextService } from '../../src/auth/pre-auth-context.ts';
import {
  digestSessionSecret,
  generateSessionSecret,
  SessionService,
  sessionTimes,
} from '../../src/auth/session.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { must } from '../helpers/assert.ts';
import { createStubSqlPool } from '../helpers/store-stubs.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const NOW = new Date('2026-01-01T00:00:00.000Z');
const FLOW_KEY = Buffer.alloc(32, 14);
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
let attempts: GoogleAttemptService;
let contexts: PreAuthContextService;
let sessions: SessionService;
let counter = 0;

function uniqueName(prefix: string): string {
  counter += 1;
  return `${prefix}-${process.pid}-${counter}`;
}

function storeWithQueryHook(
  beforeQuery: (sql: string) => void | Promise<void>,
): PgServiceStore {
  const pool = createStubSqlPool({
    async connect() {
      const client = await servicePool.connect();
      return {
        async query(sql, params) {
          await beforeQuery(sql);
          return params === undefined
            ? client.query(sql)
            : client.query(sql, [...params]);
        },
        release() {
          client.release();
        },
      };
    },
  });
  return new PgServiceStore(pool, logger);
}

async function createLinkCompletion(
  user: { id: string; securityVersion: number; googleLinkRevision: number },
  sessionId: string,
  identity: GoogleIdentity,
): Promise<string> {
  const started = await attempts.startAttempt({
    kind: 'link',
    sessionId,
    userId: user.id,
    securityVersion: user.securityVersion,
    linkRevision: user.googleLinkRevision,
  });
  const claimed = await attempts.claimAttempt(started.state, {
    kind: 'link',
    sessionId,
    userId: user.id,
  });
  assert.equal(claimed.outcome, 'claimed');
  const published = await attempts.publishCompletion({
    stateDigest: started.stateDigest,
    identity,
    observeLink: false,
  });
  assert.ok(published);
  return digestSessionSecret(published.completionId);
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
  attempts = new GoogleAttemptService(store, FLOW_KEY, () => NOW);
  contexts = new PreAuthContextService(store, () => NOW);
  sessions = new SessionService(store, () => NOW);
});

after(async () => {
  await servicePool.end();
  await stopLocalTestDatabase();
});

test('B22: concurrent competing link completions for one user or one subject have one winner', async () => {
  const user = await store.createUser(
    `${uniqueName('link-race')}@example.com`,
    HASH,
  );
  const s1 = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });
  const s2 = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });

  const c1 = await createLinkCompletion(user, s1.session.id, {
    issuer: 'https://accounts.google.com',
    subject: uniqueName('sub-race-a'),
    emailVerified: true,
  });
  const c2 = await createLinkCompletion(user, s2.session.id, {
    issuer: 'https://accounts.google.com',
    subject: uniqueName('sub-race-b'),
    emailVerified: true,
  });

  const firstLink = {
    completionDigest: c1,
    sessionId: s1.session.id,
    userId: user.id,
    securityVersion: user.securityVersion,
    now: NOW,
  };
  const failingStore = storeWithQueryHook((sql) => {
    if (sql.includes('SET google_link_revision = google_link_revision + 1')) {
      throw new Error('injected link failure');
    }
  });
  await assert.rejects(
    () => failingStore.completeGoogleLink(firstLink),
    (error: unknown) => error instanceof HttpError && error.statusCode === 503,
  );
  assert.equal(await store.hasGoogleIdentity(user.id), false);
  const preservedCompletion = await servicePool.query(
    'SELECT 1 FROM google_attempts WHERE completion_digest = $1',
    [c1],
  );
  assert.equal(preservedCompletion.rowCount, 1);

  const sameUserOutcomes = await Promise.all([
    store.completeGoogleLink(firstLink),
    store.completeGoogleLink({
      completionDigest: c2,
      sessionId: s2.session.id,
      userId: user.id,
      securityVersion: user.securityVersion,
      now: NOW,
    }),
  ]);
  assert.deepEqual(sameUserOutcomes.map((result) => result.outcome).sort(), [
    'flow_invalid',
    'linked',
  ]);

  // Two distinct users racing to claim the same Google subject -> one linked, one link_conflict.
  const userA = await store.createUser(
    `${uniqueName('user-a')}@example.com`,
    HASH,
  );
  const userB = await store.createUser(
    `${uniqueName('user-b')}@example.com`,
    HASH,
  );
  const sessA = await sessions.issue({
    userId: userA.id,
    securityVersion: userA.securityVersion,
    signInMethod: 'password',
  });
  const sessB = await sessions.issue({
    userId: userB.id,
    securityVersion: userB.securityVersion,
    signInMethod: 'password',
  });
  const sharedSubject = uniqueName('sub-shared');
  const compA = await createLinkCompletion(userA, sessA.session.id, {
    issuer: 'https://accounts.google.com',
    subject: sharedSubject,
    emailVerified: true,
  });
  const compB = await createLinkCompletion(userB, sessB.session.id, {
    issuer: 'https://accounts.google.com',
    subject: sharedSubject,
    emailVerified: true,
  });

  const crossUserOutcomes = await Promise.all([
    store.completeGoogleLink({
      completionDigest: compA,
      sessionId: sessA.session.id,
      userId: userA.id,
      securityVersion: userA.securityVersion,
      now: NOW,
    }),
    store.completeGoogleLink({
      completionDigest: compB,
      sessionId: sessB.session.id,
      userId: userB.id,
      securityVersion: userB.securityVersion,
      now: NOW,
    }),
  ]);
  assert.deepEqual(crossUserOutcomes.map((result) => result.outcome).sort(), [
    'link_conflict',
    'linked',
  ]);
});

test('B23: unlink rolls back atomically on injected DB error, and races cleanly with sign-in completion', async () => {
  const user = await store.createUser(
    `${uniqueName('unlink-race')}@example.com`,
    HASH,
  );
  const current = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'google',
  });
  const otherGoogle = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'google',
  });
  const passwordSess = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });
  const subject = uniqueName('sub-unlink-db');

  const linkCompletion = await createLinkCompletion(user, current.session.id, {
    issuer: 'https://accounts.google.com',
    subject,
    emailVerified: true,
  });
  const linked = await store.completeGoogleLink({
    completionDigest: linkCompletion,
    sessionId: current.session.id,
    userId: user.id,
    securityVersion: user.securityVersion,
    now: NOW,
  });
  assert.equal(linked.outcome, 'linked');

  // Inject a PostgreSQL failure during the final UPDATE user_sessions inside unlinkGoogle.
  const failingStore = storeWithQueryHook((sql) => {
    if (sql.includes("revocation_reason = 'google_unlink'")) {
      throw new Error('injected unlink failure');
    }
  });

  await assert.rejects(
    () =>
      failingStore.unlinkGoogle({
        userId: user.id,
        sessionId: current.session.id,
        securityVersion: user.securityVersion,
        now: NOW,
      }),
    (error: unknown) => error instanceof HttpError && error.statusCode === 503,
  );

  // Verify zero partial state change after rollback.
  assert.equal(await store.hasGoogleIdentity(user.id), true);
  assert.ok(await sessions.resolve(otherGoogle.secret));
  assert.ok(await sessions.resolve(current.secret));
  assert.ok(await sessions.resolve(passwordSess.secret));
  const revRow = await servicePool.query<{ google_link_revision: number }>(
    'SELECT google_link_revision FROM users WHERE id = $1',
    [user.id],
  );
  const revision = must(revRow.rows[0], 'expected revision row');
  assert.equal(revision.google_link_revision, 1);

  // Prepare a sign_in completion observing the active link, then race unlink vs sign_in completion.
  const ctx = await contexts.create();
  const contextDigest = digestSessionSecret(ctx.secret);
  const started = await attempts.startAttempt({
    kind: 'sign_in',
    contextDigest,
  });
  const claimed = await attempts.claimAttempt(started.state, {
    kind: 'sign_in',
    contextDigest,
  });
  assert.equal(claimed.outcome, 'claimed');
  const published = await attempts.publishCompletion({
    stateDigest: started.stateDigest,
    identity: {
      issuer: 'https://accounts.google.com',
      subject,
      emailVerified: true,
    },
    observeLink: true,
  });
  assert.ok(published);

  const times = sessionTimes(NOW);
  const signInSecret = generateSessionSecret();
  const unlinkHasUserLock = Promise.withResolvers<undefined>();
  const signInReachesUserLock = Promise.withResolvers<undefined>();
  const unlinkStore = storeWithQueryHook(async (sql) => {
    if (sql.includes("revocation_reason = 'google_unlink'")) {
      unlinkHasUserLock.resolve(undefined);
      await signInReachesUserLock.promise;
    }
  });
  const signInStore = storeWithQueryHook(async (sql) => {
    if (sql.includes('FROM users WHERE id = $1 FOR UPDATE')) {
      await unlinkHasUserLock.promise;
      signInReachesUserLock.resolve(undefined);
    }
  });

  // Both transactions reach the user lock with unlink holding it first.
  const [unlinkOutcome, signInOutcome] = await Promise.all([
    unlinkStore
      .unlinkGoogle({
        userId: user.id,
        sessionId: current.session.id,
        securityVersion: user.securityVersion,
        now: NOW,
      })
      .finally(() => {
        unlinkHasUserLock.resolve(undefined);
      }),
    signInStore
      .completeGoogleSignIn({
        completionDigest: digestSessionSecret(published.completionId),
        contextDigest,
        secretDigest: digestSessionSecret(signInSecret),
        deviceLabel: 'Windows',
        now: NOW,
        idleExpiresAt: times.idleExpiresAt,
        absoluteExpiresAt: times.absoluteExpiresAt,
      })
      .finally(() => {
        signInReachesUserLock.resolve(undefined);
      }),
  ]);
  assert.equal(unlinkOutcome.outcome, 'unlinked');
  assert.equal(signInOutcome.outcome, 'flow_invalid');
  assert.equal(await sessions.resolve(signInSecret), null);
  assert.equal(await store.hasGoogleIdentity(user.id), false);
  assert.equal(await sessions.resolve(otherGoogle.secret), null);
  assert.ok(await sessions.resolve(current.secret));
  assert.ok(await sessions.resolve(passwordSess.secret));
});
