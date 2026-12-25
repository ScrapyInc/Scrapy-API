import type { FastifyInstance } from 'fastify';

import type { SessionService } from '../../auth/session.ts';
import { clearSessionCookie } from '../../auth/session-http.ts';
import type { AuthConfig } from '../../config.ts';
import { setNoStore } from '../../http/credential-request.ts';
import type { CsrfGuard } from '../../http/csrf-middleware.ts';
import {
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';
import { appendSetCookie } from '../../http/set-cookie.ts';

export interface LogoutRouteDeps {
  config: AuthConfig;
  sessions: SessionService;
  guard: SessionGuard;
  csrf: CsrfGuard;
}

export function registerLogoutRoute(
  app: FastifyInstance,
  deps: LogoutRouteDeps,
): void {
  app.post(
    '/v1/auth/logout',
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
      await deps.sessions.revokeCurrent(auth.session);
      appendSetCookie(reply, clearSessionCookie(deps.config));
      return reply.code(204).send();
    },
  );

  app.post(
    '/v1/auth/logout-all',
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
      await deps.sessions.revokeAll(auth.user.id);
      appendSetCookie(reply, clearSessionCookie(deps.config));
      return reply.code(204).send();
    },
  );
}
