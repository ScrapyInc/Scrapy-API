import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { buildApp } from './app.ts';
import { startSessionCleanup } from './auth/cleanup.ts';
import { buildSearchTraceConfigSnapshot, loadConfig } from './config.ts';
import { PgCatalog } from './db/catalog.ts';
import { createConcurrencyGate } from './db/limiter.ts';
import {
  createEvalsPool,
  createPool,
  createServicePool,
  logIdleDatabaseErrors,
  queryPool,
  readDatabaseErrorMeta,
} from './db/pool.ts';
import {
  createRedisClient,
  createSearchCacheRedisClient,
  type RedisInstance,
  validateRedisConnection,
} from './db/redis.ts';
import type { SqlPool } from './db/rows.ts';
import { PgServiceStore } from './db/service/store.ts';
import type { MeteringDeps } from './http/metering-middleware.ts';
import { createLoggerFactory } from './logger/factory.ts';
import { createConsoleTransport } from './logger/transports/console.ts';
import type { Logger } from './logger/types.ts';
import { PgRefreshStore } from './refresh/store.ts';
import { createHybridSearch } from './search/hybrid-search.ts';
import { createGeminiQueryEmbedder } from './search/query-embedder.ts';
import { createCohereReranker } from './search/rerank.ts';
import { createSemanticSearch } from './search/semantic-search.ts';
import { createPgSearchTraceSink } from './search/trace-sink.ts';

export async function start(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const config = loadConfig(env);
  const factory = createLoggerFactory({
    level: config.logLevel,
    environment: config.logEnv,
    version: config.appVersion,
    transports: [createConsoleTransport()],
  });
  const logger = factory.create();

  if (config.dbConcurrency >= config.dbPoolMax) {
    logger.warn('Catalog search concurrency leaves no database pool headroom', {
      dbConcurrency: config.dbConcurrency,
      dbPoolMax: config.dbPoolMax,
    });
  }

  const retainIdleConnection = config.logEnv === 'development';
  const databasePoolOptions = {
    min: Number(retainIdleConnection),
    connectionTimeoutMillis: config.dbConnectionTimeoutMs,
  };
  const catalogPool = createPool(
    config.databaseUrl,
    config.dbQueryTimeoutMs,
    config.databaseSslRootCert,
    {
      ...databasePoolOptions,
      max: config.dbPoolMax,
    },
  );
  const servicePoolOptions = {
    ...databasePoolOptions,
    max: config.serviceDbPoolMax,
  };
  const servicePool = createServicePool(
    config.serviceDatabaseUrl,
    config.dbQueryTimeoutMs,
    servicePoolOptions,
  );
  const sandboxPool = config.sandboxPayments
    ? createServicePool(
        config.sandboxPayments.serviceDatabaseUrl,
        config.dbQueryTimeoutMs,
        servicePoolOptions,
      )
    : undefined;
  const redisClient = createRedisClient(config.redisUrl);
  const cacheRedisClient = createOptionalCacheRedisClient(
    config.cacheSearch,
    config.redisUrl,
  );
  const evalsPool = config.evalsDatabaseUrl
    ? createEvalsPool(config.evalsDatabaseUrl, config.evalsTraceTimeoutMs)
    : undefined;
  const traceSink = evalsPool
    ? createPgSearchTraceSink(evalsPool, logger)
    : undefined;

  await validateStartupDependencies(
    logger,
    catalogPool,
    servicePool,
    redisClient,
    sandboxPool,
  );

  await logEvalsStartup(logger, evalsPool);

  const activeServicePool = sandboxPool ?? servicePool;
  const meteringDeps: MeteringDeps = {
    servicePool: activeServicePool,
    redis: redisClient,
    logger,
  };
  const catalogGate = createConcurrencyGate({
    maxConcurrency: config.dbConcurrency,
    maxQueue: config.dbQueueMax,
    queueTimeoutMs: config.dbQueueTimeoutMs,
    retryAfterMs: config.searchRetryAfterMs,
  });
  const catalog = new PgCatalog(catalogPool, logger, catalogGate);
  const semanticSearch = config.semanticSearch;
  const embedQuery = semanticSearch
    ? createGeminiQueryEmbedder({
        model: semanticSearch.embeddingModel,
        apiKey: semanticSearch.embeddingApiKey,
        baseUrl: semanticSearch.embeddingBaseUrl,
        dimensions: semanticSearch.dimensions,
        timeoutMs: semanticSearch.timeoutMs,
      })
    : undefined;
  const hybridSearch = config.reranker
    ? createHybridSearch({
        catalog,
        logger,
        chainCap: config.chainShortlistCap,
        rerankCap: config.rerankLenCap,
        resultLimit: config.rerankResultLimit,
        rerank: createCohereReranker(config.reranker),
        onTiming: (event) => {
          logger.debug('search timing', { ...event });
        },
        searchVectors:
          semanticSearch && embedQuery
            ? createSemanticSearch(
                semanticSearch,
                embedQuery,
                fetch,
                (event) => {
                  logger.debug('search timing', { ...event });
                },
              )
            : undefined,
      })
    : undefined;

  const app = buildApp({
    config,
    logger,
    readyCheck: async () => {
      const catalogOk = await checkDatabase(logger, catalogPool, 'catalog');
      if (!catalogOk) return false;

      const serviceOk = await checkDatabase(
        logger,
        activeServicePool,
        sandboxPool ? 'sandbox-service' : 'service',
      );
      if (!serviceOk) return false;

      const redisOk = await validateRedisConnection(redisClient);
      if (!redisOk) return false;

      return true;
    },
    catalog,
    searchConfig: {
      markets: config.searchMarkets,
      chainShortlistCap: config.chainShortlistCap,
      hybridSearch,
      ...(traceSink
        ? {
            traceSink,
            traceConfigSnapshot: buildSearchTraceConfigSnapshot(config),
          }
        : {}),
    },
    serviceStore: new PgServiceStore(activeServicePool, logger),
    servicePool: activeServicePool,
    ...(sandboxPool ? { sandboxServicePool: sandboxPool } : {}),
    redis: redisClient,
    ...(cacheRedisClient ? { cacheRedis: cacheRedisClient } : {}),
    refresh: { store: new PgRefreshStore(catalogPool) },
    metering: meteringDeps,
  });

  const stopCleanup = startSessionCleanup(activeServicePool, logger);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    stopCleanup();
    await app.close();
    if (traceSink) {
      await traceSink.drain(2_000);
    }
    await catalogPool.end();
    await servicePool.end();
    if (sandboxPool) await sandboxPool.end();
    if (evalsPool) await evalsPool.end();
    cacheRedisClient?.disconnect();
    await redisClient.quit();
    await factory.shutdown();
  };
  const handleSignal = (): void => {
    shutdown().catch((error: unknown) => {
      const message =
        error instanceof Error ? error.message : 'Shutdown failed';
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    });
  };
  process.once('SIGTERM', handleSignal);
  process.once('SIGINT', handleSignal);
  await app.listen({ port: config.port, host: config.host });
  logger.info('listening', { port: config.port });
}

