import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConfigError, loadConfig } from '../../src/config.ts';

function baseEnv(): Record<string, string> {
  return {
    DATABASE_URL: 'postgresql://app:app-password@db.example:5432/postgres?sslmode=require',
    SERVICE_DATABASE_URL: 'postgresql://app:app-password@db.example:5432/service_db?sslmode=require',
    REDIS_URL: 'rediss://:password@db.example:6379',
    API_KEY_PEPPER: 'test-pepper-32-characters-minimum-length',
    JWT_SECRET: 'test-secret-key-that-is-at-least-32-characters-long',
  };
}

const manifestPath = fileURLToPath(new URL('../../contracts/fixtures/market-identities.json', import.meta.url));
const marketBindings = [
  { country: 'IL', kind: 'local', adapterId: 'catalog', enabled: true, chainIds: ['carrefour'] },
  { country: 'ES', kind: 'local', adapterId: 'catalog', enabled: true, chainIds: ['carrefour-es'] },
  { country: 'ES', kind: 'live', adapterId: 'fixture-live', enabled: true },
  { country: 'US', kind: 'live', adapterId: 'fixture-live', enabled: true },
];
const adapters = { catalog: 'local', 'fixture-live': 'live' } as const;

test('market config resolves each enabled local and live source in its own country', () => {
  const config = loadConfig({
    ...baseEnv(),
    CATALOG_IDENTITY_MANIFEST_PATH: manifestPath,
    SEARCH_MARKET_BINDINGS: JSON.stringify(marketBindings),
  }, adapters);

  assert.deepEqual(config.searchMarkets.supportedCountries, ['ES', 'IL', 'US']);
  assert.deepEqual(config.searchMarkets.sourcesFor('IL'), [marketBindings[0]]);
  assert.deepEqual(config.searchMarkets.sourcesFor('ES'), marketBindings.slice(1, 3));
  assert.deepEqual(config.searchMarkets.sourcesFor('US'), [marketBindings[3]]);
  assert.deepEqual(config.searchMarkets.sourcesFor('FR'), []);
  assert.equal(config.chainShortlistCap, 6);
});

test('live-only configuration needs no catalog manifest and disabled sources do not enable a country', () => {
  const config = loadConfig({
    ...baseEnv(),
    SEARCH_MARKET_BINDINGS: JSON.stringify([
      marketBindings[3],
      { ...marketBindings[2], enabled: false },
    ]),
    CHAIN_SHORTLIST_CAP: '8',
  }, adapters);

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
    assert.throws(() => loadConfig({
      ...baseEnv(),
      CATALOG_IDENTITY_MANIFEST_PATH: manifestPath,
      SEARCH_MARKET_BINDINGS: JSON.stringify(bindings),
    }, adapters), (error: unknown) => error instanceof ConfigError &&
      error.invalid.includes('SEARCH_MARKET_BINDINGS'));
  }

  assert.throws(() => loadConfig({
    ...baseEnv(),
    SEARCH_MARKET_BINDINGS: JSON.stringify([marketBindings[0]]),
  }), (error: unknown) => error instanceof ConfigError &&
    error.missing.includes('CATALOG_IDENTITY_MANIFEST_PATH'));
});

test('startup rejects a manifest without a supported schema and a cap that is not a positive integer', () => {
  const unrelatedJson = fileURLToPath(new URL('../../package.json', import.meta.url));
  assert.throws(
    () => loadConfig({ ...baseEnv(), CATALOG_IDENTITY_MANIFEST_PATH: unrelatedJson }),
    (error: unknown) => error instanceof ConfigError &&
      error.invalid.includes('CATALOG_IDENTITY_MANIFEST_PATH'),
  );
  for (const cap of ['0', '-1', '1.5', 'not-a-number', '9007199254740992']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), CHAIN_SHORTLIST_CAP: cap }),
      (error: unknown) => error instanceof ConfigError && error.invalid.includes('CHAIN_SHORTLIST_CAP'),
    );
  }
});

test('hybrid settings use the selected models and default retrieval budgets', () => {
  const cfg = loadConfig({
    ...baseEnv(),
    NVIDIA_API_KEY: 'fixture-key',
    RERANK_MODEL: 'nvidia/nemotron-3.5-rerank-1b',
    ZILLIZ_URI: 'https://cluster.example',
    ZILLIZ_TOKEN: 'fixture-token',
    ZILLIZ_COLLECTION: 'products',
  });
  assert.equal(cfg.rerankLenCap, 60);
  assert.equal(cfg.rerankResultLimit, 10);
  assert.equal(cfg.reranker?.model, 'nvidia/nemotron-3.5-rerank-1b');
  assert.equal(cfg.semanticSearch?.embeddingModel, 'nvidia/nemotron-3.5-embed-8b');
  assert.equal(cfg.semanticSearch?.topK, 100);
  assert.equal(cfg.semanticSearch?.similarityThreshold, undefined);
  assert.equal(loadConfig(baseEnv()).semanticSearch, undefined);
});

test('reranked result limit accepts a positive integer override', () => {
  assert.equal(loadConfig({ ...baseEnv(), RERANK_RESULT_LIMIT: '3' }).rerankResultLimit, 3);
  for (const limit of ['0', '-1', '1.5', '', '9007199254740992']) {
    assert.throws(
      () => loadConfig({ ...baseEnv(), RERANK_RESULT_LIMIT: limit }),
      (error: unknown) => error instanceof ConfigError && error.invalid.includes('RERANK_RESULT_LIMIT'),
    );
  }
});

