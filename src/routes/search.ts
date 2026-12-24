import type { FastifyInstance } from 'fastify';

import type { CatalogStore } from '../db/catalog.ts';
import type { ApiKeyMiddleware } from '../http/api-key-middleware.ts';
import { HttpError } from '../http/errors.ts';
import {
  createMeteringMiddleware,
  type MeteringDeps,
} from '../http/metering-middleware.ts';
import { createMeteringPostHandler } from '../http/metering-post-handler.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import type { Logger } from '../logger/types.ts';
import {
  createSearchRunner,
  parseSearchRequest,
  type SearchConfig,
} from '../search/execute.ts';

export type { SearchConfig } from '../search/execute.ts';

export function registerSearch(
  app: FastifyInstance,
  store: CatalogStore,
  logger: Logger,
  options: {
    rateLimit: RateLimiter;
    auth?: ApiKeyMiddleware;
    metering?: MeteringDeps;
    searchConfig: SearchConfig;
  },
): void {
  const meteringMiddleware = options.metering
    ? createMeteringMiddleware(options.metering)
    : undefined;
  const meteringPostHandler = options.metering
    ? createMeteringPostHandler(options.metering)
    : undefined;
  const preHandler = [
    ...(options.auth ? [options.auth] : []),
    ...(meteringMiddleware ? [meteringMiddleware] : []),
  ];
  const gatedHooks = {
    ...(preHandler.length > 0 ? { preHandler } : {}),
    ...(meteringPostHandler ? { onSend: meteringPostHandler } : {}),
  };
  const search = createSearchRunner(
    store,
    options.searchConfig,
    logger,
    'search',
  );

  app.get('/v1/search', gatedHooks, async (request) => {
    take(options.rateLimit, 'search');
    return search(
      request,
      parseSearchRequest(request.query, options.searchConfig.markets),
    );
  });
}

function take(rateLimit: RateLimiter, bucket: 'search'): void {
  const decision = rateLimit.take(bucket);
  if (!decision.allowed) {
    throw new HttpError(
      429,
      'RATE_LIMITED',
      'Rate limit exceeded',
      undefined,
      decision.retryAfterSeconds,
    );
  }
}
