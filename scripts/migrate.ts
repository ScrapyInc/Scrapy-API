import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadConfig } from '../src/config.ts';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function migrate(): Promise<void> {
  const env = process.env;
  const config = loadConfig(env);

  const schemaPath = join(
    __dirname,
    '..',
    'src',
    'db',
    'service',
    'schema.sql',
  );
  const schema = readFileSync(schemaPath, 'utf-8');

  const pool = new Pool({
    connectionString: config.serviceDatabaseUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 30_000,
    ssl: config.serviceDatabaseUrl.includes('localhost')
      ? undefined
      : { rejectUnauthorized: true },
  });

  const client = await pool.connect();
  try {
    process.stdout.write('Applying service database schema...\n');
    await client.query(schema);
    process.stdout.write('Schema applied successfully.\n');
  } catch (error) {
    console.error('Migration failed:', error);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

migrate().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
