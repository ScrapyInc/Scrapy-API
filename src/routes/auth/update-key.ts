import type { FastifyInstance } from 'fastify';

import { parseUpdateKeyMetadataBody } from '../../auth/validation.ts';
import {
  CREDENTIAL_BODY_LIMIT_BYTES,
  setNoStore,
} from '../../http/credential-request.ts';
import { requireRequestAuth } from '../../http/session-middleware.ts';
import {
  type KeyRouteDeps,
  keyNotFound,
  readKeyRecordId,
  toPublicKey,
} from './key-view.ts';

export function registerUpdateKey(
  app: FastifyInstance,
  deps: KeyRouteDeps,
): void {
  app.patch(
    '/v1/auth/keys/:id',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT_BYTES,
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
      const patch = parseUpdateKeyMetadataBody(request.body);
      const result = await deps.store.updateOwnedApiKeyMetadata(
        auth.user.id,
        readKeyRecordId(request.params),
        patch,
      );
      if (result.outcome === 'not_found') {
        throw keyNotFound();
      }
      return reply.code(200).send(toPublicKey(result.key));
    },
  );
}
