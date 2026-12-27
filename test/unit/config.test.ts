import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConfigError, loadConfig } from '../../src/config.ts';
import { must } from '../helpers/assert.ts';

function baseEnv(): NodeJS.ProcessEnv {
  return {
    DATABASE_URL:
      'postgresql://app:app-password@db.example:5432/postgres?sslmode=require',
    SERVICE_DATABASE_URL:
      'postgresql://app:app-password@db.example:5432/service_db?sslmode=require',
    REDIS_URL: 'rediss://:password@db.example:6379',
    API_KEY_PEPPER: 'test-pepper-32-characters-minimum-length',
    APP_ORIGIN: 'https://scrapy-dev.pages.dev',
    TRUST_PROXY: '1',
    AUTH_RATE_LIMIT_KEY_SECRET: 'test-rate-limit-key-32-characters-minimum',
    GOOGLE_CLIENT_ID: 'test-google-client-id',
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
    GOOGLE_OAUTH_FLOW_KEY: 'a'.repeat(64),
  };
}

const manifestPath = fileURLToPath(
  new URL('../../contracts/fixtures/market-identities.json', import.meta.url),
);
const marketBindings = [
  {
    country: 'IL',
    kind: 'local',
    adapterId: 'catalog',
    enabled: true,
    chainIds: ['carrefour'],
  },
  {
    country: 'ES',
    kind: 'local',
    adapterId: 'catalog',
    enabled: true,
    chainIds: ['carrefour-es'],
  },
  { country: 'ES', kind: 'live', adapterId: 'fixture-live', enabled: true },
  { country: 'US', kind: 'live', adapterId: 'fixture-live', enabled: true },
];
const adapters = { catalog: 'local', 'fixture-live': 'live' } as const;

test('market config resolves each enabled local and live source in its own country', () => {
  const config = loadConfig(
    {
      ...baseEnv(),
      CATALOG_IDENTITY_MANIFEST_PATH: manifestPath,
      SEARCH_MARKET_BINDINGS: JSON.stringify(marketBindings),
    },
    adapters,
  );

  assert.deepEqual(config.searchMarkets.supportedCountries, ['ES', 'IL', 'US']);
  assert.deepEqual(config.searchMarkets.sourcesFor('IL'), [marketBindings[0]]);
  assert.deepEqual(
    config.searchMarkets.sourcesFor('ES'),
    marketBindings.slice(1, 3),
  );
  assert.deepEqual(config.searchMarkets.sourcesFor('US'), [marketBindings[3]]);
  assert.deepEqual(config.searchMarkets.sourcesFor('FR'), []);
  assert.equal(config.chainShortlistCap, 6);
});

test('live-only configuration needs no catalog manifest and disabled sources do not enable a country', () => {
  const config = loadConfig(
    {
      ...baseEnv(),
      SEARCH_MARKET_BINDINGS: JSON.stringify([
        marketBindings[3],
        { ...marketBindings[2], enabled: false },
      ]),
      CHAIN_SHORTLIST_CAP: '8',
    },
    adapters,
  );

  assert.deepEqual(config.searchMarkets.supportedCountries, ['US']);
  assert.equal(config.chainShortlistCap, 8);
  assert.deepEqual(loadConfig(baseEnv()).searchMarkets.supportedCountries, []);
});

test('market config rejects duplicate, malformed, cross-market, and unregistered bindings', () => {
  const badBindings = [
    [marketBindings[0], marketBindings[0]],
    [{ ...marketBindings[0], country: 'GBR' }],
    [{ ...marketBindings[0], chainIds: ['carrefour-es'] }],
    [{ ...marketBindings[0], chainIds: ['carrefour', 'carrefour'] }],
    [{ ...marketBindings[0], adapterId: 'missing' }],
    [{ ...marketBindings[0], adapterId: 'fixture-live' }],
    [{ ...marketBindings[0], enabled: 'true' }],
  ];

  for (const bindings of badBindings) {
    assert.throws(
      () =>
        loadConfig(
          {
            ...baseEnv(),
            CATALOG_IDENTITY_MANIFEST_PATH: manifestPath,
            SEARCH_MARKET_BINDINGS: JSON.stringify(bindings),
          },
          adapters,
        ),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('SEARCH_MARKET_BINDINGS'),
    );
  }

  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        SEARCH_MARKET_BINDINGS: JSON.stringify([marketBindings[0]]),
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.missing.includes('CATALOG_IDENTITY_MANIFEST_PATH'),
  );
});

test('startup rejects a manifest without a supported schema and a cap that is not a positive integer', () => {
  const unrelatedJson = fileURLToPath(
    new URL('../../package.json', import.meta.url),
  );
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        CATALOG_IDENTITY_MANIFEST_PATH: unrelatedJson,
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.invalid.includes('CATALOG_IDENTITY_MANIFEST_PATH'),
  );
  for (const cap of ['0', '-1', '1.5', 'not-a-number', '9007199254740992']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), CHAIN_SHORTLIST_CAP: cap }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('CHAIN_SHORTLIST_CAP'),
    );
  }
});

test('hybrid settings use the selected models and default retrieval budgets', () => {
  const cfg = loadConfig({
    ...baseEnv(),
    EMBEDDING_API_KEY: 'fixture-embedding-key',
    RERANK_API_KEY: 'fixture-rerank-key',
    RERANK_MODEL: 'rerank-v5.0-fast',
    ZILLIZ_URI: 'https://cluster.example',
    ZILLIZ_TOKEN: 'fixture-token',
    ZILLIZ_COLLECTION: 'products',
  });
  assert.equal(cfg.rerankLenCap, 60);
  assert.equal(cfg.rerankResultLimit, 10);
  const semantic = must(cfg.semanticSearch, 'expected semanticSearch');
  const reranker = must(cfg.reranker, 'expected reranker');
  assert.equal(reranker.model, 'rerank-v5.0-fast');
  assert.equal(reranker.apiKey, 'fixture-rerank-key');
  assert.equal(semantic.embeddingModel, 'gemini-embedding-2');
  assert.equal(semantic.embeddingApiKey, 'fixture-embedding-key');
  assert.equal(
    semantic.embeddingBaseUrl,
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.equal(semantic.dimensions, 768);
  assert.equal(semantic.topK, 100);
  assert.equal(semantic.similarityThreshold, undefined);
  const plain = loadConfig(baseEnv());
  assert.equal(plain.semanticSearch, undefined);
  assert.equal(plain.reranker, undefined);
});

test('keyword-only mode requires neither EMBEDDING_API_KEY nor RERANK_API_KEY', () => {
  const config = loadConfig(baseEnv());
  assert.equal(config.semanticSearch, undefined);
  assert.equal(config.reranker, undefined);
});

test('keyword-only mode ignores legacy NVIDIA_API_KEY and VECTOR_SEARCH_DIMENSIONS', () => {
  const config = loadConfig({
    ...baseEnv(),
    NVIDIA_API_KEY: 'legacy-nvidia-key',
    VECTOR_SEARCH_DIMENSIONS: '2048',
  });
  assert.equal(config.semanticSearch, undefined);
  assert.equal(config.reranker, undefined);
  // A legacy value that is not a valid legacy dimension must not invalidate anything either.
  const configInvalidLegacy = loadConfig({
    ...baseEnv(),
    NVIDIA_API_KEY: 'legacy-nvidia-key',
    VECTOR_SEARCH_DIMENSIONS: 'not-a-number',
  });
  assert.equal(configInvalidLegacy.semanticSearch, undefined);
});

test('rerank-only mode requires RERANK_API_KEY but not EMBEDDING_API_KEY', () => {
  const config = loadConfig({
    ...baseEnv(),
    RERANK_API_KEY: 'fixture-rerank-key',
    RERANK_MODEL: 'rerank-v5.0-fast',
  });
  const reranker = must(config.reranker, 'expected reranker');
  assert.equal(reranker.model, 'rerank-v5.0-fast');
  assert.equal(reranker.apiKey, 'fixture-rerank-key');
  assert.equal(config.semanticSearch, undefined);

  assert.throws(
    () => loadConfig({ ...baseEnv(), RERANK_MODEL: 'rerank-v5.0-fast' }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.missing.includes('RERANK_API_KEY'));
      assert.equal(error.missing.includes('EMBEDDING_API_KEY'), false);
      return true;
    },
  );
});

