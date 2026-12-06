import type { FastifyRequest, FastifyReply } from 'fastify';
import type pg from 'pg';

import { createServiceStore } from '../db/service/index.ts';
import type { RedisInstance } from '../db/redis.ts';
import type { Tier } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import { parseBatch } from '../http/search-input.ts';
import type { Logger } from '../logger/types.ts';
import { calculateCost, checkAndIncrementCounters, checkCredits } from '../metering/index.ts';

export interface MeteringDeps {
  servicePool: pg.Pool;
  redis: RedisInstance;
  logger: Logger;
  now?: () => Date;
  /** Set only when sandbox payments are enabled outside production. */
  sandboxPaymentsEnabled?: boolean;
}

export interface MeteringRequestContext {
  cost: number;
  queryCount: number;
  tier: Tier;
  userId: string;
  apiKeyId: string;
  referenceId: string;
  creditsRemaining: number;
  tierCapRemaining: number;
  tierResetAt: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    metering?: MeteringRequestContext;
  }
}

/**
 * Per-route preHandler for authenticated, metered endpoints. Counts the
 * attempt atomically, enforces tier caps and credits, and records what the
 * post-handler must settle when the request succeeds.
 */
export function createMeteringMiddleware(deps: MeteringDeps) {
  return async function requireMetering(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    // Billing routes move credits directly and must never be blocked by the
    // search/refresh caps or deduct credits for the top-up request itself.
    const routeUrl = request.routeOptions?.url ?? request.url;
    if (routeUrl.startsWith('/v1/billing/')) {
      return;
    }

    const apiKeyUser = request.apiKeyUser;
    if (!apiKeyUser) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Missing or invalid authorization header');
    }

    const store = createServiceStore(deps.servicePool, deps.logger);
    const tier = await store.withSnapshot((reader) => reader.findTierById(apiKeyUser.tier));
    if (!tier) {
      throw new HttpError(500, 'INTERNAL_ERROR', 'Tier not found');
    }

    const balance = await store.withSnapshot((reader) => reader.getCreditBalance(apiKeyUser.id));
    const currentBalance = balance?.balance ?? 0;
    const endpoint = request.routeOptions?.url ?? request.url;
    const queryCount = endpoint === '/v1/search/batch'
      ? parseBatch(request.body).length
      : 1;
    const cost = calculateCost(endpoint, queryCount, tier);

    let counters;
    try {
      counters = await checkAndIncrementCounters({
        redis: deps.redis,
        apiKeyId: apiKeyUser.apiKeyId,
        tier,
        ...(deps.now ? { now: deps.now } : {}),
      });
    } catch (error) {
      deps.logger.error('Metering counter check failed', {
        requestId: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new HttpError(503, 'UNAVAILABLE', 'Metering unavailable', undefined, 5);
    }

    reply.header('x-tier-cap-remaining', String(counters.tierCapRemaining));
    reply.header('x-tier-reset-at', counters.tierResetAt);

    if (!counters.allowed) {
      reply.header('x-credits-remaining', String(currentBalance));
      reply.header('retry-after', String(counters.retryAfterSeconds ?? 60));
      throw new HttpError(
        429,
        'TIER_CAP_EXCEEDED',
        'Tier cap exceeded',
        undefined,
        counters.retryAfterSeconds ?? 60,
      );
    }

    const credits = checkCredits(currentBalance, cost);
    if (!credits.allowed) {
      reply.header('x-credits-remaining', '0');
      // Insufficient credits are retryable immediately after a top-up.
      reply.header('retry-after', '0');
      if (deps.sandboxPaymentsEnabled) {
        reply.header('x-payment-mode', 'mock');
      }
      throw new HttpError(429, 'INSUFFICIENT_CREDITS', 'Insufficient credits to complete this request');
    }

    reply.header('x-credits-remaining', String(credits.creditsRemaining));
    request.metering = {
      cost,
      queryCount,
      tier,
      userId: apiKeyUser.id,
      apiKeyId: apiKeyUser.apiKeyId,
      referenceId: request.id,
      creditsRemaining: credits.creditsRemaining,
      tierCapRemaining: counters.tierCapRemaining,
      tierResetAt: counters.tierResetAt,
    };
  };
}
