import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { SqlClient } from '../../../../src/db/rows.ts';
import { PgReader } from '../../../../src/db/service/reader.ts';
import type { Tier } from '../../../../src/db/service/types.ts';
import { must } from '../../../helpers/assert.ts';

function readStringParam(value: unknown): string {
  if (typeof value !== 'string') {
    assert.fail(`Expected string, got ${typeof value}`);
  }
  return value;
}

function readNumberParam(value: unknown, fallback = 0): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number') {
    assert.fail(`Expected number, got ${typeof value}`);
  }
  return value;
}

function readDateParam(value: unknown): Date {
  assert.ok(value instanceof Date);
  return value;
}

function readReasonParam(
  value: unknown,
): 'topup' | 'x402_topup' | 'mock_topup' | 'api_call' {
  if (
    value === 'topup' ||
    value === 'x402_topup' ||
    value === 'mock_topup' ||
    value === 'api_call'
  ) {
    return value;
  }
  assert.fail(`Unexpected reason param: ${String(value)}`);
}

interface BalanceRow {
  userId: string;
  balance: number;
  updatedAt: Date;
}

interface TransactionRow {
  id: string;
  userId: string;
  amount: number;
  amountCents: number | null;
  reason: 'topup' | 'x402_topup' | 'mock_topup' | 'api_call';
  referenceId: string | null;
  createdAt: Date;
}