test('legacy NVIDIA_API_KEY does not satisfy RERANK_API_KEY', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        NVIDIA_API_KEY: 'legacy-nvidia-key',
        RERANK_MODEL: 'rerank-v5.0-fast',
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.missing.includes('RERANK_API_KEY'),
  );
});

test('RERANK_MODEL must be a Cohere rerank model', () => {
  for (const model of ['nvidia/nemotron-3.5-rerank-1b', 'gemini-embedding-2']) {
    assert.throws(
      () =>
        loadConfig({
          ...baseEnv(),
          RERANK_MODEL: model,
          RERANK_API_KEY: 'fixture-rerank-key',
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.invalid.includes('RERANK_MODEL'),
    );
  }
});

test('legacy dims are ignored for EMBEDDING_DIMENSIONS', () => {
  const config = loadConfig({
    ...baseEnv(),
    ZILLIZ_URI: 'https://cluster.example',
    ZILLIZ_TOKEN: 'fixture-token',
    ZILLIZ_COLLECTION: 'products',
    EMBEDDING_API_KEY: 'fixture-embedding-key',
    RERANK_API_KEY: 'fixture-rerank-key',
    RERANK_MODEL: 'rerank-v5.0-fast',
    VECTOR_SEARCH_DIMENSIONS: '2048',
  });
  assert.equal(config.semanticSearch?.dimensions, 768);

  const explicit = loadConfig({
    ...baseEnv(),
    ZILLIZ_URI: 'https://cluster.example',
    ZILLIZ_TOKEN: 'fixture-token',
    ZILLIZ_COLLECTION: 'products',
    EMBEDDING_API_KEY: 'fixture-embedding-key',
    RERANK_API_KEY: 'fixture-rerank-key',
    RERANK_MODEL: 'rerank-v5.0-fast',
    VECTOR_SEARCH_DIMENSIONS: 'not-a-number',
    EMBEDDING_DIMENSIONS: '1536',
  });
  assert.equal(explicit.semanticSearch?.dimensions, 1536);
});

test('an empty ZILLIZ_* value still activates vector mode', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv(), ZILLIZ_URI: '' }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.missing.includes('ZILLIZ_URI'));
      assert.ok(error.missing.includes('ZILLIZ_TOKEN'));
      assert.ok(error.missing.includes('ZILLIZ_COLLECTION'));
      assert.ok(error.missing.includes('EMBEDDING_API_KEY'));
      assert.ok(error.missing.includes('RERANK_MODEL'));
      assert.ok(error.missing.includes('RERANK_API_KEY'));
      return true;
    },
  );
});

test('vector mode requires all ZILLIZ vars, EMBEDDING_API_KEY, RERANK_MODEL, and RERANK_API_KEY', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv(), ZILLIZ_URI: 'https://cluster.example' }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      for (const name of [
        'ZILLIZ_TOKEN',
        'ZILLIZ_COLLECTION',
        'EMBEDDING_API_KEY',
        'RERANK_MODEL',
        'RERANK_API_KEY',
      ]) {
        assert.ok(error.missing.includes(name), `expected missing ${name}`);
      }
      return true;
    },
  );

  for (const missingName of [
    'ZILLIZ_URI',
    'ZILLIZ_TOKEN',
    'ZILLIZ_COLLECTION',
    'EMBEDDING_API_KEY',
    'RERANK_API_KEY',
  ] as const) {
    const env: NodeJS.ProcessEnv = {
      ...baseEnv(),
      ZILLIZ_URI: 'https://cluster.example',
      ZILLIZ_TOKEN: 'fixture-token',
      ZILLIZ_COLLECTION: 'products',
      EMBEDDING_API_KEY: 'fixture-embedding-key',
      RERANK_API_KEY: 'fixture-rerank-key',
      RERANK_MODEL: 'rerank-v5.0-fast',
    };
    Reflect.deleteProperty(env, missingName);
    assert.throws(
      () => loadConfig(env),
      (error: unknown) =>
        error instanceof ConfigError && error.missing.includes(missingName),
      `expected missing ${missingName}`,
    );
  }

  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        ZILLIZ_URI: 'https://cluster.example',
        ZILLIZ_TOKEN: 'fixture-token',
        ZILLIZ_COLLECTION: 'products',
        EMBEDDING_API_KEY: 'fixture-embedding-key',
        RERANK_API_KEY: 'fixture-rerank-key',
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.missing.includes('RERANK_MODEL'),
  );
});

test('EMBEDDING_DIMENSIONS accepts the 128..3072 range and rejects out-of-range and non-integers', () => {
  for (const value of ['128', '768', '1536', '3072']) {
    const cfg = loadConfig({
      ...baseEnv(),
      ZILLIZ_URI: 'https://cluster.example',
      ZILLIZ_TOKEN: 'fixture-token',
      ZILLIZ_COLLECTION: 'products',
      EMBEDDING_API_KEY: 'fixture-embedding-key',
      RERANK_API_KEY: 'fixture-rerank-key',
      RERANK_MODEL: 'rerank-v5.0-fast',
      EMBEDDING_DIMENSIONS: value,
    });
    assert.equal(cfg.semanticSearch?.dimensions, Number(value));
  }
  for (const value of ['0', '127', '3073', '1.5', 'abc', '', '-128']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), EMBEDDING_DIMENSIONS: value }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('EMBEDDING_DIMENSIONS'),
      value,
    );
  }
});

