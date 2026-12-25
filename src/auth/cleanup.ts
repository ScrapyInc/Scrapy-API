import type { SqlPool } from '../db/rows.ts';
import type { Logger } from '../logger/types.ts';

export const SESSION_CLEANUP_INTERVAL_MS = 60_000;
export const SESSION_CLEANUP_BATCH = 100;

const SESSION_DELETE = `
DELETE FROM user_sessions
WHERE id IN (
  SELECT id FROM user_sessions
  WHERE LEAST(idle_expires_at, absolute_expires_at, revoked_at) <= $1::timestamptz - interval '30 days'
  ORDER BY id
  FOR UPDATE SKIP LOCKED
  LIMIT ${SESSION_CLEANUP_BATCH}
)`;

const CONTEXT_DELETE = `
DELETE FROM pre_auth_contexts
WHERE secret_digest IN (
  SELECT secret_digest FROM pre_auth_contexts
  WHERE expires_at <= $1
  ORDER BY secret_digest
  FOR UPDATE SKIP LOCKED
  LIMIT ${SESSION_CLEANUP_BATCH}
)`;

const ATTEMPT_DELETE = `
DELETE FROM google_attempts
WHERE state_digest IN (
  SELECT state_digest FROM google_attempts
  WHERE expires_at <= $1
  ORDER BY state_digest
  FOR UPDATE SKIP LOCKED
  LIMIT ${SESSION_CLEANUP_BATCH}
)`;

export async function cleanupExpiredAuthRows(
  pool: SqlPool,
  now: Date = new Date(),
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(SESSION_DELETE, [now]);
    await client.query(CONTEXT_DELETE, [now]);
    await client.query(ATTEMPT_DELETE, [now]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function startSessionCleanup(pool: SqlPool, logger: Logger): () => void {
  const timer = setInterval(() => {
    void cleanupExpiredAuthRows(pool).catch((error: unknown) => {
      const logged =
        error instanceof Error ? error : new Error('Session cleanup failed');
      logger.error(logged, { event: 'session_cleanup_failed' });
    });
  }, SESSION_CLEANUP_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
