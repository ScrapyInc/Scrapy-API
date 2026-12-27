import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readDatabaseErrorMeta } from '../../../../src/db/pool.ts';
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

function reqNullableStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    assert.fail(`Expected string, got ${typeof value}`);
  }
  return value;
}

function reqKeyType(value: unknown): 'live' | 'test' {
  if (value === 'live' || value === 'test') return value;
  assert.fail(`Unexpected key type: ${String(value)}`);
}

function reqReason(value: unknown): 'topup' | 'x402_topup' | 'api_call' {
  if (value === 'topup' || value === 'x402_topup' || value === 'api_call') {
    return value;
  }
  assert.fail(`Unexpected reason: ${String(value)}`);
}

function reqNum(value: unknown): number {
  if (typeof value !== 'number') {
    assert.fail(`Expected number, got ${typeof value}`);
  }
  return value;
}

function reqDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  assert.ok(value instanceof Date);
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

test('service acquisition failures log and attach sanitized pool timings', async () => {
  const failure = Object.assign(
    new Error('timeout exceeded when trying to connect'),
    { code: 'ETIMEDOUT' },
  );
  const pool: SqlPool = {
    connect: () => Promise.reject(failure),
    query: () => assert.fail('Use a checked-out client for pool queries'),
    totalCount: 4,
    idleCount: 0,
    waitingCount: 2,
  };
  const log = test.mock.fn<Logger['error']>();
  const store = new PgServiceStore(pool, { ...createMockLogger(), error: log });
  await assert.rejects(
    store.withSnapshot(() => Promise.resolve()),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.message, 'Database unavailable');
      assert.equal(error.retryAfterSeconds, 5);
      const meta = must(readDatabaseErrorMeta(error));
      assert.equal(meta.phase, 'connect');
      assert.equal(meta.errorKind, 'connect_timeout');
      assert.equal(meta.databaseCode, 'ETIMEDOUT');
      assert.equal(meta.admissionWaitMs, 0);
      assert.equal(meta.queryMs, 0);
      const [, fields] = must(log.mock.calls[0]).arguments;
      assert.deepEqual(fields, {
        ...meta,
        databaseMs: meta.connectMs,
        poolTotal: 4,
        poolIdle: 0,
        poolWaiting: 2,
      });
      return true;
    },
  );
  await assert.rejects(
    store.createUser('user@example.test', null),
    (error: unknown) => error === failure,
  );
});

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
  label: string | null;
  description: string | null;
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
  apiKeyId: string | null;
  createdAt: Date;
}

