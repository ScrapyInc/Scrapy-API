import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PreAuthContextService,
  type PreAuthContextStore,
} from '../../../src/auth/pre-auth-context.ts';
import {
  digestSessionSecret,
  isSessionSecret,
} from '../../../src/auth/session.ts';
import type { PreAuthContext } from '../../../src/db/service/types.ts';
import { CONTEXT_TTL_MS } from '../../../src/http/cookies.ts';
import { must } from '../../helpers/assert.ts';

const NOW = new Date('2026-12-09T10:00:00.000Z');

function fakeStore(
  overrides: Partial<PreAuthContextStore> = {},
): PreAuthContextStore {
  return {
    createPreAuthContext: () => Promise.resolve(),
    findPreAuthContext: () => Promise.resolve(null),
    findPreAuthContextRecord: () => Promise.resolve(null),
    consumePreAuthContext: () => Promise.resolve(false),
    ...overrides,
  };
}

test('creating a context stores only the digest with a 30-minute expiry', async () => {
  const captured: { value: { digest: string; expiresAt: Date } | undefined } = {
    value: undefined,
  };
  const service = new PreAuthContextService(
    fakeStore({
      createPreAuthContext: (secretDigest, expiresAt) => {
        captured.value = { digest: secretDigest, expiresAt };
        return Promise.resolve();
      },
    }),
    () => NOW,
  );

  const context = await service.create();
  assert.equal(context.secret.length, 43);
  assert.equal(isSessionSecret(context.secret), true);
  assert.equal(context.createdAt.getTime(), NOW.getTime());
  assert.equal(context.expiresAt.getTime(), NOW.getTime() + CONTEXT_TTL_MS);
  assert.equal(CONTEXT_TTL_MS, 30 * 60 * 1000);
  const created = must(captured.value, 'expected created context');
  assert.equal(created.digest, digestSessionSecret(context.secret));
  assert.notEqual(created.digest, context.secret);
  assert.equal(created.expiresAt.getTime(), context.expiresAt.getTime());
});

test('two contexts never share a secret', async () => {
  const service = new PreAuthContextService(fakeStore(), () => NOW);
  const first = await service.create();
  const second = await service.create();
  assert.notEqual(first.secret, second.secret);
});

test('liveness checks the digest against the current clock', async () => {
  const calls: Array<[string, Date]> = [];
  const live: PreAuthContext = {
    secretDigest: digestSessionSecret('c'.repeat(43)),
    expiresAt: new Date(NOW.getTime() + 60_000),
  };
  const service = new PreAuthContextService(
    fakeStore({
      findPreAuthContext: (secretDigest, now) => {
        calls.push([secretDigest, now]);
        return Promise.resolve(
          secretDigest === live.secretDigest ? live : null,
        );
      },
    }),
    () => NOW,
  );

  assert.equal(await service.isLive('c'.repeat(43)), true);
  assert.deepEqual(calls, [[live.secretDigest, NOW]]);

  assert.equal(await service.isLive('d'.repeat(43)), false);
  assert.equal(await service.isLive(null), false);
  assert.equal(await service.isLive('short'), false);
  assert.equal(calls.length, 2);
});

test('an expired context is not live and cannot be consumed', async () => {
  let consumed = 0;
  const service = new PreAuthContextService(
    fakeStore({
      findPreAuthContext: () => Promise.resolve(null),
      consumePreAuthContext: () => {
        consumed += 1;
        return Promise.resolve(false);
      },
    }),
    () => NOW,
  );

  assert.equal(await service.isLive('e'.repeat(43)), false);
  assert.equal(await service.consume('e'.repeat(43)), false);
  assert.equal(consumed, 1);
});

test('consumption is single-use and rejects malformed secrets without a query', async () => {
  let remaining = true;
  const store = fakeStore({
    consumePreAuthContext: (secretDigest) => {
      assert.equal(secretDigest, digestSessionSecret('f'.repeat(43)));
      if (!remaining) return Promise.resolve(false);
      remaining = false;
      return Promise.resolve(true);
    },
  });
  const service = new PreAuthContextService(store, () => NOW);

  assert.equal(await service.consume('f'.repeat(43)), true);
  assert.equal(await service.consume('f'.repeat(43)), false);
  assert.equal(await service.consume(null), false);
  assert.equal(await service.consume('too-short'), false);
});

test('status distinguishes live, expired, and missing contexts', async () => {
  const liveSecret = 'g'.repeat(43);
  const expiredSecret = 'h'.repeat(43);
  const records = new Map<string, PreAuthContext>([
    [
      digestSessionSecret(liveSecret),
      {
        secretDigest: digestSessionSecret(liveSecret),
        expiresAt: new Date(NOW.getTime() + 60_000),
      },
    ],
    [
      digestSessionSecret(expiredSecret),
      {
        secretDigest: digestSessionSecret(expiredSecret),
        expiresAt: new Date(NOW.getTime() - 60_000),
      },
    ],
  ]);
  const service = new PreAuthContextService(
    fakeStore({
      findPreAuthContextRecord: (secretDigest) =>
        Promise.resolve(records.get(secretDigest) ?? null),
    }),
    () => NOW,
  );

  assert.equal(await service.status(liveSecret), 'live');
  assert.equal(await service.status(expiredSecret), 'expired');
  assert.equal(await service.status('i'.repeat(43)), 'missing');
  assert.equal(await service.status('short'), 'missing');
});
