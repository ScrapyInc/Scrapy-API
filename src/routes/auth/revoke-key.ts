import type { FastifyInstance } from 'fastify';

import { setNoStore } from '../../http/credential-request.ts';
import { requireRequestAuth } from '../../http/session-middleware.ts';
import { type KeyRouteDeps, keyNotFound, readKeyRecordId } from './key-view.ts';

export function registerRevokeKey(
  app: FastifyInstance,
  deps: KeyRouteDeps,
): void {
  app.post(
    '/v1/auth/keys/:id/revoke',
    {
      preHandler: [
        deps.guard.required,
        (request) =>
          Promise.resolve().then(() => {
            deps.csrf.sessionMutation(request);
          }),
      ],
    },
    async (request, reply) => {
      setNoStore(reply);
      const auth = requireRequestAuth(request);
      const result = await deps.store.revokeOwnedApiKey(
        auth.user.id,
        readKeyRecordId(request.params),
      );
      if (result === 'not_found') throw keyNotFound();
      return reply.code(204).send();
    },
  );
}