test('EMBEDDING_MODEL defaults to gemini-embedding-2 and requires a bare slug', () => {
  const withVector = {
    ...baseEnv(),
    ZILLIZ_URI: 'https://cluster.example',
    ZILLIZ_TOKEN: 'fixture-token',
    ZILLIZ_COLLECTION: 'products',
    EMBEDDING_API_KEY: 'fixture-embedding-key',
    RERANK_API_KEY: 'fixture-rerank-key',
    RERANK_MODEL: 'rerank-v5.0-fast',
  };
  assert.equal(
    loadConfig(withVector).semanticSearch?.embeddingModel,
    'gemini-embedding-2',
  );
  assert.equal(
    loadConfig({ ...withVector, EMBEDDING_MODEL: 'gemini-embedding-001' })
      .semanticSearch?.embeddingModel,
    'gemini-embedding-001',
  );
  for (const value of [
    'nvidia/nemotron-3.5-embed-8b',
    'models/gemini-embedding-2',
    '/leading',
    '-leading',
    'white space',
    '',
  ]) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), EMBEDDING_MODEL: value }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('EMBEDDING_MODEL'),
      value,
    );
  }
});

test('EMBEDDING_BASE_URL defaults, strips a trailing slash, and rejects unsafe URLs', () => {
  const withVector: NodeJS.ProcessEnv = {
    ...baseEnv(),
    ZILLIZ_URI: 'https://cluster.example',
    ZILLIZ_TOKEN: 'fixture-token',
    ZILLIZ_COLLECTION: 'products',
    EMBEDDING_API_KEY: 'fixture-embedding-key',
    RERANK_API_KEY: 'fixture-rerank-key',
    RERANK_MODEL: 'rerank-v5.0-fast',
  };
  assert.equal(
    loadConfig(withVector).semanticSearch?.embeddingBaseUrl,
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.equal(
    loadConfig({
      ...withVector,
      EMBEDDING_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/',
    }).semanticSearch?.embeddingBaseUrl,
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.equal(
    loadConfig({
      ...withVector,
      EMBEDDING_BASE_URL: 'https://ai.example.com/custom/',
    }).semanticSearch?.embeddingBaseUrl,
    'https://ai.example.com/custom',
  );
  for (const value of [
    'http://generativelanguage.googleapis.com/v1beta',
    'https://user:pass@example.com/v1beta',
    'https://example.com/v1beta?key=secret',
    'https://example.com/v1beta#frag',
    'https://example.com/v1beta?',
    'not a url',
    '',
  ]) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), EMBEDDING_BASE_URL: value }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('EMBEDDING_BASE_URL'),
      value,
    );
  }
});

test('vectorization failures aggregate every missing and invalid variable without leaking secrets', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        ZILLIZ_URI: 'http://cluster.example',
        ZILLIZ_COLLECTION: 'bad-collection-name!',
        EMBEDDING_DIMENSIONS: '9999',
        EMBEDDING_MODEL: 'nvidia/nemotron-3.5-embed-8b',
        EMBEDDING_API_KEY: 'super-secret-embedding-key-11111',
        RERANK_API_KEY: 'super-secret-rerank-key-22222',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.missing.includes('ZILLIZ_TOKEN'));
      assert.ok(error.missing.includes('RERANK_MODEL'));
      for (const name of [
        'ZILLIZ_URI',
        'ZILLIZ_COLLECTION',
        'EMBEDDING_DIMENSIONS',
        'EMBEDDING_MODEL',
      ]) {
        assert.ok(error.invalid.includes(name), `expected invalid ${name}`);
      }
      assert.equal(
        error.message.includes('super-secret-embedding-key-11111'),
        false,
      );
      assert.equal(
        error.message.includes('super-secret-rerank-key-22222'),
        false,
      );
      return true;
    },
  );
});

test('reranked result limit accepts a positive integer override', () => {
  assert.equal(
    loadConfig({ ...baseEnv(), RERANK_RESULT_LIMIT: '3' }).rerankResultLimit,
    3,
  );
  for (const limit of ['0', '-1', '1.5', '', '9007199254740992']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), RERANK_RESULT_LIMIT: limit }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('RERANK_RESULT_LIMIT'),
    );
  }
});

test('hybrid settings reject invalid caps or thresholds and incomplete credentials', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        RERANK_LEN_CAP: '0',
        VECTOR_SEARCH_TOP_K: '1.5',
        VECTOR_SIMILARITY_THRESHOLD: '1.2',
        ZILLIZ_URI: 'http://cluster.example',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.missing.includes('ZILLIZ_TOKEN'));
      assert.ok(error.missing.includes('ZILLIZ_COLLECTION'));
      assert.ok(error.missing.includes('EMBEDDING_API_KEY'));
      assert.ok(error.missing.includes('RERANK_MODEL'));
      assert.ok(error.missing.includes('RERANK_API_KEY'));
      for (const name of [
        'RERANK_LEN_CAP',
        'VECTOR_SEARCH_TOP_K',
        'VECTOR_SIMILARITY_THRESHOLD',
        'ZILLIZ_URI',
      ]) {
        assert.ok(error.invalid.includes(name));
      }
      return true;
    },
  );
});

test('loadConfig accepts a database CA certificate path', () => {
  const config = loadConfig({
    ...baseEnv(),
    DATABASE_SSLROOTCERT: 'certs/database.crt',
  });
  assert.equal(config.databaseSslRootCert, 'certs/database.crt');
  assert.equal(loadConfig(baseEnv()).databaseSslRootCert, undefined);
});

test('loadConfig applies the spec defaults from DATABASE_URL alone', () => {
  const config = loadConfig(baseEnv());
  assert.equal(config.port, 3000);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.logLevel, 'debug');
  assert.equal(config.logEnv, 'development');
  assert.equal(config.appVersion, 'dev');
  assert.equal(config.staleAfterHours, 48);
  assert.equal(config.dbQueryTimeoutMs, 15_000);
  assert.equal(config.requestTimeoutMs, 30_000);
  assert.equal(config.searchRateLimitPerMinute, 60);
  assert.equal(config.refreshRateLimitPerMinute, 5);
  assert.equal(config.dbPoolMax, 5);
  assert.equal(config.serviceDbPoolMax, 4);
  assert.equal(config.dbConnectionTimeoutMs, 15_000);
  assert.equal(config.dbConcurrency, 4);
  assert.equal(config.dbQueueMax, 8);
  assert.equal(config.dbQueueTimeoutMs, 2_000);
  assert.equal(config.searchRetryAfterMs, 3_000);
  assert.equal(config.githubRepository, '');
  assert.equal(config.githubToken, '');
  assert.equal(config.cacheSearch, true);
});

