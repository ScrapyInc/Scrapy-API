import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { generateApiKey } from '../../auth/api-keys.ts';
import {
  parseKeyDescription,
  parseKeyExpiresAt,
  parseKeyLabel,
} from '../../auth/validation.ts';
import {
  CREDENTIAL_BODY_LIMIT_BYTES,
  setNoStore,
} from '../../http/credential-request.ts';
import { HttpError } from '../../http/errors.ts';
import { requireRequestAuth } from '../../http/session-middleware.ts';
import { type KeyRouteDeps, toPublicKey } from './key-view.ts';

export function registerCreateKey(
  app: FastifyInstance,
  deps: KeyRouteDeps,
): void {
  app.post(
    '/v1/auth/keys',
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
      const input = parseCreateKeyBody(request.body, deps.now());
      const generated = generateApiKey(input.keyType);
      const apiKey = await deps.store.createApiKey(
        auth.user.id,
        generated.keyId,
        generated.keyType,
        generated.keyLast4,
        generated.keyHash,
        input.expiresAt,
        { label: input.label, description: input.description },
      );

      return reply.code(201).send({
        ...toPublicKey(apiKey),
        plaintext: generated.plaintext,
      });
    },
  );
}

const CreateKeyBodySchema = z.looseObject({});

function parseCreateKeyBody(
  body: unknown,
  now: Date,
): {
  keyType: 'live' | 'test';
  expiresAt: Date | null;
  label: string | null;
  description: string | null;
} {
  const parsed = CreateKeyBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new HttpError(
      400,
      'INVALID_KEY_TYPE',
      'key_type must be "live" or "test"',
    );
  }
  const record = parsed.data;
  if (record.key_type !== 'live' && record.key_type !== 'test') {
    throw new HttpError(
      400,
      'INVALID_KEY_TYPE',
      'key_type must be "live" or "test"',
    );
  }

  const expiresAt = parseKeyExpiresAt(record.expires_at, now);
  const label = parseKeyLabel(record.label);
  const description = parseKeyDescription(record.description);
  return { keyType: record.key_type, expiresAt, label, description };
}