function createMockPool() {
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

  let transactionIdCounter = 0;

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
      label: key.label,
      description: key.description,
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
      api_key_id: txn.apiKeyId,
      created_at: txn.createdAt,
    };
  }

  function handleApiKeyMutation(
    normalizedSql: string,
    params: readonly unknown[],
  ) {
    if (normalizedSql.includes('insert into api_keys')) {
      const id = crypto.randomUUID();
      const now = new Date();
      const apiKey: MockApiKey = {
        id,
        userId: reqStr(params[0]),
        keyId: reqStr(params[1]),
        keyType: reqKeyType(params[2]),
        keyLast4: reqStr(params[3]),
        keyHash: reqStr(params[4]),
        isActive: true,
        revokedAt: null,
        expiresAt: reqDateOrNull(params[5]),
        createdAt: now,
        label: reqNullableStr(params[6]),
        description: reqNullableStr(params[7]),
        allowedIps: null,
        allowedOrigins: null,
        restrictionMode: 'none',
      };
      apiKeys.set(id, apiKey);
      apiKeysByKeyId.set(apiKey.keyId, apiKey);
      return Promise.resolve({ rows: [toDbApiKey(apiKey)], rowCount: 1 });
    }
    if (
      normalizedSql.includes('update api_keys set is_active = false') &&
      normalizedSql.includes('revoked_at = now()')
    ) {
      const apiKey = apiKeysByKeyId.get(reqStr(params[0]));
      if (apiKey) {
        apiKey.isActive = false;
        apiKey.revokedAt = new Date();
      }
      return Promise.resolve({ rows: [], rowCount: apiKey ? 1 : 0 });
    }
    if (
      normalizedSql.startsWith('update api_keys set ') &&
      normalizedSql.includes('where id = $1 and user_id = $2')
    ) {
      const apiKey = apiKeys.get(reqStr(params[0]));
      if (!apiKey || apiKey.userId !== params[1]) {
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      applyApiKeyMetadataUpdate(apiKey, normalizedSql, params);
      return Promise.resolve({ rows: [toDbApiKey(apiKey)], rowCount: 1 });
    }
    return null;
  }

  function applyApiKeyMetadataUpdate(
    apiKey: MockApiKey,
    normalizedSql: string,
    params: readonly unknown[],
  ) {
    const setClauseMatch = /^update api_keys set (.+?) where /.exec(
      normalizedSql,
    );
    if (!setClauseMatch) return;
    const assignments = must(setClauseMatch[1], 'set clause')
      .split(',')
      .map((part) => part.trim());
    for (const assignment of assignments) {
      const match = /^(label|description) = \$(\d+)$/.exec(assignment);
      if (!match) continue;
      const value = reqNullableStr(params[Number(match[2]) - 1]);
      if (match[1] === 'label') {
        apiKey.label = value;
      } else {
        apiKey.description = value;
      }
    }
  }

  function handleCreditMutation(
    normalizedSql: string,
    params: readonly unknown[],
  ) {
    if (normalizedSql.includes('insert into credit_transactions')) {
      const userId = reqStr(params[0]);
      transactionIdCounter++;
      const isApiCall = normalizedSql.includes("'api_call'");
      const transaction: MockCreditTransaction = {
        id: `txn-${transactionIdCounter}`,
        userId,
        amount: isApiCall ? Number(params[1] ?? 0) : reqNum(params[1]),
        reason: isApiCall ? 'api_call' : reqReason(params[2]),
        referenceId: reqNullableStr(isApiCall ? params[2] : params[3]),
        apiKeyId: isApiCall ? reqNullableStr(params[3]) : null,
        createdAt: new Date(),
      };
      const existing = creditTransactions.get(userId) ?? [];
      existing.unshift(transaction);
      creditTransactions.set(userId, existing);
      return Promise.resolve({
        rows: [toDbCreditTransaction(transaction)],
        rowCount: 1,
      });
    }
    if (
      normalizedSql.includes(
        'update credit_balances set balance = balance - $2',
      )
    ) {
      const userId = reqStr(params[0]);
      const balance =
        (creditBalances.get(userId)?.balance ?? 0) - Number(params[1] ?? 0);
      const now = new Date();
      creditBalances.set(userId, { userId, balance, updatedAt: now });
      return Promise.resolve({
        rows: [toDbCreditBalance({ userId, balance, updatedAt: now })],
        rowCount: 1,
      });
    }
    if (
      normalizedSql.includes('insert into credit_balances') ||
      normalizedSql.includes('on conflict (user_id) do update')
    ) {
      const userId = reqStr(params[0]);
      const balance =
        (creditBalances.get(userId)?.balance ?? 0) + Number(params[1] ?? 0);
      const now = new Date();
      creditBalances.set(userId, { userId, balance, updatedAt: now });
      return Promise.resolve({
        rows: [toDbCreditBalance({ userId, balance, updatedAt: now })],
        rowCount: 1,
      });
    }
    return null;
  }

  function rowResult(row: { [column: string]: unknown } | undefined) {
    return Promise.resolve({
      rows: row ? [row] : [],
      rowCount: row ? 1 : 0,
    });
  }

  function selectApiKeys(normalizedSql: string, params: readonly unknown[]) {
    if (normalizedSql.includes('where key_id =')) {
      const apiKey = apiKeysByKeyId.get(reqStr(params[0]));
      return rowResult(apiKey ? toDbApiKey(apiKey) : undefined);
    }
    const userId = reqStr(params[0]);
    const results = [...apiKeys.values()]
      .filter((key) => key.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return Promise.resolve({
      rows: results.map(toDbApiKey),
      rowCount: results.length,
    });
  }

  function selectTransactions(
    normalizedSql: string,
    params: readonly unknown[],
  ) {
    if (normalizedSql.includes("reason = 'api_call'")) {
      const match = (creditTransactions.get(reqStr(params[0])) ?? []).find(
        (transaction) =>
          transaction.reason === 'api_call' &&
          transaction.referenceId === params[1],
      );
      return rowResult(match ? toDbCreditTransaction(match) : undefined);
    }
    const limit = typeof params[1] === 'number' ? params[1] : 10;
    const rows = (creditTransactions.get(reqStr(params[0])) ?? [])
      .slice(0, limit)
      .map(toDbCreditTransaction);
    return Promise.resolve({ rows, rowCount: rows.length });
  }

  function handleSelect(normalizedSql: string, params: readonly unknown[]) {
    if (normalizedSql.includes('from users')) {
      const user = normalizedSql.includes('where email =')
        ? [...users.values()].find((u) => u.email === params[0])
        : users.get(reqStr(params[0]));
      return rowResult(user ? toDbUser(user) : undefined);
    }
    if (normalizedSql.includes('from api_keys')) {
      return selectApiKeys(normalizedSql, params);
    }
    if (normalizedSql.includes('from tiers')) {
      const tier = tiers.get(reqStr(params[0]));
      return rowResult(tier ? toDbTier(tier) : undefined);
    }
    if (normalizedSql.includes('from credit_balances')) {
      const balance = creditBalances.get(reqStr(params[0]));
      return rowResult(balance ? toDbCreditBalance(balance) : undefined);
    }
    if (normalizedSql.includes('from credit_transactions')) {
      return selectTransactions(normalizedSql, params);
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  function handleTxOrUser(normalizedSql: string, params: readonly unknown[]) {
    if (
      normalizedSql === 'begin isolation level repeatable read' ||
      normalizedSql === 'begin'
    ) {
      mockClient.inTransaction = true;
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (normalizedSql === 'commit' || normalizedSql === 'rollback') {
      mockClient.inTransaction = false;
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (normalizedSql.includes('insert into users')) {
      const id = crypto.randomUUID();
      const now = new Date();
      const user: MockUser = {
        id,
        email: reqStr(params[0]),
        passwordHash: reqNullableStr(params[1]),
        securityVersion: 0,
        googleLinkRevision: 0,
        fullName: null,
        avatarUrl: null,
        createdAt: now,
        updatedAt: now,
      };
      users.set(id, user);
      return Promise.resolve({ rows: [toDbUser(user)], rowCount: 1 });
    }
    return null;
  }

  const mockClient: SqlClient & { inTransaction: boolean } = {
    inTransaction: false,
    query(sql: string, params: readonly unknown[] = []) {
      const normalizedSql = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      const txResult = handleTxOrUser(normalizedSql, params);
      if (txResult) return txResult;
      const keyResult = handleApiKeyMutation(normalizedSql, params);
      if (keyResult) return keyResult;
      const creditResult = handleCreditMutation(normalizedSql, params);
      if (creditResult) return creditResult;
      if (normalizedSql.includes('select')) {
        return handleSelect(normalizedSql, params);
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    release: () => undefined,
  };

  const pool: SqlPool = {
    connect: () => Promise.resolve(mockClient),
    query: (sql, params) => mockClient.query(sql, params),
  };
  return pool;
}

test('PgServiceStore.createUser creates user with password hash', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser('test@example.com', 'hashed-password');

  assert.ok(user);
  assert.ok(user.id);
  assert.equal(user.email, 'test@example.com');
  assert.equal(user.passwordHash, 'hashed-password');
  assert.equal(user.securityVersion, 0);
  assert.equal(user.googleLinkRevision, 0);
});

test('PgServiceStore.createUser accepts a password-less Google account', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser('google@example.com', null);

  assert.equal(user.passwordHash, null);
});

test('PgServiceStore.createUser gives new users the free tier', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser(
    'tier-test@example.com',
    'hashed-password',
  );

  assert.equal(user.tierId, 'free');
  const found = await store.withSnapshot((reader) =>
    reader.findUserById(user.id),
  );
  assert.equal(found?.tierId, 'free');
});

test('PgServiceStore.createUser creates unique users', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user1 = await store.createUser('user1@example.com', 'hash1');
  const user2 = await store.createUser('user2@example.com', 'hash2');

  assert.notEqual(user1.id, user2.id);
});

test('PgServiceStore.withSnapshot provides reader access', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser('test@example.com', 'hashed-password');

  const found = await store.withSnapshot((reader) =>
    reader.findUserById(user.id),
  );

  assert.ok(found);
  assert.equal(found.id, user.id);
  assert.equal(found.email, 'test@example.com');
});

test('PgServiceStore.createApiKey creates API key with all fields', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser('test@example.com', 'hashed-password');
  const apiKey = await store.createApiKey(
    user.id,
    'testkey123',
    'live',
    'abcd',
    'keyhash',
    null,
  );

  assert.ok(apiKey);
  assert.ok(apiKey.id);
  assert.equal(apiKey.userId, user.id);
  assert.equal(apiKey.keyId, 'testkey123');
  assert.equal(apiKey.keyType, 'live');
  assert.equal(apiKey.keyLast4, 'abcd');
  assert.equal(apiKey.keyHash, 'keyhash');
  assert.equal(apiKey.isActive, true);
  assert.equal(apiKey.revokedAt, null);
  assert.equal(apiKey.label, null);
  assert.equal(apiKey.description, null);
});

test('PgServiceStore.createApiKey stores and returns label and description', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser(
    'metadata@example.com',
    'hashed-password',
  );
  const apiKey = await store.createApiKey(
    user.id,
    'metakey123',
    'test',
    'wxyz',
    'keyhash',
    null,
    {
      label: 'Production',
      description: 'Used by the checkout service',
    },
  );

  assert.equal(apiKey.label, 'Production');
  assert.equal(apiKey.description, 'Used by the checkout service');
});

