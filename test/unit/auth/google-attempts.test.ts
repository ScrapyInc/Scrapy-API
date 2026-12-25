import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  decryptPkceVerifier,
  encryptPkceVerifier,
  GOOGLE_ATTEMPT_TTL_MS,
  GOOGLE_COMPLETION_TTL_MS,
  GoogleAttemptService,
  type GoogleAttemptStore,
} from '../../../src/auth/google-attempts.ts';
import {
  digestSessionSecret,
  generateSessionSecret,
} from '../../../src/auth/session.ts';
import type {
  ClaimGoogleAttemptOutcome,
  ConsumeGoogleCompletionOutcome,
  CreateGoogleAttemptInput,
  CreateGoogleAttemptOutcome,
  PublishGoogleCompletionOutcome,
} from '../../../src/db/service/types.ts';
import { HttpError } from '../../../src/http/errors.ts';
import { must } from '../../helpers/assert.ts';

const NOW = new Date('2026-12-09T10:00:00.000Z');
const FLOW_KEY = Buffer.alloc(32, 9);
const OTHER_KEY = Buffer.alloc(32, 10);

async function expectHttpError(
  fn: () => unknown,
  statusCode: number,
  code: string,
): Promise<HttpError> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof HttpError,
    `Expected HttpError, got ${String(caught)}`,
  );
  assert.equal(caught.statusCode, statusCode);
  assert.equal(caught.code, code);
  return caught;
}

test('B18: PKCE verifier encryption binds AES-256-GCM AAD to stateDigest and fails closed with 503 on tamper', async () => {
  const verifier = generateSessionSecret();
  const stateDigest = digestSessionSecret(generateSessionSecret());
  const otherStateDigest = digestSessionSecret(generateSessionSecret());

  const encrypted = encryptPkceVerifier(verifier, stateDigest, FLOW_KEY);
  assert.equal(encrypted.includes(verifier), false);
  assert.equal(decryptPkceVerifier(encrypted, stateDigest, FLOW_KEY), verifier);

  await expectHttpError(
    () => decryptPkceVerifier(encrypted, otherStateDigest, FLOW_KEY),
    503,
    'SERVICE_UNAVAILABLE',
  );
  await expectHttpError(
    () => decryptPkceVerifier(encrypted, stateDigest, OTHER_KEY),
    503,
    'SERVICE_UNAVAILABLE',
  );

  const raw = Buffer.from(encrypted, 'base64url');
  raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 0xff;
  await expectHttpError(
    () => decryptPkceVerifier(raw.toString('base64url'), stateDigest, FLOW_KEY),
    503,
    'SERVICE_UNAVAILABLE',
  );
  await expectHttpError(
    () => decryptPkceVerifier('short', stateDigest, FLOW_KEY),
    503,
    'SERVICE_UNAVAILABLE',
  );
});

test('B18: GoogleAttemptService generates independent secrets, stores digests/ciphertexts, and maps errors', async () => {
  const createdInputs: CreateGoogleAttemptInput[] = [];
  let createOutcome: CreateGoogleAttemptOutcome = {
    outcome: 'created',
    expiresAt: new Date(NOW.getTime() + GOOGLE_ATTEMPT_TTL_MS),
  };
  let claimOutcome: ClaimGoogleAttemptOutcome = { outcome: 'invalid' };
  let publishOutcome: PublishGoogleCompletionOutcome = {
    outcome: 'published',
    expiresAt: new Date(NOW.getTime() + GOOGLE_COMPLETION_TTL_MS),
  };
  let consumeOutcome: ConsumeGoogleCompletionOutcome = { outcome: 'invalid' };
  let claimCalls = 0;
  let consumeCalls = 0;

  const store: GoogleAttemptStore = {
    createGoogleAttempt: (input) => {
      createdInputs.push(input);
      return Promise.resolve(createOutcome);
    },
    claimGoogleAttempt: () => {
      claimCalls += 1;
      return Promise.resolve(claimOutcome);
    },
    publishGoogleCompletion: () => Promise.resolve(publishOutcome),
    consumeGoogleCompletion: () => {
      consumeCalls += 1;
      return Promise.resolve(consumeOutcome);
    },
    deleteGoogleAttempt: () => Promise.resolve(),
  };

  const service = new GoogleAttemptService(store, FLOW_KEY, () => NOW);
  const started = await service.startAttempt({
    kind: 'sign_in',
    contextDigest: 'ctx-digest',
  });

  assert.match(started.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(started.nonce, /^[A-Za-z0-9_-]{43}$/);
  assert.match(started.codeVerifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(
    new Set([started.state, started.nonce, started.codeVerifier]).size,
    3,
  );
  assert.equal(started.stateDigest, digestSessionSecret(started.state));
  const created = must(createdInputs[0], 'expected created attempt input');
  assert.equal(created.stateDigest, started.stateDigest);
  assert.equal(created.encryptedVerifier.includes(started.codeVerifier), false);
  assert.equal(
    decryptPkceVerifier(
      created.encryptedVerifier,
      started.stateDigest,
      FLOW_KEY,
    ),
    started.codeVerifier,
  );

  // Malformed state/completion tokens skip DB calls.
  assert.deepEqual(
    await service.claimAttempt('bad-state', {
      kind: 'sign_in',
      contextDigest: 'ctx-digest',
    }),
    { outcome: 'invalid' },
  );
  assert.deepEqual(
    await service.consumeCompletion('bad-completion', {
      kind: 'sign_in',
      contextDigest: 'ctx-digest',
    }),
    { outcome: 'invalid' },
  );
  assert.equal(claimCalls, 0);
  assert.equal(consumeCalls, 0);

  claimOutcome = {
    outcome: 'claimed',
    nonce: started.nonce,
    encryptedVerifier: created.encryptedVerifier,
    linkRevision: null,
    expiresAt: started.expiresAt,
  };
  const claimed = await service.claimAttempt(started.state, {
    kind: 'sign_in',
    contextDigest: 'ctx-digest',
  });
  assert.equal(claimed.outcome, 'claimed');
  assert.equal(claimed.codeVerifier, started.codeVerifier);
  assert.equal(claimed.nonce, started.nonce);

  for (const [outcome, status, code] of [
    [{ outcome: 'limit_exceeded' }, 429, 'GOOGLE_ATTEMPT_LIMIT'],
    [{ outcome: 'context_invalid' }, 403, 'FORBIDDEN'],
    [{ outcome: 'session_invalid' }, 401, 'UNAUTHORIZED'],
    [{ outcome: 'revision_changed' }, 400, 'GOOGLE_FLOW_INVALID'],
  ] as const) {
    createOutcome = outcome;
    await expectHttpError(
      () =>
        service.startAttempt({ kind: 'sign_in', contextDigest: 'ctx-digest' }),
      status,
      code,
    );
  }

  publishOutcome = { outcome: 'invalid' };
  assert.equal(
    await service.publishCompletion({
      stateDigest: started.stateDigest,
      identity: {
        issuer: 'https://accounts.google.com',
        subject: 'sub-1',
        emailVerified: true,
      },
      observeLink: true,
    }),
    null,
  );

  consumeOutcome = {
    outcome: 'consumed',
    proof: {
      identity: {
        issuer: 'https://accounts.google.com',
        subject: 'sub-1',
        emailVerified: true,
      },
      observedLink: null,
    },
  };
  const consumed = await service.consumeCompletion(generateSessionSecret(), {
    kind: 'sign_in',
    contextDigest: 'ctx-digest',
  });
  assert.equal(consumed.outcome, 'consumed');
});
