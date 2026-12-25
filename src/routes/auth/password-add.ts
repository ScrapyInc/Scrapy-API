import type { FastifyInstance } from 'fastify';

import { hashPassword } from '../../auth/password.ts';
import { clearSessionCookie } from '../../auth/session-http.ts';
import { parsePasswordAddBody } from '../../auth/validation.ts';
import type { AuthConfig } from '../../config.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import {
  CREDENTIAL_BODY_LIMIT_BYTES,
  setNoStore,
} from '../../http/credential-request.ts';
import type { CsrfGuard } from '../../http/csrf-middleware.ts';
import { HttpError } from '../../http/errors.ts';
import {
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';
import { appendSetCookie } from '../../http/set-cookie.ts';
import type { WriteLimiter } from './signup.ts';

export interface PasswordAddRouteDeps {
  config: AuthConfig;
  store: ServiceStore;
  now: () => Date;
  guard: SessionGuard;
  csrf: CsrfGuard;
  writeLimiter: WriteLimiter;
}

export function registerPasswordAddRoute(
  app: FastifyInstance,
  deps: PasswordAddRouteDeps,
): void {
  app.post(
    '/v1/auth/password/add',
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
      const input = parsePasswordAddBody(request.body);
      await deps.writeLimiter.take(request.ip);

      if (auth.user.passwordHash !== null) {
        throw new HttpError(
          409,
          'PASSWORD_ALREADY_SET',
          'Password is already set',
        );
      }

      const passwordHash = await hashPassword(input.newPassword);
      const result = await deps.store.addPassword({
        userId: auth.user.id,
        sessionId: auth.session.id,
        securityVersion: auth.user.securityVersion,
        passwordHash,
        now: deps.now(),
      });

      if (result.outcome === 'password_already_set') {
        throw new HttpError(
          409,
          'PASSWORD_ALREADY_SET',
          'Password is already set',
        );
      }
      if (result.outcome === 'session_changed') {
        appendSetCookie(reply, clearSessionCookie(deps.config));
        throw new HttpError(401, 'UNAUTHORIZED', 'Session changed');
      }

      return reply.code(204).send();
    },
  );
}
