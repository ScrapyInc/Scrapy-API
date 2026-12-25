import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SqlClient } from '../../../../src/db/rows.ts';
import { PgReader } from '../../../../src/db/service/reader.ts';
import { must } from '../../../helpers/assert.ts';

interface MockUser {
  id: string;
  email: string;
  passwordHash: string | null;
  securityVersion: number;
  googleLinkRevision: number;
  fullName: string | null;
  avatarUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface MockApiKey {
  id: string;
  userId: string;
  keyId: string;
  keyType: 'live' | 'test';
  keyLast4: string;
  keyHash: string;
  isActive: boolean;
  revokedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
  allowedIps: string[] | null;
  allowedOrigins: string[] | null;
  restrictionMode: 'none' | 'ip' | 'origin' | 'both';
}

interface MockTier {
  id: string;
  name: string;
  dailySearchCap: number | null;
  monthlySearchCap: number | null;
  creditPerSearch: number;
  monthlyPriceCents: number;
  createdAt: Date;
}

interface MockCreditBalance {
  userId: string;
  balance: number;
  updatedAt: Date;
}

interface MockCreditTransaction {
  id: string;
  userId: string;
  amount: number;
  reason: 'topup' | 'x402_topup' | 'api_call';
  referenceId: string | null;
  createdAt: Date;
}

function createMockClient() {
  const users = new Map<string, MockUser>();
  const apiKeys = new Map<string, MockApiKey>();
  const apiKeysByKeyId = new Map<string, MockApiKey>();
  const tiers = new Map<string, MockTier>();
  const creditBalances = new Map<string, MockCreditBalance>();
  const creditTransactions = new Map<string, MockCreditTransaction[]>();

  // Seed a tier
  tiers.set('free', {
    id: 'free',
    name: 'Free',
    dailySearchCap: 100,
    monthlySearchCap: null,
    creditPerSearch: 1,
    monthlyPriceCents: 0,
    createdAt: new Date(),
  });

  function toDbUser(user: MockUser) {
    return {
      id: user.id,
      email: user.email,
      password_hash: user.passwordHash,
      security_version: user.securityVersion,
      google_link_revision: user.googleLinkRevision,
      full_name: user.fullName,
      avatar_url: user.avatarUrl,
      created_at: user.createdAt,
      updated_at: user.updatedAt,
    };
  }

  function toDbApiKey(key: MockApiKey) {
    return {
      id: key.id,
      user_id: key.userId,
      key_id: key.keyId,
      key_type: key.keyType,
      key_last4: key.keyLast4,
      key_hash: key.keyHash,
      is_active: key.isActive,
      revoked_at: key.revokedAt,
      expires_at: key.expiresAt,
      created_at: key.createdAt,
      allowed_ips: key.allowedIps,
      allowed_origins: key.allowedOrigins,
      restriction_mode: key.restrictionMode,
    };
  }

  function toDbTier(tier: MockTier) {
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

  function toDbCreditBalance(balance: MockCreditBalance) {
    return {
      user_id: balance.userId,
      balance: balance.balance,
      updated_at: balance.updatedAt,
    };
  }

  function toDbCreditTransaction(txn: MockCreditTransaction) {
    return {
      id: txn.id,
      user_id: txn.userId,
      amount: txn.amount,
      reason: txn.reason,
      reference_id: txn.referenceId,
      api_key_id: null,
      created_at: txn.createdAt,
    };
  }

  function rowResult(row: { [column: string]: unknown } | undefined) {
    return Promise.resolve({
      rows: row ? [row] : [],
      rowCount: row ? 1 : 0,
    });
  }

  function selectUser(normalizedSql: string, firstParam: unknown) {
    let user: MockUser | undefined;
    if (normalizedSql.includes('where email =')) {
      user = [...users.values()].find((u) => u.email === firstParam);
    } else if (typeof firstParam === 'string') {
      user = users.get(firstParam);
    }
    return rowResult(user ? toDbUser(user) : undefined);
  }

  function selectApiKeys(normalizedSql: string, firstParam: unknown) {
    if (normalizedSql.includes('where key_id =')) {
      const key =
        typeof firstParam === 'string'
          ? apiKeysByKeyId.get(firstParam)
          : undefined;
      return rowResult(key ? toDbApiKey(key) : undefined);
    }
    const results = [...apiKeys.values()]
      .filter((key) => key.userId === firstParam)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return Promise.resolve({
      rows: results.map(toDbApiKey),
      rowCount: results.length,
    });
  }

  function selectTransactions(params: readonly unknown[]) {
    const firstParam = params[0];
    const limit = typeof params[1] === 'number' ? params[1] : 10;
    const transactions =
      typeof firstParam === 'string'
        ? (creditTransactions.get(firstParam) ?? [])
        : [];
    const rows = [...transactions]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map(toDbCreditTransaction);
    return Promise.resolve({ rows, rowCount: rows.length });
  }

  function handleSelect(normalizedSql: string, params: readonly unknown[]) {
    const firstParam = params[0];
    if (normalizedSql.includes('from users')) {
      return selectUser(normalizedSql, firstParam);
    }
    if (normalizedSql.includes('from api_keys')) {
      return selectApiKeys(normalizedSql, firstParam);
    }
    if (normalizedSql.includes('from tiers')) {
      const tier =
        typeof firstParam === 'string' ? tiers.get(firstParam) : undefined;
      return rowResult(tier ? toDbTier(tier) : undefined);
    }
    if (normalizedSql.includes('from credit_balances')) {
      const balance =
        typeof firstParam === 'string'
          ? creditBalances.get(firstParam)
          : undefined;
      return rowResult(balance ? toDbCreditBalance(balance) : undefined);
    }
    if (normalizedSql.includes('from credit_transactions')) {
      return selectTransactions(params);
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  return {
    users,
    apiKeys,
    apiKeysByKeyId,
    tiers,
    creditBalances,
    creditTransactions,
    query(sql: string, params: readonly unknown[] = []) {
      const normalizedSql = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      if (!normalizedSql.includes('select')) {
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      return handleSelect(normalizedSql, params);
    },
    release: () => undefined,
  };
}

test('PgReader.findUserByEmail finds user by email', async () => {
  const mockClient = createMockClient();
  const userId = 'test-user-id';
  mockClient.users.set(userId, {
    id: userId,
    email: 'test@example.com',
    passwordHash: 'hashed',
    securityVersion: 0,
    googleLinkRevision: 0,
    fullName: null,
    avatarUrl: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const reader = new PgReader(mockClient);
  const user = await reader.findUserByEmail('test@example.com');
  assert.ok(user);

  assert.equal(user.id, userId);
  assert.equal(user.email, 'test@example.com');
  assert.ok(user.passwordHash);
  assert.equal(user.securityVersion, 0);
});

test('PgReader.findUserByEmail returns null for non-existent email', async () => {
  const mockClient = createMockClient();
  const reader = new PgReader(mockClient);
  const user = await reader.findUserByEmail('nonexistent@example.com');
  assert.equal(user, null);
});

test('PgReader.findUserById finds user by id', async () => {
  const mockClient = createMockClient();
  const userId = 'test-user-id';
  mockClient.users.set(userId, {
    id: userId,
    email: 'test@example.com',
    passwordHash: 'hashed',
    securityVersion: 3,
    googleLinkRevision: 1,
    fullName: 'Test User',
    avatarUrl: 'https://example.com/avatar.png',
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const reader = new PgReader(mockClient);
  const user = await reader.findUserById(userId);
  assert.ok(user);

  assert.equal(user.id, userId);
  assert.equal(user.email, 'test@example.com');
  assert.equal(user.securityVersion, 3);
  assert.equal(user.googleLinkRevision, 1);
  assert.equal(user.fullName, 'Test User');
  assert.equal(user.avatarUrl, 'https://example.com/avatar.png');
});

test('PgReader.findApiKeyByKeyId finds api key by key_id', async () => {
  const mockClient = createMockClient();
  const keyId = 'test-key-id';
  const apiKey: MockApiKey = {
    id: 'api-key-id',
    userId: 'user-id',
    keyId,
    keyType: 'live',
    keyLast4: 'abcd',
    keyHash: 'keyhash',
    isActive: true,
    revokedAt: null,
    expiresAt: null,
    createdAt: new Date(),
    allowedIps: null,
    allowedOrigins: null,
    restrictionMode: 'none',
  };
  mockClient.apiKeys.set(apiKey.id, apiKey);
  mockClient.apiKeysByKeyId.set(keyId, apiKey);

  const reader = new PgReader(mockClient);
  const key = await reader.findApiKeyByKeyId(keyId);
  assert.ok(key);

  assert.equal(key.keyId, keyId);
  assert.equal(key.keyType, 'live');
  assert.equal(key.keyLast4, 'abcd');
});

test('PgReader.findApiKeysByUserId returns user keys ordered by created_at desc', async () => {
  const mockClient = createMockClient();
  const userId = 'user-id';
  const key1: MockApiKey = {
    id: 'key-1',
    userId,
    keyId: 'key1',
    keyType: 'live',
    keyLast4: 'aaaa',
    keyHash: 'hash1',
    isActive: true,
    revokedAt: null,
    expiresAt: null,
    createdAt: new Date(Date.now() - 1000),
    allowedIps: null,
    allowedOrigins: null,
    restrictionMode: 'none',
  };
  const key2: MockApiKey = {
    id: 'key-2',
    userId,
    keyId: 'key2',
    keyType: 'test',
    keyLast4: 'bbbb',
    keyHash: 'hash2',
    isActive: true,
    revokedAt: null,
    expiresAt: null,
    createdAt: new Date(),
    allowedIps: null,
    allowedOrigins: null,
    restrictionMode: 'none',
  };
  mockClient.apiKeys.set(key1.id, key1);
  mockClient.apiKeys.set(key2.id, key2);
  mockClient.apiKeysByKeyId.set(key1.keyId, key1);
  mockClient.apiKeysByKeyId.set(key2.keyId, key2);

  const reader = new PgReader(mockClient);
  const keys = await reader.findApiKeysByUserId(userId);

  assert.equal(keys.length, 2);
  assert.ok(keys[0]);
  assert.ok(keys[1]);
  assert.equal(keys[0].keyId, 'key2');
  assert.equal(keys[1].keyId, 'key1');
});

test('PgReader.findTierById finds tier by id', async () => {
  const mockClient = createMockClient();
  const reader = new PgReader(mockClient);
  const tier = await reader.findTierById('free');
  assert.ok(tier);

  assert.equal(tier.id, 'free');
  assert.equal(tier.name, 'Free');
  assert.equal(tier.dailySearchCap, 100);
});

test('PgReader.findCreditBalanceByUserId returns balance', async () => {
  const mockClient = createMockClient();
  const userId = 'user-id';
  mockClient.creditBalances.set(userId, {
    userId,
    balance: 1000,
    updatedAt: new Date(),
  });

  const reader = new PgReader(mockClient);
  const balance = await reader.findCreditBalanceByUserId(userId);
  assert.ok(balance);

  assert.equal(balance.balance, 1000);
});

test('PgReader.findCreditTransactionsByUserId returns transactions', async () => {
  const mockClient = createMockClient();
  const userId = 'user-id';
  const now = new Date();
  mockClient.creditTransactions.set(userId, [
    {
      id: 'txn-1',
      userId,
      amount: -1,
      reason: 'api_call',
      referenceId: 'key-id',
      createdAt: new Date(now.getTime() - 1000),
    },
    {
      id: 'txn-2',
      userId,
      amount: 1000,
      reason: 'topup',
      referenceId: 'payment-123',
      createdAt: now,
    },
  ]);

  const reader = new PgReader(mockClient);
  const transactions = await reader.findCreditTransactionsByUserId(userId, 10);

  assert.equal(transactions.length, 2);
  assert.ok(transactions[0]);
  assert.ok(transactions[1]);
  assert.equal(transactions[0].amount, 1000);
  assert.equal(transactions[1].amount, -1);
});
test('PgReader API key queries select label and description without leaking extras', async () => {
  const statements: string[] = [];
  const row = {
    id: 'api-key-id',
    user_id: 'user-id',
    key_id: 'meta-key',
    key_type: 'live',
    key_last4: 'abcd',
    key_hash: 'keyhash',
    is_active: true,
    revoked_at: null,
    expires_at: null,
    created_at: new Date(),
    label: 'Production',
    description: null,
    allowed_ips: null,
    allowed_origins: null,
    restriction_mode: 'none',
  };
  const client: SqlClient = {
    query(sql: string) {
      statements.push(sql.replace(/\s+/g, ' ').trim().toLowerCase());
      return Promise.resolve({ rows: [row], rowCount: 1 });
    },
    release: () => undefined,
  };
  const reader = new PgReader(client);

  const byKeyId = await reader.findApiKeyByKeyId('meta-key');
  const byUser = await reader.findApiKeysByUserId('user-id');

  const foundByKeyId = must(byKeyId, 'expected key by keyId');
  assert.equal(foundByKeyId.label, 'Production');
  assert.equal(foundByKeyId.description, null);
  const foundInList = must(byUser[0], 'expected key in user list');
  assert.equal(foundInList.label, 'Production');
  assert.equal(statements.length, 2);
  for (const statement of statements) {
    assert.match(
      statement,
      /select [\s\S]*\blabel, description\b[\s\S]* from api_keys/,
    );
  }
});
