import type { FastifyInstance } from 'fastify';

import { CredentialWriteLimiter } from '../../auth/credential-write-limiter.ts';
import { GoogleAttemptService } from '../../auth/google-attempts.ts';
import { GoogleFlowService } from '../../auth/google-flow.ts';
import { GoogleOidcClient, type GoogleOidcClientOptions } from '../../auth/google-oidc.ts';
import { PreAuthContextService } from '../../auth/pre-auth-context.ts';
import { SessionService } from '../../auth/session.ts';
import type { AppConfig } from '../../config.ts';
import type { RedisInstance } from '../../db/redis.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { createCsrfGuard } from '../../http/csrf-middleware.ts';
import { createSessionGuard } from '../../http/session-middleware.ts';
import type { Logger } from '../../logger/types.ts';
import { registerCreateKey } from './create-key.ts';
import { registerCsrfRoute } from './csrf.ts';
import { registerListKeys } from './list-keys.ts';
import { registerRevokeKey } from './revoke-key.ts';
import { registerRotateKey } from './rotate-key.ts';
import { registerUpdateKey } from './update-key.ts';
import { registerGoogleRoutes } from './google.ts';
import { registerLogoutRoute } from './logout.ts';
import { registerPasswordAddRoute } from './password-add.ts';
import { registerPasswordChangeRoute } from './password-change.ts';
import { registerSessionRoute } from './session.ts';
import { registerSessionRenewRoute } from './session-renew.ts';
import { registerSessionsRoute } from './sessions.ts';
import { registerSigninRoute, createSignInAdmission } from './signin.ts';
import { registerSignupRoute, unavailableWriteLimiter } from './signup.ts';

export interface AuthRouteDeps {
  config: AppConfig;
  store: ServiceStore;
  logger: Logger;
  now: () => Date;
  redis?: RedisInstance;
  googleOidc?: GoogleOidcClientOptions;
}

/**
 * Console authentication. Every route lives under cookie sessions; there is
 * no JWT, Bearer, or legacy alias surface.
 */
export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const sessions = new SessionService(deps.store, deps.now);
  const contexts = new PreAuthContextService(deps.store, deps.now);
  const googleAttempts = new GoogleAttemptService(
    deps.store,
    deps.config.auth.googleOAuthFlowKey,
    deps.now
  );
  const googleOidc = new GoogleOidcClient(deps.config.auth, {
    now: deps.now,
    ...deps.googleOidc,
  });
  const googleFlow = new GoogleFlowService({
    attempts: googleAttempts,
    oidc: googleOidc,
    store: deps.store,
    now: deps.now,
    logger: deps.logger,
  });
  const guard = createSessionGuard({ resolver: sessions, config: deps.config.auth });
  const csrf = createCsrfGuard(deps.config.auth);
  const writeLimiter = deps.redis
    ? new CredentialWriteLimiter(deps.redis)
    : unavailableWriteLimiter;
  const admission = createSignInAdmission(
    deps.redis,
    deps.config.auth.authRateLimitKeySecret
  );

  registerCsrfRoute(app, { config: deps.config.auth, sessions, contexts });
  registerSessionRoute(app, { store: deps.store, guard });
  registerSignupRoute(app, {
    config: deps.config.auth,
    store: deps.store,
    sessions,
    contexts,
    now: deps.now,
    writeLimiter,
  });
  registerSigninRoute(app, {
    config: deps.config.auth,
    store: deps.store,
    sessions,
    contexts,
    now: deps.now,
    admission,
  });
  registerSessionRenewRoute(app, {
    config: deps.config.auth,
    sessions,
    guard,
    csrf,
  });
  registerSessionsRoute(app, {
    config: deps.config.auth,
    sessions,
    guard,
    csrf,
  });
  registerLogoutRoute(app, {
    config: deps.config.auth,
    sessions,
    guard,
    csrf,
  });
  registerPasswordAddRoute(app, {
    config: deps.config.auth,
    store: deps.store,
    now: deps.now,
    guard,
    csrf,
    writeLimiter,
  });
  registerPasswordChangeRoute(app, {
    config: deps.config.auth,
    store: deps.store,
    now: deps.now,
    guard,
    csrf,
    writeLimiter,
  });
  const keyRoutes = { store: deps.store, now: deps.now, guard, csrf };
  registerCreateKey(app, keyRoutes);
  registerListKeys(app, keyRoutes);
  registerUpdateKey(app, keyRoutes);
  registerRevokeKey(app, keyRoutes);
  registerRotateKey(app, keyRoutes);
  registerGoogleRoutes(app, {
    config: deps.config.auth,
    sessions,
    contexts,
    flow: googleFlow,
    guard,
    csrf,
    writeLimiter,
  });
}
