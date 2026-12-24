import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import {
  GOOGLE_ATTEMPT_TTL_MS,
  GOOGLE_COMPLETION_TTL_MS,
  GoogleAttemptService,
} from '../../src/auth/google-attempts.ts';
import type { GoogleIdentity } from '../../src/auth/google-oidc.ts';
import { PreAuthContextService } from '../../src/auth/pre-auth-context.ts';
import { digestSessionSecret, SessionService } from '../../src/auth/session.ts';
import { createServicePool } from '../../src/db/pool.ts';
import { PgServiceStore } from '../../src/db/service/store.ts';
import { HttpError } from '../../src/http/errors.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BASE = new Date('2026-01-01T00:00:00.000Z');
const FLOW_KEY = Buffer.alloc(32, 11);
const IDENTITY: GoogleIdentity = {
  issuer: 'https://accounts.google.com',
  subject: 'google-sub-attempt-test',
  email: 'attempt@example.com',
  emailVerified: true,
  name: 'Attempt User',
};

const logger = createLoggerFactory({
  level: 'error',
  environment: 'test',
  version: 'test',
  transports: [createMemoryTransport()],
}).create();

let servicePool: pg.Pool;
let store: PgServiceStore;
let secondStore: PgServiceStore;
let now = BASE;
let attempts: GoogleAttemptService;
let secondAttempts: GoogleAttemptService;
let contexts: PreAuthContextService;
let sessions: SessionService;
let counter = 0;

function uniqueEmail(label: string): string {
  counter += 1;
  return `attempt-db-${process.pid}-${counter}-${label}@example.com`;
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
  secondStore = new PgServiceStore(servicePool, logger);
  attempts = new GoogleAttemptService(store, FLOW_KEY, () => now);
  secondAttempts = new GoogleAttemptService(secondStore, FLOW_KEY, () => now);
  contexts = new PreAuthContextService(store, () => now);
  sessions = new SessionService(store, () => now);
});

after(async () => {
  await servicePool.end();
  await stopLocalTestDatabase();
});

