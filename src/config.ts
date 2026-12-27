import { readFileSync } from 'node:fs';
import { z } from 'zod';

import { decodeWithSchema, parseJsonUnknown } from './contracts/decode.ts';
import {
  createMarketRegistry,
  LOCAL_CATALOG_ADAPTER,
  type MarketRegistry,
  parseCatalogIdentityManifest,
  parseSourceBindings,
  type SourceAdapters,
} from './contracts/markets.ts';
import type { LogLevel } from './logger/types.ts';
import type { SearchTraceConfigSnapshot } from './search/trace-types.ts';

interface SandboxPaymentConfig {
  enabled: true;
  serviceDatabaseUrl: string;
}

export interface AuthConfig {
  appOrigin: string;
  trustProxy: boolean | number;
  authRateLimitKeySecret: string;
  googleClientId: string;
  googleClientSecret: string;
  googleOAuthFlowKey: Buffer;
}

interface BillingConfig {
  mockTopUpEnabled: boolean;
}

export interface PaddleEnvConfig {
  apiKey: string;
  clientToken: string;
  webhookSecret: string;
  starterPriceId: string;
  proPriceId: string;
}

export interface PaddleConfig {
  checkoutEnvironment: 'sandbox' | 'live' | undefined;
  subscriptionsEnabled: boolean;
  sandbox?: PaddleEnvConfig;
  live?: PaddleEnvConfig;
}

export interface PlaygroundConfig {
  enabled: boolean;
  turnstileSecretKey?: string;
  globalRequestsPerMinute: number;
  ipRequestsPerMinute: number;
  ipRequestsPerDay: number;
}

export interface AppConfig {
  port: number;
  host: '0.0.0.0';
  logLevel: LogLevel;
  logEnv: string;
  appVersion: string;
  staleAfterHours: number;
  databaseUrl: string;
  databaseSslRootCert?: string;
  serviceDatabaseUrl: string;
  redisUrl: string;
  apiKeyPepper: string;
  githubRepository: string;
  githubWorkflowId: string;
  githubRef: string;
  githubToken: string;
  dbPoolMax: number;
  serviceDbPoolMax: number;
  dbConnectionTimeoutMs: number;
  dbQueryTimeoutMs: number;
  dbConcurrency: number;
  dbQueueMax: number;
  dbQueueTimeoutMs: number;
  searchRetryAfterMs: number;
  requestTimeoutMs: number;
  searchRateLimitPerMinute: number;
  refreshRateLimitPerMinute: number;
  lastUsedSpacerMs: number;
  cacheSearch: boolean;
  sandboxPayments?: SandboxPaymentConfig;
  auth: AuthConfig;
  billing: BillingConfig;
  paddle: PaddleConfig;
  playground: PlaygroundConfig;
}

export class ConfigError extends Error {
  readonly missing: readonly string[];
  readonly invalid: readonly string[];

  constructor(missing: readonly string[], invalid: readonly string[]) {
    super(
      `Invalid configuration: ${[
        ...missing.map((name) => `missing ${name}`),
        ...invalid.map((name) => `invalid ${name}`),
      ].join(', ')}`,
    );
    this.name = 'ConfigError';
    this.missing = missing;
    this.invalid = invalid;
  }
}

const REQUIRED = [
  'DATABASE_URL',
  'SERVICE_DATABASE_URL',
  'REDIS_URL',
  'API_KEY_PEPPER',
] as const;

const GITHUB_SETTINGS = [
  'GITHUB_REPOSITORY',
  'GITHUB_WORKFLOW_ID',
  'GITHUB_REF',
  'GITHUB_TOKEN',
] as const;

const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error', 'fatal']);
const DUMMY_TURNSTILE_SECRET = /^[123]x0+AA$/;
const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

type Env = Readonly<Record<string, string | undefined>>;
const DEFAULT_SEARCH_ADAPTERS = { [LOCAL_CATALOG_ADAPTER]: 'local' } as const;

export const DEFAULT_RRF_K = 60;
const DEFAULT_EMBEDDING_BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_EMBEDDING_MODEL = 'gemini-embedding-2';

interface SemanticSearchSettings {
  embeddingModel: string;
  embeddingApiKey: string;
  embeddingBaseUrl: string;
  dimensions: number;
  zillizUri: string;
  zillizToken: string;
  collection: string;
  topK: number;
  similarityThreshold?: number;
  timeoutMs: number;
}

export interface StartupConfig extends AppConfig {
  searchMarkets: MarketRegistry;
  chainShortlistCap: number;
  rerankLenCap: number;
  rerankResultLimit: number;
  semanticSearch?: SemanticSearchSettings;
  reranker?: { model: string; apiKey: string; timeoutMs: number };
  evalsDatabaseUrl?: string;
  evalsTraceTimeoutMs: number;
}

