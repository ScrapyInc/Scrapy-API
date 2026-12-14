import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

import type { Logger } from '../../logger/types.ts';
import { registerPacks } from './packs.ts';
import { registerTiers } from './tiers.ts';
import { registerTopUp } from './topup.ts';

export function registerBillingRoutes(
  app: FastifyInstance,
  servicePool: pg.Pool,
  logger: Logger
): void {
  registerPacks(app);
  registerTiers(app, servicePool, logger);
  registerTopUp(app, servicePool, logger);
}
