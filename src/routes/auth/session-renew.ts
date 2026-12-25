import type { FastifyInstance } from 'fastify';

import type { SessionService } from '../../auth/session.ts';
import { readSessionSecret, sessionCookie } from '../../auth/session-http.ts';
import type { AuthConfig } from '../../config.ts';
import { setNoStore } from '../../http/credential-request.ts';
import type { CsrfGuard } from '../../http/csrf-middleware.ts';
import { HttpError } from '../../http/errors.ts';
import {
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';
import { appendSetCookie } from '../../http/set-cookie.ts';
import { toSessionInfo } from './session-view.ts';

export interface SessionRenewDeps {
  config: AuthConfig;
  sessions: SessionService;
  guard: SessionGuard;
  csrf: CsrfGuard;
}

export function registerSessionRenewRoute(
  app: FastifyInstance,
  deps: SessionRenewDeps,
): void {
  app.post(
    '/v1/auth/session/renew',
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
      const renewed = await deps.sessions.renew(auth.session);
      if (renewed === null) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      if (renewed.extended) {
        const secret = readSessionSecret(request, deps.config);
        if (secret === null) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }
        appendSetCookie(
          reply,
          sessionCookie(deps.config, secret, renewed.session),
        );
      }

      return { ...toSessionInfo(renewed.session), extended: renewed.extended };
    },
  );
}
