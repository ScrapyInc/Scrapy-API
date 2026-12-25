import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { assertCsrfProof, readCsrfProof } from '../../auth/csrf.ts';
import type { GoogleFlowService } from '../../auth/google-flow.ts';
import type { PreAuthContextService } from '../../auth/pre-auth-context.ts';
import type { SessionService } from '../../auth/session.ts';
import { digestSessionSecret } from '../../auth/session.ts';
import {
  clearContextCookie,
  clearSessionCookie,
  readContextSecret,
  readSessionSecret,
  sessionCookie,
  sessionCookieName,
} from '../../auth/session-http.ts';
import {
  parseGoogleCompleteBody,
  parseGoogleStartBody,
} from '../../auth/validation.ts';
import type { AuthConfig } from '../../config.ts';
import type {
  GoogleAttemptBinding,
  GoogleClaimBinding,
} from '../../db/service/types.ts';
import {
  assertCredentialRequest,
  CREDENTIAL_BODY_LIMIT_BYTES,
  setNoStore,
} from '../../http/credential-request.ts';
import type { CsrfGuard } from '../../http/csrf-middleware.ts';
import { HttpError } from '../../http/errors.ts';
import { assertAllowedOrigin } from '../../http/request-origin.ts';
import {
  assertSessionId,
  hasRequestCookie,
  requireRequestAuth,
  type SessionGuard,
} from '../../http/session-middleware.ts';
import { appendSetCookie } from '../../http/set-cookie.ts';
import type { WriteLimiter } from './signup.ts';

export interface GoogleRouteDeps {
  config: AuthConfig;
  sessions: SessionService;
  contexts: PreAuthContextService;
  flow: GoogleFlowService;
  guard: SessionGuard;
  csrf: CsrfGuard;
  writeLimiter: WriteLimiter;
}

async function resolveOptionalSession(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: Pick<GoogleRouteDeps, 'config' | 'sessions'>,
): Promise<{
  secret: string;
  sessionId: string;
  userId: string;
  securityVersion: number;
  googleLinkRevision: number;
} | null> {
  const sessionSecret = readSessionSecret(request, deps.config);
  if (sessionSecret !== null) {
    const resolved = await deps.sessions.resolve(sessionSecret);
    if (resolved) {
      request.auth = { user: resolved.user, session: resolved.session };
      return {
        secret: sessionSecret,
        sessionId: resolved.session.id,
        userId: resolved.user.id,
        securityVersion: resolved.user.securityVersion,
        googleLinkRevision: resolved.user.googleLinkRevision,
      };
    }
  }
  if (hasRequestCookie(request, sessionCookieName(deps.config))) {
    appendSetCookie(reply, clearSessionCookie(deps.config));
  }
  request.auth = null;
  return null;
}

const PurposePeekSchema = z.looseObject({ purpose: z.unknown().optional() });

function peekBodyPurpose(body: unknown): unknown {
  const parsed = PurposePeekSchema.safeParse(body);
  return parsed.success ? parsed.data.purpose : undefined;
}

async function resolveStartBinding(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: Pick<GoogleRouteDeps, 'config' | 'sessions' | 'contexts'>,
): Promise<GoogleAttemptBinding> {
  const session = await resolveOptionalSession(request, reply, deps);
  assertAllowedOrigin(request, deps.config);

  const rawPurpose = peekBodyPurpose(request.body);
  if (rawPurpose === 'link') {
    if (session === null) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    assertCsrfProof(session.secret, 'session', readCsrfProof(request));
    assertCredentialRequest(request);
    assertSessionId(request);
    parseGoogleStartBody(request.body);
    return {
      kind: 'link',
      sessionId: session.sessionId,
      userId: session.userId,
      securityVersion: session.securityVersion,
      linkRevision: session.googleLinkRevision,
    };
  }

  if (session !== null) {
    if (rawPurpose === 'sign_in') {
      assertCredentialRequest(request);
      parseGoogleStartBody(request.body);
      throw new HttpError(
        409,
        'GOOGLE_SESSION_CHANGED',
        'Your session changed. Start Google sign-in again.',
      );
    }
    assertCsrfProof(session.secret, 'session', readCsrfProof(request));
    assertCredentialRequest(request);
    assertSessionId(request);
    parseGoogleStartBody(request.body);
  }

  const contextSecret = readContextSecret(request, deps.config);
  if (contextSecret === null) {
    throw new HttpError(403, 'FORBIDDEN', 'Browser context expired');
  }
  assertCsrfProof(contextSecret, 'context', readCsrfProof(request));
  assertCredentialRequest(request);

  const status = await deps.contexts.status(contextSecret);
  if (status === 'missing') {
    throw new HttpError(
      409,
      'AUTH_CONTEXT_CHANGED',
      'Browser context changed. Try again.',
    );
  }
  if (status === 'expired') {
    throw new HttpError(403, 'FORBIDDEN', 'Browser context expired');
  }

  parseGoogleStartBody(request.body);
  return {
    kind: 'sign_in',
    contextDigest: digestSessionSecret(contextSecret),
  };
}

