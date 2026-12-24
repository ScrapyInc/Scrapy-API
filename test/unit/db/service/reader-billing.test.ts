import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PgReader } from '../../../../src/db/service/reader.ts';
import type { Tier } from '../../../../src/db/service/types.ts';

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

  return {
    tiers,
    balances,
    transactions,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query(sql: string, params?: any[]) {
      const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();

      if (
        normalized.includes('from tiers') &&
        !normalized.includes('where id =')
      ) {
        return { rows: [...tiers.values()].map(toDbTier) };
      }

      if (
        normalized.includes('from tiers') &&
        normalized.includes('where id =')
      ) {
        const tier = tiers.get(params?.[0]);
        return { rows: tier ? [toDbTier(tier)] : [] };
      }

      if (
        normalized.includes('from credit_balances') &&
        normalized.includes('where user_id =')
      ) {
        const balance = balances.get(params?.[0]);
        return { rows: balance ? [toDbBalance(balance)] : [] };
      }

      if (normalized.startsWith('insert into credit_balances')) {
        const userId = params?.[0];
        if (!balances.has(userId)) {
          balances.set(userId, { userId, balance: 0, updatedAt: new Date() });
        }
        return { rows: [toDbBalance(balances.get(userId)!)] };
      }

      if (normalized.startsWith('insert into credit_transactions')) {
        transactionCounter++;
        const row: TransactionRow = {
          id: `txn-${transactionCounter}`,
          userId: params?.[0],
          amount: params?.[1],
          amountCents: params?.[4] ?? null,
          reason: params?.[2],
          referenceId: params?.[3],
          createdAt: new Date(Date.now() + transactionCounter),
        };
        const existing = transactions.get(row.userId) ?? [];
        existing.push(row);
        transactions.set(row.userId, existing);
        return { rows: [toDbTransaction(row)] };
      }

      if (normalized.startsWith('with filtered as')) {
        const [userId, start, end, limit, offset] = params as [
          string,
          Date,
          Date,
          number,
          number,
        ];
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
          return {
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
          };
        }
        return {
          rows: page.map((row) => ({ total, ...toDbTransaction(row) })),
        };
      }

      if (
        normalized.includes('from credit_transactions') &&
        normalized.includes('filter (where')
      ) {
        const [userId, start, end] = params as [string, Date, Date];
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
        return {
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
        };
      }

      if (
        normalized.includes('from credit_transactions') &&
        normalized.includes('where user_id =')
      ) {
        const userId = params?.[0];
        const limit = params?.[1] ?? 10;
        const offset = params?.[2] ?? 0;
        const rows = [...(transactions.get(userId) ?? [])]
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(offset, offset + limit);
        return { rows: rows.map(toDbTransaction) };
      }

      return { rows: [] };
    },
    release: () => undefined,
  };
}

test('PgReader.findAllTiers returns the seeded tier catalog in order', async () => {
  const client = createMockClient();
  const reader = new PgReader(client as never);

  const tiers = await reader.findAllTiers();

  assert.deepEqual(
    tiers.map((tier) => tier.id),
    ['free', 'paid_starter', 'paid_pro'],
  );
  assert.equal(tiers[0]!.dailySearchCap, 100);
  assert.equal(tiers[1]!.dailySearchCap, 10000);
  assert.equal(tiers[2]!.dailySearchCap, null);
});

test('PgReader.getCreditBalance reads the current balance', async () => {
  const client = createMockClient();
  client.balances.set('user-1', {
    userId: 'user-1',
    balance: 500,
    updatedAt: new Date(),
  });
  const reader = new PgReader(client as never);

  const balance = await reader.getCreditBalance('user-1');

  assert.equal(balance?.balance, 500);
  assert.equal(await reader.getCreditBalance('missing'), null);
});

test('PgReader.createCreditBalance creates a zero balance only once', async () => {
  const client = createMockClient();
  const reader = new PgReader(client as never);

  const created = await reader.createCreditBalance('user-1');
  const again = await reader.createCreditBalance('user-1');

  assert.equal(created.balance, 0);
  assert.equal(again.balance, 0);
  assert.equal(client.balances.size, 1);
});

test('PgReader.addCreditTransaction appends a ledger row', async () => {
  const client = createMockClient();
  const reader = new PgReader(client as never);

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
  const reader = new PgReader(client as never);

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
  const reader = new PgReader(client as never);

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
  const reader = new PgReader(client as never);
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
  const reader = new PgReader(client as never);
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
  const reader = new PgReader(client as never);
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
  const reader = new PgReader(client as never);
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
  const reader = new PgReader(client as never);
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
  const query = t.mock.fn<
    (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>
  >(async () => ({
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
  }));
  const reader = new PgReader({ query } as never);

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
  const [sql, params] = query.mock.calls[0]!.arguments;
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
