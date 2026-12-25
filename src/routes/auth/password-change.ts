import type { FastifyInstance } from 'fastify';

import { hashPassword, verifyPassword } from '../../auth/password.ts';
import {
  deviceLabelForUserAgent,
  digestSessionSecret,
  generateSessionSecret,
  sessionTimes,
} from '../../auth/session.ts';
import { clearSessionCookie, sessionCookie } from '../../auth/session-http.ts';
import { parsePasswordChangeBody } from '../../auth/validation.ts';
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

export interface PasswordChangeRouteDeps {
  config: AuthConfig;
  store: ServiceStore;
  now: () => Date;
  guard: SessionGuard;
  csrf: CsrfGuard;
  writeLimiter: WriteLimiter;
}

export function registerPasswordChangeRoute(
  app: FastifyInstance,
  deps: PasswordChangeRouteDeps,
): void {
  app.post(
    '/v1/auth/password/change',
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
      const input = parsePasswordChangeBody(request.body);
      await deps.writeLimiter.take(request.ip);

      const observedPasswordHash = auth.user.passwordHash;
      const valid = await verifyPassword(
        input.currentPassword,
        observedPasswordHash,
      );
      if (observedPasswordHash === null || !valid) {
        throw new HttpError(
          400,
          'BAD_REQUEST',
          'Current password is incorrect',
        );
      }

      const passwordHash = await hashPassword(input.newPassword);
      const now = deps.now();
      const times = sessionTimes(now);
      const secret = generateSessionSecret();

      const result = await deps.store.changePassword({
        userId: auth.user.id,
        sessionId: auth.session.id,
        securityVersion: auth.user.securityVersion,
        observedPasswordHash,
        passwordHash,
        secretDigest: digestSessionSecret(secret),
        deviceLabel: deviceLabelForUserAgent(request.headers['user-agent']),
        now,
        idleExpiresAt: times.idleExpiresAt,
        absoluteExpiresAt: times.absoluteExpiresAt,
      });

      if (result.outcome === 'password_changed') {
        throw new HttpError(409, 'CONFLICT', 'Password changed. Try again.');
      }
      if (result.outcome === 'session_changed') {
        appendSetCookie(reply, clearSessionCookie(deps.config));
        throw new HttpError(401, 'UNAUTHORIZED', 'Session changed');
      }

      appendSetCookie(
        reply,
        sessionCookie(deps.config, secret, result.session),
      );
      return { ok: true };
    },
  );
}