async function logEvalsStartup(
  logger: Logger,
  evalsPool: Pool | undefined,
): Promise<void> {
  if (!evalsPool) return;
  const evalsOk = await checkDatabase(logger, evalsPool, 'evals');
  if (evalsOk) {
    logger.info('Evals database connection verified');
    return;
  }
  logger.warn(
    'Evals database unavailable at startup; search tracing will continue asynchronously',
  );
}

function createOptionalCacheRedisClient(
  cacheSearch: boolean,
  redisUrl: string,
): RedisInstance | undefined {
  if (!cacheSearch) return undefined;
  return createSearchCacheRedisClient(redisUrl);
}

async function validateStartupDependencies(
  logger: Logger,
  catalogPool: Pool,
  servicePool: Pool,
  redisClient: RedisInstance,
  sandboxPool?: Pool,
): Promise<void> {
  logIdleDatabaseErrors(catalogPool, logger, 'catalog');
  logIdleDatabaseErrors(servicePool, logger, 'service');
  const catalogOk = await checkDatabase(logger, catalogPool, 'catalog', {
    retryConnectTimeout: true,
  });
  if (!catalogOk) {
    throw new Error('Catalog database unavailable at startup');
  }
  logger.info('Catalog database connection verified');

  const serviceOk = await checkDatabase(logger, servicePool, 'service', {
    retryConnectTimeout: true,
  });
  if (!serviceOk) {
    throw new Error('Service database unavailable at startup');
  }
  logger.info('Service database connection verified');

  const redisOk = await validateRedisConnection(redisClient);
  if (!redisOk) {
    throw new Error('Redis unavailable at startup');
  }
  logger.info('Redis connection verified');

  if (sandboxPool) {
    logIdleDatabaseErrors(sandboxPool, logger, 'sandbox-service');
    const sandboxOk = await checkDatabase(
      logger,
      sandboxPool,
      'sandbox-service',
      {
        retryConnectTimeout: true,
      },
    );
    if (!sandboxOk) {
      throw new Error('Sandbox service database unavailable at startup');
    }
    logger.info('Sandbox service database connection verified');
  }
}

export async function checkDatabase(
  logger: Logger,
  pool: Pick<SqlPool, 'connect'>,
  database: 'catalog' | 'service' | 'sandbox-service' | 'evals',
  { retryConnectTimeout = false } = {},
): Promise<boolean> {
  const maxAttempts = retryConnectTimeout ? 2 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await queryPool(pool, 'SELECT 1');
      return true;
    } catch (error) {
      const details = readDatabaseErrorMeta(error);
      const willRetry =
        attempt < maxAttempts &&
        details?.phase === 'connect' &&
        details.errorKind === 'connect_timeout';
      logger.warn('Database check failed', {
        database,
        attempt,
        willRetry,
        ...details,
      });
      if (!willRetry) return false;
    }
  }
  return false;
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (invokedDirectly()) {
  start().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Startup failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
