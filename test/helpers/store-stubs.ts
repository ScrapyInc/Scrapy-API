import type { BuildAppOptions } from '../../src/app.ts';
import type { SqlPool } from '../../src/db/rows.ts';
import type { PaddleStore } from '../../src/db/service/paddle-store.ts';
import type {
  ServiceReader,
  ServiceStore,
} from '../../src/db/service/types.ts';

export type TestAppRedis = NonNullable<BuildAppOptions['redis']>;

function unexpected(name: string): () => Promise<never> {
  return () => Promise.reject(new Error(`Unexpected stub call: ${name}`));
}

export function createStubPaddleStore(
  overrides: Partial<PaddleStore> = {},
): PaddleStore {
  return {
    getSubscriptionByUserId: unexpected('getSubscriptionByUserId'),
    ensureSubscriptionRow: unexpected('ensureSubscriptionRow'),
    findSubscriptionByCustomerId: unexpected('findSubscriptionByCustomerId'),
    findSubscriptionBySubscriptionId: unexpected(
      'findSubscriptionBySubscriptionId',
    ),
    withUserSubscriptionLock: unexpected('withUserSubscriptionLock'),
    applyProjectedSubscription: unexpected('applyProjectedSubscription'),
    listDueSubscriptionReconciliations: unexpected(
      'listDueSubscriptionReconciliations',
    ),
    claimDueSubscriptionReconciliation: unexpected(
      'claimDueSubscriptionReconciliation',
    ),
    scheduleSubscriptionReconciliation: unexpected(
      'scheduleSubscriptionReconciliation',
    ),
    getOpenCheckoutIntent: unexpected('getOpenCheckoutIntent'),
    createCheckoutIntent: unexpected('createCheckoutIntent'),
    updateCheckoutIntent: unexpected('updateCheckoutIntent'),
    closeCheckoutIntent: unexpected('closeCheckoutIntent'),
    listDueCheckoutIntentReconciliations: unexpected(
      'listDueCheckoutIntentReconciliations',
    ),
    claimDueCheckoutIntentReconciliation: unexpected(
      'claimDueCheckoutIntentReconciliation',
    ),
    getUpgradeByUserId: unexpected('getUpgradeByUserId'),
    upsertUpgrade: unexpected('upsertUpgrade'),
    updateUpgradeStatus: unexpected('updateUpgradeStatus'),
    getDowngradeByUserId: unexpected('getDowngradeByUserId'),
    upsertDowngrade: unexpected('upsertDowngrade'),
    updateDowngradeStatus: unexpected('updateDowngradeStatus'),
    enqueuePaddleEvent: unexpected('enqueuePaddleEvent'),
    leaseDuePaddleEvents: unexpected('leaseDuePaddleEvents'),
    markPaddleEventProcessed: unexpected('markPaddleEventProcessed'),
    releasePaddleEventForRetry: unexpected('releasePaddleEventForRetry'),
    ...overrides,
  };
}

export function createStubServiceReader(
  overrides: Partial<ServiceReader> = {},
): ServiceReader {
  return {
    findUserById: unexpected('findUserById'),
    findUserByEmail: unexpected('findUserByEmail'),
    findApiKeyByKeyId: unexpected('findApiKeyByKeyId'),
    findApiKeysByUserId: unexpected('findApiKeysByUserId'),
    findAllTiers: unexpected('findAllTiers'),
    findTierById: unexpected('findTierById'),
    findCreditBalanceByUserId: unexpected('findCreditBalanceByUserId'),
    getCreditBalance: unexpected('getCreditBalance'),
    createCreditBalance: unexpected('createCreditBalance'),
    addCreditTransaction: unexpected('addCreditTransaction'),
    findCreditTransactionsByUserId: unexpected(
      'findCreditTransactionsByUserId',
    ),
    findCreditTransactionsByUser: unexpected('findCreditTransactionsByUser'),
    summarizeBillingPeriod: unexpected('summarizeBillingPeriod'),
    readBillingKeyUsage: unexpected('readBillingKeyUsage'),
    readBillingTransactionPage: unexpected('readBillingTransactionPage'),
    findSessionBySecretDigest: unexpected('findSessionBySecretDigest'),
    findSessionByIdForUser: unexpected('findSessionByIdForUser'),
    findLiveSessionsByUserId: unexpected('findLiveSessionsByUserId'),
    ...overrides,
  };
}

