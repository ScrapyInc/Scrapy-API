import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import { loadConfig } from '../src/config.ts';

const { Pool } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function migrateSandbox(): Promise<void> {
  const config = loadConfig(process.env);
  if (!config.sandboxPayments) {
    throw new Error(
      'Sandbox payments are not enabled. Set PAYMENT_SANDBOX_ENABLED=true and SANDBOX_SERVICE_DATABASE_URL.'
    );
  }

  const migrationPath = join(
    __dirname,
    '..',
    'src',
    'db',
    'service',
    'migrations',
    '001_sandbox_payments.sql'
  );
  const migration = readFileSync(migrationPath, 'utf-8');

  const sandboxUrl = new URL(config.sandboxPayments.serviceDatabaseUrl);
  const local = ['localhost', '127.0.0.1', '::1'].includes(sandboxUrl.hostname);
  const pool = new Pool({
    connectionString: config.sandboxPayments.serviceDatabaseUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 30_000,
    ssl: local ? undefined : { rejectUnauthorized: true },
  });

  const client = await pool.connect();
  try {
    console.log('Applying sandbox payment migration...');
    await client.query(migration);
    console.log('Sandbox payment migration applied successfully.');
  } catch (error) {
    console.error('Sandbox migration failed:', error);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

migrateSandbox().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