export function buildSearchTraceConfigSnapshot(
  config: Pick<
    StartupConfig,
    | 'appVersion'
    | 'chainShortlistCap'
    | 'rerankLenCap'
    | 'rerankResultLimit'
    | 'semanticSearch'
    | 'reranker'
  >,
): SearchTraceConfigSnapshot {
  const semantic = config.semanticSearch;
  return {
    appVersion: config.appVersion,
    chainShortlistCap: config.chainShortlistCap,
    rerankLenCap: config.rerankLenCap,
    rerankResultLimit: config.rerankResultLimit,
    rrfK: DEFAULT_RRF_K,
    embeddingModel: semantic ? semantic.embeddingModel : null,
    vectorDimensions: semantic ? semantic.dimensions : null,
    vectorTopK: semantic ? semantic.topK : null,
    similarityThreshold: semantic?.similarityThreshold ?? null,
    zillizCollection: semantic ? semantic.collection : null,
    rerankModel: config.reranker ? config.reranker.model : null,
  };
}

export function loadConfig(
  env: Env,
  searchAdapters: SourceAdapters = DEFAULT_SEARCH_ADAPTERS,
): StartupConfig {
  const missing: string[] = [];
  const invalid: string[] = [];

  for (const name of REQUIRED) {
    if (!present(env[name])) missing.push(name);
  }

  const logEnv = optional(env, 'LOG_ENV', 'development', invalid);
  const production = logEnv === 'production';
  const requestedLevel = readLogLevel(
    env.LOG_LEVEL,
    production ? 'info' : 'debug',
    invalid,
  );
  const logLevel =
    production && LEVEL_ORDER[requestedLevel] < LEVEL_ORDER.info
      ? 'info'
      : requestedLevel;

  const databaseUrl = readDatabaseUrl(
    env.DATABASE_URL,
    'DATABASE_URL',
    invalid,
  );
  const serviceDatabaseUrl = readDatabaseUrl(
    env.SERVICE_DATABASE_URL,
    'SERVICE_DATABASE_URL',
    invalid,
  );
  const redisUrl = readRedisUrl(env.REDIS_URL, 'REDIS_URL', invalid);
  const apiKeyPepper = readSecret(
    env.API_KEY_PEPPER,
    'API_KEY_PEPPER',
    32,
    invalid,
  );
  const github = readGithubSettings(env, missing, invalid);
  const sandboxPayments = readSandboxPayments(
    env,
    production,
    serviceDatabaseUrl,
    missing,
    invalid,
  );
  const requestTimeoutMs = readInt(
    env,
    'REQUEST_TIMEOUT_MS',
    30_000,
    1,
    120_000,
    invalid,
  );
  const auth = readAuthConfig(env, production, missing, invalid);
  const billing = readBillingConfig(
    env,
    logEnv,
    Boolean(sandboxPayments),
    invalid,
  );
  const paddle = readPaddleConfig(env, missing, invalid);
  const playground = readPlaygroundConfig(env, production, missing, invalid);
  const evalsDatabaseUrl = readOptionalDatabaseUrl(
    env.EVALS_DATABASE_URL,
    'EVALS_DATABASE_URL',
    invalid,
  );
  const evalsTraceTimeoutMs = readInt(
    env,
    'EVALS_TRACE_TIMEOUT_MS',
    3_000,
    100,
    30_000,
    invalid,
  );

  const databaseSslRootCert = nonEmptyString(env.DATABASE_SSLROOTCERT);

  const config: StartupConfig = {
    port: readInt(env, 'PORT', 3000, 1, 65535, invalid),
    host: '0.0.0.0',
    logLevel,
    logEnv,
    appVersion: optional(env, 'APP_VERSION', 'dev', invalid),
    staleAfterHours: readNumber(
      env,
      'STALE_AFTER_HOURS',
      48,
      1,
      24 * 14,
      invalid,
    ),
    databaseUrl: databaseUrl ?? '',
    serviceDatabaseUrl: serviceDatabaseUrl ?? '',
    redisUrl: redisUrl ?? '',
    apiKeyPepper: apiKeyPepper ?? '',
    ...(databaseSslRootCert !== undefined ? { databaseSslRootCert } : {}),
    githubRepository: github.repository,
    githubWorkflowId: github.workflowId,
    githubRef: github.ref,
    githubToken: github.token,
    dbPoolMax: readInt(env, 'DB_POOL_MAX', 5, 1, 50, invalid),
    serviceDbPoolMax: readInt(env, 'SERVICE_DB_POOL_MAX', 4, 1, 50, invalid),
    dbConnectionTimeoutMs: readInt(
      env,
      'DB_CONNECTION_TIMEOUT_MS',
      logEnv === 'development' ? 15_000 : 5_000,
      500,
      30_000,
      invalid,
    ),
    dbQueryTimeoutMs: readInt(
      env,
      'DB_QUERY_TIMEOUT_MS',
      15_000,
      1,
      120_000,
      invalid,
    ),
    dbConcurrency: readInt(env, 'DB_CONCURRENCY', 4, 1, 50, invalid),
    dbQueueMax: readInt(env, 'DB_QUEUE_MAX', 8, 0, 200, invalid),
    dbQueueTimeoutMs: readInt(
      env,
      'DB_QUEUE_TIMEOUT_MS',
      2_000,
      100,
      30_000,
      invalid,
    ),
    searchRetryAfterMs: readInt(
      env,
      'SERATCH_RETRY_AFTER',
      3_000,
      1,
      Number.MAX_SAFE_INTEGER,
      invalid,
    ),
    requestTimeoutMs,
    searchRateLimitPerMinute: readInt(
      env,
      'SEARCH_RATE_LIMIT_PER_MINUTE',
      60,
      1,
      10_000,
      invalid,
    ),
    refreshRateLimitPerMinute: readInt(
      env,
      'REFRESH_RATE_LIMIT_PER_MINUTE',
      5,
      1,
      1_000,
      invalid,
    ),
    lastUsedSpacerMs: readLastUsedSpacerMs(env, invalid),
    cacheSearch: readCacheSearch(env.CACHE_SEARCH, invalid),
    auth,
    billing,
    paddle,
    playground,
    searchMarkets: readSearchMarkets(env, searchAdapters, missing, invalid),
    chainShortlistCap: readInt(
      env,
      'CHAIN_SHORTLIST_CAP',
      6,
      1,
      Number.MAX_SAFE_INTEGER,
      invalid,
    ),
    rerankResultLimit: readInt(
      env,
      'RERANK_RESULT_LIMIT',
      10,
      1,
      Number.MAX_SAFE_INTEGER,
      invalid,
    ),
    ...readHybridSettings(env, requestTimeoutMs, missing, invalid),
    evalsTraceTimeoutMs,
    ...(evalsDatabaseUrl ? { evalsDatabaseUrl } : {}),
    ...(sandboxPayments ? { sandboxPayments } : {}),
  };

  if (missing.length > 0 || invalid.length > 0) {
    throw new ConfigError(missing, invalid);
  }
  return config;
}

