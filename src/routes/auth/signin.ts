import type { FastifyInstance } from 'fastify';

import { verifyPassword } from '../../auth/password.ts';
import {
  deviceLabelForUserAgent,
  digestSessionSecret,
  generateSessionSecret,
  sessionTimes,
} from '../../auth/session.ts';
import {
  clearContextCookie,
  sessionCookie,
} from '../../auth/session-http.ts';
import type { SignInReservation } from '../../auth/signin-limiter.ts';
import { signInUnavailable, SignInLimiter } from '../../auth/signin-limiter.ts';
import { parseSigninBody } from '../../auth/validation.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { CREDENTIAL_BODY_LIMIT_BYTES, setNoStore } from '../../http/credential-request.ts';
import { HttpError } from '../../http/errors.ts';
import { appendSetCookie } from '../../http/set-cookie.ts';
import { requireCredentialBinding, type CredentialBindingDeps } from './binding.ts';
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

export function registerSigninRoute(app: FastifyInstance, deps: SigninRouteDeps): void {
  app.post(
    '/v1/auth/signin',
    { bodyLimit: CREDENTIAL_BODY_LIMIT_BYTES },
    async (request, reply) => {
      setNoStore(reply);

      const binding = await requireCredentialBinding(request, reply, deps);
      const input = parseSigninBody(request.body);

      // The limiter is reserved before any account lookup so unknown and known
      // emails cost the same. Denial or Redis failure never reaches the store.
      const reservation = await deps.admission.reserve(input.email, request.ip);
      const account = await deps.store.findUserByEmail(input.email);
      const valid = await verifyPassword(input.password, account?.passwordHash);
      if (account === null || account.passwordHash === null || !valid) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Invalid email or password');
      }

      // Successful authentication frees the account slot; the IP slot stays.
      await deps.admission.release(reservation);

      const now = deps.now();
      const times = sessionTimes(now);
      const secret = generateSessionSecret();
      const result = await deps.store.signinWithPassword({
        email: input.email,
        passwordHash: account.passwordHash,
        securityVersion: account.securityVersion,
        contextDigest: binding.kind === 'context' ? digestSessionSecret(binding.secret) : null,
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
          'Browser context changed. Try again.'
        );
      }
      if (result.outcome === 'credentials_changed') {
        throw new HttpError(401, 'UNAUTHORIZED', 'Credentials changed. Sign in again.');
      }

      appendSetCookie(reply, sessionCookie(deps.config, secret, result.session));
      appendSetCookie(reply, clearContextCookie(deps.config));
      return { user: toSessionUser(result.user) };
    }
  );
}

/** Fail closed when Redis is not wired: sign-in is unavailable. */
export const unavailableSignInAdmission: SignInAdmission = {
  async reserve(): Promise<never> {
    throw signInUnavailable();
  },
  async release(): Promise<void> {
    // Nothing was reserved.
  },
};

export function createSignInAdmission(
  redis: ConstructorParameters<typeof SignInLimiter>[0] | undefined,
  keySecret: string
): SignInAdmission {
  return redis ? new SignInLimiter(redis, keySecret) : unavailableSignInAdmission;
}
