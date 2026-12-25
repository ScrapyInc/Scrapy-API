import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { buildApp } from './app.ts';
import { startSessionCleanup } from './auth/cleanup.ts';
import { buildSearchTraceConfigSnapshot, loadConfig } from './config.ts';
import { PgCatalog } from './db/catalog.ts';
import { createConcurrencyGate } from './db/limiter.ts';
import { createEvalsPool, createPool, createServicePool } from './db/pool.ts';
import { createRedisClient, validateRedisConnection } from './db/redis.ts';
import { PgServiceStore } from './db/service/store.ts';
import type { MeteringDeps } from './http/metering-middleware.ts';
import { createLoggerFactory } from './logger/factory.ts';
import { createConsoleTransport } from './logger/transports/console.ts';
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

  const catalogPool = createPool(
    config.databaseUrl,
    config.dbQueryTimeoutMs,
    config.databaseSslRootCert,
    {
      max: config.dbPoolMax,
      connectionTimeoutMillis: config.dbConnectionTimeoutMs,
    },
  );
  const servicePoolOptions = {
    max: config.serviceDbPoolMax,
    connectionTimeoutMillis: config.dbConnectionTimeoutMs,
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

  if (evalsPool) {
    const evalsOk = await checkDatabase(logger, evalsPool);
    if (evalsOk) {
      logger.info('Evals database connection verified');
    } else {
      logger.warn(
        'Evals database unavailable at startup; search tracing will continue asynchronously',
      );
    }
  }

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
      const catalogOk = await checkDatabase(logger, catalogPool);
      if (!catalogOk) return false;

      const serviceOk = await checkDatabase(logger, activeServicePool);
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

import type { Pool, PoolClient } from 'pg';
import type { RedisInstance } from './db/redis.ts';
import type { Logger } from './logger/types.ts';

async function validateStartupDependencies(
  logger: Logger,
  catalogPool: Pool,
  servicePool: Pool,
  redisClient: RedisInstance,
  sandboxPool?: Pool,
): Promise<void> {
  const catalogOk = await checkDatabase(logger, catalogPool);
  if (!catalogOk) {
    throw new Error('Catalog database unavailable at startup');
  }
  logger.info('Catalog database connection verified');

  const serviceOk = await checkDatabase(logger, servicePool);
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
    const sandboxOk = await checkDatabase(logger, sandboxPool);
    if (!sandboxOk) {
      throw new Error('Sandbox service database unavailable at startup');
    }
    logger.info('Sandbox service database connection verified');
  }
}

const DbErrorSchema = z.looseObject({
  code: z.string().optional(),
  name: z.string().optional(),
  message: z.string().optional(),
});

async function checkDatabase(logger: Logger, pool: Pool): Promise<boolean> {
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('SELECT 1');
    return true;
  } catch (error) {
    const parsed = DbErrorSchema.safeParse(error);
    const details = parsed.success ? parsed.data : {};
    logger.warn('Database check failed', {
      code: details.code,
      name: details.name,
      message: details.message ?? String(error),
    });
    return false;
  } finally {
    client?.release();
  }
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
