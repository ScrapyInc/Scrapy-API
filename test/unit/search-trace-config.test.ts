import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildSearchTraceConfigSnapshot,
  ConfigError,
  DEFAULT_RRF_K,
  loadConfig,
} from '../../src/config.ts';

const SECRETS = {
  EMBEDDING_API_KEY: 'super-secret-embedding-key-11111',
  RERANK_API_KEY: 'super-secret-rerank-key-22222',
  ZILLIZ_TOKEN: 'super-secret-zilliz-token-67890',
  DATABASE_URL:
    'postgresql://catalog_user:catalog-secret@db.example:5432/postgres?sslmode=require',
  SERVICE_DATABASE_URL:
    'postgresql://service_user:service-secret@db.example:5432/service_db?sslmode=require',
  EVALS_DATABASE_URL:
    'postgresql://evals_user:evals-secret@db.example:5432/evals_db?sslmode=require',
  REDIS_URL: 'rediss://:redis-secret@db.example:6379',
  API_KEY_PEPPER: 'pepper-secret-32-characters-minimum-len',
} as const;

function baseEnv(): Record<string, string> {
  return {
    DATABASE_URL: SECRETS.DATABASE_URL,
    SERVICE_DATABASE_URL: SECRETS.SERVICE_DATABASE_URL,
    REDIS_URL: SECRETS.REDIS_URL,
    API_KEY_PEPPER: SECRETS.API_KEY_PEPPER,
    APP_ORIGIN: 'https://scrapy-dev.pages.dev',
    TRUST_PROXY: '1',
    AUTH_RATE_LIMIT_KEY_SECRET: 'test-rate-limit-key-32-characters-minimum',
    GOOGLE_CLIENT_ID: 'test-google-client-id',
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
    GOOGLE_OAUTH_FLOW_KEY: 'a'.repeat(64),
  };
}

test('EVALS_DATABASE_URL is optional and defaults trace timeout to 3000ms', () => {
  const unset = loadConfig(baseEnv());
  assert.equal(unset.evalsDatabaseUrl, undefined);
  assert.equal(unset.evalsTraceTimeoutMs, 3_000);

  const empty = loadConfig({ ...baseEnv(), EVALS_DATABASE_URL: '' });
  assert.equal(empty.evalsDatabaseUrl, undefined);
  assert.equal(empty.evalsTraceTimeoutMs, 3_000);
});

test('loadConfig accepts valid local and remote EVALS_DATABASE_URL and bounded timeout', () => {
  const local = loadConfig({
    ...baseEnv(),
    EVALS_DATABASE_URL: 'postgresql://app@127.0.0.1:5432/evals_db',
    EVALS_TRACE_TIMEOUT_MS: '100',
  });
  assert.equal(
    local.evalsDatabaseUrl,
    'postgresql://app@127.0.0.1:5432/evals_db',
  );
  assert.equal(local.evalsTraceTimeoutMs, 100);

  const remote = loadConfig({
    ...baseEnv(),
    EVALS_DATABASE_URL: SECRETS.EVALS_DATABASE_URL,
    EVALS_TRACE_TIMEOUT_MS: '30000',
  });
  assert.equal(remote.evalsDatabaseUrl, SECRETS.EVALS_DATABASE_URL);
  assert.equal(remote.evalsTraceTimeoutMs, 30_000);
});

test('loadConfig rejects invalid EVALS_DATABASE_URL values', () => {
  const invalidUrls = [
    '   ',
    'http://user:pass@db.example:5432/evals_db',
    'postgresql://user:pass@db.example:5432/',
    'postgresql://user@db.example:5432/evals_db',
    'postgresql://user:pass@db.example:5432/evals_db?sslmode=disable',
  ];

  for (const url of invalidUrls) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), EVALS_DATABASE_URL: url }),
      (error: unknown) => {
        return (
          error instanceof ConfigError &&
          error.invalid.includes('EVALS_DATABASE_URL')
        );
      },
      url,
    );
  }
});

test('loadConfig rejects out-of-range or non-integer EVALS_TRACE_TIMEOUT_MS', () => {
  for (const value of ['99', '30001', '0', '-1', '1.5', 'abc', '']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), EVALS_TRACE_TIMEOUT_MS: value }),
      (error: unknown) => {
        return (
          error instanceof ConfigError &&
          error.invalid.includes('EVALS_TRACE_TIMEOUT_MS')
        );
      },
      value,
    );
  }
});

test('buildSearchTraceConfigSnapshot captures active params and excludes all secrets', () => {
  const config = loadConfig({
    ...baseEnv(),
    APP_VERSION: '1.2.3',
    CHAIN_SHORTLIST_CAP: '8',
    RERANK_LEN_CAP: '40',
    RERANK_RESULT_LIMIT: '12',
    EVALS_DATABASE_URL: SECRETS.EVALS_DATABASE_URL,
    EMBEDDING_API_KEY: SECRETS.EMBEDDING_API_KEY,
    RERANK_API_KEY: SECRETS.RERANK_API_KEY,
    RERANK_MODEL: 'rerank-v5.0-fast',
    ZILLIZ_URI: 'https://cluster.example',
    ZILLIZ_TOKEN: SECRETS.ZILLIZ_TOKEN,
    ZILLIZ_COLLECTION: 'products_v1',
    EMBEDDING_MODEL: 'gemini-embedding-2',
    EMBEDDING_DIMENSIONS: '1536',
    VECTOR_SEARCH_TOP_K: '80',
    VECTOR_SIMILARITY_THRESHOLD: '0.45',
  });

  const snapshot = buildSearchTraceConfigSnapshot(config);
  assert.deepEqual(snapshot, {
    appVersion: '1.2.3',
    chainShortlistCap: 8,
    rerankLenCap: 40,
    rerankResultLimit: 12,
    rrfK: DEFAULT_RRF_K,
    embeddingModel: 'gemini-embedding-2',
    vectorDimensions: 1536,
    vectorTopK: 80,
    similarityThreshold: 0.45,
    zillizCollection: 'products_v1',
    rerankModel: 'rerank-v5.0-fast',
  });

  const serialized = JSON.stringify(snapshot);
  for (const secret of Object.values(SECRETS)) {
    assert.equal(
      serialized.includes(secret),
      false,
      `secret leaked: ${secret}`,
    );
  }
  assert.equal(serialized.includes('catalog-secret'), false);
  assert.equal(serialized.includes('service-secret'), false);
  assert.equal(serialized.includes('evals-secret'), false);
});

test('buildSearchTraceConfigSnapshot sets disabled semantic and rerank fields to null', () => {
  const config = loadConfig(baseEnv());
  assert.deepEqual(buildSearchTraceConfigSnapshot(config), {
    appVersion: 'dev',
    chainShortlistCap: 6,
    rerankLenCap: 60,
    rerankResultLimit: 10,
    rrfK: DEFAULT_RRF_K,
    embeddingModel: null,
    vectorDimensions: null,
    vectorTopK: null,
    similarityThreshold: null,
    zillizCollection: null,
    rerankModel: null,
  });
});
