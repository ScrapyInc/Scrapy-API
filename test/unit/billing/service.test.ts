import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createBillingService } from '../../../src/billing/service.ts';
import type {
  CreditMutationResult,
  CreditTransactionReason,
  Tier,
  User,
} from '../../../src/db/service/types.ts';
import { HttpError } from '../../../src/http/errors.ts';
import { must } from '../../helpers/assert.ts';
import {
  createStubServiceReader,
  createStubServiceStore,
} from '../../helpers/store-stubs.ts';

const TIERS: Tier[] = [
  {
    id: 'free',
    name: 'Free',
    dailySearchCap: 100,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 0,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  },
  {
    id: 'paid_starter',
    name: 'Starter',
    dailySearchCap: 10000,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 1000,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  },
  {
    id: 'paid_pro',
    name: 'Pro',
    dailySearchCap: null,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 8000,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  },
];

const USER: User = {
  id: 'user-1',
  email: 'dev@example.com',
  tierId: 'free',
  passwordHash: 'hash',
  securityVersion: 0,
  googleLinkRevision: 0,
  fullName: null,
  avatarUrl: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

interface AppliedCall {
  userId: string;
  amount: number;
  amountCents: number | null;
  reason: CreditTransactionReason;
  referenceId: string | null;
}

interface HarnessOptions {
  userExists?: boolean;
  initialBalance?: number;
}

function createHarness(options: HarnessOptions = {}) {
  const applied: AppliedCall[] = [];
  const references = new Map<
    string,
    { amount: number; amountCents: number | null }
  >();
  const balances = new Map<string, number>();
  if (options.initialBalance !== undefined) {
    balances.set(USER.id, options.initialBalance);
  }

  const store = createStubServiceStore({
    withSnapshot: (fn) =>
      fn(
        createStubServiceReader({
          findAllTiers: () => Promise.resolve(TIERS),
          findUserById: (id: string) =>
            Promise.resolve(
              options.userExists === false || id !== USER.id ? null : USER,
            ),
        }),
      ),
    applyCreditTransaction: (
      userId: string,
      amount: number,
      reason: CreditTransactionReason,
      referenceId: string | null,
      amountCents: number | null = null,
    ): Promise<CreditMutationResult> => {
      if (referenceId !== null) {
        const key = `${userId}:${reason}:${referenceId}`;
        const existing = references.get(key);
        if (existing) {
          if (
            existing.amount !== amount ||
            existing.amountCents !== amountCents
          ) {
            return Promise.reject(
              new HttpError(
                409,
                'PAYMENT_REFERENCE_CONFLICT',
                'Reference was already used for a different purchase',
              ),
            );
          }
          return Promise.reject(
            new HttpError(
              409,
              'DUPLICATE_TRANSACTION',
              'This transaction was already applied',
            ),
          );
        }
        references.set(key, { amount, amountCents });
      }

      const previousBalance = balances.get(userId) ?? 0;
      const newBalance = previousBalance + amount;
      balances.set(userId, newBalance);
      applied.push({ userId, amount, amountCents, reason, referenceId });

      return Promise.resolve({
        transaction: {
          id: `txn-${applied.length}`,
          userId,
          amount,
          amountCents,
          reason,
          referenceId,
          apiKeyId: null,
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
        previousBalance,
        newBalance,
      });
    },
  });

  return { store, applied, balances };
}

function expectHttpError(statusCode: number, code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.statusCode, statusCode);
    assert.equal(error.code, code);
    return true;
  };
}

test('getTiers returns the database tier catalog with caps intact', async () => {
  const { store } = createHarness();
  const service = createBillingService(store);

  const tiers = await service.getTiers();

  assert.deepEqual(
    tiers.map((tier) => [tier.id, tier.dailySearchCap, tier.monthlySearchCap]),
    [
      ['free', 100, null],
      ['paid_starter', 10000, null],
      ['paid_pro', null, null],
    ],
  );
  assert.ok(tiers.every((tier) => tier.creditPerSearch === 1));
});

test('topUpCredits adds the pack credits to the current balance', async () => {
  const { store, balances } = createHarness({ initialBalance: 500 });
  const service = createBillingService(store);

  const result = await service.topUpCredits({
    userId: USER.id,
    packId: 'pack_10usd',
  });

  assert.deepEqual(result, {
    developer_id: USER.id,
    previous_balance: 500,
    added_credits: 10000,
    new_balance: 10500,
    transaction_id: 'txn-1',
  });
  assert.equal(balances.get(USER.id), 10500);
});

