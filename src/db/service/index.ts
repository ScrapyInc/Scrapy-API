import type pg from 'pg';

import type { Logger } from '../../logger/types.ts';
import { PgServiceStore } from './store.ts';
import type { ServiceReader, ServiceStore } from './types.ts';

export function createServiceReader(_pool: pg.Pool): ServiceReader {
  const _ = _pool;
  throw new Error('Use store.withSnapshot(reader => ...) instead');
}

export function createServiceStore(
  pool: pg.Pool,
  logger: Logger,
): ServiceStore {
  return new PgServiceStore(pool, logger);
}

export { createServicePool } from '../pool.ts';
export { PgServiceStore } from './store.ts';
export type {
  ApiKey,
  CreditBalance,
  CreditMutationResult,
  CreditTransaction,
  CreditTransactionReason,
  ServiceReader,
  ServiceStore,
  Tier,
  User,
} from './types.ts';