function readRerankerSettings(
  env: Env,
  timeoutMs: number,
  invalid: string[],
): { model: string; apiKey: string; timeoutMs: number } | undefined {
  const model = env.RERANK_MODEL;
  const rerankApiKey = readSecret(
    env.RERANK_API_KEY,
    'RERANK_API_KEY',
    1,
    invalid,
  );
  if (model && rerankApiKey) {
    return { model, apiKey: rerankApiKey, timeoutMs };
  }
  return undefined;
}

function readSemanticSearchSettings(
  env: Env,
  timeoutMs: number,
  options: {
    embeddingModel: string;
    embeddingBaseUrl: string;
    dimensions: number;
    topK: number;
    similarityThreshold: number | undefined;
  },
  invalid: string[],
): SemanticSearchSettings | undefined {
  const embeddingApiKey = readSecret(
    env.EMBEDDING_API_KEY,
    'EMBEDDING_API_KEY',
    1,
    invalid,
  );
  const zillizToken = readSecret(env.ZILLIZ_TOKEN, 'ZILLIZ_TOKEN', 1, invalid);
  const zillizUri = nonEmptyString(env.ZILLIZ_URI);
  const collection = nonEmptyString(env.ZILLIZ_COLLECTION);
  if (zillizUri !== undefined && !isClusterUrl(zillizUri)) {
    invalid.push('ZILLIZ_URI');
  }
  if (
    collection !== undefined &&
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection)
  ) {
    invalid.push('ZILLIZ_COLLECTION');
  }
  if (!embeddingApiKey || !zillizToken || !collection || !zillizUri) {
    return undefined;
  }
  return {
    embeddingModel: options.embeddingModel,
    embeddingApiKey,
    embeddingBaseUrl: options.embeddingBaseUrl,
    dimensions: options.dimensions,
    topK: options.topK,
    similarityThreshold: options.similarityThreshold,
    zillizUri,
    zillizToken,
    collection,
    timeoutMs,
  };
}

function pushMissingHybridEnvVars(
  env: Env,
  vectorEnabled: boolean,
  model: string | undefined,
  zilliz: readonly string[],
  missing: string[],
): void {
  if (vectorEnabled) {
    if (model === undefined) missing.push('RERANK_MODEL');
    for (const name of zilliz) {
      if (!present(env[name])) missing.push(name);
    }
    if (!present(env.EMBEDDING_API_KEY)) missing.push('EMBEDDING_API_KEY');
  }
  if (!present(env.RERANK_API_KEY)) missing.push('RERANK_API_KEY');
}

