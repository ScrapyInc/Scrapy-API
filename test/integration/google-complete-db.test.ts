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
  sessionTimes,
} from '../../src/auth/session.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const NOW = new Date('2026-01-01T00:00:00.000Z');
const FLOW_KEY = Buffer.alloc(32, 13);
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
let counter = 0;

function uniqueName(prefix: string): string {
  counter += 1;
  return `${prefix}-${process.pid}-${counter}`;
}

async function createCompletion(identity: GoogleIdentity): Promise<{
  contextDigest: string;
  completionDigest: string;
  stateDigest: string;
}> {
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
    identity,
    observeLink: true,
  });
  assert.ok(published);
  return {
    contextDigest,
    completionDigest: digestSessionSecret(published.completionId),
    stateDigest: started.stateDigest,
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
  attempts = new GoogleAttemptService(store, FLOW_KEY, () => NOW);
  contexts = new PreAuthContextService(store, () => NOW);
});

after(async () => {
  await servicePool.end();
  await stopLocalTestDatabase();
});

test('B21: two concurrent completions with one subject produce one signed_up, one flow_invalid, and one user (same or different email)', async () => {
  const subjectSameEmail = uniqueName('sub-same');
  const emailSame = `${subjectSameEmail}@example.com`;
  const c1 = await createCompletion({
    issuer: 'https://accounts.google.com',
    subject: subjectSameEmail,
    email: emailSame,
    emailVerified: true,
    name: 'Race One',
  });
  const c2 = await createCompletion({
    issuer: 'https://accounts.google.com',
    subject: subjectSameEmail,
    email: emailSame,
    emailVerified: true,
    name: 'Race Two',
  });
  const times = sessionTimes(NOW);

  const sameOutcomes = await Promise.all([
    store.completeGoogleSignIn({
      completionDigest: c1.completionDigest,
      contextDigest: c1.contextDigest,
      secretDigest: digestSessionSecret(generateSessionSecret()),
      deviceLabel: 'Windows',
      now: NOW,
      idleExpiresAt: times.idleExpiresAt,
      absoluteExpiresAt: times.absoluteExpiresAt,
    }),
    store.completeGoogleSignIn({
      completionDigest: c2.completionDigest,
      contextDigest: c2.contextDigest,
      secretDigest: digestSessionSecret(generateSessionSecret()),
      deviceLabel: 'Linux',
      now: NOW,
      idleExpiresAt: times.idleExpiresAt,
      absoluteExpiresAt: times.absoluteExpiresAt,
    }),
  ]);
  assert.deepEqual(sameOutcomes.map((result) => result.outcome).sort(), [
    'flow_invalid',
    'signed_up',
  ]);

  // Different emails for the same subject also leave exactly one user (savepoint rollback!).
  const subjectDiffEmail = uniqueName('sub-diff');
  const d1 = await createCompletion({
    issuer: 'https://accounts.google.com',
    subject: subjectDiffEmail,
    email: `${subjectDiffEmail}-a@example.com`,
    emailVerified: true,
  });
  const d2 = await createCompletion({
    issuer: 'https://accounts.google.com',
    subject: subjectDiffEmail,
    email: `${subjectDiffEmail}-b@example.com`,
    emailVerified: true,
  });
  const diffOutcomes = await Promise.all([
    store.completeGoogleSignIn({
      completionDigest: d1.completionDigest,
      contextDigest: d1.contextDigest,
      secretDigest: digestSessionSecret(generateSessionSecret()),
      deviceLabel: 'Windows',
      now: NOW,
      idleExpiresAt: times.idleExpiresAt,
      absoluteExpiresAt: times.absoluteExpiresAt,
    }),
    store.completeGoogleSignIn({
      completionDigest: d2.completionDigest,
      contextDigest: d2.contextDigest,
      secretDigest: digestSessionSecret(generateSessionSecret()),
      deviceLabel: 'Linux',
      now: NOW,
      idleExpiresAt: times.idleExpiresAt,
      absoluteExpiresAt: times.absoluteExpiresAt,
    }),
  ]);
  assert.deepEqual(diffOutcomes.map((result) => result.outcome).sort(), [
    'flow_invalid',
    'signed_up',
  ]);

  const usersForDiff = await servicePool.query(
    'SELECT 1 FROM users WHERE email IN ($1, $2)',
    [`${subjectDiffEmail}-a@example.com`, `${subjectDiffEmail}-b@example.com`],
  );
  assert.equal(usersForDiff.rowCount, 1);
});

