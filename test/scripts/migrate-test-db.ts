import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const RESET_SQL = `DROP TABLE IF EXISTS
  paddle_event_inbox,
  paddle_downgrades,
  paddle_upgrades,
  paddle_checkout_intents,
  user_subscriptions,
  google_attempts,
  user_sessions,
  pre_auth_contexts,
  google_identities,
  sandbox_payments,
  credit_transactions,
  credit_balances,
  api_keys,
  users,
  tiers
CASCADE;`;

async function migrateTestDatabases(): Promise<void> {
  loadEnvFile();

  const serviceDatabaseUrl = process.env.SERVICE_DATABASE_URL;
  if (!serviceDatabaseUrl) {
    throw new Error('SERVICE_DATABASE_URL is required');
  }

  const schemaPath = join(
    __dirname,
    '..',
    '..',
    'src',
    'db',
    'service',
    'schema.sql',
  );
  const schema = readFileSync(schemaPath, 'utf-8');

  const servicePool = new Pool({
    connectionString: serviceDatabaseUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 30_000,
    ssl: /(?:localhost|127\.0\.0\.1|\[::1\])/.test(serviceDatabaseUrl)
      ? undefined
      : { rejectUnauthorized: true },
  });

  process.stdout.write('Dropping the disposable service schema...\n');
  const client = await servicePool.connect();
  try {
    await client.query(RESET_SQL);
    process.stdout.write('Applying the fresh service schema...\n');
    await client.query(schema);
    process.stdout.write('Service database schema applied successfully.\n');
  } catch (error) {
    console.error('Service database migration failed:', error);
    throw error;
  } finally {
    client.release();
    await servicePool.end();
  }
}

function loadEnvFile(): void {
  const envPath = join(__dirname, '..', '..', '.env');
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
    process.stdout.write('Loaded env file\n');
  } catch {
    process.stdout.write('No env file found, using process.env\n');
  }
}

migrateTestDatabases().catch((error: unknown) => {
  console.error('Migration failed:', error);
  process.exit(1);
});