function readHybridSettings(
  env: Env,
  timeoutMs: number,
  missing: string[],
  invalid: string[],
) {
  const rerankLenCap = readInt(
    env,
    'RERANK_LEN_CAP',
    60,
    1,
    Number.MAX_SAFE_INTEGER,
    invalid,
  );
  const topK = readInt(env, 'VECTOR_SEARCH_TOP_K', 100, 1, 16_383, invalid);
  const similarityThreshold = readNumber(
    env,
    'VECTOR_SIMILARITY_THRESHOLD',
    undefined,
    -1,
    1,
    invalid,
  );
  const embeddingModel = readEmbeddingModel(env, invalid);
  const dimensions = readInt(
    env,
    'EMBEDDING_DIMENSIONS',
    768,
    128,
    3072,
    invalid,
  );
  const embeddingBaseUrl = readEmbeddingBaseUrl(env, invalid);

  const model = env.RERANK_MODEL;
  if (
    model !== undefined &&
    !/^rerank-[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model)
  ) {
    invalid.push('RERANK_MODEL');
  }

  const zilliz = ['ZILLIZ_URI', 'ZILLIZ_TOKEN', 'ZILLIZ_COLLECTION'] as const;
  const vectorEnabled = zilliz.some((name) => env[name] !== undefined);
  if (model === undefined && !vectorEnabled) return { rerankLenCap };

  pushMissingHybridEnvVars(env, vectorEnabled, model, zilliz, missing);

  const reranker = readRerankerSettings(env, timeoutMs, invalid);
  if (!vectorEnabled) return { rerankLenCap, reranker };

  const semanticSearch = readSemanticSearchSettings(
    env,
    timeoutMs,
    {
      embeddingModel,
      embeddingBaseUrl,
      dimensions,
      topK,
      similarityThreshold,
    },
    invalid,
  );
  if (!semanticSearch) return { rerankLenCap, reranker };
  return { rerankLenCap, reranker, semanticSearch };
}

function readEmbeddingModel(env: Env, invalid: string[]): string {
  const value = env.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value)) {
    invalid.push('EMBEDDING_MODEL');
    return DEFAULT_EMBEDDING_MODEL;
  }
  return value;
}

function readEmbeddingBaseUrl(env: Env, invalid: string[]): string {
  const value = env.EMBEDDING_BASE_URL;
  if (value === undefined) return DEFAULT_EMBEDDING_BASE_URL;
  const trimmed = value.trim();
  let url: URL | undefined;
  try {
    url = new URL(trimmed);
  } catch {
    url = undefined;
  }
  if (
    url === undefined ||
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    invalid.push('EMBEDDING_BASE_URL');
    return DEFAULT_EMBEDDING_BASE_URL;
  }
  return trimmed.replace(/\/+$/, '');
}

function isClusterUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

function readSearchMarkets(
  env: Env,
  adapters: SourceAdapters,
  missing: string[],
  invalid: string[],
): MarketRegistry {
  const bindingsSetting = 'SEARCH_MARKET_BINDINGS';
  const manifestSetting = 'CATALOG_IDENTITY_MANIFEST_PATH';
  const bindings = parseSourceBindings(
    parseJson(env[bindingsSetting] ?? '[]'),
    adapters,
  );
  if (!bindings) invalid.push(bindingsSetting);

  const manifestPath = env[manifestSetting];
  if (manifestPath === undefined) {
    if (bindings?.some((binding) => binding.kind === 'local'))
      missing.push(manifestSetting);
  } else {
    const chains = readManifest(manifestPath);
    if (!chains) {
      invalid.push(manifestSetting);
    } else if (
      bindings?.some(
        (binding) =>
          binding.kind === 'local' &&
          binding.chainIds.some(
            (chainId) => chains.get(chainId) !== binding.country,
          ),
      )
    ) {
      invalid.push(bindingsSetting);
    }
  }
  return createMarketRegistry(bindings ?? []);
}

