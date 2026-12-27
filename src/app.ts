import { randomUUID } from 'node:crypto';

import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import Fastify, { type FastifyInstance, LogController } from 'fastify';

import type { CredentialWriteRedis } from './auth/credential-write-limiter.ts';
import type { GoogleOidcClientOptions } from './auth/google-oidc.ts';
import type { SignInRedis } from './auth/signin-limiter.ts';
import { createMockPaymentService } from './billing/mock-payment.ts';
import type { PaddleHttpClient } from './billing/paddle-http.ts';
import type { PaddleReader } from './billing/paddle-reader.ts';
import type { SubscriptionPaddleProjector } from './billing/subscription-checkout.ts';
import type { AppConfig } from './config.ts';
import type { CatalogStore } from './db/catalog.ts';
import { readDatabaseErrorMeta } from './db/pool.ts';
import type { SqlPool } from './db/rows.ts';
import { createServiceStore } from './db/service/index.ts';
import { type PaddleStore, PgPaddleStore } from './db/service/paddle-store.ts';
import type { ServiceStore } from './db/service/types.ts';
import { createApiKeyMiddleware } from './http/api-key-middleware.ts';
import {
  BODY_LIMIT_BYTES,
  errorBody,
  HttpError,
  mapError,
} from './http/errors.ts';
import type { MeteringDeps } from './http/metering-middleware.ts';
import { createRateLimiter, type RateLimiter } from './http/rate-limit.ts';
import type { Logger } from './logger/types.ts';
import type { MeteringRedis } from './metering/redis-counters.ts';
import { openApiDocument } from './openapi.ts';
import { PlaygroundLimiter } from './playground/limiter.ts';
import {
  createTurnstileVerifier,
  type TurnstileVerifier,
} from './playground/turnstile.ts';
import { registerAuthRoutes } from './routes/auth/index.ts';
import { registerBillingRoutes } from './routes/billing/index.ts';
import { registerMockPayment } from './routes/billing/mock-payment.ts';
import { registerReady } from './routes/health.ts';
import { registerPlayground } from './routes/playground.ts';
import type { RefreshDeps } from './routes/refreshes.ts';
import { registerRefresh } from './routes/refreshes.ts';
import { registerSearch, type SearchConfig } from './routes/search.ts';
import type { SearchCacheRedis } from './search/result-cache.ts';
import {
  readSearchErrorTrace,
  type SearchTraceConfigSnapshot,
  type SearchTraceSink,
} from './search/trace-types.ts';

interface PaddleAppDeps {
  store?: PaddleStore;
  http?: PaddleHttpClient;
  reader?: PaddleReader;
  projector?: SubscriptionPaddleProjector;
}

type AppRedis = MeteringRedis &
  CredentialWriteRedis &
  SignInRedis &
  SearchCacheRedis;

interface CommonAppOptions {
  config: AppConfig;
  logger: Logger;
  readyCheck?: () => Promise<boolean>;
  serviceStore?: ServiceStore;
  servicePool?: SqlPool;
  sandboxServicePool?: SqlPool;
  redis?: AppRedis;
  cacheRedis?: SearchCacheRedis;
  refresh?: Omit<RefreshDeps, 'config' | 'logger' | 'rateLimit' | 'now'> & {
    rateLimit?: RateLimiter;
    now?: () => Date;
    dispatch?: RefreshDeps['dispatch'];
    metering?: MeteringDeps;
  };
  metering?: MeteringDeps;
  rateLimit?: RateLimiter;
  now?: () => Date;
  turnstileVerifier?: TurnstileVerifier;
  googleOidc?: GoogleOidcClientOptions;
  paddle?: PaddleAppDeps;
  traceSink?: SearchTraceSink;
  traceConfigSnapshot?: SearchTraceConfigSnapshot;
}

export type BuildAppOptions = CommonAppOptions &
  (
    | { catalog: CatalogStore; searchConfig: SearchConfig }
    | { catalog?: undefined; searchConfig?: undefined }
  );

declare module 'fastify' {
  interface FastifyRequest {
    observation: {
      queryType: string | null;
      resultCount: number | null;
      cacheOutcome: 'hit' | 'miss' | 'bypass' | null;
    };
  }
}