test('hybrid settings reject invalid caps or thresholds and incomplete credentials', () => {
  assert.throws(() => loadConfig({
    ...baseEnv(), RERANK_LEN_CAP: '0', VECTOR_SEARCH_TOP_K: '1.5',
    VECTOR_SIMILARITY_THRESHOLD: '1.2', ZILLIZ_URI: 'http://cluster.example',
  }), (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.ok(error.missing.includes('ZILLIZ_TOKEN'));
    assert.ok(error.missing.includes('RERANK_MODEL'));
    for (const name of ['RERANK_LEN_CAP', 'VECTOR_SEARCH_TOP_K', 'VECTOR_SIMILARITY_THRESHOLD', 'ZILLIZ_URI']) {
      assert.ok(error.invalid.includes(name));
    }
    return true;
  });
});

test('loadConfig accepts a database CA certificate path', () => {
  const config = loadConfig({ ...baseEnv(), DATABASE_SSLROOTCERT: 'certs/database.crt' });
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
  assert.equal(config.dbConcurrency, 2);
  assert.equal(config.githubRepository, '');
  assert.equal(config.githubToken, '');
});

test('loadConfig names a missing DATABASE_URL and no secret', () => {
  assert.throws(
    () => loadConfig({}),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.missing, ['DATABASE_URL', 'SERVICE_DATABASE_URL', 'REDIS_URL', 'API_KEY_PEPPER', 'JWT_SECRET']);
      assert.equal(error.message.includes('postgresql://'), false);
      assert.equal(error.message.includes('password'), false);
      return true;
    },
  );
});

test('production cannot keep a debug log level', () => {
  const config = loadConfig({ ...baseEnv(), LOG_ENV: 'production', LOG_LEVEL: 'debug' });
  assert.equal(config.logLevel, 'info');
});

test('a remote database URL cannot disable TLS', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        DATABASE_URL: 'postgresql://app:app-password@db.example:5432/postgres?sslmode=disable',
      }),
    (error: unknown) => error instanceof ConfigError && error.invalid.includes('DATABASE_URL'),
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
    () => loadConfig({ ...baseEnv(), GITHUB_REPOSITORY: 'osherz80/Scrapy-API' }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.missing.includes('GITHUB_WORKFLOW_ID') &&
      error.missing.includes('GITHUB_REF') &&
      error.missing.includes('GITHUB_TOKEN'),
  );
});

test('loadConfig requires SERVICE_DATABASE_URL', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv(), SERVICE_DATABASE_URL: undefined as unknown as string }),
    (error: unknown) => error instanceof ConfigError && error.missing.includes('SERVICE_DATABASE_URL'),
  );
});

test('loadConfig validates SERVICE_DATABASE_URL format', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        SERVICE_DATABASE_URL: 'mysql://user:pass@host/db',
      }),
    (error: unknown) => error instanceof ConfigError && error.invalid.includes('SERVICE_DATABASE_URL'),
  );
});

test('loadConfig requires REDIS_URL', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv(), REDIS_URL: undefined as unknown as string }),
    (error: unknown) => error instanceof ConfigError && error.missing.includes('REDIS_URL'),
  );
});

test('loadConfig validates REDIS_URL format and requires rediss for remote', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        REDIS_URL: 'redis://user:pass@host:6379',
      }),
    (error: unknown) => error instanceof ConfigError && error.invalid.includes('REDIS_URL'),
  );

  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        REDIS_URL: 'http://localhost:6379',
      }),
    (error: unknown) => error instanceof ConfigError && error.invalid.includes('REDIS_URL'),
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
    () => loadConfig({ ...baseEnv(), API_KEY_PEPPER: undefined as unknown as string }),
    (error: unknown) => error instanceof ConfigError && error.missing.includes('API_KEY_PEPPER'),
  );
});

test('loadConfig validates API_KEY_PEPPER minimum length', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv(),
        API_KEY_PEPPER: 'short',
      }),
    (error: unknown) => error instanceof ConfigError && error.invalid.includes('API_KEY_PEPPER'),
  );
});

test('loadConfig returns new config fields', () => {
  const config = loadConfig(baseEnv());
  assert.equal(config.serviceDatabaseUrl, 'postgresql://app:app-password@db.example:5432/service_db?sslmode=require');
  assert.equal(config.redisUrl, 'rediss://:password@db.example:6379');
  assert.equal(config.apiKeyPepper, 'test-pepper-32-characters-minimum-length');
});

test('sandbox payments are disabled by default and when explicitly turned off', () => {
  assert.equal(loadConfig(baseEnv()).sandboxPayments, undefined);
  assert.equal(
    loadConfig({ ...baseEnv(), PAYMENT_SANDBOX_ENABLED: 'false' }).sandboxPayments,
    undefined,
  );
});

test('enabled sandbox payments require a separate service database', () => {
  const config = loadConfig({
    ...baseEnv(),
    PAYMENT_SANDBOX_ENABLED: 'true',
    SANDBOX_SERVICE_DATABASE_URL: 'postgresql://app:app-password@db.example:5432/sandbox_db?sslmode=require',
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
