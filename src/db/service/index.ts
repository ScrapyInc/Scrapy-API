import type pg from 'pg';

import type { Logger } from '../../logger/types.ts';
import { PgServiceStore } from './store.ts';
import type { ServiceStore } from './types.ts';

export function createServiceStore(
  pool: pg.Pool,
  logger: Logger,
): ServiceStore {
  return new PgServiceStore(pool, logger);
}

export { createServicePool } from '../pool.ts';