test('CACHE_SEARCH defaults to true and accepts explicit boolean values', () => {
  assert.equal(loadConfig(baseEnv()).cacheSearch, true);
  assert.equal(
    loadConfig({ ...baseEnv(), CACHE_SEARCH: undefined }).cacheSearch,
    true,
  );
  assert.equal(
    loadConfig({ ...baseEnv(), CACHE_SEARCH: 'true' }).cacheSearch,
    true,
  );
  assert.equal(
    loadConfig({ ...baseEnv(), CACHE_SEARCH: '1' }).cacheSearch,
    true,
  );
  assert.equal(
    loadConfig({ ...baseEnv(), CACHE_SEARCH: 'false' }).cacheSearch,
    false,
  );
  assert.equal(
    loadConfig({ ...baseEnv(), CACHE_SEARCH: '0' }).cacheSearch,
    false,
  );
});

test('CACHE_SEARCH rejects any other value with ConfigError', () => {
  for (const value of ['yes', 'on', '']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), CACHE_SEARCH: value }),
      (error: unknown) =>
        error instanceof ConfigError && error.invalid.includes('CACHE_SEARCH'),
    );
  }
});

const databaseIntegerSettings = [
  ['DB_POOL_MAX', 'dbPoolMax', 1, 50],
  ['SERVICE_DB_POOL_MAX', 'serviceDbPoolMax', 1, 50],
  ['DB_CONNECTION_TIMEOUT_MS', 'dbConnectionTimeoutMs', 500, 30_000],
  ['DB_CONCURRENCY', 'dbConcurrency', 1, 50],
  ['DB_QUEUE_MAX', 'dbQueueMax', 0, 200],
  ['DB_QUEUE_TIMEOUT_MS', 'dbQueueTimeoutMs', 100, 30_000],
  ['SERATCH_RETRY_AFTER', 'searchRetryAfterMs', 1, Number.MAX_SAFE_INTEGER],
] as const;

for (const [variable, field, min, max] of databaseIntegerSettings) {
  test(`${variable} accepts both ends of its configured range`, () => {
    for (const value of [min, max]) {
      const config = loadConfig({ ...baseEnv(), [variable]: String(value) });
      assert.equal(config[field], value);
    }
  });

  test(`${variable} rejects non-integer and out-of-range values`, () => {
    for (const value of [String(min - 1), String(max + 1), '2.5', 'bad']) {
      assert.throws(
        () => loadConfig({ ...baseEnv(), [variable]: value }),
        (error: unknown) =>
          error instanceof ConfigError && error.invalid.includes(variable),
        value,
      );
    }
  });
}

test('loadConfig accepts DB_CONCURRENCY equal to or above DB_POOL_MAX', () => {
  for (const value of [4, 5]) {
    const config = loadConfig({
      ...baseEnv(),
      DB_POOL_MAX: '4',
      DB_CONCURRENCY: String(value),
    });
    assert.equal(config.dbPoolMax, 4);
    assert.equal(config.dbConcurrency, value);
  }
});

test('LAST_USED_SPACER defaults to 60000 ms and accepts zero and positive integers', () => {
  assert.equal(loadConfig(baseEnv()).lastUsedSpacerMs, 60_000);
  assert.equal(
    loadConfig({ ...baseEnv(), LAST_USED_SPACER: '' }).lastUsedSpacerMs,
    60_000,
  );
  assert.equal(
    loadConfig({ ...baseEnv(), LAST_USED_SPACER: '0' }).lastUsedSpacerMs,
    0,
  );
  assert.equal(
    loadConfig({ ...baseEnv(), LAST_USED_SPACER: '120' }).lastUsedSpacerMs,
    120,
  );
  assert.equal(
    loadConfig({ ...baseEnv(), LAST_USED_SPACER: '300000' }).lastUsedSpacerMs,
    300_000,
  );
});

test('LAST_USED_SPACER rejects negative, non-integer, and non-numeric values', () => {
  for (const value of ['-1', '1.5', 'abc', ' ', '\t']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), LAST_USED_SPACER: value }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('LAST_USED_SPACER'),
      value,
    );
  }
});

test('loadConfig names a missing DATABASE_URL and no secret', () => {
  assert.throws(
    () => loadConfig({}),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.missing, [
        'DATABASE_URL',
        'SERVICE_DATABASE_URL',
        'REDIS_URL',
        'API_KEY_PEPPER',
        'AUTH_RATE_LIMIT_KEY_SECRET',
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'GOOGLE_OAUTH_FLOW_KEY',
      ]);
      assert.equal(error.message.includes('postgresql://'), false);
      assert.equal(error.message.includes('password'), false);
      return true;
    },
  );
});

test('production cannot keep a debug log level', () => {
  const config = loadConfig({
    ...baseEnv(),
    LOG_ENV: 'production',
    LOG_LEVEL: 'debug',
  });
  assert.equal(config.logLevel, 'info');
});

test('production defaults to a five-second database connection timeout', () => {
  const config = loadConfig({ ...baseEnv(), LOG_ENV: 'production' });
  assert.equal(config.dbConnectionTimeoutMs, 5_000);
});

test('a remote database URL cannot disable TLS', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        DATABASE_URL:
          'postgresql://app:app-password@db.example:5432/postgres?sslmode=disable',
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.invalid.includes('DATABASE_URL'),
  );
});

test('a local database URL may omit a password', () => {
  const config = loadConfig({
    ...baseEnv(),
    DATABASE_URL: 'postgresql://app@127.0.0.1:5432/supermarket_api_test',
  });
  assert.match(config.databaseUrl, /127\.0\.0\.1/);
});

test('refresh dispatch settings are accepted together and rejected when incomplete', () => {
  const config = loadConfig({
    ...baseEnv(),
    GITHUB_REPOSITORY: 'osherz80/Scrapy-API',
    GITHUB_WORKFLOW_ID: 'refresh.yml',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_TOKEN: `ghs_${'t'.repeat(20)}`,
  });
  assert.equal(config.githubRepository, 'osherz80/Scrapy-API');
  assert.equal(config.githubWorkflowId, 'refresh.yml');
  assert.equal(config.githubRef, 'refs/heads/main');

  assert.throws(
    () =>
      loadConfig({ ...baseEnv(), GITHUB_REPOSITORY: 'osherz80/Scrapy-API' }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.missing.includes('GITHUB_WORKFLOW_ID') &&
      error.missing.includes('GITHUB_REF') &&
      error.missing.includes('GITHUB_TOKEN'),
  );
});

test('loadConfig requires SERVICE_DATABASE_URL', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        SERVICE_DATABASE_URL: undefined,
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.missing.includes('SERVICE_DATABASE_URL'),
  );
});

test('loadConfig validates SERVICE_DATABASE_URL format', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        SERVICE_DATABASE_URL: 'mysql://user:pass@host/db',
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.invalid.includes('SERVICE_DATABASE_URL'),
  );
});

test('loadConfig requires REDIS_URL', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv(), REDIS_URL: undefined }),
    (error: unknown) =>
      error instanceof ConfigError && error.missing.includes('REDIS_URL'),
  );
});