test('topUpCredits writes a positive topup ledger entry tied to the pack', async () => {
  const { store, applied } = createHarness();
  const service = createBillingService(store);

  await service.topUpCredits({ userId: USER.id, packId: 'pack_50usd' });

  assert.equal(applied.length, 1);
  const entry = must(applied[0], 'expected applied entry');
  assert.equal(entry.userId, USER.id);
  assert.equal(entry.amount, 55000);
  assert.equal(entry.amountCents, 5000);
  assert.equal(entry.reason, 'topup');
  assert.ok(entry.referenceId?.startsWith('pack_50usd:'));
});

test('topUpCredits uses an explicit reference id for idempotency', async () => {
  const { store, applied } = createHarness();
  const service = createBillingService(store);

  await service.topUpCredits({
    userId: USER.id,
    packId: 'pack_10usd',
    referenceId: 'invoice-42',
  });

  const entry = must(applied[0], 'expected applied entry');
  assert.equal(entry.referenceId, 'invoice-42');
});

test('topUpCredits accepts amount_usd and credits when they match the pack', async () => {
  const { store, applied } = createHarness();
  const service = createBillingService(store);

  const result = await service.topUpCredits({
    userId: USER.id,
    packId: 'pack_100usd',
    amountUsd: 100,
    credits: 115000,
  });

  assert.equal(result.added_credits, 115000);
  assert.equal(result.new_balance, 115000);
  const entry = must(applied[0], 'expected applied entry');
  assert.equal(entry.amount, 115000);
  assert.equal(entry.amountCents, 10000);
});

test('topUpCredits rejects an unknown pack without touching the store', async () => {
  const { store, applied } = createHarness();
  const service = createBillingService(store);

  await assert.rejects(
    () => service.topUpCredits({ userId: USER.id, packId: 'pack_999usd' }),
    expectHttpError(400, 'INVALID_PACK'),
  );
  assert.equal(applied.length, 0);
});

test('topUpCredits rejects credits that do not match the pack', async () => {
  const { store, applied } = createHarness();
  const service = createBillingService(store);

  await assert.rejects(
    () =>
      service.topUpCredits({
        userId: USER.id,
        packId: 'pack_10usd',
        credits: 99999,
      }),
    expectHttpError(400, 'INVALID_CREDITS'),
  );
  assert.equal(applied.length, 0);
});

test('topUpCredits rejects zero or negative credits', async () => {
  const { store, applied } = createHarness();
  const service = createBillingService(store);

  await assert.rejects(
    () =>
      service.topUpCredits({
        userId: USER.id,
        packId: 'pack_10usd',
        credits: 0,
      }),
    expectHttpError(400, 'INVALID_CREDITS'),
  );
  await assert.rejects(
    () =>
      service.topUpCredits({
        userId: USER.id,
        packId: 'pack_10usd',
        credits: -100,
      }),
    expectHttpError(400, 'INVALID_CREDITS'),
  );
  assert.equal(applied.length, 0);
});

test('topUpCredits rejects an amount_usd that does not match the pack', async () => {
  const { store, applied } = createHarness();
  const service = createBillingService(store);

  await assert.rejects(
    () =>
      service.topUpCredits({
        userId: USER.id,
        packId: 'pack_10usd',
        amountUsd: 9.99,
      }),
    expectHttpError(400, 'INVALID_AMOUNT'),
  );
  assert.equal(applied.length, 0);
});

test('topUpCredits returns 404 and writes nothing for an unknown developer', async () => {
  const { store, applied } = createHarness({ userExists: false });
  const service = createBillingService(store);

  await assert.rejects(
    () =>
      service.topUpCredits({ userId: 'missing-user', packId: 'pack_10usd' }),
    expectHttpError(404, 'NOT_FOUND'),
  );
  assert.equal(applied.length, 0);
});

test('topUpCredits rejects a replayed reference id and credits the balance once', async () => {
  const { store, applied, balances } = createHarness();
  const service = createBillingService(store);
  const request = {
    userId: USER.id,
    packId: 'pack_10usd',
    referenceId: 'payment-1',
  };

  const first = await service.topUpCredits(request);
  await assert.rejects(
    () => service.topUpCredits(request),
    expectHttpError(409, 'DUPLICATE_TRANSACTION'),
  );

  assert.equal(first.new_balance, 10000);
  assert.equal(balances.get(USER.id), 10000);
  assert.equal(applied.length, 1);
  assert.equal(must(applied[0], 'expected applied entry').amountCents, 1000);
});