export function registerGoogleRoutes(
  app: FastifyInstance,
  deps: GoogleRouteDeps,
): void {
  app.get('/v1/auth/google/status', (_request, reply) => {
    setNoStore(reply);
    return Promise.resolve({ enabled: true });
  });

  app.post(
    '/v1/auth/google/start',
    { bodyLimit: CREDENTIAL_BODY_LIMIT_BYTES },
    async (request, reply) => {
      setNoStore(reply);
      const binding = await resolveStartBinding(request, reply, deps);
      await deps.writeLimiter.take(request.ip);
      return deps.flow.start(binding);
    },
  );

  app.get('/v1/auth/google/callback', async (request, reply) => {
    setNoStore(reply);
    reply.header('referrer-policy', 'no-referrer');

    let binding: GoogleClaimBinding | null = null;
    let purpose: 'sign_in' | 'link' = 'sign_in';

    try {
      const session = await resolveOptionalSession(request, reply, deps);
      if (session !== null) {
        purpose = 'link';
        binding = {
          kind: 'link',
          sessionId: session.sessionId,
          userId: session.userId,
        };
      } else {
        const contextSecret = readContextSecret(request, deps.config);
        if (contextSecret !== null) {
          binding = {
            kind: 'sign_in',
            contextDigest: digestSessionSecret(contextSecret),
          };
        }
      }
    } catch {
      const location =
        purpose === 'link'
          ? '/account?google=unavailable'
          : '/signin?google=unavailable';
      return reply.redirect(location, 303);
    }

    const result = await deps.flow.handleCallback({
      binding,
      purpose,
      rawQuery: request.query,
    });
    if (result.clearStaleSession) {
      appendSetCookie(reply, clearSessionCookie(deps.config));
    }
    return reply.redirect(result.location, 303);
  });

  app.post(
    '/v1/auth/google/complete',
    { bodyLimit: CREDENTIAL_BODY_LIMIT_BYTES },
    async (request, reply) => {
      setNoStore(reply);
      const session = await resolveOptionalSession(request, reply, deps);
      assertAllowedOrigin(request, deps.config);

      const rawPurpose = peekBodyPurpose(request.body);
      if (rawPurpose === 'link') {
        if (session === null) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
        }
        assertCsrfProof(session.secret, 'session', readCsrfProof(request));
        assertCredentialRequest(request);
        assertSessionId(request);
        const input = parseGoogleCompleteBody(request.body);
        try {
          return await deps.flow.completeLink({
            completionId: input.completionId,
            userId: session.userId,
            sessionId: session.sessionId,
            securityVersion: session.securityVersion,
          });
        } catch (error) {
          if (error instanceof HttpError && error.statusCode === 401) {
            appendSetCookie(reply, clearSessionCookie(deps.config));
          }
          throw error;
        }
      }

      if (session !== null) {
        if (rawPurpose === 'sign_in' || rawPurpose === undefined) {
          assertCredentialRequest(request);
          parseGoogleCompleteBody(request.body);
          throw new HttpError(
            409,
            'GOOGLE_SESSION_CHANGED',
            'Your session changed. Start Google sign-in again.',
          );
        }
        assertCsrfProof(session.secret, 'session', readCsrfProof(request));
        assertCredentialRequest(request);
        assertSessionId(request);
        parseGoogleCompleteBody(request.body);
      }

      const contextSecret = readContextSecret(request, deps.config);
      if (contextSecret === null) {
        throw new HttpError(403, 'FORBIDDEN', 'Browser context expired');
      }
      assertCsrfProof(contextSecret, 'context', readCsrfProof(request));
      assertCredentialRequest(request);
      const input = parseGoogleCompleteBody(request.body);

      const completed = await deps.flow.completeSignIn({
        completionId: input.completionId,
        contextSecret,
        userAgent: request.headers['user-agent'],
      });
      appendSetCookie(
        reply,
        sessionCookie(deps.config, completed.sessionSecret, completed.session),
      );
      appendSetCookie(reply, clearContextCookie(deps.config));
      return { outcome: completed.outcome, destination: completed.destination };
    },
  );

  app.delete(
    '/v1/auth/google/link',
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
      if (request.body !== undefined) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'Google unlink does not accept a request body',
        );
      }
      try {
        await deps.flow.unlink({
          userId: auth.user.id,
          sessionId: auth.session.id,
          securityVersion: auth.user.securityVersion,
        });
      } catch (error) {
        if (error instanceof HttpError && error.statusCode === 401) {
          appendSetCookie(reply, clearSessionCookie(deps.config));
        }
        throw error;
      }
      return reply.code(204).send();
    },
  );
}
