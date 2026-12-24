import type { FastifyInstance } from 'fastify';

import { csrfProof } from '../../auth/csrf.ts';
import type { PreAuthContextService } from '../../auth/pre-auth-context.ts';
import type { SessionService } from '../../auth/session.ts';
import {
  clearSessionCookie,
  contextCookie,
  readContextSecret,
  readSessionSecret,
} from '../../auth/session-http.ts';
import type { AuthConfig } from '../../config.ts';
import { setNoStore } from '../../http/credential-request.ts';
import { assertAllowedOrigin } from '../../http/request-origin.ts';
import { appendSetCookie } from '../../http/set-cookie.ts';

export interface CsrfRouteDeps {
  config: AuthConfig;
  sessions: SessionService;
  contexts: PreAuthContextService;
}

export function registerCsrfRoute(
  app: FastifyInstance,
  deps: CsrfRouteDeps,
): void {
  app.post('/v1/auth/csrf', async (request, reply) => {
    setNoStore(reply);
    assertAllowedOrigin(request, deps.config);

    const sessionSecret = readSessionSecret(request, deps.config);
    if (sessionSecret !== null) {
      const resolved = await deps.sessions.resolve(sessionSecret);
      if (resolved) {
        return reply.send({ token: csrfProof(sessionSecret, 'session') });
      }
      appendSetCookie(reply, clearSessionCookie(deps.config));
    }

    const contextSecret = readContextSecret(request, deps.config);
    if (contextSecret !== null && (await deps.contexts.isLive(contextSecret))) {
      return reply.send({ token: csrfProof(contextSecret, 'context') });
    }

    const created = await deps.contexts.create();
    appendSetCookie(
      reply,
      contextCookie(deps.config, created.secret, created.createdAt),
    );
    return reply.send({ token: csrfProof(created.secret, 'context') });
  });
}