test('topUpCredits without a reference id generates a distinct reference per purchase', async () => {
  const { store, applied, balances } = createHarness();
  const service = createBillingService(store);

  await service.topUpCredits({ userId: USER.id, packId: 'pack_10usd' });
  await service.topUpCredits({ userId: USER.id, packId: 'pack_10usd' });

  assert.equal(applied.length, 2);
  const first = must(applied[0], 'entry 0');
  const second = must(applied[1], 'entry 1');
  assert.notEqual(first.referenceId, second.referenceId);
  assert.equal(balances.get(USER.id), 20000);
});

test('mockTopUpCredits adds pack credits and returns matching TopUpResult totals', async () => {
  const { store, balances } = createHarness({ initialBalance: 250 });
  const service = createBillingService(store);

  const result = await service.mockTopUpCredits({
    userId: USER.id,
    packId: 'pack_10usd',
  });

  assert.deepEqual(result, {
    developer_id: USER.id,
    previous_balance: 250,
    added_credits: 10000,
    new_balance: 10250,
    transaction_id: 'txn-1',
  });
  assert.equal(
    result.previous_balance + result.added_credits,
    result.new_balance,
  );
  assert.equal(balances.get(USER.id), 10250);
});

test('mockTopUpCredits writes mock_topup with mock:<uuid> when referenceId is omitted', async () => {
  const { store, applied } = createHarness();
  const service = createBillingService(store);

  await service.mockTopUpCredits({ userId: USER.id, packId: 'pack_50usd' });

  assert.equal(applied.length, 1);
  const entry = must(applied[0], 'expected applied entry');
  assert.equal(entry.userId, USER.id);
  assert.equal(entry.amount, 55000);
  assert.equal(entry.amountCents, 5000);
  assert.equal(entry.reason, 'mock_topup');
  assert.match(
    entry.referenceId ?? '',
    /^mock:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
});

test('mockTopUpCredits passes the exact referenceId when provided', async () => {
  const { store, applied } = createHarness();
  const service = createBillingService(store);

  await service.mockTopUpCredits({
    userId: USER.id,
    packId: 'pack_100usd',
    referenceId: '  console-topup-1  ',
  });

  assert.equal(applied.length, 1);
  const entry = must(applied[0], 'expected applied entry');
  assert.equal(entry.reason, 'mock_topup');
  assert.equal(entry.amountCents, 10000);
  assert.equal(entry.referenceId, '  console-topup-1  ');
});

test('mockTopUpCredits rejects an unknown pack with 400 INVALID_PACK', async () => {
  const { store, applied } = createHarness();
  const service = createBillingService(store);

  await assert.rejects(
    () => service.mockTopUpCredits({ userId: USER.id, packId: 'pack_unknown' }),
    expectHttpError(400, 'INVALID_PACK'),
  );
  assert.equal(applied.length, 0);
});

test('mockTopUpCredits without referenceId generates distinct references across calls', async () => {
  const { store, applied, balances } = createHarness();
  const service = createBillingService(store);

  await service.mockTopUpCredits({ userId: USER.id, packId: 'pack_10usd' });
  await service.mockTopUpCredits({ userId: USER.id, packId: 'pack_10usd' });

  assert.equal(applied.length, 2);
  const first = must(applied[0], 'entry 0');
  const second = must(applied[1], 'entry 1');
  assert.notEqual(first.referenceId, second.referenceId);
  assert.equal(balances.get(USER.id), 20000);
  assert.equal(first.amountCents, 1000);
  assert.equal(second.amountCents, 1000);
});

test('mockTopUpCredits distinguishes a matching replay from a conflicting pack reference', async () => {
  const { store, applied, balances } = createHarness();
  const service = createBillingService(store);

  await service.mockTopUpCredits({
    userId: USER.id,
    packId: 'pack_10usd',
    referenceId: 'console-purchase-1',
  });

  await assert.rejects(
    () =>
      service.mockTopUpCredits({
        userId: USER.id,
        packId: 'pack_10usd',
        referenceId: 'console-purchase-1',
      }),
    expectHttpError(409, 'DUPLICATE_TRANSACTION'),
  );

  await assert.rejects(
    () =>
      service.mockTopUpCredits({
        userId: USER.id,
        packId: 'pack_50usd',
        referenceId: 'console-purchase-1',
      }),
    expectHttpError(409, 'PAYMENT_REFERENCE_CONFLICT'),
  );

  assert.equal(applied.length, 1);
  assert.equal(balances.get(USER.id), 10000);
  assert.equal(must(applied[0], 'expected applied entry').amountCents, 1000);
});
