import type { FastifyInstance } from 'fastify';

import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import {
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';

export function registerBalance(
  app: FastifyInstance,
  deps: { store: ServiceStore; guard: SessionGuard },
): void {
  app.get(
    '/v1/billing/balance',
    {
      onRequest: (_request, reply, done) => {
        setNoStore(reply);
        done();
      },
      preHandler: [deps.guard.required],
    },
    async (request) => {
      const { user } = requireRequestAuth(request);
      const balance = await deps.store.withSnapshot((reader) =>
        reader.getCreditBalance(user.id),
      );

      return {
        balance: balance?.balance ?? 0,
        updated_at: balance?.updatedAt.toISOString() ?? null,
      };
    },
  );
}
