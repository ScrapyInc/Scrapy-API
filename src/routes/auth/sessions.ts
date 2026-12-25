import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { SessionService } from '../../auth/session.ts';
import { clearSessionCookie } from '../../auth/session-http.ts';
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

const SessionIdParamsSchema = z.looseObject({ id: z.string().optional() });

export interface SessionsRouteDeps {
  config: AuthConfig;
  sessions: SessionService;
  guard: SessionGuard;
  csrf: CsrfGuard;
}

export function registerSessionsRoute(
  app: FastifyInstance,
  deps: SessionsRouteDeps,
): void {
  app.get(
    '/v1/auth/sessions',
    { preHandler: [deps.guard.required] },
    async (request, reply) => {
      setNoStore(reply);
      const auth = requireRequestAuth(request);
      const sessions = await deps.sessions.list(auth.user.id);

      return {
        sessions: sessions.map((session) => ({
          ...toSessionInfo(session),
          deviceLabel: session.deviceLabel,
          createdAt: session.createdAt.toISOString(),
          current: session.id === auth.session.id,
        })),
      };
    },
  );

  app.delete(
    '/v1/auth/sessions/:id',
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
      const parsedParams = SessionIdParamsSchema.safeParse(request.params);
      const id = parsedParams.success ? (parsedParams.data.id ?? '') : '';
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        )
      ) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid session id', [
          { path: 'id' },
        ]);
      }

      const result = await deps.sessions.revokeOwned(
        id.toLowerCase(),
        auth.user.id,
      );
      if (result === 'not_found') {
        throw new HttpError(404, 'NOT_FOUND', 'Session not found');
      }
      if (id.toLowerCase() === auth.session.id) {
        appendSetCookie(reply, clearSessionCookie(deps.config));
      }

      return reply.code(204).send();
    },
  );
}
