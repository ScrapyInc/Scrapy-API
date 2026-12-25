import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../../../src/app.ts';
import { generateApiKey } from '../../../src/auth/api-keys.ts';
import { hashPassword } from '../../../src/auth/password.ts';
import type { AppConfig } from '../../../src/config.ts';
import { createServicePool } from '../../../src/db/service/index.ts';
import { PgServiceStore } from '../../../src/db/service/store.ts';
import { createLoggerFactory } from '../../../src/logger/factory.ts';
import { createMemoryTransport } from '../../../src/logger/transports/memory.ts';

export { createTestConfig } from '../../fixtures/config.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const TEST_PASSWORD = 'password123';

export function loadEnvFile(): void {
  const envPath = join(__dirname, '..', '..', '..', '.env');
  try {
    const envContent = readFileSync(envPath, 'utf-8');
    for (const line of envContent.split('\n')) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        const [key, ...valueParts] = trimmed.split('=');
        if (key && valueParts.length > 0) {
          process.env[key.trim()] ??= valueParts.join('=').trim();
        }
      }
    }
  } catch {
    // Fall back to the ambient environment.
  }
}

function createTestLogger() {
  return createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
}

export function createTestServiceStore(servicePool: pg.Pool): PgServiceStore {
  return new PgServiceStore(servicePool, createTestLogger());
}

export function createTestApp(
  servicePool: pg.Pool,
  config: AppConfig,
  serviceStore?: PgServiceStore,
): FastifyInstance {
  return buildApp({
    config,
    logger: createTestLogger(),
    servicePool,
    serviceStore,
  });
}

export function createTestServicePool(config: AppConfig): pg.Pool {
  // Remote test databases (for example Neon) can take longer than production's
  // 5s default to accept the first connection after a cold start.
  return createServicePool(
    config.serviceDatabaseUrl,
    config.dbQueryTimeoutMs,
    30_000,
  );
}

export async function cleanupBillingTestData(
  pool: pg.Pool,
  prefix: string,
): Promise<void> {
  await pool.query('DELETE FROM users WHERE email LIKE $1', [`${prefix}%`]);
}

export interface TestDeveloper {
  userId: string;
  email: string;
  apiKey: string;
}

export async function createDeveloper(
  pool: pg.Pool,
  email: string,
): Promise<TestDeveloper> {
  const store = createTestServiceStore(pool);
  const user = await store.createUser(email, await hashPassword(TEST_PASSWORD));
  const generated = generateApiKey('live');
  await store.createApiKey(
    user.id,
    generated.keyId,
    generated.keyType,
    generated.keyLast4,
    generated.keyHash,
    null,
  );

  return {
    userId: user.id,
    email,
    apiKey: generated.plaintext,
  };
}

export async function readBalance(
  pool: pg.Pool,
  userId: string,
): Promise<number | null> {
  const result = await pool.query<{ balance: string | number }>(
    'SELECT balance FROM credit_balances WHERE user_id = $1',
    [userId],
  );
  return result.rows[0] ? Number(result.rows[0].balance) : null;
}

export async function readTransactions(
  pool: pg.Pool,
  userId: string,
): Promise<
  Array<{
    amount: number;
    amountCents: number | null;
    reason: string;
    referenceId: string | null;
  }>
> {
  const result = await pool.query<{
    amount: string | number;
    amount_cents: string | number | null;
    reason: string;
    reference_id: string | null;
  }>(
    `SELECT amount, amount_cents, reason, reference_id FROM credit_transactions
     WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
    [userId],
  );
  return result.rows.map((row) => ({
    amount: Number(row.amount),
    amountCents: row.amount_cents === null ? null : Number(row.amount_cents),
    reason: row.reason,
    referenceId: row.reference_id,
  }));
}
