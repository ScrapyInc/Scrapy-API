import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hashPassword } from '../../auth/password.ts';
import {
  deviceLabelForUserAgent,
  digestSessionSecret,
  generateSessionSecret,
  sessionTimes,
} from '../../auth/session.ts';
import { clearContextCookie, sessionCookie } from '../../auth/session-http.ts';
import { parseSignupBody } from '../../auth/validation.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import {
  CREDENTIAL_BODY_LIMIT_BYTES,
  setNoStore,
} from '../../http/credential-request.ts';
import { HttpError } from '../../http/errors.ts';
import { appendSetCookie } from '../../http/set-cookie.ts';
import {
  type CredentialBindingDeps,
  requireCredentialBinding,
} from './binding.ts';
import { toSessionUser } from './session-view.ts';

export interface WriteLimiter {
  take(ip: string): Promise<void>;
}

export interface SignupRouteDeps extends CredentialBindingDeps {
  store: ServiceStore;
  now: () => Date;
  writeLimiter: WriteLimiter;
}

export function registerSignupRoute(
  app: FastifyInstance,
  deps: SignupRouteDeps,
): void {
  app.post(
    '/v1/auth/signup',
    { bodyLimit: CREDENTIAL_BODY_LIMIT_BYTES },
    async (request: FastifyRequest, reply) => {
      setNoStore(reply);
      await deps.writeLimiter.take(request.ip);

      const binding = await requireCredentialBinding(request, reply, deps);
      const input = parseSignupBody(request.body);

      const passwordHash = await hashPassword(input.password);
      const now = deps.now();
      const times = sessionTimes(now);
      const secret = generateSessionSecret();

      const result = await deps.store.signupWithPassword({
        email: input.email,
        passwordHash,
        fullName: input.fullName,
        contextDigest:
          binding.kind === 'context'
            ? digestSessionSecret(binding.secret)
            : null,
        secretDigest: digestSessionSecret(secret),
        deviceLabel: deviceLabelForUserAgent(request.headers['user-agent']),
        now,
        idleExpiresAt: times.idleExpiresAt,
        absoluteExpiresAt: times.absoluteExpiresAt,
      });

      if (result.outcome === 'email_conflict') {
        throw new HttpError(409, 'CONFLICT', 'Email is already registered');
      }
      if (result.outcome === 'context_changed') {
        throw new HttpError(
          409,
          'AUTH_CONTEXT_CHANGED',
          'Browser context changed. Try again.',
        );
      }

      appendSetCookie(
        reply,
        sessionCookie(deps.config, secret, result.session),
      );
      appendSetCookie(reply, clearContextCookie(deps.config));
      reply.code(201);
      return { user: toSessionUser(result.user) };
    },
  );
}

export const unavailableWriteLimiter: WriteLimiter = {
  take(): Promise<void> {
    return Promise.reject(
      new HttpError(
        503,
        'SERVICE_UNAVAILABLE',
        'Credential changes are temporarily unavailable.',
      ),
    );
  },
};