function configureAppPlugins(
  app: FastifyInstance,
  logger: Logger,
  observations: WeakMap<
    object,
    {
      queryType: string | null;
      resultCount: number | null;
      cacheOutcome: 'hit' | 'miss' | 'bypass' | null;
    }
  >,
): void {
  app.register(cookie);
  app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false,
    referrerPolicy: { policy: 'no-referrer' },
  });

  app.decorateRequest('auth', null);

  app.decorateRequest('observation', {
    getter(this: object) {
      const current = observations.get(this);
      if (current) return current;
      const created = {
        queryType: null,
        resultCount: null,
        cacheOutcome: null,
      };
      observations.set(this, created);
      return created;
    },
    setter(
      this: object,
      value: {
        queryType: string | null;
        resultCount: number | null;
        cacheOutcome: 'hit' | 'miss' | 'bypass' | null;
      },
    ) {
      observations.set(this, value);
    },
  });

  app.addHook('onRequest', (request, reply, done) => {
    reply.header('x-request-id', request.id);
    const path = request.url.split('?')[0] ?? request.url;
    if (path === '/v1/session' || path.startsWith('/v1/auth/')) {
      reply.header('cache-control', 'no-store');
    }
    done();
  });

  app.addHook('onResponse', (request, reply, done) => {
    logger.info('request', {
      requestId: request.id,
      endpoint: `${request.method} ${request.routeOptions.url ?? request.url}`,
      durationMs: reply.elapsedTime,
      status: reply.statusCode,
      queryType: request.observation.queryType,
      resultCount: request.observation.resultCount,
      ...(request.observation.cacheOutcome
        ? { cacheOutcome: request.observation.cacheOutcome }
        : {}),
    });
    done();
  });

  app.setNotFoundHandler((request, reply) => {
    const mapped = mapError(new HttpError(404, 'NOT_FOUND', 'Not found'));
    return reply.code(mapped.statusCode).send(errorBody(mapped, request.id));
  });

  app.setErrorHandler((error, request, reply) => {
    const mapped = mapError(error);
    const logged =
      error instanceof Error ? error : new Error('Unexpected failure');
    const searchError = readSearchErrorTrace(error);
    const databaseError = readDatabaseErrorMeta(error);
    logger.error(logged, {
      requestId: request.id,
      status: mapped.statusCode,
      code: mapped.code,
      ...(searchError ? { stage: searchError.errorStage } : {}),
      ...databaseError,
    });
    if (mapped.retryAfterSeconds !== undefined) {
      reply.header('retry-after', String(mapped.retryAfterSeconds));
    }
    return reply.code(mapped.statusCode).send(errorBody(mapped, request.id));
  });
}

function resolveSearchConfig(
  options: BuildAppOptions,
): SearchConfig | undefined {
  if (!options.searchConfig) {
    return undefined;
  }
  const resolved: SearchConfig = { ...options.searchConfig };
  if (options.traceSink && !resolved.traceSink) {
    resolved.traceSink = options.traceSink;
  }
  if (options.traceConfigSnapshot && !resolved.traceConfigSnapshot) {
    resolved.traceConfigSnapshot = options.traceConfigSnapshot;
  }
  return resolved;
}

function buildPlaygroundDeps(
  options: BuildAppOptions,
  resolvedSearchConfig: SearchConfig | undefined,
  now: () => Date,
) {
  const { config, catalog, redis } = options;
  if (
    !config.playground.enabled ||
    !catalog ||
    !resolvedSearchConfig ||
    !redis
  ) {
    return undefined;
  }
  return {
    catalog,
    searchConfig: resolvedSearchConfig,
    limiter: new PlaygroundLimiter(redis, config.auth.authRateLimitKeySecret, {
      ...config.playground,
      useTurnstileTestKey:
        config.logEnv === 'development' &&
        config.playground.turnstileSecretKey ===
          '1x0000000000000000000000000000000AA',
      now: () => now().getTime(),
    }),
    turnstile: options.turnstileVerifier ?? createTurnstileVerifier(config),
  };
}

