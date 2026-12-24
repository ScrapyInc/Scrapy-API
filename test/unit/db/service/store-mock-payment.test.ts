import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';

import { PgServiceStore } from '../../../../src/db/service/store.ts';
import type { MockPaymentOutcome } from '../../../../src/db/service/types.ts';
import { HttpError } from '../../../../src/http/errors.ts';
import type { Logger } from '../../../../src/logger/types.ts';

interface MockBalance {
  balance: number;
}

interface MockPayment {
  userId: string;
  referenceId: string;
  packId: string;
  credits: number;
  status: MockPaymentOutcome;
  previousBalance: number | null;
  newBalance: number | null;
}

interface MockTransaction {
  userId: string;
  amount: number;
  amountCents: number | null;
  reason: string;
  referenceId: string | null;
}

function createMockLogger(): Logger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    fatal: () => undefined,
    child: () => createMockLogger(),
  };
}

function copyState(
  balances: Map<string, MockBalance>,
  payments: MockPayment[],
  transactions: MockTransaction[],
) {
  return {
    balances: new Map(
      [...balances.entries()].map(([key, value]) => [key, { ...value }]),
    ),
    payments: payments.map((row) => ({ ...row })),
    transactions: transactions.map((row) => ({ ...row })),
  };
}

function createMockPool() {
  const balances = new Map<string, MockBalance>();
  const payments: MockPayment[] = [];
  const transactions: MockTransaction[] = [];
  let snapshot: ReturnType<typeof copyState> | null = null;
  let failOnLedgerInsert = false;

  function restore(state: ReturnType<typeof copyState>) {
    balances.clear();
    for (const [key, value] of state.balances) balances.set(key, value);
    payments.splice(0, payments.length, ...state.payments);
    transactions.splice(0, transactions.length, ...state.transactions);
  }

  const client = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async query(sql: string, params?: any[]) {
      const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();

      if (normalized === 'begin') {
        snapshot = copyState(balances, payments, transactions);
        return { rows: [] };
      }
      if (normalized === 'commit') {
        snapshot = null;
        return { rows: [] };
      }
      if (normalized === 'rollback') {
        if (snapshot) restore(snapshot);
        snapshot = null;
        return { rows: [] };
      }

      if (normalized.startsWith('insert into credit_balances')) {
        const userId = params?.[0] as string;
        if (!balances.has(userId)) balances.set(userId, { balance: 0 });
        return { rows: [] };
      }

      if (
        normalized.includes('from credit_balances') &&
        normalized.includes('for update')
      ) {
        const balance = balances.get(params?.[0] as string);
        return { rows: balance ? [{ balance: balance.balance }] : [] };
      }

      if (
        normalized.startsWith('select') &&
        normalized.includes('from sandbox_payments')
      ) {
        const [userId, referenceId] = params ?? [];
        const payment = payments.find(
          (row) => row.userId === userId && row.referenceId === referenceId,
        );
        return {
          rows: payment
            ? [
                {
                  pack_id: payment.packId,
                  credits: payment.credits,
                  status: payment.status,
                  previous_balance: payment.previousBalance,
                  new_balance: payment.newBalance,
                },
              ]
            : [],
        };
      }

      if (normalized.startsWith('insert into sandbox_payments')) {
        const [userId, referenceId, packId, credits, status] = params ?? [];
        if (
          payments.some(
            (row) => row.userId === userId && row.referenceId === referenceId,
          )
        ) {
          throw new Error('duplicate key value violates unique constraint');
        }
        payments.push({
          userId: userId as string,
          referenceId: referenceId as string,
          packId: packId as string,
          credits: credits as number,
          status: status as MockPaymentOutcome,
          previousBalance: null,
          newBalance: null,
        });
        return { rows: [] };
      }

      if (normalized.startsWith('update sandbox_payments')) {
        const [previousBalance, newBalance, userId, referenceId] = params ?? [];
        const payment = payments.find(
          (row) => row.userId === userId && row.referenceId === referenceId,
        );
        if (payment) {
          payment.previousBalance = previousBalance as number;
          payment.newBalance = newBalance as number;
        }
        return { rows: [] };
      }

      if (normalized.startsWith('insert into credit_transactions')) {
        if (failOnLedgerInsert) throw new Error('ledger insert failed');
        const isMockTopUp = normalized.includes("'x402_topup'");
        let userId: string;
        let amount: number;
        let reason: string;
        let referenceId: string | null;
        let amountCents: number | null;
        if (isMockTopUp) {
          [userId, amount, referenceId, amountCents] = params ?? [];
          reason = 'x402_topup';
        } else {
          [userId, amount, reason, referenceId, amountCents] = params ?? [];
        }
        amountCents = amountCents ?? null;
        const transaction = {
          id: `txn-${transactions.length + 1}`,
          userId,
          amount,
          amountCents,
          reason,
          referenceId,
        };
        transactions.push(transaction);
        return {
          rows: [
            {
              id: transaction.id,
              user_id: transaction.userId,
              amount: transaction.amount,
              amount_cents: transaction.amountCents,
              reason: transaction.reason,
              reference_id: transaction.referenceId,
              api_key_id: null,
              created_at: new Date(),
            },
          ],
        };
      }

      if (normalized.startsWith('update credit_balances')) {
        const [userId, amount] = params ?? [];
        const balance = balances.get(userId as string);
        if (!balance) return { rows: [] };
        balance.balance += amount as number;
        return { rows: [{ balance: balance.balance }] };
      }

      return { rows: [] };
    },
    release: () => undefined,
  };

  return {
    balances,
    payments,
    transactions,
    setFailOnLedgerInsert(value: boolean) {
      failOnLedgerInsert = value;
    },
    connect: async () => client,
  };
}

