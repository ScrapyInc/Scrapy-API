import type {
  AppConfig,
  AuthConfig,
  PaddleConfig,
  PlaygroundConfig,
} from '../../src/config.ts';

/** Complete auth settings for tests that never exercise real providers. */
export function createTestAuthConfig(
  overrides: Partial<AuthConfig> = {},
): AuthConfig {
  return {
    appOrigin: 'http://localhost:5173',
    trustProxy: false,
    authRateLimitKeySecret: 'test-rate-limit-key-32-characters-minimum',
    googleClientId: 'test-google-client-id',
    googleClientSecret: 'test-google-client-secret',
    googleOAuthFlowKey: Buffer.alloc(32, 7),
    ...overrides,
  };
}

const defaultPaddleConfig: PaddleConfig = {
  checkoutEnvironment: undefined,
  subscriptionsEnabled: false,
  sandbox: undefined,
  live: undefined,
};

/** Complete playground settings; disabled by default so tests opt in explicitly. */
export function createTestPlaygroundConfig(
  overrides: Partial<PlaygroundConfig> = {},
): PlaygroundConfig {
  return {
    enabled: false,
    globalRequestsPerMinute: 30,
    ipRequestsPerMinute: 10,
    ipRequestsPerDay: 20,
    ...overrides,
  };
}

/**
 * Single source of AppConfig defaults for tests. Callers override only the
 * fields their suite actually cares about.
 */
export function createTestConfig(
  overrides: Partial<AppConfig> = {},
): AppConfig {
  return {
    port: 3000,
    host: '0.0.0.0',
    logLevel: 'error',
    logEnv: 'test',
    appVersion: 'test',
    staleAfterHours: 48,
    databaseUrl:
      process.env.DATABASE_URL ??
      'postgresql://app@127.0.0.1:5432/supermarket_api_test',
    serviceDatabaseUrl:
      process.env.SERVICE_DATABASE_URL ??
      'postgresql://app@127.0.0.1:5432/supermarket_api_test_service',
    redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
    apiKeyPepper:
      process.env.API_KEY_PEPPER ?? 'test-pepper-32-characters-minimum-length',
    githubRepository: '',
    githubWorkflowId: '',
    githubRef: '',
    githubToken: '',
    dbPoolMax: 5,
    serviceDbPoolMax: 4,
    dbConnectionTimeoutMs: 5_000,
    dbQueryTimeoutMs: 15_000,
    dbConcurrency: 4,
    dbQueueMax: 8,
    dbQueueTimeoutMs: 2_000,
    searchRetryAfterMs: 3_000,
    requestTimeoutMs: 30_000,
    searchRateLimitPerMinute: 60,
    refreshRateLimitPerMinute: 5,
    lastUsedSpacerMs: 60_000,
    cacheSearch: true,
    auth: createTestAuthConfig(),
    billing: { mockTopUpEnabled: false },
    paddle: defaultPaddleConfig,
    playground: createTestPlaygroundConfig(),
    ...overrides,
  };
}