test('loadConfig validates REDIS_URL format and requires rediss for remote', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        REDIS_URL: 'redis://user:pass@host:6379',
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.invalid.includes('REDIS_URL'),
  );

  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        REDIS_URL: 'http://localhost:6379',
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.invalid.includes('REDIS_URL'),
  );
});

test('loadConfig accepts local redis without password', () => {
  const config = loadConfig({
    ...baseEnv(),
    REDIS_URL: 'redis://localhost:6379',
  });
  assert.match(config.redisUrl, /localhost/);
});

test('loadConfig accepts local rediss without password', () => {
  const config = loadConfig({
    ...baseEnv(),
    REDIS_URL: 'rediss://localhost:6379',
  });
  assert.match(config.redisUrl, /localhost/);
});

test('loadConfig requires API_KEY_PEPPER', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        API_KEY_PEPPER: undefined,
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.missing.includes('API_KEY_PEPPER'),
  );
});

test('loadConfig validates API_KEY_PEPPER minimum length', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        API_KEY_PEPPER: 'short',
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.invalid.includes('API_KEY_PEPPER'),
  );
});

test('loadConfig returns new config fields', () => {
  const config = loadConfig(baseEnv());
  assert.equal(
    config.serviceDatabaseUrl,
    'postgresql://app:app-password@db.example:5432/service_db?sslmode=require',
  );
  assert.equal(config.redisUrl, 'rediss://:password@db.example:6379');
  assert.equal(config.apiKeyPepper, 'test-pepper-32-characters-minimum-length');
});

test('sandbox payments are disabled by default and when explicitly turned off', () => {
  assert.equal(loadConfig(baseEnv()).sandboxPayments, undefined);
  assert.equal(
    loadConfig({ ...baseEnv(), PAYMENT_SANDBOX_ENABLED: 'false' })
      .sandboxPayments,
    undefined,
  );
});

test('enabled sandbox payments require a separate service database', () => {
  const config = loadConfig({
    ...baseEnv(),
    PAYMENT_SANDBOX_ENABLED: 'true',
    SANDBOX_SERVICE_DATABASE_URL:
      'postgresql://app:app-password@db.example:5432/sandbox_db?sslmode=require',
  });
  assert.deepEqual(config.sandboxPayments, {
    enabled: true,
    serviceDatabaseUrl:
      'postgresql://app:app-password@db.example:5432/sandbox_db?sslmode=require',
  });

  assert.throws(
    () => loadConfig({ ...baseEnv(), PAYMENT_SANDBOX_ENABLED: 'true' }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.missing, ['SANDBOX_SERVICE_DATABASE_URL']);
      return true;
    },
  );
});

test('sandbox payments reject the production environment and a shared database', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        LOG_ENV: 'production',
        PAYMENT_SANDBOX_ENABLED: 'true',
        SANDBOX_SERVICE_DATABASE_URL:
          'postgresql://app:app-password@db.example:5432/sandbox_db?sslmode=require',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.invalid, ['PAYMENT_SANDBOX_ENABLED']);
      return true;
    },
  );

  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        PAYMENT_SANDBOX_ENABLED: 'true',
        SANDBOX_SERVICE_DATABASE_URL:
          'postgresql://app:other-password@db.example:5432/service_db?sslmode=require',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.invalid, ['SANDBOX_SERVICE_DATABASE_URL']);
      return true;
    },
  );
});

test('sandbox payments reject an invalid enable flag and an invalid sandbox URL', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv(), PAYMENT_SANDBOX_ENABLED: 'yes' }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.invalid, ['PAYMENT_SANDBOX_ENABLED']);
      return true;
    },
  );

  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        PAYMENT_SANDBOX_ENABLED: 'true',
        SANDBOX_SERVICE_DATABASE_URL: 'mysql://app@db.example:3306/sandbox_db',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.invalid, ['SANDBOX_SERVICE_DATABASE_URL']);
      return true;
    },
  );
});

test('auth config parses origin, proxy, secrets, and a hex flow key', () => {
  const config = loadConfig(baseEnv());
  const auth = must(config.auth, 'expected auth config');
  assert.equal(auth.appOrigin, 'https://scrapy-dev.pages.dev');
  assert.equal(auth.trustProxy, 1);
  assert.equal(
    auth.authRateLimitKeySecret,
    'test-rate-limit-key-32-characters-minimum',
  );
  assert.equal(auth.googleClientId, 'test-google-client-id');
  assert.equal(auth.googleClientSecret, 'test-google-client-secret');
  assert.equal(auth.googleOAuthFlowKey.length, 32);
});

test('development defaults APP_ORIGIN to the local console origin', () => {
  const config = loadConfig({
    ...baseEnv(),
    APP_ORIGIN: undefined,
  });
  const auth = must(config.auth, 'expected auth config');
  assert.equal(auth.appOrigin, 'http://localhost:5173');
  assert.equal(auth.trustProxy, 1);
});

test('production requires an HTTPS APP_ORIGIN', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        APP_ORIGIN: undefined,
        LOG_ENV: 'production',
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.missing.includes('APP_ORIGIN'),
  );
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        APP_ORIGIN: 'http://localhost:5173',
        LOG_ENV: 'production',
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.invalid.includes('APP_ORIGIN'),
  );
});

test('APP_ORIGIN rejects paths, credentials, query strings, and trailing slashes', () => {
  for (const origin of [
    'https://example.com/',
    'https://example.com/path',
    'https://example.com?x=1',
    'https://example.com#fragment',
    'https://user:pass@example.com',
    'ftp://example.com',
  ]) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), APP_ORIGIN: origin }),
      (error: unknown) =>
        error instanceof ConfigError && error.invalid.includes('APP_ORIGIN'),
      origin,
    );
  }
});

test('TRUST_PROXY accepts only false, true, 0, or 1', () => {
  for (const [value, expected] of [
    ['false', false],
    ['0', false],
    ['true', true],
    ['1', 1],
  ] as const) {
    assert.equal(
      loadConfig({ ...baseEnv(), TRUST_PROXY: value }).auth.trustProxy,
      expected,
    );
  }
  for (const value of ['2', 'yes', 'localhost']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), TRUST_PROXY: value }),
      (error: unknown) =>
        error instanceof ConfigError && error.invalid.includes('TRUST_PROXY'),
    );
  }
});

test('GOOGLE_OAUTH_FLOW_KEY accepts canonical 32-byte hex and base64url', () => {
  const base64url = Buffer.alloc(32, 7).toString('base64url');
  assert.equal(base64url.length, 43);
  assert.equal(
    loadConfig({ ...baseEnv(), GOOGLE_OAUTH_FLOW_KEY: 'AB'.repeat(32) }).auth
      .googleOAuthFlowKey.length,
    32,
  );
  assert.equal(
    loadConfig({ ...baseEnv(), GOOGLE_OAUTH_FLOW_KEY: base64url }).auth
      .googleOAuthFlowKey.length,
    32,
  );
});

