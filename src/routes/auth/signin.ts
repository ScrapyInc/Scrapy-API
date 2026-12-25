import type { FastifyInstance } from 'fastify';

import { verifyPassword } from '../../auth/password.ts';
import {
  deviceLabelForUserAgent,
  digestSessionSecret,
  generateSessionSecret,
  sessionTimes,
} from '../../auth/session.ts';
import { clearContextCookie, sessionCookie } from '../../auth/session-http.ts';
import type { SignInReservation } from '../../auth/signin-limiter.ts';
import { SignInLimiter, signInUnavailable } from '../../auth/signin-limiter.ts';
import { parseSigninBody } from '../../auth/validation.ts';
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

export interface SignInAdmission {
  reserve(email: string, ip: string): Promise<SignInReservation>;
  release(reservation: SignInReservation): Promise<void>;
}

export interface SigninRouteDeps extends CredentialBindingDeps {
  store: ServiceStore;
  now: () => Date;
  admission: SignInAdmission;
}

export function registerSigninRoute(
  app: FastifyInstance,
  deps: SigninRouteDeps,
): void {
  app.post(
    '/v1/auth/signin',
    { bodyLimit: CREDENTIAL_BODY_LIMIT_BYTES },
    async (request, reply) => {
      setNoStore(reply);

      const binding = await requireCredentialBinding(request, reply, deps);
      const input = parseSigninBody(request.body);

      const reservation = await deps.admission.reserve(input.email, request.ip);
      const account = await deps.store.findUserByEmail(input.email);
      const valid = await verifyPassword(input.password, account?.passwordHash);
      if (account === null || account.passwordHash === null || !valid) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Invalid email or password');
      }

      await deps.admission.release(reservation);

      const now = deps.now();
      const times = sessionTimes(now);
      const secret = generateSessionSecret();
      const result = await deps.store.signinWithPassword({
        email: input.email,
        passwordHash: account.passwordHash,
        securityVersion: account.securityVersion,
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

      if (result.outcome === 'context_changed') {
        throw new HttpError(
          409,
          'AUTH_CONTEXT_CHANGED',
          'Browser context changed. Try again.',
        );
      }
      if (result.outcome === 'credentials_changed') {
        throw new HttpError(
          401,
          'UNAUTHORIZED',
          'Credentials changed. Sign in again.',
        );
      }

      appendSetCookie(
        reply,
        sessionCookie(deps.config, secret, result.session),
      );
      appendSetCookie(reply, clearContextCookie(deps.config));
      return { user: toSessionUser(result.user) };
    },
  );
}

const unavailableSignInAdmission: SignInAdmission = {
  reserve(): Promise<never> {
    return Promise.reject(signInUnavailable());
  },
  release(): Promise<void> {
    return Promise.resolve();
  },
};

export function createSignInAdmission(
  redis: ConstructorParameters<typeof SignInLimiter>[0] | undefined,
  keySecret: string,
): SignInAdmission {
  return redis
    ? new SignInLimiter(redis, keySecret)
    : unavailableSignInAdmission;
}
