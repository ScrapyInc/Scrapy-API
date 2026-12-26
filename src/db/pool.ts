import pg from 'pg';
import type { Logger } from '../logger/types.ts';
import type { SqlClient, SqlPool } from './rows.ts';

const { Pool } = pg;

interface PoolOptions {
  max?: number;
  min?: number;
  connectionTimeoutMillis?: number;
}

type DatabaseErrorKind =
  | 'concurrency_limit'
  | 'queue_timeout'
  | 'connect_timeout'
  | 'statement_timeout'
  | 'connection_error'
  | 'query_error';

interface DatabaseTimings {
  phase: 'admission' | 'connect' | 'query';
  admissionWaitMs: number;
  connectMs: number;
  queryMs: number;
}

interface DatabaseErrorMeta extends DatabaseTimings {
  errorKind: DatabaseErrorKind;
  databaseCode: string;
}

const databaseErrors = new WeakMap<object, DatabaseErrorMeta>();
const connectionErrorCodes = new Set([
  '53300',
  '08000',
  '08001',
  '08002',
  '08003',
  '08004',
  '08005',
  '08006',
  '57P01',
  '57P02',
  '57P03',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
]);

export function attachDatabaseErrorMeta(
  error: unknown,
  meta: DatabaseErrorMeta,
): void {
  if (typeof error === 'object' && error !== null) {
    databaseErrors.set(error, meta);
  }
}

export function readDatabaseErrorMeta(
  error: unknown,
): DatabaseErrorMeta | undefined {
  if (typeof error === 'object' && error !== null) {
    return databaseErrors.get(error);
  }
  return undefined;
}

function databaseCode(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z0-9_]{1,64}$/.test(error.code)
  ) {
    return error.code;
  }
  return 'UNKNOWN';
}

export function classifyDatabaseError(error: unknown): DatabaseErrorKind {
  const tagged = readDatabaseErrorMeta(error)?.errorKind;
  if (tagged === 'concurrency_limit' || tagged === 'queue_timeout')
    return tagged;
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    (error.message === 'timeout exceeded when trying to connect' ||
      error.message === 'Connection terminated due to connection timeout')
  ) {
    return 'connect_timeout';
  }
  const code = databaseCode(error);
  if (code === '57014') return 'statement_timeout';
  if (connectionErrorCodes.has(code)) return 'connection_error';
  return 'query_error';
}

export function describeDatabaseError(
  error: unknown,
  timings: DatabaseTimings,
): DatabaseErrorMeta {
  return {
    ...timings,
    errorKind: classifyDatabaseError(error),
    databaseCode: databaseCode(error),
  };
}

export function databasePoolCounts(pool: SqlPool) {
  return {
    poolTotal: pool.totalCount ?? 0,
    poolIdle: pool.idleCount ?? 0,
    poolWaiting: pool.waitingCount ?? 0,
  };
}

export function logIdleDatabaseErrors(
  pool: pg.Pool,
  logger: Logger,
  database: string,
): void {
  pool.on('error', (error) => {
    logger.warn('Idle database connection failed', {
      database,
      databaseCode: databaseCode(error),
      errorKind: classifyDatabaseError(error),
    });
  });
}

function createPoolWithClientErrorHandler(options: pg.PoolConfig): pg.Pool {
  const pool = new Pool(options);
  pool.on('connect', (client) => {
    client.on('error', () => undefined);
  });
  return pool;
}

export async function queryPool(
  pool: Pick<SqlPool, 'connect'>,
  text: string,
  values?: readonly unknown[],
) {
  const started = performance.now();
  let client: SqlClient | undefined;
  let connected: number | undefined;
  let failed = false;
  try {
    client = await pool.connect();
    connected = performance.now();
    return await client.query(text, values);
  } catch (error) {
    failed = true;
    const ended = performance.now();
    attachDatabaseErrorMeta(
      error,
      describeDatabaseError(error, {
        phase: connected === undefined ? 'connect' : 'query',
        admissionWaitMs: 0,
        connectMs: (connected ?? ended) - started,
        queryMs: ended - (connected ?? ended),
      }),
    );
    throw error;
  } finally {
    client?.release(failed);
  }
}

function isLocalDatabase(connectionString: string): boolean {
  const url = new URL(connectionString);
  return (
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '::1'
  );
}

export function assertLocalTestDatabase(connectionString: string): void {
  const url = new URL(connectionString);
  const name = url.pathname.replace(/^\//, '');
  if (
    !isLocalDatabase(connectionString) ||
    !name.startsWith('supermarket_api_test')
  ) {
    throw new Error('REFUSING_NON_LOCAL_TEST_DATABASE');
  }
}

export function createPool(
  connectionString: string,
  statementTimeoutMs: number,
  sslRootCert?: string,
  options: PoolOptions = {},
): pg.Pool {
  const url = new URL(connectionString);
  if (!isLocalDatabase(connectionString)) {
    url.searchParams.set('sslmode', 'verify-full');
    if (sslRootCert) url.searchParams.set('sslrootcert', sslRootCert);
  }
  return createPoolWithClientErrorHandler({
    connectionString: url.toString(),
    max: options.max ?? 5,
    min: options.min,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    statement_timeout: statementTimeoutMs,
    ssl: isLocalDatabase(connectionString)
      ? undefined
      : { rejectUnauthorized: true },
  });
}

export function createServicePool(
  connectionString: string,
  statementTimeoutMs: number,
  options: PoolOptions | number = {},
): pg.Pool {
  const poolOptions =
    typeof options === 'number'
      ? { connectionTimeoutMillis: options }
      : options;
  const url = new URL(connectionString);
  if (!isLocalDatabase(connectionString)) {
    url.searchParams.set('sslmode', 'verify-full');
  }
  return createPoolWithClientErrorHandler({
    connectionString: url.toString(),
    max: poolOptions.max ?? 4,
    min: poolOptions.min,
    connectionTimeoutMillis: poolOptions.connectionTimeoutMillis ?? 5_000,
    statement_timeout: statementTimeoutMs,
    ssl: isLocalDatabase(connectionString)
      ? undefined
      : { rejectUnauthorized: true },
  });
}

export function createEvalsPool(
  connectionString: string,
  statementTimeoutMs: number,
  connectionTimeoutMs = 3_000,
): pg.Pool {
  const url = new URL(connectionString);
  const local = isLocalDatabase(connectionString);
  if (!local) {
    url.searchParams.set('sslmode', 'verify-full');
  }
  return createPoolWithClientErrorHandler({
    connectionString: url.toString(),
    max: 2,
    connectionTimeoutMillis: connectionTimeoutMs,
    statement_timeout: statementTimeoutMs,
    ssl: local ? undefined : { rejectUnauthorized: true },
  });
}
