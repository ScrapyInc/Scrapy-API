import type { FastifyReply, FastifyRequest } from 'fastify';

import { assertCsrfProof, readCsrfProof } from '../../auth/csrf.ts';
import type { PreAuthContextService } from '../../auth/pre-auth-context.ts';
import type { SessionService } from '../../auth/session.ts';
import {
  clearSessionCookie,
  readContextSecret,
  readSessionSecret,
} from '../../auth/session-http.ts';
import type { AuthConfig } from '../../config.ts';
import { assertCredentialRequest } from '../../http/credential-request.ts';
import { HttpError } from '../../http/errors.ts';
import { assertAllowedOrigin } from '../../http/request-origin.ts';
import { assertSessionId, type RequestAuth } from '../../http/session-middleware.ts';
import { appendSetCookie } from '../../http/set-cookie.ts';

export type CredentialBinding =
  | { kind: 'session'; secret: string; auth: RequestAuth }
  | { kind: 'context'; secret: string };

export interface CredentialBindingDeps {
  config: AuthConfig;
  sessions: SessionService;
  contexts: PreAuthContextService;
}

/**
 * Resolve the browser binding, then enforce the mutation order:
 * session/context -> origin -> proof -> JSON -> session id.
 */
export async function requireCredentialBinding(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: CredentialBindingDeps
): Promise<CredentialBinding> {
  const sessionSecret = readSessionSecret(request, deps.config);
  if (sessionSecret !== null) {
    const resolved = await deps.sessions.resolve(sessionSecret);
    if (resolved) {
      request.auth = { user: resolved.user, session: resolved.session };
      assertAllowedOrigin(request, deps.config);
      assertCsrfProof(sessionSecret, 'session', readCsrfProof(request));
      assertCredentialRequest(request);
      assertSessionId(request);
      return { kind: 'session', secret: sessionSecret, auth: request.auth };
    }
    appendSetCookie(reply, clearSessionCookie(deps.config));
  }

  const contextSecret = readContextSecret(request, deps.config);
  if (contextSecret === null) {
    throw new HttpError(403, 'FORBIDDEN', 'Browser context expired');
  }
  assertAllowedOrigin(request, deps.config);
  assertCsrfProof(contextSecret, 'context', readCsrfProof(request));
  assertCredentialRequest(request);

  // A consumed context is absent; an expired one is still present until
  // cleanup. They have distinct contract errors.
  const status = await deps.contexts.status(contextSecret);
  if (status === 'missing') {
    throw new HttpError(
      409,
      'AUTH_CONTEXT_CHANGED',
      'Browser context changed. Try again.'
    );
  }
  if (status === 'expired') {
    throw new HttpError(403, 'FORBIDDEN', 'Browser context expired');
  }
  return { kind: 'context', secret: contextSecret };
}
