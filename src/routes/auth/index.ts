import type { FastifyInstance } from 'fastify';

import { CredentialWriteLimiter } from '../../auth/credential-write-limiter.ts';
import { PreAuthContextService } from '../../auth/pre-auth-context.ts';
import { SessionService } from '../../auth/session.ts';
import type { AppConfig } from '../../config.ts';
import type { RedisInstance } from '../../db/redis.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { createCsrfGuard } from '../../http/csrf-middleware.ts';
import { createSessionGuard } from '../../http/session-middleware.ts';
import { registerCsrfRoute } from './csrf.ts';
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
  now: () => Date;
  redis?: RedisInstance;
}

/**
 * Console authentication. Every route lives under cookie sessions; there is
 * no JWT, Bearer, or legacy alias surface.
 */
export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const sessions = new SessionService(deps.store, deps.now);
  const contexts = new PreAuthContextService(deps.store, deps.now);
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
}