function readManifest(path: string) {
  try {
    return parseCatalogIdentityManifest(parseJson(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}

function parseJson(value: string): unknown {
  const parsed = parseJsonUnknown(value);
  return parsed.ok ? parsed.value : undefined;
}

function nonEmptyString(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value : undefined;
}

function present(value: string | undefined): boolean {
  return nonEmptyString(value) !== undefined;
}

function readSandboxPayments(
  env: Env,
  production: boolean,
  serviceDatabaseUrl: string | undefined,
  missing: string[],
  invalid: string[],
): SandboxPaymentConfig | undefined {
  const enabled = env.PAYMENT_SANDBOX_ENABLED;
  if (enabled === undefined || enabled.trim() === '') return undefined;
  if (enabled !== 'true' && enabled !== 'false') {
    invalid.push('PAYMENT_SANDBOX_ENABLED');
    return undefined;
  }
  if (enabled === 'false') return undefined;

  if (production) {
    invalid.push('PAYMENT_SANDBOX_ENABLED');
    return undefined;
  }

  if (!present(env.SANDBOX_SERVICE_DATABASE_URL))
    missing.push('SANDBOX_SERVICE_DATABASE_URL');
  const sandboxUrl = readDatabaseUrl(
    env.SANDBOX_SERVICE_DATABASE_URL,
    'SANDBOX_SERVICE_DATABASE_URL',
    invalid,
  );
  if (
    sandboxUrl &&
    serviceDatabaseUrl &&
    sameDatabase(sandboxUrl, serviceDatabaseUrl)
  ) {
    invalid.push('SANDBOX_SERVICE_DATABASE_URL');
    return undefined;
  }
  if (!sandboxUrl) return undefined;
  return { enabled: true, serviceDatabaseUrl: sandboxUrl };
}

function sameDatabase(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return (
      a.hostname === b.hostname &&
      a.port === b.port &&
      a.pathname === b.pathname
    );
  } catch {
    return false;
  }
}

function readGithubSettings(env: Env, missing: string[], invalid: string[]) {
  const anySet = GITHUB_SETTINGS.some((name) => present(env[name]));
  if (!anySet) return { repository: '', workflowId: '', ref: '', token: '' };
  for (const name of GITHUB_SETTINGS) {
    if (!present(env[name])) missing.push(name);
  }
  return {
    repository: readPattern(
      env.GITHUB_REPOSITORY,
      'GITHUB_REPOSITORY',
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
      invalid,
    ),
    workflowId: readBounded(
      env.GITHUB_WORKFLOW_ID,
      'GITHUB_WORKFLOW_ID',
      128,
      /^[A-Za-z0-9_./-]+$/,
      invalid,
    ),
    ref: readBounded(env.GITHUB_REF, 'GITHUB_REF', 256, /^[^\s]+$/, invalid),
    token: readSecret(env.GITHUB_TOKEN, 'GITHUB_TOKEN', 20, invalid) ?? '',
  };
}

function optional(
  env: Env,
  name: string,
  fallback: string,
  invalid: string[],
): string {
  const value = env[name];
  if (value === undefined) return fallback;
  if (value.trim() === '' || value.length > 64) {
    invalid.push(name);
    return fallback;
  }
  return value;
}

function readLogLevel(
  value: string | undefined,
  fallback: LogLevel,
  invalid: string[],
): LogLevel {
  if (value === undefined) return fallback;
  const decoded = decodeWithSchema(LogLevelSchema, value);
  if (decoded !== undefined) return decoded;
  invalid.push('LOG_LEVEL');
  return fallback;
}

function readInt(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number,
  invalid: string[],
): number {
  const value = env[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) {
    invalid.push(name);
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    invalid.push(name);
    return fallback;
  }
  return parsed;
}

function readLastUsedSpacerMs(env: Env, invalid: string[]): number {
  const value = env.LAST_USED_SPACER;
  if (value === undefined || value === '') return 60_000;
  if (value.trim() === '') {
    invalid.push('LAST_USED_SPACER');
    return 60_000;
  }
  if (!/^\d+$/.test(value)) {
    invalid.push('LAST_USED_SPACER');
    return 60_000;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    invalid.push('LAST_USED_SPACER');
    return 60_000;
  }
  return parsed;
}

function isDecimalString(value: string): boolean {
  const unsigned = value.startsWith('-') ? value.slice(1) : value;
  const dotIndex = unsigned.indexOf('.');
  if (dotIndex === -1) {
    return /^\d+$/.test(unsigned);
  }
  const integerPart = unsigned.slice(0, dotIndex);
  const fractionalPart = unsigned.slice(dotIndex + 1);
  return /^\d+$/.test(integerPart) && /^\d+$/.test(fractionalPart);
}

function readNumber<Fallback extends number | undefined>(
  env: Env,
  name: string,
  fallback: Fallback,
  min: number,
  max: number,
  invalid: string[],
): number | Fallback {
  const value = env[name];
  if (value === undefined) return fallback;
  if (!isDecimalString(value)) {
    invalid.push(name);
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    invalid.push(name);
    return fallback;
  }
  return parsed;
}

function readAuthConfig(
  env: Env,
  production: boolean,
  missing: string[],
  invalid: string[],
): AuthConfig {
  const appOrigin = readAppOrigin(env.APP_ORIGIN, production, missing, invalid);
  const trustProxy = readTrustProxy(env.TRUST_PROXY, invalid);

  if (!present(env.AUTH_RATE_LIMIT_KEY_SECRET))
    missing.push('AUTH_RATE_LIMIT_KEY_SECRET');
  const authRateLimitKeySecret =
    readSecret(
      env.AUTH_RATE_LIMIT_KEY_SECRET,
      'AUTH_RATE_LIMIT_KEY_SECRET',
      32,
      invalid,
    ) ?? '';

  const googleClientId = nonEmptyString(env.GOOGLE_CLIENT_ID) ?? '';
  if (googleClientId === '') missing.push('GOOGLE_CLIENT_ID');
  const googleClientSecret = nonEmptyString(env.GOOGLE_CLIENT_SECRET) ?? '';
  if (googleClientSecret === '') missing.push('GOOGLE_CLIENT_SECRET');
  const googleOAuthFlowKey = readGoogleFlowKey(
    env.GOOGLE_OAUTH_FLOW_KEY,
    missing,
    invalid,
  );

  return {
    appOrigin,
    trustProxy,
    authRateLimitKeySecret,
    googleClientId,
    googleClientSecret,
    googleOAuthFlowKey,
  };
}

const CONSOLE_MOCK_TOPUP_ELIGIBLE_ENVS: ReadonlySet<string> = new Set([
  'development',
  'local',
  'test',
  'staging',
  'sandbox',
]);

function isConsoleMockTopUpEnvironmentEligible(
  logEnv: string,
  sandboxPaymentsEnabled = false,
): boolean {
  const normalized = logEnv.trim().toLowerCase();
  if (normalized === 'production' || normalized === 'prod') {
    return false;
  }
  if (sandboxPaymentsEnabled) {
    return true;
  }
  return CONSOLE_MOCK_TOPUP_ELIGIBLE_ENVS.has(normalized);
}

export function isConsoleMockTopUpAvailable(
  config: Pick<AppConfig, 'logEnv' | 'billing' | 'sandboxPayments'>,
): boolean {
  if (!config.billing.mockTopUpEnabled) {
    return false;
  }
  return isConsoleMockTopUpEnvironmentEligible(
    config.logEnv,
    Boolean(config.sandboxPayments?.enabled),
  );
}

function readBillingConfig(
  env: Env,
  logEnv: string,
  sandboxPaymentsEnabled: boolean,
  invalid: string[],
): BillingConfig {
  const requested = isMockTopUpEnabled(env.BILLING_MOCK_TOPUP_ENABLED, invalid);
  const eligible = isConsoleMockTopUpEnvironmentEligible(
    logEnv,
    sandboxPaymentsEnabled,
  );
  return {
    mockTopUpEnabled: requested && eligible,
  };
}

function isMockTopUpEnabled(
  value: string | undefined,
  invalid?: string[],
): boolean {
  if (value === undefined) return false;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  invalid?.push('BILLING_MOCK_TOPUP_ENABLED');
  return false;
}

function pushMissingPaddleEnvVars(
  env: Env,
  checkoutEnvironment: 'sandbox' | 'live',
  missing: string[],
): void {
  const vars =
    checkoutEnvironment === 'sandbox'
      ? [
          'PADDLE_SANDBOX_API_KEY',
          'PADDLE_SANDBOX_CLIENT_TOKEN',
          'PADDLE_SANDBOX_WEBHOOK_SECRET',
          'PADDLE_SANDBOX_STARTER_PRICE_ID',
          'PADDLE_SANDBOX_PRO_PRICE_ID',
        ]
      : [
          'PADDLE_LIVE_API_KEY',
          'PADDLE_LIVE_CLIENT_TOKEN',
          'PADDLE_LIVE_WEBHOOK_SECRET',
          'PADDLE_LIVE_STARTER_PRICE_ID',
          'PADDLE_LIVE_PRO_PRICE_ID',
        ];
  for (const name of vars) {
    if (!present(env[name])) missing.push(name);
  }
}

function readPaddleConfig(
  env: Env,
  missing: string[],
  invalid: string[],
): PaddleConfig {
  const checkoutEnvironment = readPaddleCheckoutEnvironment(
    env.PADDLE_CHECKOUT_ENVIRONMENT,
    invalid,
  );
  const subscriptionsEnabled = readSubscriptionsEnabled(
    env.BILLING_SUBSCRIPTIONS_ENABLED,
    checkoutEnvironment,
    invalid,
  );

  let sandbox: PaddleEnvConfig | undefined;
  let live: PaddleEnvConfig | undefined;

  if (checkoutEnvironment === 'sandbox') {
    sandbox = readPaddleEnvConfig(env, 'sandbox', missing, invalid);
  } else if (checkoutEnvironment === 'live') {
    live = readPaddleEnvConfig(env, 'live', missing, invalid);
  }

  if (subscriptionsEnabled && checkoutEnvironment !== undefined) {
    const activeConfig = checkoutEnvironment === 'sandbox' ? sandbox : live;
    if (!activeConfig) {
      pushMissingPaddleEnvVars(env, checkoutEnvironment, missing);
    }
  }

  return {
    checkoutEnvironment,
    subscriptionsEnabled,
    sandbox,
    live,
  };
}

function readPaddleEnvConfig(
  env: Env,
  environment: 'sandbox' | 'live',
  missing: string[],
  invalid: string[],
): PaddleEnvConfig | undefined {
  const prefix = environment === 'sandbox' ? 'PADDLE_SANDBOX_' : 'PADDLE_LIVE_';
  const rawApiKey = env[`${prefix}API_KEY`];
  const rawClientToken = env[`${prefix}CLIENT_TOKEN`];
  const rawWebhookSecret = env[`${prefix}WEBHOOK_SECRET`];
  const rawStarterPriceId = env[`${prefix}STARTER_PRICE_ID`];
  const rawProPriceId = env[`${prefix}PRO_PRICE_ID`];

  const entries = [
    [`${prefix}API_KEY`, rawApiKey],
    [`${prefix}CLIENT_TOKEN`, rawClientToken],
    [`${prefix}WEBHOOK_SECRET`, rawWebhookSecret],
    [`${prefix}STARTER_PRICE_ID`, rawStarterPriceId],
    [`${prefix}PRO_PRICE_ID`, rawProPriceId],
  ] as const;

  if (!entries.some(([, value]) => present(value))) return undefined;

  let anyMissing = false;
  for (const [name, value] of entries) {
    if (!present(value)) {
      missing.push(name);
      anyMissing = true;
    }
  }
  if (
    anyMissing ||
    rawApiKey === undefined ||
    rawClientToken === undefined ||
    rawWebhookSecret === undefined ||
    rawStarterPriceId === undefined ||
    rawProPriceId === undefined
  ) {
    return undefined;
  }

  const starterPriceId = rawStarterPriceId.trim();
  const proPriceId = rawProPriceId.trim();
  if (starterPriceId === proPriceId) {
    invalid.push(`${prefix}STARTER_PRICE_ID`);
    invalid.push(`${prefix}PRO_PRICE_ID`);
    return undefined;
  }

  return {
    apiKey: rawApiKey.trim(),
    clientToken: rawClientToken.trim(),
    webhookSecret: rawWebhookSecret.trim(),
    starterPriceId,
    proPriceId,
  };
}

function readPaddleCheckoutEnvironment(
  value: string | undefined,
  invalid: string[],
): 'sandbox' | 'live' | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === 'sandbox' || trimmed === 'live') return trimmed;
  invalid.push('PADDLE_CHECKOUT_ENVIRONMENT');
  return undefined;
}

