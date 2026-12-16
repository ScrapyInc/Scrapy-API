import type { FastifyRequest, FastifyReply } from 'fastify';
import type pg from 'pg';

import { createServiceStore } from '../db/service/index.ts';
import type { RedisInstance } from '../db/redis.ts';
import type { Tier } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import {
  calculateCost,
  checkAndIncrementCounters,
  checkCredits,
  decrementCounters,
} from '../metering/index.ts';

export interface MeteringDeps {
  servicePool: pg.Pool;
  redis: RedisInstance;
  logger: Logger;
  now?: () => Date;
  /** Set only when sandbox payments are enabled outside production. */
  sandboxPaymentsEnabled?: boolean;
}

export interface MeteringRequestContext {
  /** Credits deducted on success; 0 when the tier quota covers the call. */
  cost: number;
  /** True when the tier quota covers the call and its counter reservation must settle. */
  quotaCovered: boolean;
  tier: Tier;
  userId: string;
  apiKeyId: string;
  referenceId: string;
  creditsRemaining: number;
  tierCapRemaining: number;
  tierResetAt: string;
  /** Date used for the counter keys, so a later failure releases the same bucket. */
  counterDate: Date;
}

declare module 'fastify' {
  interface FastifyRequest {
    metering?: MeteringRequestContext;
  }
}

/**
 * Per-route preHandler for authenticated, metered endpoints. Reserves one
 * tier-cap unit atomically (so concurrent callers cannot both pass a cap) and
 * serves calls within the tier quota for free. Over-quota calls release that
 * reservation and are admitted only when credits cover the cost; otherwise
 * they fail with INSUFFICIENT_CREDITS. Quota-covered requests that fail later
 * release their reservation in the onSend handler, so only successful calls
 * consume quota.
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
    const currentBalance = Number(balance?.balance ?? 0);
    const endpoint = request.routeOptions?.url ?? request.url;
    const cost = calculateCost(endpoint, tier);

    // One timestamp for both the reservation and any release, so a failure that
    // crosses a UTC window boundary cannot release the wrong bucket.
    const now = deps.now?.() ?? new Date();
    const release = async (): Promise<boolean> => {
      try {
        await decrementCounters(deps.redis, apiKeyUser.id, tier, now);
        return true;
      } catch (error) {
        deps.logger.error('Failed to release metering reservation', {
          requestId: request.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    };

    let counters;
    try {
      counters = await checkAndIncrementCounters({
        redis: deps.redis,
        userId: apiKeyUser.id,
        tier,
        now: () => now,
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

    if (counters.allowed) {
      // Within the tier quota: serve for free without checking credits.
      reply.header('x-credits-remaining', String(currentBalance));
      request.metering = {
        cost: 0,
        quotaCovered: true,
        tier,
        userId: apiKeyUser.id,
        apiKeyId: apiKeyUser.apiKeyId,
        referenceId: request.id,
        creditsRemaining: currentBalance,
        tierCapRemaining: counters.tierCapRemaining,
        tierResetAt: counters.tierResetAt,
        counterDate: now,
      };
      return;
    }

    // Over quota: the cap decision reserved a slot before rejecting it; give
    // it back so credit-paid calls never inflate the free quota counter.
    await release();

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
      quotaCovered: false,
      tier,
      userId: apiKeyUser.id,
      apiKeyId: apiKeyUser.apiKeyId,
      referenceId: request.id,
      creditsRemaining: credits.creditsRemaining,
      tierCapRemaining: counters.tierCapRemaining,
      tierResetAt: counters.tierResetAt,
      counterDate: now,
    };
  };
}
