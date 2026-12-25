import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SqlClient, SqlPool } from '../../../../src/db/rows.ts';
import { PgServiceStore } from '../../../../src/db/service/store.ts';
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

interface MockBalance {
  userId: string;
  balance: number;
  updatedAt: Date;
}

interface MockTransaction {
  id: string;
  userId: string;
  amount: number;
  amountCents: number | null;
  reason: string;
  referenceId: string | null;
  createdAt: Date;
}

function createMockPool() {
  const balances = new Map<string, MockBalance>();
  const transactions: MockTransaction[] = [];
  let transactionCounter = 0;
  let snapshot: {
    balances: Map<string, MockBalance>;
    transactions: MockTransaction[];
  } | null = null;
  let failOnLedgerInsert = false;

  function cloneBalances() {
    return new Map(
      [...balances.entries()].map(([key, value]) => [key, { ...value }]),
    );
  }

  function handleTxControl(normalized: string) {
    if (normalized === 'begin') {
      snapshot = {
        balances: cloneBalances(),
        transactions: transactions.map((row) => ({ ...row })),
      };
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (normalized === 'commit') {
      snapshot = null;
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (normalized === 'rollback') {
      if (snapshot) {
        balances.clear();
        for (const [key, value] of snapshot.balances) {
          balances.set(key, value);
        }
        transactions.splice(0, transactions.length, ...snapshot.transactions);
      }
      snapshot = null;
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    return null;
  }

  function insertLedgerRow(params: readonly unknown[]) {
    if (failOnLedgerInsert) {
      return Promise.reject(new Error('ledger insert failed'));
    }
    transactionCounter++;
    const row: MockTransaction = {
      id: `txn-${transactionCounter}`,
      userId: reqStr(params[0]),
      amount: reqNum(params[1]),
      amountCents: reqNullableNum(params[4]),
      reason: reqStr(params[2]),
      referenceId: reqNullableStr(params[3]),
      createdAt: new Date(),
    };
    transactions.push(row);
    return Promise.resolve({
      rows: [
        {
          id: row.id,
          user_id: row.userId,
          amount: row.amount,
          amount_cents: row.amountCents,
          reason: row.reason,
          reference_id: row.referenceId,
          api_key_id: null,
          created_at: row.createdAt,
        },
      ],
      rowCount: 1,
    });
  }

  function handleBalanceQuery(normalized: string, params: readonly unknown[]) {
    if (normalized.startsWith('insert into credit_balances')) {
      const userId = reqStr(params[0]);
      if (!balances.has(userId)) {
        balances.set(userId, { userId, balance: 0, updatedAt: new Date() });
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (normalized.includes('for update')) {
      const balance = balances.get(reqStr(params[0]));
      return Promise.resolve({
        rows: balance ? [{ balance: balance.balance }] : [],
        rowCount: balance ? 1 : 0,
      });
    }
    if (normalized.startsWith('update credit_balances')) {
      const balance = balances.get(reqStr(params[0]));
      if (!balance) return Promise.resolve({ rows: [], rowCount: 0 });
      balance.balance += reqNum(params[1]);
      balance.updatedAt = new Date();
      return Promise.resolve({
        rows: [
          {
            user_id: balance.userId,
            balance: balance.balance,
            updated_at: balance.updatedAt,
          },
        ],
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
      const balanceResult = handleBalanceQuery(normalized, params);
      if (balanceResult) return balanceResult;
      if (
        normalized.includes('from credit_transactions') &&
        normalized.includes('reference_id =')
      ) {
        const [userId, reason, referenceId] = params;
        const duplicate = transactions.find(
          (row) =>
            row.userId === userId &&
            row.reason === reason &&
            row.referenceId === referenceId,
        );
        return Promise.resolve({
          rows: duplicate
            ? [
                {
                  id: duplicate.id,
                  amount: duplicate.amount,
                  amount_cents: duplicate.amountCents,
                },
              ]
            : [],
          rowCount: duplicate ? 1 : 0,
        });
      }
      if (normalized.startsWith('insert into credit_transactions')) {
        return insertLedgerRow(params);
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    release: () => undefined,
  };

  return {
    balances,
    transactions,
    setFailOnLedgerInsert(value: boolean) {
      failOnLedgerInsert = value;
    },
    query: (sql: string, params?: readonly unknown[]) =>
      client.query(sql, params),
    connect: () => Promise.resolve(client),
  } satisfies SqlPool & {
    balances: Map<string, MockBalance>;
    transactions: MockTransaction[];
    setFailOnLedgerInsert(value: boolean): void;
  };
}

test('applyCreditTransaction adds credits and writes one ledger row', async () => {
  const pool = createMockPool();
  const store = new PgServiceStore(pool, createMockLogger());

  const result = await store.applyCreditTransaction(
    'user-1',
    10000,
    'topup',
    'pack_10usd',
  );

  assert.equal(result.previousBalance, 0);
  assert.equal(result.newBalance, 10000);
  assert.equal(result.transaction.amount, 10000);
  assert.equal(result.transaction.reason, 'topup');
  assert.equal(result.transaction.referenceId, 'pack_10usd');
  assert.equal(pool.transactions.length, 1);
  assert.equal(pool.balances.get('user-1')?.balance, 10000);
});

test('applyCreditTransaction accumulates repeated top-ups', async () => {
  const pool = createMockPool();
  const store = new PgServiceStore(pool, createMockLogger());

  await store.applyCreditTransaction('user-1', 10000, 'topup', 'ref-1');
  const second = await store.applyCreditTransaction(
    'user-1',
    5000,
    'topup',
    'ref-2',
  );

  assert.equal(second.previousBalance, 10000);
  assert.equal(second.newBalance, 15000);
  assert.equal(pool.transactions.length, 2);
});

test('applyCreditTransaction rejects a replayed reference id', async () => {
  const pool = createMockPool();
  const store = new PgServiceStore(pool, createMockLogger());

  await store.applyCreditTransaction(
    'user-1',
    10000,
    'topup',
    'same-reference',
  );

  await assert.rejects(
    () =>
      store.applyCreditTransaction('user-1', 10000, 'topup', 'same-reference'),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, 'DUPLICATE_TRANSACTION');
      return true;
    },
  );

  assert.equal(pool.balances.get('user-1')?.balance, 10000);
  assert.equal(pool.transactions.length, 1);
});

test('applyCreditTransaction allows repeated top-ups without a reference id', async () => {
  const pool = createMockPool();
  const store = new PgServiceStore(pool, createMockLogger());

  await store.applyCreditTransaction('user-1', 10000, 'topup', null);
  const second = await store.applyCreditTransaction(
    'user-1',
    5000,
    'topup',
    null,
  );

  assert.equal(second.newBalance, 15000);
  assert.equal(pool.transactions.length, 2);
});

test('applyCreditTransaction rolls back the balance when the ledger insert fails', async () => {
  const pool = createMockPool();
  const store = new PgServiceStore(pool, createMockLogger());
  await store.applyCreditTransaction('user-1', 500, 'topup', 'seed');

  pool.setFailOnLedgerInsert(true);
  await assert.rejects(
    () => store.applyCreditTransaction('user-1', 10000, 'topup', 'failing'),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, 'UNAVAILABLE');
      return true;
    },
  );

  assert.equal(pool.balances.get('user-1')?.balance, 500);
  assert.equal(pool.transactions.length, 1);
});

test('applyCreditTransaction records integer amountCents separately from credits', async () => {
  const pool = createMockPool();
  const store = new PgServiceStore(pool, createMockLogger());

  const result = await store.applyCreditTransaction(
    'user-1',
    10000,
    'topup',
    'pack_10usd:1',
    1000,
  );

  assert.equal(result.previousBalance, 0);
  assert.equal(result.newBalance, 10000);
  assert.equal(result.transaction.amount, 10000);
  assert.equal(result.transaction.amountCents, 1000);
  const stored = must(pool.transactions[0], 'expected stored transaction');
  assert.equal(stored.amount, 10000);
  assert.equal(stored.amountCents, 1000);
});

test('applyCreditTransaction defaults amountCents to null when omitted', async () => {
  const pool = createMockPool();
  const store = new PgServiceStore(pool, createMockLogger());

  const result = await store.applyCreditTransaction(
    'user-1',
    -25,
    'api_call',
    'req-1',
  );

  assert.equal(result.transaction.amount, -25);
  assert.equal(result.transaction.amountCents, null);
  assert.equal(pool.transactions[0]?.amountCents, null);
});

test('applyCreditTransaction rejects non-integer or negative amountCents without mutating state', async () => {
  const pool = createMockPool();
  const store = new PgServiceStore(pool, createMockLogger());

  for (const invalidCents of [
    10.5,
    -100,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    await assert.rejects(
      () =>
        store.applyCreditTransaction(
          'user-1',
          10000,
          'topup',
          'bad-cents',
          invalidCents,
        ),
      (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.statusCode, 500);
        assert.equal(error.code, 'INTERNAL_ERROR');
        return true;
      },
    );
  }

  assert.equal(pool.balances.size, 0);
  assert.equal(pool.transactions.length, 0);
});

test('applyCreditTransaction rejects a matching priced replay with DUPLICATE_TRANSACTION', async () => {
  const pool = createMockPool();
  const store = new PgServiceStore(pool, createMockLogger());

  await store.applyCreditTransaction(
    'user-1',
    10000,
    'mock_topup',
    'console-ref-1',
    1000,
  );

  await assert.rejects(
    () =>
      store.applyCreditTransaction(
        'user-1',
        10000,
        'mock_topup',
        'console-ref-1',
        1000,
      ),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, 'DUPLICATE_TRANSACTION');
      return true;
    },
  );

  assert.equal(pool.balances.get('user-1')?.balance, 10000);
  assert.equal(pool.transactions.length, 1);
  assert.equal(pool.transactions[0]?.amountCents, 1000);
});

test('applyCreditTransaction rejects a reference reused with a different pack or price as PAYMENT_REFERENCE_CONFLICT', async () => {
  const pool = createMockPool();
  const store = new PgServiceStore(pool, createMockLogger());

  await store.applyCreditTransaction(
    'user-1',
    10000,
    'mock_topup',
    'console-ref-conflict',
    1000,
  );

  await assert.rejects(
    () =>
      store.applyCreditTransaction(
        'user-1',
        55000,
        'mock_topup',
        'console-ref-conflict',
        5000,
      ),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, 'PAYMENT_REFERENCE_CONFLICT');
      return true;
    },
  );

  await assert.rejects(
    () =>
      store.applyCreditTransaction(
        'user-1',
        10000,
        'mock_topup',
        'console-ref-conflict',
        1200,
      ),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, 'PAYMENT_REFERENCE_CONFLICT');
      return true;
    },
  );

  assert.equal(pool.balances.get('user-1')?.balance, 10000);
  assert.equal(pool.transactions.length, 1);
  const stored = must(pool.transactions[0], 'expected stored transaction');
  assert.equal(stored.amount, 10000);
  assert.equal(stored.amountCents, 1000);
});
