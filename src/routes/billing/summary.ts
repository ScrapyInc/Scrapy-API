import type { FastifyInstance } from 'fastify';

import { parseBillingWindow } from '../../billing/period.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import { requireRequestAuth, type SessionGuard } from '../../http/session-middleware.ts';

interface SummaryRouteDeps {
  store: ServiceStore;
  guard: SessionGuard;
  now?: () => Date;
}

export function registerSummary(app: FastifyInstance, deps: SummaryRouteDeps): void {
  app.get(
    '/v1/billing/summary',
    {
      onRequest: async (_request, reply) => setNoStore(reply),
      preHandler: [deps.guard.required],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);
      const query = request.query as { period?: unknown };
      const now = deps.now ? deps.now() : new Date();
      // Only `period` is accepted here: the summary always establishes a fresh window.
      const window = parseBillingWindow({ period: query.period }, now);

      const totals = await deps.store.withSnapshot((reader) =>
        reader.summarizeBillingPeriod(user.id, window.start, window.end)
      );

      return {
        period: window.period,
        as_of: window.asOf.toISOString(),
        credits_used: totals.creditsUsed,
        money_spent_cents: totals.moneySpentCents,
        has_unpriced_purchases: totals.hasUnpricedPurchases,
      };
    }
  );
}