export function createStubServiceStore(
  overrides: Partial<ServiceStore> = {},
): ServiceStore {
  return {
    withSnapshot: unexpected('withSnapshot'),
    createUser: unexpected('createUser'),
    createApiKey: unexpected('createApiKey'),
    revokeApiKey: unexpected('revokeApiKey'),
    revokeOwnedApiKey: unexpected('revokeOwnedApiKey'),
    updateOwnedApiKeyMetadata: unexpected('updateOwnedApiKeyMetadata'),
    rotateOwnedApiKey: unexpected('rotateOwnedApiKey'),
    createCreditTransaction: unexpected('createCreditTransaction'),
    updateCreditBalance: unexpected('updateCreditBalance'),
    applyCreditTransaction: unexpected('applyCreditTransaction'),
    deductCreditsWithLedger: unexpected('deductCreditsWithLedger'),
    applyMockPayment: unexpected('applyMockPayment'),
    createSession: unexpected('createSession'),
    resolveSession: unexpected('resolveSession'),
    renewSession: unexpected('renewSession'),
    revokeSession: unexpected('revokeSession'),
    revokeAllSessions: unexpected('revokeAllSessions'),
    listLiveSessions: unexpected('listLiveSessions'),
    createPreAuthContext: unexpected('createPreAuthContext'),
    findPreAuthContext: unexpected('findPreAuthContext'),
    findPreAuthContextRecord: unexpected('findPreAuthContextRecord'),
    consumePreAuthContext: unexpected('consumePreAuthContext'),
    hasGoogleIdentity: unexpected('hasGoogleIdentity'),
    signupWithPassword: unexpected('signupWithPassword'),
    findUserByEmail: unexpected('findUserByEmail'),
    signinWithPassword: unexpected('signinWithPassword'),
    addPassword: unexpected('addPassword'),
    changePassword: unexpected('changePassword'),
    createGoogleAttempt: unexpected('createGoogleAttempt'),
    claimGoogleAttempt: unexpected('claimGoogleAttempt'),
    publishGoogleCompletion: unexpected('publishGoogleCompletion'),
    consumeGoogleCompletion: unexpected('consumeGoogleCompletion'),
    completeGoogleSignIn: unexpected('completeGoogleSignIn'),
    completeGoogleLink: unexpected('completeGoogleLink'),
    unlinkGoogle: unexpected('unlinkGoogle'),
    deleteGoogleAttempt: unexpected('deleteGoogleAttempt'),
    resolveApiKeyContext: unexpected('resolveApiKeyContext'),
    touchApiKeyLastUsed: unexpected('touchApiKeyLastUsed'),
    ...overrides,
  };
}

export function createStubSqlPool(overrides: Partial<SqlPool> = {}): SqlPool {
  const defaultQuery: SqlPool['query'] = () =>
    Promise.resolve({ rows: [], rowCount: 0 });
  return {
    query: defaultQuery,
    connect: () =>
      Promise.resolve({
        query: defaultQuery,
        release: () => undefined,
      }),
    ...overrides,
  };
}

function createNoopPipeline(): ReturnType<TestAppRedis['pipeline']> {
  const pipeline: ReturnType<TestAppRedis['pipeline']> = {
    incr: () => pipeline,
    decr: () => pipeline,
    get: () => pipeline,
    expire: () => pipeline,
    exec: () => Promise.resolve([]),
  };
  return pipeline;
}

export function createStubRedis(
  overrides: Partial<TestAppRedis> = {},
): TestAppRedis {
  return {
    eval: () => Promise.resolve(1),
    zrem: () => Promise.resolve(1),
    get: () => Promise.resolve(null),
    set: () => Promise.resolve('OK'),
    pipeline: createNoopPipeline,
    ...overrides,
  };
}
