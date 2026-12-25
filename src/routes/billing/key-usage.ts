import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { parseBillingWindow } from '../../billing/period.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import {
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';

interface KeyUsageRouteDeps {
  store: ServiceStore;
  guard: SessionGuard;
  now?: () => Date;
}

const BillingWindowQuerySchema = z.looseObject({
  period: z.unknown().optional(),
  as_of: z.unknown().optional(),
});

export function registerKeyUsage(
  app: FastifyInstance,
  deps: KeyUsageRouteDeps,
): void {
  app.get(
    '/v1/billing/key-usage',
    {
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [deps.guard.required],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);
      const now = deps.now?.() ?? new Date();
      const parsedQuery = BillingWindowQuerySchema.safeParse(request.query);
      const window = parseBillingWindow(
        parsedQuery.success ? parsedQuery.data : {},
        now,
      );
      const keys = await deps.store.withSnapshot((reader) =>
        reader.readBillingKeyUsage(user.id, window.start, window.end),
      );

      return {
        period: window.period,
        as_of: window.asOf.toISOString(),
        keys: keys.map((key) => ({
          id: key.id,
          key_id: key.keyId,
          label: key.label,
          key_type: key.keyType,
          is_active: key.isActive,
          revoked_at: key.revokedAt?.toISOString() ?? null,
          created_at: key.createdAt.toISOString(),
          last_used_at: key.lastUsedAt?.toISOString() ?? null,
          calls_count: key.callsCount,
          credits_used: key.creditsUsed,
        })),
      };
    },
  );
}