test('PgServiceStore.updateOwnedApiKeyMetadata updates supplied fields and enforces ownership', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const owner = await store.createUser(
    'owner-meta@example.com',
    'hashed-password',
  );
  const other = await store.createUser(
    'other-meta@example.com',
    'hashed-password',
  );
  const expiresAt = new Date('2027-01-01T00:00:00.000Z');
  const apiKey = await store.createApiKey(
    owner.id,
    'patchkey123',
    'live',
    '9999',
    'secret-hash',
    expiresAt,
    { label: 'Initial', description: 'Original description' },
  );

  // Label-only update preserves description and all non-metadata fields
  const labelResult = await store.updateOwnedApiKeyMetadata(
    owner.id,
    apiKey.id,
    {
      label: 'Renamed',
    },
  );
  assert.equal(labelResult.outcome, 'updated');
  assert.equal(labelResult.key.label, 'Renamed');
  assert.equal(labelResult.key.description, 'Original description');
  assert.equal(labelResult.key.keyId, 'patchkey123');
  assert.equal(labelResult.key.keyHash, 'secret-hash');
  assert.equal(labelResult.key.isActive, true);
  assert.equal(labelResult.key.revokedAt, null);
  assert.equal(
    labelResult.key.expiresAt?.toISOString(),
    expiresAt.toISOString(),
  );
  assert.equal(labelResult.key.userId, owner.id);

  // Description-only clear preserves label
  const clearDesc = await store.updateOwnedApiKeyMetadata(owner.id, apiKey.id, {
    description: null,
  });
  assert.equal(clearDesc.outcome, 'updated');
  assert.equal(clearDesc.key.label, 'Renamed');
  assert.equal(clearDesc.key.description, null);

  // Updating both fields together
  const bothResult = await store.updateOwnedApiKeyMetadata(
    owner.id,
    apiKey.id,
    {
      label: null,
      description: 'Updated notes',
    },
  );
  assert.equal(bothResult.outcome, 'updated');
  assert.equal(bothResult.key.label, null);
  assert.equal(bothResult.key.description, 'Updated notes');

  // Foreign user, missing UUID, and non-UUID all return not_found without mutating key
  assert.deepEqual(
    await store.updateOwnedApiKeyMetadata(other.id, apiKey.id, {
      label: 'Hijack',
    }),
    { outcome: 'not_found' },
  );
  assert.deepEqual(
    await store.updateOwnedApiKeyMetadata(owner.id, crypto.randomUUID(), {
      label: 'Missing',
    }),
    { outcome: 'not_found' },
  );
  assert.deepEqual(
    await store.updateOwnedApiKeyMetadata(owner.id, 'not-a-uuid', {
      label: 'Invalid',
    }),
    { outcome: 'not_found' },
  );

  const persisted = must(
    await store.withSnapshot((reader) =>
      reader.findApiKeyByKeyId('patchkey123'),
    ),
    'expected persisted api key',
  );
  assert.equal(persisted.label, null);
  assert.equal(persisted.description, 'Updated notes');
});