function registerOptionalDomainRoutes(
  app: FastifyInstance,
  options: BuildAppOptions,
  logger: Logger,
  rateLimit: RateLimiter,
  now: () => Date,
  requireApiKey: ReturnType<typeof createApiKeyMiddleware> | undefined,
  meteringDeps: MeteringDeps | undefined,
): void {
  if (options.refresh) {
    registerRefresh(app, {
      config: options.config,
      store: options.refresh.store,
      logger,
      rateLimit: options.refresh.rateLimit ?? rateLimit,
      now,
      ...(options.refresh.dispatch
        ? { dispatch: options.refresh.dispatch }
        : {}),
      ...(requireApiKey ? { auth: requireApiKey } : {}),
      metering: options.refresh.metering
        ? {
            ...options.refresh.metering,
            sandboxPaymentsEnabled: Boolean(options.config.sandboxPayments),
          }
        : meteringDeps,
    });
  }

  if (options.servicePool) {
    registerBillingRoutes(app, {
      servicePool: options.servicePool,
      logger,
      config: options.config,
      serviceStore: options.serviceStore,
      paddleStore:
        options.paddle?.store ?? new PgPaddleStore(options.servicePool),
      paddleHttp: options.paddle?.http,
      paddleReader: options.paddle?.reader,
      paddleProjector: options.paddle?.projector,
      redis: options.redis,
      now,
    });
  }

  if (options.serviceStore) {
    registerAuthRoutes(app, {
      config: options.config,
      store: options.serviceStore,
      logger,
      now,
      ...(options.redis ? { redis: options.redis } : {}),
      ...(options.googleOidc ? { googleOidc: options.googleOidc } : {}),
    });
  }

  if (options.config.sandboxPayments && options.sandboxServicePool) {
    const sandboxPool = options.sandboxServicePool;
    registerMockPayment(
      app,
      createMockPaymentService(createServiceStore(sandboxPool, logger)),
      createApiKeyMiddleware(sandboxPool, logger, {
        lastUsedSpacerMs: options.config.lastUsedSpacerMs,
        now,
      }),
    );
  }
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const { logger } = options;
  const now = options.now ?? (() => new Date());
  const meteringDeps: MeteringDeps | undefined = options.metering
    ? {
        ...options.metering,
        sandboxPaymentsEnabled: Boolean(options.config.sandboxPayments),
      }
    : undefined;
  const rateLimit =
    options.rateLimit ??
    createRateLimiter({
      searchPerMinute: options.config.searchRateLimitPerMinute,
      refreshPerMinute: options.config.refreshRateLimitPerMinute,
      now: () => now().getTime(),
    });
  const observations = new WeakMap<
    object,
    {
      queryType: string | null;
      resultCount: number | null;
      cacheOutcome: 'hit' | 'miss' | 'bypass' | null;
    }
  >();
  const requireApiKey = options.servicePool
    ? createApiKeyMiddleware(options.servicePool, logger, {
        lastUsedSpacerMs: options.config.lastUsedSpacerMs,
        store: options.serviceStore,
        now,
      })
    : undefined;
  const app = Fastify({
    bodyLimit: BODY_LIMIT_BYTES,
    trustProxy: Boolean(options.config.auth.trustProxy),
    requestTimeout: options.config.requestTimeoutMs,
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => randomUUID(),
    ajv: {
      customOptions: {
        allErrors: true,
        coerceTypes: false,
        removeAdditional: false,
      },
    },
  });

  configureAppPlugins(app, logger, observations);

  app.get('/openapi.json', () => Promise.resolve(openApiDocument()));

  const resolvedSearchConfig = resolveSearchConfig(options);
  registerReady(app, options.readyCheck ?? (() => Promise.resolve(false)));
  if (options.catalog && resolvedSearchConfig) {
    const searchCacheRedis = options.cacheRedis ?? options.redis;
    registerSearch(app, options.catalog, logger, {
      rateLimit,
      ...(requireApiKey ? { auth: requireApiKey } : {}),
      metering: meteringDeps,
      searchConfig: resolvedSearchConfig,
      cacheSearch: options.config.cacheSearch,
      ...(searchCacheRedis ? { redis: searchCacheRedis } : {}),
    });
  }
  registerPlayground(
    app,
    options.config.auth,
    logger,
    buildPlaygroundDeps(options, resolvedSearchConfig, now),
  );
  registerOptionalDomainRoutes(
    app,
    options,
    logger,
    rateLimit,
    now,
    requireApiKey,
    meteringDeps,
  );

  app.get(
    '/health/live',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['status'],
            properties: { status: { const: 'ok' } },
          },
        },
      },
    },
    () => Promise.resolve({ status: 'ok' as const }),
  );

  return app;
}