const request = {
  userId: 'user-1',
  referenceId: 'mock-ref-1',
  packId: 'pack_10usd',
  credits: 10000,
  amountCents: 1000,
  outcome: 'approved' as const,
};

function createStore(pool: ReturnType<typeof createMockPool>): PgServiceStore {
  return new PgServiceStore(pool as unknown as Pool, createMockLogger());
}

test('applyMockPayment approves, credits the balance, and records one sandbox payment', async () => {
  const pool = createMockPool();
  const result = await createStore(pool).applyMockPayment(request);

  assert.deepEqual(result, {
    outcome: 'approved',
    referenceId: 'mock-ref-1',
    packId: 'pack_10usd',
    creditsAdded: 10000,
    previousBalance: 0,
    newBalance: 10000,
  });
  assert.equal(pool.balances.get('user-1')?.balance, 10000);
  assert.equal(pool.payments.length, 1);
  assert.equal(pool.payments[0]?.status, 'approved');
  assert.equal(pool.transactions.length, 1);
  assert.equal(pool.transactions[0]?.reason, 'x402_topup');
  assert.equal(pool.transactions[0]?.referenceId, 'mock:mock-ref-1');
  assert.equal(pool.transactions[0]?.amountCents, 1000);
});

test('applyMockPayment returns the prior result for an identical replay', async () => {
  const pool = createMockPool();
  const store = createStore(pool);
  const first = await store.applyMockPayment(request);

  await store.applyCreditTransaction('user-1', -1000, 'api_call', 'call-1');
  const replay = await store.applyMockPayment(request);

  assert.deepEqual(replay, first);
  assert.equal(pool.payments.length, 1);
  assert.equal(
    pool.transactions.filter((row) => row.referenceId === 'mock:mock-ref-1')
      .length,
    1,
  );
  assert.equal(pool.balances.get('user-1')?.balance, 9000);
});

test('applyMockPayment keeps the stored cents when the catalog price changes before a replay', async () => {
  const pool = createMockPool();
  const store = createStore(pool);
  await store.applyMockPayment(request);

  await store.applyMockPayment({ ...request, amountCents: 1200 });

  assert.equal(pool.payments.length, 1);
  assert.equal(pool.transactions.length, 1);
  assert.equal(pool.transactions[0]?.amountCents, 1000);
  assert.equal(pool.balances.get('user-1')?.balance, 10000);
});

test('applyMockPayment rejects a reference reused for a different pack', async () => {
  const pool = createMockPool();
  const store = createStore(pool);
  await store.applyMockPayment(request);

  await assert.rejects(
    () =>
      store.applyMockPayment({
        ...request,
        packId: 'pack_50usd',
        credits: 55000,
        referenceId: 'mock-ref-1',
      }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, 'PAYMENT_REFERENCE_CONFLICT');
      return true;
    },
  );

  assert.equal(pool.payments.length, 1);
  assert.equal(pool.transactions.length, 1);
  assert.equal(pool.balances.get('user-1')?.balance, 10000);
});

test('applyMockPayment records declined and failed outcomes without touching credits', async () => {
  const pool = createMockPool();
  const store = createStore(pool);

  const declined = await store.applyMockPayment({
    ...request,
    referenceId: 'decline-ref',
    outcome: 'declined',
  });
  const failed = await store.applyMockPayment({
    ...request,
    referenceId: 'fail-ref',
    outcome: 'failed',
  });

  assert.equal(declined.outcome, 'declined');
  assert.equal(failed.outcome, 'failed');
  assert.equal(pool.balances.get('user-1')?.balance, 0);
  assert.equal(pool.transactions.length, 0);

  const replay = await store.applyMockPayment({
    ...request,
    referenceId: 'decline-ref',
    outcome: 'approved',
  });
  assert.equal(replay.outcome, 'declined');
  assert.equal(pool.balances.get('user-1')?.balance, 0);
});

test('applyMockPayment rolls back the payment record when the ledger insert fails', async () => {
  const pool = createMockPool();
  const store = createStore(pool);
  pool.setFailOnLedgerInsert(true);

  await assert.rejects(
    () => store.applyMockPayment(request),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, 'UNAVAILABLE');
      return true;
    },
  );

  assert.equal(pool.payments.length, 0);
  assert.equal(pool.balances.get('user-1')?.balance ?? 0, 0);
});