test('B18: 3 attempts max per binding, 4th is 429, and expired attempts do not count', async () => {
  now = BASE;
  const ctx = await contexts.create();
  const contextDigest = digestSessionSecret(ctx.secret);

  const started = [];
  for (let i = 0; i < 3; i += 1) {
    started.push(
      await attempts.startAttempt({ kind: 'sign_in', contextDigest }),
    );
  }

  await assert.rejects(
    () => attempts.startAttempt({ kind: 'sign_in', contextDigest }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.statusCode === 429 &&
      error.code === 'GOOGLE_ATTEMPT_LIMIT',
  );

  // Plaintext state and verifier never exist in the database.
  const rows = await servicePool.query<{
    state_digest: string;
    encrypted_verifier: string;
  }>(
    'SELECT state_digest, encrypted_verifier FROM google_attempts WHERE context_digest = $1',
    [contextDigest],
  );
  assert.equal(rows.rowCount, 3);
  for (const [index, attempt] of started.entries()) {
    const matching = rows.rows.find(
      (row) => row.state_digest === attempt.stateDigest,
    );
    assert.ok(matching, `row ${index}`);
    assert.notEqual(matching.state_digest, attempt.state);
    assert.equal(
      matching.encrypted_verifier.includes(attempt.codeVerifier),
      false,
    );
  }

  // Advance past the 5-minute attempt TTL (while the 30-minute context is still live).
  now = new Date(BASE.getTime() + GOOGLE_ATTEMPT_TTL_MS);
  const afterExpiry = await attempts.startAttempt({
    kind: 'sign_in',
    contextDigest,
  });
  assert.equal(
    afterExpiry.expiresAt.getTime(),
    now.getTime() + GOOGLE_ATTEMPT_TTL_MS,
  );

  // Near context expiry, attempt lifetime is capped by the context deadline.
  now = new Date(BASE.getTime() + 28 * 60 * 1000);
  const capped = await attempts.startAttempt({
    kind: 'sign_in',
    contextDigest,
  });
  assert.equal(capped.expiresAt.getTime(), BASE.getTime() + 30 * 60 * 1000);
});

test('B18: cross-instance claim and completion consumption have one winner and isolate bindings', async () => {
  now = BASE;
  const ctxA = await contexts.create();
  const ctxB = await contexts.create();
  const digestA = digestSessionSecret(ctxA.secret);
  const digestB = digestSessionSecret(ctxB.secret);

  const attemptA = await attempts.startAttempt({
    kind: 'sign_in',
    contextDigest: digestA,
  });

  // Wrong binding gets invalid and does not consume the attempt.
  assert.deepEqual(
    await attempts.claimAttempt(attemptA.state, {
      kind: 'sign_in',
      contextDigest: digestB,
    }),
    { outcome: 'invalid' },
  );

  // Cross-instance concurrent claim produces exactly one winner.
  const claims = await Promise.all([
    attempts.claimAttempt(attemptA.state, {
      kind: 'sign_in',
      contextDigest: digestA,
    }),
    secondAttempts.claimAttempt(attemptA.state, {
      kind: 'sign_in',
      contextDigest: digestA,
    }),
  ]);
  const claimWinners = claims.filter((result) => result.outcome === 'claimed');
  const claimLosers = claims.filter((result) => result.outcome === 'invalid');
  assert.equal(claimWinners.length, 1);
  assert.equal(claimLosers.length, 1);
  if (claimWinners[0]?.outcome === 'claimed') {
    assert.equal(claimWinners[0].codeVerifier, attemptA.codeVerifier);
    assert.equal(claimWinners[0].nonce, attemptA.nonce);
  }

  // Seed an existing Google identity so observeLink captures it.
  const linkedUser = await store.createUser(uniqueEmail('linked'), null);
  await servicePool.query(
    `INSERT INTO google_identities (user_id, issuer, subject) VALUES ($1, $2, $3)`,
    [linkedUser.id, IDENTITY.issuer, IDENTITY.subject],
  );

  const published = await attempts.publishCompletion({
    stateDigest: attemptA.stateDigest,
    identity: IDENTITY,
    observeLink: true,
  });
  assert.ok(published);
  assert.equal(
    published.expiresAt.getTime(),
    now.getTime() + GOOGLE_COMPLETION_TTL_MS,
  );

  // Wrong binding consume returns invalid without proof data.
  assert.deepEqual(
    await attempts.consumeCompletion(published.completionId, {
      kind: 'sign_in',
      contextDigest: digestB,
    }),
    { outcome: 'invalid' },
  );

  // Cross-instance concurrent consume has exactly one winner.
  const consumes = await Promise.all([
    attempts.consumeCompletion(published.completionId, {
      kind: 'sign_in',
      contextDigest: digestA,
    }),
    secondAttempts.consumeCompletion(published.completionId, {
      kind: 'sign_in',
      contextDigest: digestA,
    }),
  ]);
  const consumeWinners = consumes.filter(
    (result) => result.outcome === 'consumed',
  );
  const consumeLosers = consumes.filter(
    (result) => result.outcome === 'invalid',
  );
  assert.equal(consumeWinners.length, 1);
  assert.equal(consumeLosers.length, 1);
  if (consumeWinners[0]?.outcome === 'consumed') {
    assert.deepEqual(consumeWinners[0].proof, {
      identity: IDENTITY,
      observedLink: { userId: linkedUser.id, revision: 0 },
    });
  }
});

test('B18: link binding requires exact live session and google_link_revision', async () => {
  now = BASE;
  const user = await store.createUser(uniqueEmail('link-binding'), null);
  const first = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });
  const otherSession = await sessions.issue({
    userId: user.id,
    securityVersion: user.securityVersion,
    signInMethod: 'password',
  });

  const started = await attempts.startAttempt({
    kind: 'link',
    sessionId: first.session.id,
    userId: user.id,
    securityVersion: user.securityVersion,
    linkRevision: user.googleLinkRevision,
  });

  // Wrong session binding cannot claim.
  assert.deepEqual(
    await attempts.claimAttempt(started.state, {
      kind: 'link',
      sessionId: otherSession.session.id,
      userId: user.id,
    }),
    { outcome: 'invalid' },
  );

  // Revision bump invalidates claim.
  await servicePool.query(
    `UPDATE users SET google_link_revision = google_link_revision + 1 WHERE id = $1`,
    [user.id],
  );
  assert.deepEqual(
    await attempts.claimAttempt(started.state, {
      kind: 'link',
      sessionId: first.session.id,
      userId: user.id,
    }),
    { outcome: 'revision_changed' },
  );

  // Start a new attempt at revision 1, claim it, publish completion, then revoke session before consume.
  const second = await attempts.startAttempt({
    kind: 'link',
    sessionId: first.session.id,
    userId: user.id,
    securityVersion: user.securityVersion,
    linkRevision: 1,
  });
  const claimed = await attempts.claimAttempt(second.state, {
    kind: 'link',
    sessionId: first.session.id,
    userId: user.id,
  });
  assert.equal(claimed.outcome, 'claimed');

  const published = await attempts.publishCompletion({
    stateDigest: second.stateDigest,
    identity: { ...IDENTITY, subject: 'google-sub-link-2' },
    observeLink: false,
  });
  assert.ok(published);

  await sessions.revokeCurrent(first.session);
  assert.deepEqual(
    await attempts.consumeCompletion(published.completionId, {
      kind: 'link',
      sessionId: first.session.id,
      userId: user.id,
      securityVersion: user.securityVersion,
      linkRevision: 1,
    }),
    { outcome: 'session_invalid' },
  );
});