test('GOOGLE_OAUTH_FLOW_KEY rejects wrong lengths, non-canonical base64url, and blank Google fields', () => {
  const nonCanonicalBase64url = `${Buffer.alloc(32, 7).toString('base64url').slice(0, 42)}B`;
  for (const value of [
    'a'.repeat(63),
    'z'.repeat(64),
    `${'a'.repeat(42)}!`,
    nonCanonicalBase64url,
    'short',
  ]) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), GOOGLE_OAUTH_FLOW_KEY: value }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('GOOGLE_OAUTH_FLOW_KEY'),
      value,
    );
  }

  for (const field of [
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'GOOGLE_OAUTH_FLOW_KEY',
  ] as const) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), [field]: '   ' }),
      (error: unknown) =>
        error instanceof ConfigError && error.missing.includes(field),
      field,
    );
  }
});

test('AUTH_RATE_LIMIT_KEY_SECRET rejects short values and whitespace', () => {
  for (const value of ['short', `${'a'.repeat(32)} `, `a b${'a'.repeat(32)}`]) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), AUTH_RATE_LIMIT_KEY_SECRET: value }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('AUTH_RATE_LIMIT_KEY_SECRET'),
    );
  }
});

test('BILLING_MOCK_TOPUP_ENABLED defaults to false and requires explicit enablement in eligible environments', () => {
  assert.equal(loadConfig(baseEnv()).billing.mockTopUpEnabled, false);
  assert.equal(
    loadConfig({
      ...baseEnv(),
      BILLING_MOCK_TOPUP_ENABLED: undefined,
    }).billing.mockTopUpEnabled,
    false,
  );
  assert.equal(
    loadConfig({ ...baseEnv(), BILLING_MOCK_TOPUP_ENABLED: 'false' }).billing
      .mockTopUpEnabled,
    false,
  );
  assert.equal(
    loadConfig({ ...baseEnv(), BILLING_MOCK_TOPUP_ENABLED: '0' }).billing
      .mockTopUpEnabled,
    false,
  );

  for (const logEnv of ['development', 'local', 'test', 'staging', 'sandbox']) {
    assert.equal(
      loadConfig({
        ...baseEnv(),
        LOG_ENV: logEnv,
        BILLING_MOCK_TOPUP_ENABLED: 'true',
      }).billing.mockTopUpEnabled,
      true,
      `${logEnv} with true`,
    );
    assert.equal(
      loadConfig({
        ...baseEnv(),
        LOG_ENV: logEnv,
        BILLING_MOCK_TOPUP_ENABLED: '1',
      }).billing.mockTopUpEnabled,
      true,
      `${logEnv} with 1`,
    );
    assert.equal(
      loadConfig({ ...baseEnv(), LOG_ENV: logEnv }).billing.mockTopUpEnabled,
      false,
      `${logEnv} unset`,
    );
  }

  const sandboxConfigured = loadConfig({
    ...baseEnv(),
    LOG_ENV: 'preview',
    PAYMENT_SANDBOX_ENABLED: 'true',
    SANDBOX_SERVICE_DATABASE_URL:
      'postgresql://app:app-password@db.example:5432/sandbox_db?sslmode=require',
    BILLING_MOCK_TOPUP_ENABLED: 'true',
  });
  assert.equal(sandboxConfigured.billing.mockTopUpEnabled, true);
});

test('BILLING_MOCK_TOPUP_ENABLED is always blocked in live production and ineligible environments even when enabled', () => {
  for (const logEnv of ['production', 'PRODUCTION', 'prod', 'live']) {
    for (const flag of ['true', '1']) {
      assert.equal(
        loadConfig({
          ...baseEnv(),
          LOG_ENV: logEnv,
          BILLING_MOCK_TOPUP_ENABLED: flag,
        }).billing.mockTopUpEnabled,
        false,
        `${logEnv} with ${flag}`,
      );
    }
  }
});

test('BILLING_MOCK_TOPUP_ENABLED rejects any other value with ConfigError', () => {
  for (const value of ['', 'yes', 'no', '2', 'TRUE', 'FALSE', 'on']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), BILLING_MOCK_TOPUP_ENABLED: value }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('BILLING_MOCK_TOPUP_ENABLED'),
      value,
    );
  }
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        LOG_ENV: 'production',
        BILLING_MOCK_TOPUP_ENABLED: 'yes',
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.invalid.includes('BILLING_MOCK_TOPUP_ENABLED'),
  );
});

const paddleSandboxVars = {
  PADDLE_SANDBOX_API_KEY: 'sandbox-api-key',
  PADDLE_SANDBOX_CLIENT_TOKEN: 'sandbox-client-token',
  PADDLE_SANDBOX_WEBHOOK_SECRET: 'sandbox-webhook-secret',
  PADDLE_SANDBOX_STARTER_PRICE_ID: 'pri_sandbox_starter',
  PADDLE_SANDBOX_PRO_PRICE_ID: 'pri_sandbox_pro',
};

const paddleLiveVars = {
  PADDLE_LIVE_API_KEY: 'live-api-key',
  PADDLE_LIVE_CLIENT_TOKEN: 'live-client-token',
  PADDLE_LIVE_WEBHOOK_SECRET: 'live-webhook-secret',
  PADDLE_LIVE_STARTER_PRICE_ID: 'pri_live_starter',
  PADDLE_LIVE_PRO_PRICE_ID: 'pri_live_pro',
};

test('paddle config is disabled when PADDLE_CHECKOUT_ENVIRONMENT is unset', () => {
  const config = loadConfig(baseEnv());
  assert.equal(config.paddle.checkoutEnvironment, undefined);
  assert.equal(config.paddle.subscriptionsEnabled, false);
  assert.equal(config.paddle.sandbox, undefined);
  assert.equal(config.paddle.live, undefined);
});

test('paddle config is disabled when PADDLE_CHECKOUT_ENVIRONMENT is empty', () => {
  const config = loadConfig({ ...baseEnv(), PADDLE_CHECKOUT_ENVIRONMENT: '' });
  assert.equal(config.paddle.checkoutEnvironment, undefined);
  assert.equal(config.paddle.subscriptionsEnabled, false);
});

test('paddle config accepts valid sandbox environment with full credentials', () => {
  const config = loadConfig({
    ...baseEnv(),
    PADDLE_CHECKOUT_ENVIRONMENT: 'sandbox',
    ...paddleSandboxVars,
  });
  assert.equal(config.paddle.checkoutEnvironment, 'sandbox');
  assert.equal(config.paddle.subscriptionsEnabled, true);
  assert.deepEqual(config.paddle.sandbox, {
    apiKey: 'sandbox-api-key',
    clientToken: 'sandbox-client-token',
    webhookSecret: 'sandbox-webhook-secret',
    starterPriceId: 'pri_sandbox_starter',
    proPriceId: 'pri_sandbox_pro',
  });
  assert.equal(config.paddle.live, undefined);
});

