import type { Logger } from '../../logger/types.ts';
import type { SqlPool } from '../rows.ts';
import { PgServiceStore } from './store.ts';
import type { ServiceStore } from './types.ts';

export function createServiceStore(
  pool: SqlPool,
  logger: Logger,
): ServiceStore {
  return new PgServiceStore(pool, logger);
}

export { createServicePool } from '../pool.ts';