test('PgServiceStore.revokeApiKey marks key as revoked', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser('test@example.com', 'hashed-password');
  const apiKey = await store.createApiKey(
    user.id,
    'revoke-key',
    'live',
    'abcd',
    'hash',
    null,
  );

  assert.equal(apiKey.isActive, true);
  assert.equal(apiKey.revokedAt, null);

  await store.revokeApiKey('revoke-key');

  const revoked = await store.withSnapshot((reader) =>
    reader.findApiKeyByKeyId('revoke-key'),
  );
  assert.ok(revoked);
  assert.equal(revoked.isActive, false);
  assert.ok(revoked.revokedAt);
});

test('PgServiceStore.createCreditTransaction creates transaction record', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser('test@example.com', 'hashed-password');
  const txn = await store.createCreditTransaction(
    user.id,
    1000,
    'topup',
    'payment-123',
  );

  assert.ok(txn);
  assert.ok(txn.id);
  assert.equal(txn.userId, user.id);
  assert.equal(txn.amount, 1000);
  assert.equal(txn.reason, 'topup');
  assert.equal(txn.referenceId, 'payment-123');
});

test('PgServiceStore.updateCreditBalance updates balance correctly', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser('test@example.com', 'hashed-password');

  // Initial balance should be 0
  let balance = await store.withSnapshot((reader) =>
    reader.findCreditBalanceByUserId(user.id),
  );
  assert.ok(balance === null || balance.balance === 0);

  await store.createCreditTransaction(user.id, 1000, 'topup', 'payment-123');
  await store.updateCreditBalance(user.id, 1000);

  balance = await store.withSnapshot((reader) =>
    reader.findCreditBalanceByUserId(user.id),
  );
  assert.ok(balance);
  assert.equal(balance.balance, 1000);

  await store.createCreditTransaction(user.id, -1, 'api_call', 'key-id');
  await store.updateCreditBalance(user.id, -1);

  balance = await store.withSnapshot((reader) =>
    reader.findCreditBalanceByUserId(user.id),
  );
  assert.ok(balance);
  assert.equal(balance.balance, 999);
});