test('B21: Google completion vs password signup email race has one success and one 409 conflict', async () => {
  const email = `${uniqueName('race-pw-google')}@example.com`;
  const subject = uniqueName('sub-pw-google');
  const googleCompletion = await createCompletion({
    issuer: 'https://accounts.google.com',
    subject,
    email,
    emailVerified: true,
  });
  const pwCtx = await contexts.create();
  const times = sessionTimes(NOW);

  const [googleResult, pwResult] = await Promise.all([
    store.completeGoogleSignIn({
      completionDigest: googleCompletion.completionDigest,
      contextDigest: googleCompletion.contextDigest,
      secretDigest: digestSessionSecret(generateSessionSecret()),
      deviceLabel: 'Windows',
      now: NOW,
      idleExpiresAt: times.idleExpiresAt,
      absoluteExpiresAt: times.absoluteExpiresAt,
    }),
    store.signupWithPassword({
      email,
      passwordHash: HASH,
      fullName: 'Password Racer',
      contextDigest: digestSessionSecret(pwCtx.secret),
      secretDigest: digestSessionSecret(generateSessionSecret()),
      deviceLabel: 'Linux',
      now: NOW,
      idleExpiresAt: times.idleExpiresAt,
      absoluteExpiresAt: times.absoluteExpiresAt,
    }),
  ]);

  const outcomes = [googleResult.outcome, pwResult.outcome].sort();
  assert.ok(
    (outcomes[0] === 'email_conflict' && outcomes[1] === 'signed_up') ||
      (outcomes[0] === 'created' && outcomes[1] === 'email_in_use'),
    `Unexpected race outcomes: ${JSON.stringify(outcomes)}`,
  );

  const users = await servicePool.query(
    'SELECT 1 FROM users WHERE email = $1',
    [email],
  );
  assert.equal(users.rowCount, 1);
});

test('B19/B21: expected 4xx consumes completion, whereas unexpected 5xx rolls back consumption too', async () => {
  const unverified = await createCompletion({
    issuer: 'https://accounts.google.com',
    subject: uniqueName('sub-4xx'),
    email: 'nope@example.com',
    emailVerified: false,
  });
  const times = sessionTimes(NOW);

  const first = await store.completeGoogleSignIn({
    completionDigest: unverified.completionDigest,
    contextDigest: unverified.contextDigest,
    secretDigest: digestSessionSecret(generateSessionSecret()),
    deviceLabel: 'Windows',
    now: NOW,
    idleExpiresAt: times.idleExpiresAt,
    absoluteExpiresAt: times.absoluteExpiresAt,
  });
  assert.equal(first.outcome, 'email_required');

  // Completion row was consumed inside the committed transaction.
  const remaining = await servicePool.query(
    'SELECT 1 FROM google_attempts WHERE state_digest = $1',
    [unverified.stateDigest],
  );
  assert.equal(remaining.rowCount, 0);

  // Unexpected 5xx (e.g. duplicate session secret_digest unique constraint violation during insert)
  // must roll back the entire transaction, preserving the completion row!
  const dupSecretDigest = digestSessionSecret(generateSessionSecret());
  const holder = await store.createUser(
    `${uniqueName('dup-secret')}@example.com`,
    HASH,
  );
  await store.createSession({
    userId: holder.id,
    secretDigest: dupSecretDigest,
    securityVersion: 0,
    signInMethod: 'password',
    deviceLabel: 'Windows',
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: times.idleExpiresAt,
    absoluteExpiresAt: times.absoluteExpiresAt,
  });

  const valid = await createCompletion({
    issuer: 'https://accounts.google.com',
    subject: uniqueName('sub-5xx'),
    email: `${uniqueName('rollback')}@example.com`,
    emailVerified: true,
  });

  await assert.rejects(
    () =>
      store.completeGoogleSignIn({
        completionDigest: valid.completionDigest,
        contextDigest: valid.contextDigest,
        secretDigest: dupSecretDigest,
        deviceLabel: 'Windows',
        now: NOW,
        idleExpiresAt: times.idleExpiresAt,
        absoluteExpiresAt: times.absoluteExpiresAt,
      }),
    (error: unknown) => error instanceof HttpError && error.statusCode === 503,
  );

  // Because the whole transaction rolled back, the completion attempt still exists and can succeed.
  const retry = await store.completeGoogleSignIn({
    completionDigest: valid.completionDigest,
    contextDigest: valid.contextDigest,
    secretDigest: digestSessionSecret(generateSessionSecret()),
    deviceLabel: 'Windows',
    now: NOW,
    idleExpiresAt: times.idleExpiresAt,
    absoluteExpiresAt: times.absoluteExpiresAt,
  });
  assert.equal(retry.outcome, 'signed_up');
});
