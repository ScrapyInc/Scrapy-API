import type { FastifyInstance } from 'fastify';

import type { RedisInstance } from '../../db/redis.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import { HttpError } from '../../http/errors.ts';
import {
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';
import {
  getCounters,
  getNextDailyReset,
  getNextMonthlyReset,
} from '../../metering/redis-counters.ts';

interface UsageRouteDeps {
  store: ServiceStore;
  guard: SessionGuard;
  redis?: RedisInstance;
  now?: () => Date;
}

export function registerUsage(
  app: FastifyInstance,
  deps: UsageRouteDeps,
): void {
  app.get(
    '/v1/usage',
    {
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [deps.guard.required],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);
      if (!deps.redis) {
        throw new HttpError(503, 'USAGE_UNAVAILABLE', 'Usage is unavailable');
      }

      const tier = await deps.store.withSnapshot((reader) =>
        reader.findTierById(user.tierId),
      );
      if (!tier) {
        throw new HttpError(500, 'INTERNAL_ERROR', 'User tier not found');
      }

      const now = deps.now ? deps.now() : new Date();
      const { dailyCount, monthlyCount } = await getCounters(
        deps.redis,
        user.id,
        tier,
        now,
      );
      const dailyResetAt =
        tier.dailySearchCap !== null
          ? getNextDailyReset(now).toISOString()
          : null;
      const monthlyResetAt =
        tier.monthlySearchCap !== null
          ? getNextMonthlyReset(now).toISOString()
          : null;

      return {
        tier: {
          id: tier.id,
          name: tier.name,
          daily_search_cap: tier.dailySearchCap,
          monthly_search_cap: tier.monthlySearchCap,
        },
        daily_count: dailyCount,
        monthly_count: monthlyCount,
        daily_reset_at: dailyResetAt,
        monthly_reset_at: monthlyResetAt,
      };
    },
  );
}