test('PgServiceStore.deductCreditsWithLedger charges once per request id', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());
  const user = await store.createUser('meter@example.com', 'hashed-password');
  await store.updateCreditBalance(user.id, 10);

  const key = await store.createApiKey(
    user.id,
    'meterkey',
    'live',
    'abcd',
    'hash',
    null,
  );
  const result = await store.deductCreditsWithLedger(
    user.id,
    3,
    'request-1',
    key.id,
  );

  assert.deepEqual(result, { newBalance: 7, duplicate: false });
  const balance = await store.withSnapshot((reader) =>
    reader.getCreditBalance(user.id),
  );
  assert.equal(balance?.balance, 7);
  const transactions = await store.withSnapshot((reader) =>
    reader.findCreditTransactionsByUserId(user.id, 10),
  );
  assert.equal(transactions.length, 1);
  const recorded = must(transactions[0], 'expected recorded transaction');
  assert.equal(recorded.amount, -3);
  assert.equal(recorded.reason, 'api_call');
  assert.equal(recorded.referenceId, 'request-1');
  assert.equal(recorded.apiKeyId, key.id);

  const replay = await store.deductCreditsWithLedger(
    user.id,
    3,
    'request-1',
    key.id,
  );
  assert.deepEqual(replay, { newBalance: 7, duplicate: true });
  const replayedTransactions = await store.withSnapshot((reader) =>
    reader.findCreditTransactionsByUserId(user.id, 10),
  );
  assert.equal(replayedTransactions.length, 1);
});