test('paddle config accepts valid live environment with full credentials', () => {
  const config = loadConfig({
    ...baseEnv(),
    PADDLE_CHECKOUT_ENVIRONMENT: 'live',
    ...paddleLiveVars,
  });
  assert.equal(config.paddle.checkoutEnvironment, 'live');
  assert.equal(config.paddle.subscriptionsEnabled, true);
  assert.deepEqual(config.paddle.live, {
    apiKey: 'live-api-key',
    clientToken: 'live-client-token',
    webhookSecret: 'live-webhook-secret',
    starterPriceId: 'pri_live_starter',
    proPriceId: 'pri_live_pro',
  });
  assert.equal(config.paddle.sandbox, undefined);
});

test('paddle config respects BILLING_SUBSCRIPTIONS_ENABLED=false', () => {
  const config = loadConfig({
    ...baseEnv(),
    PADDLE_CHECKOUT_ENVIRONMENT: 'sandbox',
    ...paddleSandboxVars,
    BILLING_SUBSCRIPTIONS_ENABLED: 'false',
  });
  assert.equal(config.paddle.checkoutEnvironment, 'sandbox');
  assert.equal(config.paddle.subscriptionsEnabled, false);
  assert.deepEqual(config.paddle.sandbox, {
    apiKey: 'sandbox-api-key',
    clientToken: 'sandbox-client-token',
    webhookSecret: 'sandbox-webhook-secret',
    starterPriceId: 'pri_sandbox_starter',
    proPriceId: 'pri_sandbox_pro',
  });
});

test('paddle config rejects invalid PADDLE_CHECKOUT_ENVIRONMENT', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv(), PADDLE_CHECKOUT_ENVIRONMENT: 'staging' }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.invalid.includes('PADDLE_CHECKOUT_ENVIRONMENT'),
  );
  assert.throws(
    () =>
      loadConfig({ ...baseEnv(), PADDLE_CHECKOUT_ENVIRONMENT: 'production' }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.invalid.includes('PADDLE_CHECKOUT_ENVIRONMENT'),
  );
});

test('paddle config rejects partial sandbox credential group', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        PADDLE_CHECKOUT_ENVIRONMENT: 'sandbox',
        PADDLE_SANDBOX_API_KEY: 'sandbox-api-key',
        // missing other 4 vars
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.missing.includes('PADDLE_SANDBOX_CLIENT_TOKEN'));
      assert.ok(error.missing.includes('PADDLE_SANDBOX_WEBHOOK_SECRET'));
      assert.ok(error.missing.includes('PADDLE_SANDBOX_STARTER_PRICE_ID'));
      assert.ok(error.missing.includes('PADDLE_SANDBOX_PRO_PRICE_ID'));
      return true;
    },
  );
});

test('paddle config rejects partial live credential group', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        PADDLE_CHECKOUT_ENVIRONMENT: 'live',
        PADDLE_LIVE_API_KEY: 'live-api-key',
        // missing other 4 vars
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.missing.includes('PADDLE_LIVE_CLIENT_TOKEN'));
      assert.ok(error.missing.includes('PADDLE_LIVE_WEBHOOK_SECRET'));
      assert.ok(error.missing.includes('PADDLE_LIVE_STARTER_PRICE_ID'));
      assert.ok(error.missing.includes('PADDLE_LIVE_PRO_PRICE_ID'));
      return true;
    },
  );
});

test('paddle config requires active environment credentials when subscriptions enabled', () => {
  // sandbox selected but no sandbox credentials
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        PADDLE_CHECKOUT_ENVIRONMENT: 'sandbox',
        BILLING_SUBSCRIPTIONS_ENABLED: 'true',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.missing.includes('PADDLE_SANDBOX_API_KEY'));
      assert.ok(error.missing.includes('PADDLE_SANDBOX_CLIENT_TOKEN'));
      assert.ok(error.missing.includes('PADDLE_SANDBOX_WEBHOOK_SECRET'));
      assert.ok(error.missing.includes('PADDLE_SANDBOX_STARTER_PRICE_ID'));
      assert.ok(error.missing.includes('PADDLE_SANDBOX_PRO_PRICE_ID'));
      return true;
    },
  );

  // live selected but no live credentials
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        PADDLE_CHECKOUT_ENVIRONMENT: 'live',
        BILLING_SUBSCRIPTIONS_ENABLED: 'true',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.missing.includes('PADDLE_LIVE_API_KEY'));
      assert.ok(error.missing.includes('PADDLE_LIVE_CLIENT_TOKEN'));
      assert.ok(error.missing.includes('PADDLE_LIVE_WEBHOOK_SECRET'));
      assert.ok(error.missing.includes('PADDLE_LIVE_STARTER_PRICE_ID'));
      assert.ok(error.missing.includes('PADDLE_LIVE_PRO_PRICE_ID'));
      return true;
    },
  );
});

test('paddle config rejects duplicate starter and pro price IDs in sandbox', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        PADDLE_CHECKOUT_ENVIRONMENT: 'sandbox',
        PADDLE_SANDBOX_API_KEY: 'k',
        PADDLE_SANDBOX_CLIENT_TOKEN: 't',
        PADDLE_SANDBOX_WEBHOOK_SECRET: 's',
        PADDLE_SANDBOX_STARTER_PRICE_ID: 'pri_duplicate',
        PADDLE_SANDBOX_PRO_PRICE_ID: 'pri_duplicate',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.invalid.includes('PADDLE_SANDBOX_STARTER_PRICE_ID'));
      assert.ok(error.invalid.includes('PADDLE_SANDBOX_PRO_PRICE_ID'));
      return true;
    },
  );
});

test('paddle config rejects duplicate starter and pro price IDs in live', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        PADDLE_CHECKOUT_ENVIRONMENT: 'live',
        PADDLE_LIVE_API_KEY: 'k',
        PADDLE_LIVE_CLIENT_TOKEN: 't',
        PADDLE_LIVE_WEBHOOK_SECRET: 's',
        PADDLE_LIVE_STARTER_PRICE_ID: 'pri_duplicate',
        PADDLE_LIVE_PRO_PRICE_ID: 'pri_duplicate',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.invalid.includes('PADDLE_LIVE_STARTER_PRICE_ID'));
      assert.ok(error.invalid.includes('PADDLE_LIVE_PRO_PRICE_ID'));
      return true;
    },
  );
});

