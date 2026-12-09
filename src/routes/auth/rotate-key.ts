import type { FastifyInstance } from 'fastify';

import { generateApiKey } from '../../auth/api-keys.ts';
import { setNoStore } from '../../http/credential-request.ts';
import { requireRequestAuth } from '../../http/session-middleware.ts';
import { keyNotFound, readKeyRecordId, toPublicKey, type KeyRouteDeps } from './key-view.ts';

export function registerRotateKey(app: FastifyInstance, deps: KeyRouteDeps): void {
  app.post(
    '/v1/auth/keys/:id/rotate',
    {
      preHandler: [
        deps.guard.required,
        async (request) => deps.csrf.sessionMutation(request),
      ],
    },
    async (request, reply) => {
      setNoStore(reply);
      const auth = requireRequestAuth(request);
      let plaintext: string | null = null;
      const result = await deps.store.rotateOwnedApiKey(
        auth.user.id,
        readKeyRecordId(request.params),
        (keyType) => {
          const generated = generateApiKey(keyType);
          plaintext = generated.plaintext;
          return {
            keyId: generated.keyId,
            keyLast4: generated.keyLast4,
            keyHash: generated.keyHash,
          };
        }
      );
      if (result.outcome === 'not_found' || plaintext === null) throw keyNotFound();

      return reply.code(201).send({
        ...toPublicKey(result.key),
        plaintext,
      });
    }
  );
}