test('PgServiceStore.deductCreditsWithLedger refuses to overdraw the balance', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());
  const user = await store.createUser(
    'meter-overdraw@example.com',
    'hashed-password',
  );
  await store.updateCreditBalance(user.id, 2);

  await assert.rejects(
    () => store.deductCreditsWithLedger(user.id, 3, 'request-2', null),
    (error: unknown) =>
      error instanceof HttpError && error.code === 'INSUFFICIENT_CREDITS',
  );

  const balance = await store.withSnapshot((reader) =>
    reader.getCreditBalance(user.id),
  );
  assert.equal(balance?.balance, 2);
  const transactions = await store.withSnapshot((reader) =>
    reader.findCreditTransactionsByUserId(user.id, 10),
  );
  assert.deepEqual(transactions, []);
});

test('PgServiceStore.findApiKeysByUserId returns keys ordered by created_at desc', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser('test@example.com', 'hashed-password');

  await store.createApiKey(user.id, 'key1', 'live', 'aaaa', 'hash1', null);
  // Small delay to ensure different timestamps
  await new Promise((r) => setTimeout(r, 10));
  await store.createApiKey(user.id, 'key2', 'test', 'bbbb', 'hash2', null);

  const keys = await store.withSnapshot((reader) =>
    reader.findApiKeysByUserId(user.id),
  );

  assert.equal(keys.length, 2);
  assert.equal(must(keys[0], 'first key').keyId, 'key2');
  assert.equal(must(keys[1], 'second key').keyId, 'key1');
});

test('PgServiceStore.withSnapshot propagates HttpError', async () => {
  const mockPool = createMockPool();
  const store = new PgServiceStore(mockPool, createMockLogger());

  const user = await store.createUser('test@example.com', 'hashed-password');

  try {
    await store.withSnapshot(async (reader) => {
      await reader.findUserById(user.id);
      throw new HttpError(400, 'TEST_ERROR', 'Intentional error');
    });
    assert.fail('Should have thrown');
  } catch (error) {
    assert.ok(error instanceof HttpError);
    assert.equal(error.code, 'TEST_ERROR');
    assert.equal(error.message, 'Intentional error');
    assert.equal(error.statusCode, 400);
  }

  // User should still exist (error propagated, transaction rolled back)
  const found = await store.withSnapshot((reader) =>
    reader.findUserById(user.id),
  );
  assert.ok(found);
  assert.ok(found.id);
});
