import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { decodeWithSchema } from '../contracts/decode.ts';
import type { SqlPool } from '../db/rows.ts';
import { createServiceStore } from '../db/service/index.ts';
import type { Tier } from '../db/service/types.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import {
  type CounterCheckResult,
  calculateCost,
  checkAndIncrementCounters,
  checkCredits,
  decrementCounters,
  type MeteringRedis,
} from '../metering/index.ts';

const BalanceValueSchema = z.union([
  z.number(),
  z
    .string()
    .regex(/^-?\d+$/)
    .transform(Number)
    .pipe(z.number()),
]);

export interface MeteringDeps {
  servicePool: SqlPool;
  redis: MeteringRedis;
  logger: Logger;
  now?: () => Date;
  sandboxPaymentsEnabled?: boolean;
}

export interface MeteringRequestContext {
  cost: number;
  quotaCovered: boolean;
  tier: Tier;
  userId: string;
  apiKeyId: string;
  referenceId: string;
  creditsRemaining: number;
  tierCapRemaining: number;
  tierResetAt: string;
  counterDate: Date;
}

declare module 'fastify' {
  interface FastifyRequest {
    metering?: MeteringRequestContext;
  }
}

export function createMeteringMiddleware(deps: MeteringDeps) {
  return async function requireMetering(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const routeUrl = request.routeOptions.url ?? request.url;
    if (routeUrl.startsWith('/v1/billing/')) {
      return;
    }

    const apiKeyUser = request.apiKeyUser;
    if (!apiKeyUser) {
      throw new HttpError(
        401,
        'UNAUTHORIZED',
        'Missing or invalid authorization header',
      );
    }

    let tier: Tier | null;
    let currentBalance: number;
    if (apiKeyUser.meteringData !== undefined) {
      tier = apiKeyUser.meteringData.tier;
      currentBalance = apiKeyUser.meteringData.creditBalance;
    } else {
      const store = createServiceStore(deps.servicePool, deps.logger);
      tier = await store.withSnapshot((reader) =>
        reader.findTierById(apiKeyUser.tier),
      );
      if (!tier) {
        throw new HttpError(500, 'INTERNAL_ERROR', 'Tier not found');
      }

      const balance = await store.withSnapshot((reader) =>
        reader.getCreditBalance(apiKeyUser.id),
      );
      const rawBalance: unknown = balance?.balance;
      currentBalance = decodeWithSchema(BalanceValueSchema, rawBalance) ?? 0;
    }

    if (!tier) {
      throw new HttpError(500, 'INTERNAL_ERROR', 'Tier not found');
    }
    const cost = calculateCost(routeUrl, tier);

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

    let counters: CounterCheckResult;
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
      throw new HttpError(
        503,
        'UNAVAILABLE',
        'Metering unavailable',
        undefined,
        5,
      );
    }

    reply.header('x-tier-cap-remaining', String(counters.tierCapRemaining));
    reply.header('x-tier-reset-at', counters.tierResetAt);

    if (counters.allowed) {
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

    await release();

    const credits = checkCredits(currentBalance, cost);
    if (!credits.allowed) {
      reply.header('x-credits-remaining', '0');
      reply.header('retry-after', '0');
      if (deps.sandboxPaymentsEnabled) {
        reply.header('x-payment-mode', 'mock');
      }
      throw new HttpError(
        429,
        'INSUFFICIENT_CREDITS',
        'Insufficient credits to complete this request',
      );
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
