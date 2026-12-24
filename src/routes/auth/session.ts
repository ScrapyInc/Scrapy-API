import type { FastifyInstance } from 'fastify';

import type { ServiceStore } from '../../db/service/types.ts';
import { setNoStore } from '../../http/credential-request.ts';
import { HttpError } from '../../http/errors.ts';
import type { SessionGuard } from '../../http/session-middleware.ts';
import { buildSessionEnvelope } from './session-view.ts';

export function registerSessionRoute(
  app: FastifyInstance,
  deps: { store: ServiceStore; guard: SessionGuard },
): void {
  app.get(
    '/v1/session',
    { preHandler: [deps.guard.required] },
    async (request, reply) => {
      setNoStore(reply);
      const auth = request.auth;
      if (auth === null) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      return reply.send(await buildSessionEnvelope(deps.store, auth));
    },
  );
}
