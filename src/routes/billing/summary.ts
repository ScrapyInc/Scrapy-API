import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { parseBillingWindow } from '../../billing/period.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import {
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';

interface SummaryRouteDeps {
  store: ServiceStore;
  guard: SessionGuard;
  now?: () => Date;
}

const SummaryQuerySchema = z.looseObject({
  period: z.unknown().optional(),
});

export function registerSummary(
  app: FastifyInstance,
  deps: SummaryRouteDeps,
): void {
  app.get(
    '/v1/billing/summary',
    {
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [deps.guard.required],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);
      const parsedQuery = SummaryQuerySchema.safeParse(request.query);
      const now = deps.now ? deps.now() : new Date();
      const window = parseBillingWindow(
        { period: parsedQuery.success ? parsedQuery.data.period : undefined },
        now,
      );

      const totals = await deps.store.withSnapshot((reader) =>
        reader.summarizeBillingPeriod(user.id, window.start, window.end),
      );

      return {
        period: window.period,
        as_of: window.asOf.toISOString(),
        credits_used: totals.creditsUsed,
        money_spent_cents: totals.moneySpentCents,
        has_unpriced_purchases: totals.hasUnpricedPurchases,
      };
    },
  );
}