function readSubscriptionsEnabled(
  value: string | undefined,
  checkoutEnvironment: 'sandbox' | 'live' | undefined,
  invalid: string[],
): boolean {
  const defaultValue = checkoutEnvironment !== undefined;
  if (value === undefined) return defaultValue;
  const trimmed = value.trim();
  if (trimmed === '') {
    invalid.push('BILLING_SUBSCRIPTIONS_ENABLED');
    return defaultValue;
  }
  if (trimmed === 'true' || trimmed === '1') return true;
  if (trimmed === 'false' || trimmed === '0') return false;
  invalid.push('BILLING_SUBSCRIPTIONS_ENABLED');
  return defaultValue;
}

function readPlaygroundConfig(
  env: Env,
  production: boolean,
  missing: string[],
  invalid: string[],
): PlaygroundConfig {
  const secret = readPlaygroundSecret(env.PLAYGROUND_TURNSTILE_SECRET_KEY);
  if (
    production &&
    secret !== undefined &&
    DUMMY_TURNSTILE_SECRET.test(secret)
  ) {
    invalid.push('PLAYGROUND_TURNSTILE_SECRET_KEY');
  }
  const requested = readPlaygroundEnabled(env.PLAYGROUND_ENABLED, invalid);
  if (requested === true && secret === undefined) {
    missing.push('PLAYGROUND_TURNSTILE_SECRET_KEY');
  }
  const enabled = requested === undefined ? secret !== undefined : requested;
  return {
    enabled,
    ...(secret === undefined ? {} : { turnstileSecretKey: secret }),
    globalRequestsPerMinute: readInt(
      env,
      'PLAYGROUND_GLOBAL_RPM',
      30,
      1,
      10_000,
      invalid,
    ),
    ipRequestsPerMinute: readInt(
      env,
      'PLAYGROUND_IP_RPM',
      10,
      1,
      1_000,
      invalid,
    ),
    ipRequestsPerDay: readInt(env, 'PLAYGROUND_IP_RPD', 20, 1, 10_000, invalid),
  };
}

