import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SqlClient, SqlPool } from '../../../../src/db/rows.ts';
import { PgServiceStore } from '../../../../src/db/service/store.ts';
import type { MockPaymentOutcome } from '../../../../src/db/service/types.ts';
import { HttpError } from '../../../../src/http/errors.ts';
import type { Logger } from '../../../../src/logger/types.ts';

import { must } from '../../../helpers/assert.ts';

function reqStr(value: unknown): string {
  if (typeof value !== 'string') {
    assert.fail(`Expected string, got ${typeof value}`);
  }
  return value;
}

function reqNum(value: unknown): number {
  if (typeof value !== 'number') {
    assert.fail(`Expected number, got ${typeof value}`);
  }
  return value;
}

function reqNullableStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    assert.fail(`Expected string, got ${typeof value}`);
  }
  return value;
}

function reqNullableNum(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number') {
    assert.fail(`Expected number, got ${typeof value}`);
  }
  return value;
}

function reqOutcome(value: unknown): MockPaymentOutcome {
  if (value === 'approved' || value === 'declined' || value === 'failed') {
    return value;
  }
  assert.fail(`Unexpected outcome: ${String(value)}`);
}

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

  function handleTxControl(normalized: string) {
    if (normalized === 'begin') {
      snapshot = copyState(balances, payments, transactions);
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (normalized === 'commit') {
      snapshot = null;
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (normalized === 'rollback') {
      if (snapshot) restore(snapshot);
      snapshot = null;
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    return null;
  }

  function handleSandboxPayments(
    normalized: string,
    params: readonly unknown[],
  ) {
    if (
      normalized.startsWith('select') &&
      normalized.includes('from sandbox_payments')
    ) {
      const [userId, referenceId] = params;
      const payment = payments.find(
        (row) => row.userId === userId && row.referenceId === referenceId,
      );
      return Promise.resolve({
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
        rowCount: payment ? 1 : 0,
      });
    }
    if (normalized.startsWith('insert into sandbox_payments')) {
      const userId = reqStr(params[0]);
      const referenceId = reqStr(params[1]);
      if (
        payments.some(
          (row) => row.userId === userId && row.referenceId === referenceId,
        )
      ) {
        return Promise.reject(
          new Error('duplicate key value violates unique constraint'),
        );
      }
      payments.push({
        userId,
        referenceId,
        packId: reqStr(params[2]),
        credits: reqNum(params[3]),
        status: reqOutcome(params[4]),
        previousBalance: null,
        newBalance: null,
      });
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (normalized.startsWith('update sandbox_payments')) {
      const payment = payments.find(
        (row) => row.userId === params[2] && row.referenceId === params[3],
      );
      if (payment) {
        payment.previousBalance = reqNum(params[0]);
        payment.newBalance = reqNum(params[1]);
      }
      return Promise.resolve({ rows: [], rowCount: payment ? 1 : 0 });
    }
    return null;
  }

  function insertLedgerRow(normalized: string, params: readonly unknown[]) {
    if (failOnLedgerInsert) {
      return Promise.reject(new Error('ledger insert failed'));
    }
    const isMockTopUp = normalized.includes("'x402_topup'");
    const transaction = {
      id: `txn-${transactions.length + 1}`,
      userId: reqStr(params[0]),
      amount: reqNum(params[1]),
      amountCents: reqNullableNum(isMockTopUp ? params[3] : params[4]),
      reason: isMockTopUp ? 'x402_topup' : reqStr(params[2]),
      referenceId: reqNullableStr(isMockTopUp ? params[2] : params[3]),
    };
    transactions.push(transaction);
    return Promise.resolve({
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
      rowCount: 1,
    });
  }

  function handleBalanceOrLedger(
    normalized: string,
    params: readonly unknown[],
  ) {
    if (normalized.startsWith('insert into credit_balances')) {
      const userId = reqStr(params[0]);
      if (!balances.has(userId)) balances.set(userId, { balance: 0 });
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (
      normalized.includes('from credit_balances') &&
      normalized.includes('for update')
    ) {
      const balance = balances.get(reqStr(params[0]));
      return Promise.resolve({
        rows: balance ? [{ balance: balance.balance }] : [],
        rowCount: balance ? 1 : 0,
      });
    }
    if (normalized.startsWith('insert into credit_transactions')) {
      return insertLedgerRow(normalized, params);
    }
    if (normalized.startsWith('update credit_balances')) {
      const balance = balances.get(reqStr(params[0]));
      if (!balance) return Promise.resolve({ rows: [], rowCount: 0 });
      balance.balance += reqNum(params[1]);
      return Promise.resolve({
        rows: [{ balance: balance.balance }],
        rowCount: 1,
      });
    }
    return null;
  }

  const client: SqlClient = {
    query(sql: string, params: readonly unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      const txResult = handleTxControl(normalized);
      if (txResult) return txResult;
      const paymentResult = handleSandboxPayments(normalized, params);
      if (paymentResult) return paymentResult;
      const balanceResult = handleBalanceOrLedger(normalized, params);
      if (balanceResult) return balanceResult;
      return Promise.resolve({ rows: [], rowCount: 0 });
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
    query: (sql: string, params?: readonly unknown[]) =>
      client.query(sql, params),
    connect: () => Promise.resolve(client),
  } satisfies SqlPool & {
    balances: Map<string, MockBalance>;
    payments: MockPayment[];
    transactions: MockTransaction[];
    setFailOnLedgerInsert(value: boolean): void;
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
  return new PgServiceStore(pool, createMockLogger());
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
  const transaction = must(pool.transactions[0], 'expected transaction');
  assert.equal(transaction.reason, 'x402_topup');
  assert.equal(transaction.referenceId, 'mock:mock-ref-1');
  assert.equal(transaction.amountCents, 1000);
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
