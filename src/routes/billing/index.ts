import type { FastifyInstance } from 'fastify';

import { SessionService } from '../../auth/session.ts';
import type { PaddleHttpClient } from '../../billing/paddle-http.ts';
import type { PaddleReader } from '../../billing/paddle-reader.ts';
import type { SubscriptionPaddleProjector } from '../../billing/subscription-checkout.ts';
import { type AppConfig, isConsoleMockTopUpAvailable } from '../../config.ts';
import type { SqlPool } from '../../db/rows.ts';
import type { PaddleStore } from '../../db/service/paddle-store.ts';
import type { ServiceStore } from '../../db/service/types.ts';
import { createCsrfGuard } from '../../http/csrf-middleware.ts';
import { createSessionGuard } from '../../http/session-middleware.ts';
import type { Logger } from '../../logger/types.ts';
import type { MeteringRedis } from '../../metering/redis-counters.ts';
import { registerBalance } from './balance.ts';
import { registerKeyUsage } from './key-usage.ts';
import { registerMockTopUp } from './mock-topup.ts';
import { registerPacks } from './packs.ts';
import { registerPaddleWebhook } from './paddle-webhook.ts';
import { registerSubscriptionRoutes } from './subscription.ts';
import { registerSummary } from './summary.ts';
import { registerTiers } from './tiers.ts';
import { registerTopUp } from './topup.ts';
import { registerTransactions } from './transactions.ts';
import { registerUsage } from './usage.ts';

interface BillingRouteDeps {
  servicePool: SqlPool;
  logger: Logger;
  config: AppConfig;
  paddleStore: PaddleStore;
  paddleHttp?: PaddleHttpClient;
  paddleReader?: PaddleReader;
  paddleProjector?: SubscriptionPaddleProjector;
  serviceStore?: ServiceStore;
  redis?: MeteringRedis;
  now?: () => Date;
}

export function registerBillingRoutes(
  app: FastifyInstance,
  deps: BillingRouteDeps,
): void {
  const { servicePool, logger, config, paddleStore, serviceStore, redis, now } =
    deps;
  const mockTopUpEnabled = isConsoleMockTopUpAvailable(config);
  registerPacks(app, mockTopUpEnabled);
  registerTiers(app, servicePool, logger);
  registerTopUp(app, servicePool, logger);
  registerPaddleWebhook(app, {
    config: config.paddle,
    store: paddleStore,
    now,
  });

  if (serviceStore) {
    const sessions = new SessionService(serviceStore, now);
    const sessionRouteDeps = {
      store: serviceStore,
      guard: createSessionGuard({ resolver: sessions, config: config.auth }),
      csrf: createCsrfGuard(config.auth),
    };
    registerBalance(app, sessionRouteDeps);
    registerMockTopUp(app, {
      ...sessionRouteDeps,
      mockTopUpEnabled,
    });
    registerSummary(app, { ...sessionRouteDeps, now });
    registerTransactions(app, { ...sessionRouteDeps, now });
    registerKeyUsage(app, { ...sessionRouteDeps, now });
    registerSubscriptionRoutes(app, {
      config: config.paddle,
      paddleStore,
      serviceStore,
      guard: sessionRouteDeps.guard,
      csrf: sessionRouteDeps.csrf,
      logger,
      paddleHttp: deps.paddleHttp,
      paddleReader: deps.paddleReader,
      paddleProjector: deps.paddleProjector,
      now,
    });
    registerUsage(app, {
      store: serviceStore,
      guard: sessionRouteDeps.guard,
      redis,
      now,
    });
  }
}