function readPlaygroundSecret(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

function readCacheSearch(
  value: string | undefined,
  invalid: string[],
): boolean {
  if (value === undefined) return true;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  invalid.push('CACHE_SEARCH');
  return true;
}

function readPlaygroundEnabled(
  value: string | undefined,
  invalid: string[],
): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  invalid.push('PLAYGROUND_ENABLED');
  return undefined;
}

function readAppOrigin(
  value: string | undefined,
  production: boolean,
  missing: string[],
  invalid: string[],
): string {
  const raw = nonEmptyString(value);
  if (raw === undefined) {
    if (!production) return 'http://localhost:5173';
    missing.push('APP_ORIGIN');
    return '';
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalid.push('APP_ORIGIN');
    return '';
  }
  const protocolAllowed =
    url.protocol === 'https:' || (!production && url.protocol === 'http:');
  if (
    !protocolAllowed ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.origin !== raw
  ) {
    invalid.push('APP_ORIGIN');
    return '';
  }
  return url.origin;
}

function readTrustProxy(
  value: string | undefined,
  invalid: string[],
): boolean | number {
  if (value === undefined || value === '') return false;
  if (value === 'false' || value === '0') return false;
  if (value === 'true') return true;
  if (value === '1') return 1;
  invalid.push('TRUST_PROXY');
  return false;
}

