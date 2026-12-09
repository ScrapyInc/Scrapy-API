import type { FastifyInstance } from 'fastify';

import { PreAuthContextService } from '../../auth/pre-auth-context.ts';
import { SessionService } from '../../auth/session.ts';
import type { AppConfig } from '../../config.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { createSessionGuard } from '../../http/session-middleware.ts';
import { registerCsrfRoute } from './csrf.ts';
import { registerSessionRoute } from './session.ts';

export interface AuthRouteDeps {
  config: AppConfig;
  store: ServiceStore;
  now: () => Date;
}

/**
 * Console authentication. Every route lives under cookie sessions; there is
 * no JWT, Bearer, or legacy alias surface.
 */
export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const sessions = new SessionService(deps.store, deps.now);
  const contexts = new PreAuthContextService(deps.store, deps.now);
  const guard = createSessionGuard({ resolver: sessions, config: deps.config.auth });

  registerCsrfRoute(app, { config: deps.config.auth, sessions, contexts });
  registerSessionRoute(app, { store: deps.store, guard });
}
