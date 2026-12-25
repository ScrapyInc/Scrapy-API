import type { FastifyInstance } from 'fastify';

import { generateApiKey } from '../../auth/api-keys.ts';
import { parseRotateKeyBody } from '../../auth/validation.ts';
import {
  CREDENTIAL_BODY_LIMIT_BYTES,
  setNoStore,
} from '../../http/credential-request.ts';
import { HttpError } from '../../http/errors.ts';
import { requireRequestAuth } from '../../http/session-middleware.ts';
import {
  type KeyRouteDeps,
  keyNotFound,
  readKeyRecordId,
  toPublicKey,
} from './key-view.ts';

export function registerRotateKey(
  app: FastifyInstance,
  deps: KeyRouteDeps,
): void {
  app.post(
    '/v1/auth/keys/:id/rotate',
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
      const now = deps.now();
      const expiresAt = parseRotateKeyBody(request.body, now);
      const issued: { plaintext: string | null } = { plaintext: null };
      const result = await deps.store.rotateOwnedApiKey(
        auth.user.id,
        readKeyRecordId(request.params),
        { now, expiresAt },
        (keyType) => {
          const generated = generateApiKey(keyType);
          issued.plaintext = generated.plaintext;
          return {
            keyId: generated.keyId,
            keyLast4: generated.keyLast4,
            keyHash: generated.keyHash,
          };
        },
      );
      if (result.outcome === 'expiry_required') {
        throw new HttpError(
          400,
          'INVALID_EXPIRES_AT',
          'For an expired key, expires_at must be a future timestamp or null',
          [{ path: 'expires_at' }],
        );
      }
      if (result.outcome === 'not_found' || issued.plaintext === null) {
        throw keyNotFound();
      }

      return reply.code(201).send({
        ...toPublicKey(result.key),
        plaintext: issued.plaintext,
      });
    },
  );
}
