import type pg from 'pg';

import type { Logger } from '../../logger/types.ts';
import type { ServiceReader, ServiceStore } from './types.ts';
import { PgServiceStore } from './store.ts';

export function createServiceReader(_pool: pg.Pool): ServiceReader {
  const _ = _pool;
  throw new Error('Use store.withSnapshot(reader => ...) instead');
}

export function createServiceStore(pool: pg.Pool, logger: Logger): ServiceStore {
  return new PgServiceStore(pool, logger);
}

export { createServicePool } from '../pool.ts';
export { PgServiceStore } from './store.ts';
export type { ServiceReader, ServiceStore } from './types.ts';
export type {
  User,
  ApiKey,
  Tier,
  CreditBalance,
  CreditMutationResult,
  CreditTransaction,
  CreditTransactionReason,
} from './types.ts';