function readGoogleFlowKey(
  value: string | undefined,
  missing: string[],
  invalid: string[],
): Buffer {
  const raw = nonEmptyString(value);
  if (raw === undefined) {
    missing.push('GOOGLE_OAUTH_FLOW_KEY');
    return Buffer.alloc(0);
  }
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  if (/^[A-Za-z0-9_-]{43}$/.test(raw)) {
    const decoded = Buffer.from(raw, 'base64url');
    if (decoded.length === 32 && decoded.toString('base64url') === raw) {
      return decoded;
    }
  }
  invalid.push('GOOGLE_OAUTH_FLOW_KEY');
  return Buffer.alloc(0);
}

function readSecret(
  value: string | undefined,
  name: string,
  minLength: number,
  invalid: string[],
): string | undefined {
  const raw = nonEmptyString(value);
  if (raw === undefined) return undefined;
  if (raw.length < minLength || /\s/.test(raw)) {
    invalid.push(name);
    return undefined;
  }
  return raw;
}

function readPattern(
  value: string | undefined,
  name: string,
  pattern: RegExp,
  invalid: string[],
): string {
  const raw = nonEmptyString(value);
  if (raw === undefined) return '';
  if (!pattern.test(raw)) {
    invalid.push(name);
    return '';
  }
  return raw;
}

function readBounded(
  value: string | undefined,
  name: string,
  max: number,
  pattern: RegExp,
  invalid: string[],
): string {
  const raw = nonEmptyString(value);
  if (raw === undefined) return '';
  if (raw.length > max || !pattern.test(raw)) {
    invalid.push(name);
    return '';
  }
  return raw;
}

function readOptionalDatabaseUrl(
  value: string | undefined,
  name: string,
  invalid: string[],
): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (value.trim() === '') {
    invalid.push(name);
    return undefined;
  }
  return readDatabaseUrl(value, name, invalid);
}

function readDatabaseUrl(
  value: string | undefined,
  name: string,
  invalid: string[],
): string | undefined {
  const raw = nonEmptyString(value);
  if (raw === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalid.push(name);
    return undefined;
  }
  const local =
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '::1';
  const database = url.pathname.replace(/^\//, '');
  if (
    (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') ||
    url.username === '' ||
    url.hostname === '' ||
    database === '' ||
    url.hash !== '' ||
    (!local && url.password === '') ||
    (!local && url.searchParams.get('sslmode') === 'disable')
  ) {
    invalid.push(name);
    return undefined;
  }
  return raw;
}

function readRedisUrl(
  value: string | undefined,
  name: string,
  invalid: string[],
): string | undefined {
  const raw = nonEmptyString(value);
  if (raw === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalid.push(name);
    return undefined;
  }
  const local =
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '::1';
  if (
    (url.protocol !== 'redis:' && url.protocol !== 'rediss:') ||
    url.hostname === '' ||
    (!local && url.password === '') ||
    (!local && url.protocol !== 'rediss:')
  ) {
    invalid.push(name);
    return undefined;
  }
  return raw;
}