function createMockClient() {
  const tiers = new Map<string, Tier>();
  const balances = new Map<string, BalanceRow>();
  const transactions = new Map<string, TransactionRow[]>();
  let transactionCounter = 0;

  tiers.set('free', {
    id: 'free',
    name: 'Free',
    dailySearchCap: 100,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 0,
    createdAt: new Date(),
  });
  tiers.set('paid_starter', {
    id: 'paid_starter',
    name: 'Starter',
    dailySearchCap: 10000,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 1000,
    createdAt: new Date(),
  });
  tiers.set('paid_pro', {
    id: 'paid_pro',
    name: 'Pro',
    dailySearchCap: null,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 8000,
    createdAt: new Date(),
  });

  function toDbTier(tier: Tier) {
    return {
      id: tier.id,
      name: tier.name,
      daily_search_cap: tier.dailySearchCap,
      monthly_search_cap: tier.monthlySearchCap,
      credit_per_search: tier.creditPerSearch,
      monthly_price_cents: tier.monthlyPriceCents,
      created_at: tier.createdAt,
    };
  }

  function toDbBalance(row: BalanceRow) {
    return {
      user_id: row.userId,
      balance: row.balance,
      updated_at: row.updatedAt,
    };
  }

  function toDbTransaction(row: TransactionRow) {
    return {
      id: row.id,
      user_id: row.userId,
      amount: String(row.amount),
      amount_cents: row.amountCents === null ? null : String(row.amountCents),
      reason: row.reason,
      reference_id: row.referenceId,
      api_key_id: null,
      created_at: row.createdAt,
    };
  }

  function handleFilteredTransactions(params: readonly unknown[]) {
    const userId = readStringParam(params[0]);
    const start = readDateParam(params[1]);
    const end = readDateParam(params[2]);
    const limit = readNumberParam(params[3]);
    const offset = readNumberParam(params[4]);
    const inWindow = (transactions.get(userId) ?? []).filter(
      (row) => row.createdAt >= start && row.createdAt < end,
    );
    const ordered = [...inWindow].sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) return byTime;
      return b.id.localeCompare(a.id);
    });
    const page = ordered.slice(offset, offset + limit);
    const total = String(inWindow.length);
    if (page.length === 0) {
      return Promise.resolve({
        rows: [
          {
            total,
            id: null,
            user_id: null,
            amount: null,
            amount_cents: null,
            reason: null,
            reference_id: null,
            api_key_id: null,
            created_at: null,
          },
        ],
        rowCount: 1,
      });
    }
    const rows = page.map((row) => ({ total, ...toDbTransaction(row) }));
    return Promise.resolve({ rows, rowCount: rows.length });
  }

  function handleTransactionSummary(params: readonly unknown[]) {
    const userId = readStringParam(params[0]);
    const start = readDateParam(params[1]);
    const end = readDateParam(params[2]);
    const purchaseReasons = ['topup', 'mock_topup', 'x402_topup'];
    const inWindow = (transactions.get(userId) ?? []).filter(
      (row) => row.createdAt >= start && row.createdAt < end,
    );
    const purchases = inWindow.filter((row) =>
      purchaseReasons.includes(row.reason),
    );
    const apiCalls = inWindow.filter((row) => row.reason === 'api_call');
    const sum = (values: number[]) =>
      values.reduce((total, value) => total + value, 0);
    return Promise.resolve({
      rows: [
        {
          credits_used: String(
            sum(apiCalls.map((row) => Math.abs(row.amount))),
          ),
          money_spent_cents: String(
            sum(purchases.map((row) => row.amountCents ?? 0)),
          ),
          has_unpriced_purchases: purchases.some(
            (row) => row.amountCents === null,
          ),
        },
      ],
      rowCount: 1,
    });
  }

  function insertTransaction(params: readonly unknown[]) {
    transactionCounter++;
    const rawRef = params[3];
    const rawCents = params[4];
    const row: TransactionRow = {
      id: `txn-${transactionCounter}`,
      userId: readStringParam(params[0]),
      amount: readNumberParam(params[1]),
      amountCents:
        rawCents === null || rawCents === undefined
          ? null
          : readNumberParam(rawCents),
      reason: readReasonParam(params[2]),
      referenceId: typeof rawRef === 'string' ? rawRef : null,
      createdAt: new Date(Date.now() + transactionCounter),
    };
    const existing = transactions.get(row.userId) ?? [];
    existing.push(row);
    transactions.set(row.userId, existing);
    return Promise.resolve({ rows: [toDbTransaction(row)], rowCount: 1 });
  }

  function handleTierOrBalance(normalized: string, params: readonly unknown[]) {
    if (
      normalized.includes('from tiers') &&
      !normalized.includes('where id =')
    ) {
      const rows = [...tiers.values()].map(toDbTier);
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    if (normalized.includes('from tiers')) {
      const tier = tiers.get(readStringParam(params[0]));
      return Promise.resolve({
        rows: tier ? [toDbTier(tier)] : [],
        rowCount: tier ? 1 : 0,
      });
    }
    if (normalized.includes('from credit_balances')) {
      const balance = balances.get(readStringParam(params[0]));
      return Promise.resolve({
        rows: balance ? [toDbBalance(balance)] : [],
        rowCount: balance ? 1 : 0,
      });
    }
    if (normalized.startsWith('insert into credit_balances')) {
      const userId = readStringParam(params[0]);
      let existing = balances.get(userId);
      if (!existing) {
        existing = { userId, balance: 0, updatedAt: new Date() };
        balances.set(userId, existing);
      }
      return Promise.resolve({ rows: [toDbBalance(existing)], rowCount: 1 });
    }
    return null;
  }

  return {
    tiers,
    balances,
    transactions,
    query(sql: string, params: readonly unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      const baseResult = handleTierOrBalance(normalized, params);
      if (baseResult) return baseResult;
      if (normalized.startsWith('insert into credit_transactions')) {
        return insertTransaction(params);
      }
      if (normalized.startsWith('with filtered as')) {
        return handleFilteredTransactions(params);
      }
      if (
        normalized.includes('from credit_transactions') &&
        normalized.includes('filter (where')
      ) {
        return handleTransactionSummary(params);
      }
      if (
        normalized.includes('from credit_transactions') &&
        normalized.includes('where user_id =')
      ) {
        const userId = readStringParam(params[0]);
        const limit = readNumberParam(params[1], 10);
        const offset = readNumberParam(params[2], 0);
        const rows = [...(transactions.get(userId) ?? [])]
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(offset, offset + limit)
          .map(toDbTransaction);
        return Promise.resolve({ rows, rowCount: rows.length });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    release: () => undefined,
  };
}

test('PgReader.findAllTiers returns the seeded tier catalog in order', async () => {
  const client = createMockClient();
  const reader = new PgReader(client);

  const tiers = await reader.findAllTiers();

  assert.deepEqual(
    tiers.map((tier) => tier.id),
    ['free', 'paid_starter', 'paid_pro'],
  );
  assert.equal(must(tiers[0], 'tier 0').dailySearchCap, 100);
  assert.equal(must(tiers[1], 'tier 1').dailySearchCap, 10000);
  assert.equal(must(tiers[2], 'tier 2').dailySearchCap, null);
});

test('PgReader.getCreditBalance reads the current balance', async () => {
  const client = createMockClient();
  client.balances.set('user-1', {
    userId: 'user-1',
    balance: 500,
    updatedAt: new Date(),
  });
  const reader = new PgReader(client);

  const balance = await reader.getCreditBalance('user-1');

  assert.equal(balance?.balance, 500);
  assert.equal(await reader.getCreditBalance('missing'), null);
});

test('PgReader.createCreditBalance creates a zero balance only once', async () => {
  const client = createMockClient();
  const reader = new PgReader(client);

  const created = await reader.createCreditBalance('user-1');
  const again = await reader.createCreditBalance('user-1');

  assert.equal(created.balance, 0);
  assert.equal(again.balance, 0);
  assert.equal(client.balances.size, 1);
});

test('PgReader.addCreditTransaction appends a ledger row', async () => {
  const client = createMockClient();
  const reader = new PgReader(client);

  const transaction = await reader.addCreditTransaction(
    'user-1',
    10000,
    'topup',
    'pack_10usd',
  );

  assert.equal(transaction.userId, 'user-1');
  assert.equal(transaction.amount, 10000);
  assert.equal(transaction.reason, 'topup');
  assert.equal(transaction.referenceId, 'pack_10usd');
});

test('PgReader.findCreditTransactionsByUser applies limit and offset newest first', async () => {
  const client = createMockClient();
  const reader = new PgReader(client);

  await reader.addCreditTransaction('user-1', 100, 'topup', 'ref-1');
  await reader.addCreditTransaction('user-1', 200, 'topup', 'ref-2');
  await reader.addCreditTransaction('user-1', 300, 'topup', 'ref-3');

  const firstPage = await reader.findCreditTransactionsByUser('user-1', 2, 0);
  const secondPage = await reader.findCreditTransactionsByUser('user-1', 2, 2);

  assert.deepEqual(
    firstPage.map((row) => row.amount),
    [300, 200],
  );
  assert.deepEqual(
    secondPage.map((row) => row.amount),
    [100],
  );
});

test('PgReader preserves priced integer amountCents and null unpriced rows from BIGINT columns', async () => {
  const client = createMockClient();
  const reader = new PgReader(client);

  const priced = await reader.addCreditTransaction(
    'user-1',
    10000,
    'topup',
    'ref-priced',
    1000,
  );
  const unpriced = await reader.addCreditTransaction(
    'user-1',
    -5,
    'api_call',
    'ref-call',
  );

  assert.equal(priced.amount, 10000);
  assert.equal(priced.amountCents, 1000);
  assert.equal(unpriced.amount, -5);
  assert.equal(unpriced.amountCents, null);

  const rows = await reader.findCreditTransactionsByUser('user-1', 10, 0);
  assert.deepEqual(
    rows.map((row) => [row.amount, row.amountCents]),
    [
      [-5, null],
      [10000, 1000],
    ],
  );
});

test('PgReader.summarizeBillingPeriod totals only the requested account window', async () => {
  const client = createMockClient();
  const reader = new PgReader(client);
  const start = new Date(Date.now() - 1000);

  await reader.addCreditTransaction(
    'user-1',
    10000,
    'topup',
    'ref-topup',
    1000,
  );
  await reader.addCreditTransaction(
    'user-1',
    55000,
    'mock_topup',
    'ref-mock',
    5000,
  );
  await reader.addCreditTransaction('user-1', -3, 'api_call', 'call-1');
  await reader.addCreditTransaction('user-1', -4, 'api_call', 'call-2');
  await reader.addCreditTransaction(
    'user-2',
    10000,
    'topup',
    'ref-other',
    9999,
  );
  await reader.addCreditTransaction('user-2', -50, 'api_call', 'call-other');
  const end = new Date(Date.now() + 60_000);

  assert.deepEqual(await reader.summarizeBillingPeriod('user-1', start, end), {
    creditsUsed: 7,
    moneySpentCents: 6000,
    hasUnpricedPurchases: false,
  });
});

test('PgReader.summarizeBillingPeriod flags unpriced purchases and returns zeros when empty', async () => {
  const client = createMockClient();
  const reader = new PgReader(client);
  const start = new Date(Date.now() - 1000);

  await reader.addCreditTransaction(
    'user-1',
    10000,
    'x402_topup',
    'ref-unpriced',
  );
  const end = new Date(Date.now() + 60_000);

  assert.deepEqual(await reader.summarizeBillingPeriod('user-1', start, end), {
    creditsUsed: 0,
    moneySpentCents: 0,
    hasUnpricedPurchases: true,
  });
  assert.deepEqual(await reader.summarizeBillingPeriod('user-1', end, end), {
    creditsUsed: 0,
    moneySpentCents: 0,
    hasUnpricedPurchases: false,
  });
});

test('PgReader.readBillingTransactionPage returns the exact window count with one page', async () => {
  const client = createMockClient();
  const reader = new PgReader(client);
  const start = new Date(Date.now() - 1000);

  await reader.addCreditTransaction('user-1', 100, 'topup', 'ref-1', 10);
  await reader.addCreditTransaction('user-1', 200, 'topup', 'ref-2', 20);
  await reader.addCreditTransaction('user-1', 300, 'topup', 'ref-3', 30);
  await reader.addCreditTransaction('user-2', 400, 'topup', 'ref-other', 40);
  const end = new Date(Date.now() + 60_000);

  const page = await reader.readBillingTransactionPage(
    'user-1',
    start,
    end,
    2,
    0,
  );
  const lastPage = await reader.readBillingTransactionPage(
    'user-1',
    start,
    end,
    2,
    2,
  );

  assert.equal(page.total, 3);
  assert.deepEqual(
    page.transactions.map((row) => row.referenceId),
    ['ref-3', 'ref-2'],
  );
  assert.deepEqual(
    page.transactions.map((row) => row.amountCents),
    [30, 20],
  );
  assert.equal(lastPage.total, 3);
  assert.deepEqual(
    lastPage.transactions.map((row) => row.referenceId),
    ['ref-1'],
  );
});

test('PgReader.readBillingTransactionPage keeps the exact total when the offset has no rows', async () => {
  const client = createMockClient();
  const reader = new PgReader(client);
  const start = new Date(Date.now() - 1000);

  await reader.addCreditTransaction('user-1', 100, 'topup', 'ref-1');
  await reader.addCreditTransaction('user-1', 200, 'topup', 'ref-2');
  const end = new Date(Date.now() + 60_000);

  const pastEnd = await reader.readBillingTransactionPage(
    'user-1',
    start,
    end,
    20,
    50,
  );
  assert.equal(pastEnd.total, 2);
  assert.deepEqual(pastEnd.transactions, []);

  const emptyWindow = await reader.readBillingTransactionPage(
    'user-1',
    end,
    end,
    20,
    0,
  );
  assert.equal(emptyWindow.total, 0);
  assert.deepEqual(emptyWindow.transactions, []);
});

test('PgReader.readBillingTransactionPage breaks created_at ties by descending id', async () => {
  const client = createMockClient();
  const reader = new PgReader(client);
  const tiedAt = new Date(Date.now() - 500);
  const rows: TransactionRow[] = [
    {
      id: 'txn-a',
      userId: 'user-1',
      amount: 100,
      amountCents: null,
      reason: 'api_call',
      referenceId: 'ref-a',
      createdAt: tiedAt,
    },
    {
      id: 'txn-c',
      userId: 'user-1',
      amount: 300,
      amountCents: null,
      reason: 'api_call',
      referenceId: 'ref-c',
      createdAt: tiedAt,
    },
    {
      id: 'txn-b',
      userId: 'user-1',
      amount: 200,
      amountCents: null,
      reason: 'api_call',
      referenceId: 'ref-b',
      createdAt: tiedAt,
    },
  ];
  client.transactions.set('user-1', rows);

  const page = await reader.readBillingTransactionPage(
    'user-1',
    new Date(tiedAt.getTime() - 1000),
    new Date(tiedAt.getTime() + 1000),
    10,
    0,
  );

  assert.equal(page.total, 3);
  assert.deepEqual(
    page.transactions.map((row) => row.referenceId),
    ['ref-c', 'ref-b', 'ref-a'],
  );
});

test('PgReader.readBillingKeyUsage reads the scoped window and maps aggregate rows', async (t) => {
  const start = new Date('2026-11-14T15:00:00.000Z');
  const end = new Date('2026-12-14T15:00:00.000Z');
  const createdAt = new Date('2026-12-01T10:00:00.000Z');
  const lastUsedAt = new Date('2026-12-14T14:55:00.000Z');
  const query = t.mock.fn<SqlClient['query']>(() =>
    Promise.resolve({
      rows: [
        {
          id: 'key-record',
          key_id: '7f3a9c2e',
          key_type: 'live',
          label: 'Production scraper',
          is_active: true,
          revoked_at: null,
          created_at: createdAt,
          last_used_at: lastUsedAt,
          calls_count: 2,
          credits_used: 5,
        },
      ],
      rowCount: 1,
    }),
  );
  const client: SqlClient = { query, release: () => undefined };
  const reader = new PgReader(client);

  assert.deepEqual(await reader.readBillingKeyUsage('user-1', start, end), [
    {
      id: 'key-record',
      keyId: '7f3a9c2e',
      keyType: 'live',
      label: 'Production scraper',
      isActive: true,
      revokedAt: null,
      createdAt,
      lastUsedAt,
      callsCount: 2,
      creditsUsed: 5,
    },
  ]);

  assert.equal(query.mock.callCount(), 1);
  const [sql, params] = must(query.mock.calls[0], 'query call').arguments;
  const normalized = sql.replace(/\s+/g, ' ');
  assert.match(
    normalized,
    /LEFT JOIN \( SELECT api_key_id, COUNT\(\*\) AS calls_count, SUM\(ABS\(amount\)\) AS credits_used/,
  );
  assert.match(
    normalized,
    /WHERE user_id = \$1 AND reason = 'api_call' AND api_key_id IS NOT NULL AND created_at >= \$2 AND created_at < \$3 GROUP BY api_key_id/,
  );
  assert.match(
    normalized,
    /WHERE k\.user_id = \$1 ORDER BY k\.created_at DESC, k\.id DESC$/,
  );
  assert.deepEqual(params, ['user-1', start, end]);
});