test('paddle config accepts inactive credential group without validation', () => {
  // sandbox credentials provided but live is selected — sandbox group should be ignored
  const config = loadConfig({
    ...baseEnv(),
    PADDLE_CHECKOUT_ENVIRONMENT: 'live',
    ...paddleLiveVars,
    ...paddleSandboxVars,
  });
  assert.equal(config.paddle.checkoutEnvironment, 'live');
  assert.deepEqual(config.paddle.live, {
    apiKey: 'live-api-key',
    clientToken: 'live-client-token',
    webhookSecret: 'live-webhook-secret',
    starterPriceId: 'pri_live_starter',
    proPriceId: 'pri_live_pro',
  });
  assert.equal(config.paddle.sandbox, undefined);
});

test('paddle config rejects invalid BILLING_SUBSCRIPTIONS_ENABLED value', () => {
  for (const value of ['yes', 'no', '2', 'TRUE', 'FALSE', 'on', '']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), BILLING_SUBSCRIPTIONS_ENABLED: value }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('BILLING_SUBSCRIPTIONS_ENABLED'),
      `value: ${value}`,
    );
  }
});

const dummyTurnstileSecrets = [
  '1x0000000000000000000000000000000AA',
  '2x0000000000000000000000000000000AA',
  '3x0000000000000000000000000000000AA',
];

test('playground is disabled with the spec defaults when no Turnstile secret is configured', () => {
  assert.deepEqual(loadConfig(baseEnv()).playground, {
    enabled: false,
    globalRequestsPerMinute: 30,
    ipRequestsPerMinute: 10,
    ipRequestsPerDay: 20,
  });
});

test('playground enables itself when a Turnstile secret is configured', () => {
  const playground = loadConfig({
    ...baseEnv(),
    PLAYGROUND_TURNSTILE_SECRET_KEY: 'turnstile-secret',
  }).playground;
  assert.equal(playground.enabled, true);
  assert.equal(playground.turnstileSecretKey, 'turnstile-secret');
  assert.equal(playground.globalRequestsPerMinute, 30);
  assert.equal(playground.ipRequestsPerMinute, 10);
  assert.equal(playground.ipRequestsPerDay, 20);
});

test('playground honors an explicit enable switch in both directions', () => {
  for (const value of ['true', '1']) {
    assert.equal(
      loadConfig({
        ...baseEnv(),
        PLAYGROUND_ENABLED: value,
        PLAYGROUND_TURNSTILE_SECRET_KEY: 'turnstile-secret',
      }).playground.enabled,
      true,
      value,
    );
  }
  for (const value of ['false', '0']) {
    assert.equal(
      loadConfig({
        ...baseEnv(),
        PLAYGROUND_ENABLED: value,
        PLAYGROUND_TURNSTILE_SECRET_KEY: 'turnstile-secret',
      }).playground.enabled,
      false,
      value,
    );
  }
  assert.equal(
    loadConfig({ ...baseEnv(), PLAYGROUND_ENABLED: 'false' }).playground
      .enabled,
    false,
  );
});

test('explicit playground enablement without a Turnstile secret raises ConfigError', () => {
  for (const value of ['true', '1']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), PLAYGROUND_ENABLED: value }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.deepEqual(error.missing, ['PLAYGROUND_TURNSTILE_SECRET_KEY']);
        return true;
      },
      value,
    );
  }
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        PLAYGROUND_ENABLED: 'true',
        PLAYGROUND_TURNSTILE_SECRET_KEY: '   ',
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.missing.includes('PLAYGROUND_TURNSTILE_SECRET_KEY'),
  );
});

test('playground trims the Turnstile secret and treats a blank value as unset', () => {
  assert.equal(
    loadConfig({
      ...baseEnv(),
      PLAYGROUND_TURNSTILE_SECRET_KEY: '  turnstile-secret  ',
    }).playground.turnstileSecretKey,
    'turnstile-secret',
  );
  const blank = loadConfig({
    ...baseEnv(),
    PLAYGROUND_TURNSTILE_SECRET_KEY: '   ',
  }).playground;
  assert.equal(blank.enabled, false);
  assert.equal(blank.turnstileSecretKey, undefined);
});

test('playground rejects invalid enable switch values', () => {
  for (const value of ['', 'yes', 'TRUE', 'on', '2']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), PLAYGROUND_ENABLED: value }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('PLAYGROUND_ENABLED'),
      value,
    );
  }
});

test('playground admission limits accept in-range integer overrides', () => {
  assert.deepEqual(
    loadConfig({
      ...baseEnv(),
      PLAYGROUND_GLOBAL_RPM: '1',
      PLAYGROUND_IP_RPM: '1',
      PLAYGROUND_IP_RPD: '1',
    }).playground,
    {
      enabled: false,
      globalRequestsPerMinute: 1,
      ipRequestsPerMinute: 1,
      ipRequestsPerDay: 1,
    },
  );
  assert.deepEqual(
    loadConfig({
      ...baseEnv(),
      PLAYGROUND_GLOBAL_RPM: '10000',
      PLAYGROUND_IP_RPM: '1000',
      PLAYGROUND_IP_RPD: '10000',
    }).playground,
    {
      enabled: false,
      globalRequestsPerMinute: 10_000,
      ipRequestsPerMinute: 1_000,
      ipRequestsPerDay: 10_000,
    },
  );
});

test('playground admission limits reject out-of-range and malformed values', () => {
  const cases = [
    ['PLAYGROUND_GLOBAL_RPM', ['0', '10001', '-1', '1.5', 'abc', '']],
    ['PLAYGROUND_IP_RPM', ['0', '1001', '-1', '1.5', 'abc', '']],
    ['PLAYGROUND_IP_RPD', ['0', '10001', '-1', '1.5', 'abc', '']],
  ] as const;

  for (const [name, values] of cases) {
    for (const value of values) {
      assert.throws(
        () => loadConfig({ ...baseEnv(), [name]: value }),
        (error: unknown) =>
          error instanceof ConfigError && error.invalid.includes(name),
        `${name}=${value}`,
      );
    }
  }
});

test('production rejects Cloudflare dummy Turnstile secrets', () => {
  for (const secret of dummyTurnstileSecrets) {
    assert.throws(
      () =>
        loadConfig({
          ...baseEnv(),
          LOG_ENV: 'production',
          PLAYGROUND_TURNSTILE_SECRET_KEY: secret,
        }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.invalid.includes('PLAYGROUND_TURNSTILE_SECRET_KEY'),
      secret,
    );
  }
});

test('non-production accepts Cloudflare dummy Turnstile secrets and production accepts a real one', () => {
  for (const logEnv of ['development', 'test']) {
    assert.equal(
      loadConfig({
        ...baseEnv(),
        LOG_ENV: logEnv,
        PLAYGROUND_TURNSTILE_SECRET_KEY: dummyTurnstileSecrets[0],
      }).playground.enabled,
      true,
      logEnv,
    );
  }
  assert.equal(
    loadConfig({
      ...baseEnv(),
      LOG_ENV: 'production',
      PLAYGROUND_TURNSTILE_SECRET_KEY: 'live-turnstile-secret',
    }).playground.enabled,
    true,
  );
});
