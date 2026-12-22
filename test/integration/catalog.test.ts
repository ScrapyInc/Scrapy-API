import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFileSync } from 'node:fs';

import pg from 'pg';

import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { createMarketRegistry } from '../../src/contracts/markets.ts';
import { PgCatalog, readRankedKeywordLists, runSearch, type CatalogScope } from '../../src/db/catalog.ts';
import { assertLocalTestDatabase, createPool } from '../../src/db/pool.ts';
import { createLoggerFactory } from '../../src/logger/factory.ts';
import { createMemoryTransport } from '../../src/logger/transports/memory.ts';
import type { Logger } from '../../src/logger/types.ts';
import { PgRefreshStore } from '../../src/refresh/store.ts';
import { NAME_CANDIDATE_SQL, READY_VECTOR_PRODUCTS_SQL, nameCandidatesBatchSql } from '../../src/search/candidates.ts';
import { createHybridSearch } from '../../src/search/hybrid-search.ts';
import type { SourceBinding } from '../../src/contracts/markets.ts';
import { tokenize, normalizeQuery } from '../../src/search/score.ts';
import { createTestConfig } from '../fixtures/config.ts';
import { localTestDatabase, stopLocalTestDatabase } from './postgres-server.ts';
import { applyScraperSchema } from './scraper-schema.ts';

const RUN_ID = '00000000-0000-4000-8000-000000000010';
const CAMEL_CASE = /^[a-z][A-Za-z0-9]*$/;
const israel: CatalogScope = { country: 'IL', chainIds: ['carrefour', 'shufersal', 'victory'] };

after(async () => {
  await stopLocalTestDatabase();
});

test('search reads the scraper schema and returns scored camelCase rows', async () => {
  const databaseUrl = await localTestDatabase();
  assertLocalTestDatabase(databaseUrl);
  const pool = createPool(databaseUrl, 15_000);
  await applyScraperSchema(pool);
  await pool.query("ALTER TABLE public.products ADD COLUMN country_code text NOT NULL DEFAULT 'IL'");

  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();

  await seed(pool);
  const catalog = new PgCatalog(pool, logger);

  const sku = await runSearch(catalog, { queryType: 'sku', q: '0123' }, 10, israel);
  assert.deepEqual(sku.items.map((row) => [row.chainId, row.score]), [
    ['shufersal', 10000],
    ['victory', 10000],
  ]);
  assert.equal(sku.items[0]?.itemName, 'חלב טרי');
  assert.equal(await runSearch(catalog, { queryType: 'sku', q: '123' }, 10, israel).then((result) => result.items.length), 0);

  const names = await runSearch(catalog, { queryType: 'name', q: 'חלב' }, 10, israel);
  assert.equal(names.items.some((row) => row.itemCode === '999'), false);
  assert.equal(names.items.some((row) => row.itemCode === 'best'), true);
  assert.equal(names.items.length, 3);

  const keywordLists = await catalog.withSnapshot((reader) => readRankedKeywordLists(
    reader,
    { q: 'חלב טרי', alternativeQuery: 'חלב' },
    israel,
  ));
  assert.deepEqual(keywordLists.map(({ phrase, hits }) => [
    phrase,
    hits[0]?.product.chainId,
    hits[0]?.score,
  ]), [
    ['חלב טרי', 'shufersal', 9500],
    ['חלב', 'carrefour', 9500],
  ]);
  assert.ok(keywordLists[1]?.hits.some(({ product }) => product.chainId === 'victory'));
  assert.ok(keywordLists.every(({ hits }) => hits.every(({ product }) => product.itemCode !== '999')));

  const punctuation = await runSearch(catalog, { queryType: 'name', q: '!!!' }, 10, israel);
  assert.deepEqual(punctuation.items.map((row) => [row.itemCode, row.score]), [['555', 9500]]);

  const missingName = await runSearch(catalog, { queryType: 'sku', q: '0000' }, 10, israel);
  assert.equal(missingName.items.length, 1);
  assert.equal(missingName.items[0]?.itemName, null);
  assert.equal((await runSearch(catalog, { queryType: 'name', q: 'אין' }, 10, israel)).items.length, 0);

  for (const row of [...sku.items, ...names.items, ...punctuation.items]) {
    for (const key of Object.keys(row)) {
      assert.match(key, CAMEL_CASE, `unexpected response key ${key}`);
    }
    for (const key of ['runId', 'updatedAt', 'nameTokens', 'normalizedName', 'item_code', 'unit_of_measure_price']) {
      assert.equal(key in row, false, `leaked ${key}`);
    }
  }

  const carrefour = names.items.find((row) => row.chainId === 'carrefour');
  assert.equal(carrefour?.subchainId, '001');
  assert.equal(carrefour?.storeId, 'store-1');

  await pool.query(`ALTER TABLE public.products ADD COLUMN future_note text`);
  await pool.query(`UPDATE public.products SET future_note = 'hello' WHERE item_code = '0123'`);
  const added = await runSearch(catalog, { queryType: 'sku', q: '0123' }, 10, israel);
  assert.deepEqual(added.items.map((row) => row.futureNote), ['hello', 'hello']);

  const refresh = new PgRefreshStore(pool);
  const first = await refresh.admit(['shufersal', 'rami-levy']);
  const second = await refresh.admit(['rami-levy']);
  assert.ok('runId' in first);
  assert.ok('conflicts' in second);
  if ('conflicts' in second) assert.equal(second.conflicts[0]?.chainId, 'rami-levy');
  assert.ok('runId' in await refresh.admit(['yochananof']));

  if ('runId' in first) {
    await refresh.recordDispatch(first.runId, 'uncertain');
    const status = await refresh.getRun(first.runId, new Date(), 48);
    assert.equal(status?.dispatchState, 'UNCERTAIN');
    assert.equal(status?.status, 'PENDING');
    await pool.query(
      `UPDATE public.refresh_run_chains SET error_message = $2 WHERE run_id = $1`,
      [first.runId, 'failed bearer super-secret https://user:pass@example.com/file'],
    );
    await refresh.recordDispatch(first.runId, 'rejected');
    const failed = await refresh.getRun(first.runId, new Date(), 48);
    assert.equal(failed?.status, 'FAILED');
    assert.equal(failed?.dispatchState, 'REJECTED');
    const planted = failed?.chains[0]?.errorMessage ?? '';
    assert.match(planted, /bearer \[redacted\]/);
    assert.equal(planted.includes('super-secret'), false);
    assert.equal(planted.includes('user:pass'), false);
  }

  const chains = await refresh.listChains(new Date('2026-10-31T12:00:00.000Z'), 48);
  const quiet = chains.find((chain) => chain.id === 'keshet-teamim');
  assert.equal(quiet?.productCount, 0);
  assert.equal(quiet?.catalogUpdatedAt, null);
  assert.equal(quiet?.sourceUpdatedAt, null);
  assert.equal(quiet?.isStale, false);

  const raced = await Promise.all([refresh.admit(['victory']), refresh.admit(['victory'])]);
  assert.equal(raced.filter((outcome) => 'runId' in outcome).length, 1);
  assert.equal(raced.filter((outcome) => 'conflicts' in outcome).length, 1);

  await verifyScopedSearch(pool, catalog, logger, databaseUrl);
  await pool.end();
});

test('batched keyword candidates preserve scoping, predicates, and per-phrase ranking on real PG', async () => {
  const baseUrl = await localTestDatabase();
  const admin = new pg.Pool({ connectionString: baseUrl });
  const dbName = `supermarket_api_test_batch_${Math.floor(Math.random() * 100_000)}`;
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.end();
  }
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  const databaseUrl = url.toString();
  assertLocalTestDatabase(databaseUrl);
  const pool = createPool(databaseUrl, 15_000);
  await applyScraperSchema(pool);
  await pool.query("ALTER TABLE public.products ADD COLUMN country_code text NOT NULL DEFAULT 'IL'");

  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  const catalog = new PgCatalog(pool, logger);

  await pool.query(
    `INSERT INTO public.refresh_runs(id, origin, status, requested_chains, dispatch_state, started_at, finished_at)
     VALUES ($1, 'MANUAL', 'SUCCEEDED', '{shufersal,carrefour}', 'ACKNOWLEDGED', now(), now())`,
    [RUN_ID],
  );
  for (const chainId of ['shufersal', 'carrefour']) {
    await pool.query(
      `INSERT INTO public.refresh_run_chains(
         run_id, chain_id, status, attempt_count, successful_branch_count, product_count, started_at, finished_at)
       VALUES ($1, $2, 'SUCCEEDED', 1, 1, 2, now(), now())`,
      [RUN_ID, chainId],
    );
  }
  await pool.query(
    `INSERT INTO public.products(
       chain_id, item_code, item_name, manufacture_name, item_price, quantity, unit_qty,
       is_weighted, b_is_weighted, sample_count, subchain_id, store_id, updated_at, run_id, name_tokens)
     VALUES
       ('shufersal','K01','oat milk','Oatly','10.90','60','מיליליטר','0','0',1,null,null,now(),$1,ARRAY['oat','milk']),
       ('shufersal','K02','barista oat drink','Oatly','14.50','60','מיליליטר','0','0',1,null,null,now(),$1,ARRAY['barista','oat','drink']),
       ('carrefour','K03','oat milk barista','Oatly','13.20','60','מיליליטר','0','0',1,null,null,now(),$1,ARRAY['oat','milk','barista']),
       ('carrefour','K04','milk chocolate','Milka','8.00','60','מיליליטר','0','0',1,null,null,now(),$1,ARRAY['milk','chocolate'])
    `,
    [RUN_ID],
  );

  try {
    const codes = (hits: { product: { chainId: string; itemCode: string } }[] | undefined) =>
      (hits ?? []).map(({ product }) => [product.chainId, product.itemCode]).sort();

    // Parity: batched per-phrase lists match individual lookups on real PG.
    const batched = await catalog.withSnapshot((reader) =>
      readRankedKeywordLists(reader, { q: 'oat milk', alternativeQuery: 'barista' }, israel));
    const individualOat = await catalog.withSnapshot((reader) =>
      readRankedKeywordLists(reader, { q: 'oat milk' }, israel));
    const individualBarista = await catalog.withSnapshot((reader) =>
      readRankedKeywordLists(reader, { q: 'barista' }, israel));

    assert.deepEqual(batched.map(({ phrase }) => phrase), ['oat milk', 'barista']);
    assert.deepEqual(codes(batched[0]?.hits), codes(individualOat[0]?.hits));
    assert.deepEqual(codes(batched[1]?.hits), codes(individualBarista[0]?.hits));

    // Empty group: a phrase with no match keeps an entry with no hits.
    const empty = await catalog.withSnapshot((reader) =>
      readRankedKeywordLists(reader, { q: 'zzz-no-match', alternativeQuery: 'barista' }, israel));
    assert.equal(empty[0]?.hits.length, 0);
    assert.equal(empty[1]?.hits.length, individualBarista[0]?.hits.length);

    // Repeated group: a product matching both phrases ('oat milk barista') appears in each.
    assert.ok(batched[0]?.hits.some(({ product }) => product.itemCode === 'K03'));
    assert.ok(batched[1]?.hits.some(({ product }) => product.itemCode === 'K03'));

    // Exact SKU lookup is unaffected by keyword batching.
    const sku = await runSearch(catalog, { queryType: 'sku', q: 'K01' }, 10, israel);
    assert.deepEqual(sku.items.map((row) => [row.chainId, row.itemCode, row.score]), [
      ['shufersal', 'K01', 10000],
    ]);

    // Plan review: one statement, no early cutoff (Limit), products scanned.
    const phrases = ['oat milk', 'barista'];
    const planValues: unknown[] = [israel.country, israel.chainIds];
    for (const phrase of phrases) {
      planValues.push(phrase.trim(), normalizeQuery(phrase.trim()), tokenize(phrase.trim()));
    }
    const explain = await pool.query(`EXPLAIN ${nameCandidatesBatchSql(phrases.length)}`, planValues);
    const plan = explain.rows.map((row) => (row as { 'QUERY PLAN'?: string })['QUERY PLAN'] ?? '').join('\n');
    assert.ok(plan.length > 0, 'EXPLAIN returned a plan');
    assert.equal(/\bLimit\b/.test(plan), false, 'batch plan must not apply an early cutoff');
    assert.ok(/products/.test(plan), 'batch plan scans public.products');
  } finally {
    await pool.end();
  }
});

async function verifyScopedSearch(
  pool: ReturnType<typeof createPool>,
  catalog: PgCatalog,
  logger: Logger,
  databaseUrl: string,
): Promise<void> {
  const fixture = readFileSync(new URL('../fixtures/scoped-catalog.sql', import.meta.url), 'utf8');
  for (const statement of fixture.split(';').map((sql) => sql.trim()).filter(Boolean)) {
    if (statement.includes('$1')) {
      await pool.query(statement, [RUN_ID]);
    } else {
      await pool.query(statement);
    }
  }

  const markets = createMarketRegistry([
    { country: 'IL', kind: 'local', adapterId: 'catalog', enabled: true, chainIds: ['shufersal'] },
    { country: 'ES', kind: 'local', adapterId: 'catalog', enabled: true, chainIds: ['carrefour-es'] },
  ]);
  const config = loadConfig({
    DATABASE_URL: databaseUrl,
    SERVICE_DATABASE_URL: databaseUrl,
    REDIS_URL: 'redis://localhost:6379',
    API_KEY_PEPPER: 'test-pepper-32-characters-minimum-length',
    AUTH_RATE_LIMIT_KEY_SECRET: 'test-rate-limit-key-32-characters-minimum',
    GOOGLE_CLIENT_ID: 'test-google-client-id',
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
    GOOGLE_OAUTH_FLOW_KEY: 'a'.repeat(64),
  });
  const app = buildApp({ config, logger, catalog, searchConfig: { markets, chainShortlistCap: 1 } });
  try {
    const sku = await app.inject('/v1/search?country=es&queryType=sku&q=00123');
    assert.equal(sku.statusCode, 200);
    assert.deepEqual(sku.json().map(({ chainId, itemCode, countryCode, score }: Record<string, unknown>) =>
      [chainId, itemCode, countryCode, score]), [['carrefour-es', '00123', 'ES', 10000]]);

    const scopedCandidates = await catalog.withSnapshot((reader) =>
      reader.findNameCandidates('oat milk', { country: 'ES', chainIds: ['shufersal', 'carrefour-es'] }));
    assert.deepEqual(scopedCandidates.map((row) => row.chainId), ['carrefour-es']);
    await pool.query(`
      CREATE TABLE public.fixture_ready_embeddings (
        document_id bigint PRIMARY KEY, chain_id text, item_code text, country_code text
      );
      CREATE VIEW public.ready_product_embeddings AS SELECT * FROM public.fixture_ready_embeddings;
      INSERT INTO public.fixture_ready_embeddings VALUES
        (9007199254740993, 'carrefour-es', '00123', 'ES'),
        (2, 'fixture-es', '00123', 'ES'),
        (3, 'shufersal', '00123', 'IL'),
        (4, 'shufersal', '00123', 'ES'),
        (5, 'carrefour-es', 'missing', 'ES');
    `);
    const documentIds = ['2', '5', '9007199254740993', '3', '4', '999'];
    const resolveHits = (chainIds: string[]) => catalog.withSnapshot((reader) =>
      reader.findByDocumentIds(documentIds, { country: 'ES', chainIds }));
    const mixed = await resolveHits(['carrefour-es', 'fixture-es', 'shufersal']);
    assert.deepEqual(mixed.map(({ chainId }) => chainId), ['fixture-es', 'carrefour-es']);
    const enabled = await resolveHits(['carrefour-es']);
    assert.deepEqual(enabled.map(({ chainId }) => chainId), ['carrefour-es']);
    const israeliSku = await runSearch(catalog, { queryType: 'sku', q: '00123' }, 10, israel);
    assert.deepEqual(israeliSku.items.map((row) => row.chainId), ['shufersal']);
  } finally {
    await app.close();
  }
}

async function seed(pool: { query: (sql: string, values?: unknown[]) => Promise<unknown> }): Promise<void> {
  await pool.query(
    `INSERT INTO public.refresh_runs(id, origin, status, requested_chains, dispatch_state, started_at, finished_at)
     VALUES ($1, 'MANUAL', 'SUCCEEDED', '{carrefour,shufersal,victory}', 'ACKNOWLEDGED', now(), now())`,
    [RUN_ID],
  );
  for (const chainId of ['carrefour', 'shufersal', 'victory']) {
    await pool.query(
      `INSERT INTO public.refresh_run_chains(
         run_id, chain_id, status, attempt_count, successful_branch_count, product_count, started_at, finished_at)
       VALUES ($1, $2, 'SUCCEEDED', 1, 1, 2, now(), now())`,
      [RUN_ID, chainId],
    );
  }
  await insertProduct(pool, { chainId: 'shufersal', itemCode: '0123', itemName: 'חלב טרי' });
  await insertProduct(pool, { chainId: 'victory', itemCode: '0123', itemName: 'חלב' });
  await insertProduct(pool, { chainId: 'shufersal', itemCode: '999', itemName: 'לחם', manufactureName: 'חלב' });
  await insertProduct(pool, {
    chainId: 'carrefour',
    itemCode: 'best',
    itemName: 'חלב',
    subchainId: '001',
    storeId: 'store-1',
  });
  await insertProduct(pool, { chainId: 'shufersal', itemCode: '555', itemName: '!!!', nameTokens: [] });
  await insertProduct(pool, { chainId: 'shufersal', itemCode: '0000', itemName: null, nameTokens: [] });
}

async function insertProduct(
  pool: { query: (sql: string, values?: unknown[]) => Promise<unknown> },
  product: {
    chainId: string;
    itemCode: string;
    itemName: string | null;
    manufactureName?: string | null;
    subchainId?: string | null;
    storeId?: string | null;
    nameTokens?: string[];
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO public.products(
       chain_id, item_code, item_name, manufacture_name, item_price, quantity, unit_qty,
       is_weighted, b_is_weighted, sample_count, subchain_id, store_id, updated_at, run_id, name_tokens)
     VALUES ($1,$2,$3,$4,'10.90','60','מיליליטר','0','0',1,$5,$6,now(),$7,$8)`,
    [
      product.chainId,
      product.itemCode,
      product.itemName,
      product.manufactureName ?? null,
      product.subchainId ?? null,
      product.storeId ?? null,
      RUN_ID,
      product.nameTokens ?? tokenize(product.itemName ?? ''),
    ],
  );
}

// --- Task 1: snapshot reuse validation and sequential baseline ---

const SNAPSHOT_DB_NAME = 'supermarket_api_test_catalog_t1';
const SNAPSHOT_CHAIN = 'shufersal';
const SNAPSHOT_PHRASE = 'oat milk';
const SNAPSHOT_DOCUMENT_IDS = ['9101', '9102'];
const SNAPSHOT_RUN_V1 = '00000000-0000-4000-8000-000000000101';
const SNAPSHOT_RUN_V2 = '00000000-0000-4000-8000-000000000102';
const SNAPSHOT_REPEATS = 5;
const SNAPSHOT_COST_SAMPLES = 100;

// Same column order as Scrapy-Scraper's publication _INSERT statement.
const CATALOG_INSERT_COLUMNS = [
  'country_code', 'chain_id',
  'price_update_time', 'item_code', 'last_sale_date_time', 'item_type', 'item_name',
  'manufacture_name', 'manufacture_country', 'manufacture_item_description', 'unit_qty',
  'quantity', 'unit_of_measure', 'b_is_weighted', 'qty_in_package', 'item_price',
  'unit_of_measure_price', 'allow_discount', 'item_status', 'is_weighted',
  'sample_count', 'subchain_id', 'store_id', 'name_tokens', 'updated_at', 'run_id',
] as const;
const CATALOG_INSERT_SQL = `INSERT INTO public.products (${CATALOG_INSERT_COLUMNS.join(', ')}) ` +
  `VALUES (${CATALOG_INSERT_COLUMNS.map((_, index) => `$${index + 1}`).join(', ')})`;

interface CatalogProductInput {
  chainId: string;
  itemCode: string;
  itemName: string;
  manufactureName: string;
  itemPrice: string;
  quantity: string;
  unitQty: string;
  runId: string;
}

interface CatalogVersionRow {
  chainId: string;
  itemCode: string;
  itemName: string | null;
  itemPrice: string;
}

interface CatalogVersion {
  label: string;
  prices: Readonly<Record<'A1' | 'A2', string>>;
  runId: string;
}

const SNAPSHOT_V1: CatalogVersion = {
  label: 'v1',
  prices: { A1: '10.00', A2: '11.00' },
  runId: SNAPSHOT_RUN_V1,
};
const SNAPSHOT_V2: CatalogVersion = {
  label: 'v2',
  prices: { A1: '20.00', A2: '21.00' },
  runId: SNAPSHOT_RUN_V2,
};

interface SnapshotReadOutcome {
  firstSnapshot: string;
  secondSnapshot: string;
  equal: boolean;
  reused: boolean;
  reread: boolean;
  firstKeywords: CatalogVersionRow[];
  keywordsUsed: CatalogVersionRow[];
  vectors: CatalogVersionRow[];
}

interface GuardMetrics {
  comparisons: number;
  reused: number;
  rereads: number;
  falseMismatches: number;
  necessaryMismatches: number;
  staleReuse: number;
  errors: number;
}

interface ReferenceRows {
  keywords: CatalogVersionRow[];
  vectors: CatalogVersionRow[];
}

let snapshotDatabase: Promise<string> | undefined;

function snapshotFixtureDatabase(): Promise<string> {
  snapshotDatabase ??= provisionSnapshotFixtureDatabase();
  return snapshotDatabase;
}

async function provisionSnapshotFixtureDatabase(): Promise<string> {
  const baseUrl = await localTestDatabase();
  const admin = new pg.Pool({ connectionString: baseUrl });
  try {
    await admin.query(`CREATE DATABASE ${SNAPSHOT_DB_NAME}`);
  } finally {
    await admin.end();
  }
  const url = new URL(baseUrl);
  url.pathname = `/${SNAPSHOT_DB_NAME}`;
  const databaseUrl = url.toString();
  assertLocalTestDatabase(databaseUrl);
  const pool = createPool(databaseUrl, 15_000);
  try {
    await applyScraperSchema(pool);
    await pool.query("ALTER TABLE public.products ADD COLUMN country_code text NOT NULL DEFAULT 'IL'");
    await pool.query('ALTER TABLE public.chains ADD COLUMN country_code text');
    await pool.query(`
      CREATE TABLE public.fixture_ready_embeddings (
        document_id bigint PRIMARY KEY, chain_id text, item_code text, country_code text
      );
      CREATE VIEW public.ready_product_embeddings AS SELECT * FROM public.fixture_ready_embeddings;
      CREATE TABLE public.task1_unrelated (id integer PRIMARY KEY, note text NOT NULL);
      INSERT INTO public.task1_unrelated VALUES (1, 'initial');
    `);
  } finally {
    await pool.end();
  }
  return databaseUrl;
}

async function insertCatalogProduct(client: pg.Client, product: CatalogProductInput): Promise<void> {
  await client.query(CATALOG_INSERT_SQL, [
    'IL',
    product.chainId,
    null,
    product.itemCode,
    null,
    null,
    product.itemName,
    product.manufactureName,
    null,
    null,
    product.unitQty,
    product.quantity,
    null,
    '0',
    null,
    product.itemPrice,
    null,
    null,
    null,
    '0',
    1,
    '001',
    'store-1',
    tokenize(product.itemName),
    new Date(),
    product.runId,
  ]);
}

async function insertSnapshotProducts(client: pg.Client, version: CatalogVersion): Promise<void> {
  await insertCatalogProduct(client, {
    chainId: SNAPSHOT_CHAIN,
    itemCode: 'A1',
    itemName: 'oat milk',
    manufactureName: 'Oatly',
    itemPrice: version.prices.A1,
    quantity: '1',
    unitQty: 'L',
    runId: version.runId,
  });
  await insertCatalogProduct(client, {
    chainId: SNAPSHOT_CHAIN,
    itemCode: 'A2',
    itemName: 'barista oat milk',
    manufactureName: 'Oatly',
    itemPrice: version.prices.A2,
    quantity: '1',
    unitQty: 'L',
    runId: version.runId,
  });
}

async function resetSnapshotCatalog(client: pg.Client, version: CatalogVersion): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(`
      UPDATE public.chains
      SET current_run_id = NULL, catalog_updated_at = NULL, source_updated_at = NULL, product_count = 0
    `);
    await client.query('DELETE FROM public.fixture_ready_embeddings');
    await client.query('DELETE FROM public.products');
    await client.query('DELETE FROM public.chain_leases');
    await client.query('DELETE FROM public.schedule_claims');
    await client.query('DELETE FROM public.refresh_run_chains');
    await client.query('DELETE FROM public.refresh_runs');
    await client.query("UPDATE public.chains SET country_code = 'IL'");
    await client.query(
      `INSERT INTO public.refresh_runs(id, origin, status, requested_chains, dispatch_state, started_at)
       VALUES ($1, 'MANUAL', 'RUNNING', '{shufersal}', 'ACKNOWLEDGED', now()),
              ($2, 'MANUAL', 'RUNNING', '{shufersal}', 'ACKNOWLEDGED', now())`,
      [SNAPSHOT_RUN_V1, SNAPSHOT_RUN_V2],
    );
    await client.query(
      `INSERT INTO public.refresh_run_chains(
         run_id, chain_id, status, attempt_count, successful_branch_count, product_count, started_at)
       VALUES ($1, $3, 'RUNNING', 1, 0, 0, now()), ($2, $3, 'RUNNING', 1, 0, 0, now())`,
      [SNAPSHOT_RUN_V1, SNAPSHOT_RUN_V2, SNAPSHOT_CHAIN],
    );
    await client.query(`
      INSERT INTO public.fixture_ready_embeddings(document_id, chain_id, item_code, country_code)
      VALUES ('9101', 'shufersal', 'A1', 'IL'), ('9102', 'shufersal', 'A2', 'IL')
    `);
    await insertSnapshotProducts(client, version);
    await client.query(
      `UPDATE public.chains
       SET current_run_id = $1, catalog_updated_at = now(), source_updated_at = now(), product_count = 2
       WHERE id = $2`,
      [version.runId, SNAPSHOT_CHAIN],
    );
    await client.query("UPDATE public.task1_unrelated SET note = 'initial' WHERE id = 1");
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function beginCatalogReplacement(client: pg.Client, version: CatalogVersion): Promise<void> {
  await client.query('BEGIN');
  await client.query('SELECT id FROM public.chains WHERE id = $1 FOR NO KEY UPDATE', [SNAPSHOT_CHAIN]);
  await client.query('DELETE FROM public.products WHERE chain_id = $1', [SNAPSHOT_CHAIN]);
  await insertCatalogProduct(client, {
    chainId: SNAPSHOT_CHAIN,
    itemCode: 'A1',
    itemName: 'oat milk',
    manufactureName: 'Oatly',
    itemPrice: version.prices.A1,
    quantity: '1',
    unitQty: 'L',
    runId: version.runId,
  });
  await insertCatalogProduct(client, {
    chainId: SNAPSHOT_CHAIN,
    itemCode: 'A2',
    itemName: 'barista oat milk',
    manufactureName: 'Oatly',
    itemPrice: version.prices.A2,
    quantity: '1',
    unitQty: 'L',
    runId: version.runId,
  });
  await client.query(
    `UPDATE public.refresh_run_chains
     SET status = 'SUCCEEDED', attempt_count = 1, successful_branch_count = 1, product_count = 2,
         source_updated_at = now(), started_at = coalesce(started_at, now()), finished_at = now()
     WHERE run_id = $1 AND chain_id = $2`,
    [version.runId, SNAPSHOT_CHAIN],
  );
  await client.query(
    `UPDATE public.chains
     SET current_run_id = $1, catalog_updated_at = now(), source_updated_at = now(), product_count = 2
     WHERE id = $2`,
    [version.runId, SNAPSHOT_CHAIN],
  );
}

async function withSnapshotTransaction<T>(
  client: pg.Client,
  fn: (client: pg.Client, snapshot: string) => Promise<T>,
): Promise<{ snapshot: string; value: T }> {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    const result = await client.query<{ snapshot: string }>('SELECT pg_current_snapshot()::text AS snapshot');
    const snapshot = result.rows[0]?.snapshot;
    assert.ok(snapshot, 'pg_current_snapshot() returned no snapshot');
    const value = await fn(client, snapshot);
    await client.query('COMMIT');
    return { snapshot, value };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function withPlainSnapshotTransaction<T>(client: pg.Client, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    const value = await fn(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

function catalogRow(row: {
  chain_id: string;
  item_code: string;
  item_name: string | null;
  item_price: string;
}): CatalogVersionRow {
  return {
    chainId: row.chain_id,
    itemCode: row.item_code,
    itemName: row.item_name,
    itemPrice: row.item_price,
  };
}

function compareCatalogRows(left: CatalogVersionRow, right: CatalogVersionRow): number {
  return left.chainId.localeCompare(right.chainId) || left.itemCode.localeCompare(right.itemCode);
}

async function queryKeywordRows(client: pg.Client, phrase: string): Promise<CatalogVersionRow[]> {
  const result = await client.query<{
    chain_id: string;
    item_code: string;
    item_name: string | null;
    item_price: string;
  }>(
    NAME_CANDIDATE_SQL,
    [phrase.trim(), normalizeQuery(phrase), tokenize(phrase), 'IL', [SNAPSHOT_CHAIN]],
  );
  return result.rows.map(catalogRow).sort(compareCatalogRows);
}

async function queryVectorRows(client: pg.Client, documentIds: readonly string[]): Promise<CatalogVersionRow[]> {
  const result = await client.query<{
    chain_id: string;
    item_code: string;
    item_name: string | null;
    item_price: string;
  }>(
    READY_VECTOR_PRODUCTS_SQL,
    [documentIds, 'IL', [SNAPSHOT_CHAIN]],
  );
  return result.rows.map(catalogRow).sort(compareCatalogRows);
}

async function runGuardedSnapshotRead(
  keywordClient: pg.Client,
  resolutionClient: pg.Client,
  phrase: string,
  documentIds: readonly string[],
  between: () => Promise<void>,
): Promise<SnapshotReadOutcome> {
  const first = await withSnapshotTransaction(keywordClient, (client) => queryKeywordRows(client, phrase));
  await between();
  const second = await withSnapshotTransaction(resolutionClient, async (client, snapshot) => {
    const vectors = await queryVectorRows(client, documentIds);
    if (snapshot === first.snapshot) {
      return { vectors, keywordsUsed: first.value, equal: true, reread: false };
    }
    return { vectors, keywordsUsed: await queryKeywordRows(client, phrase), equal: false, reread: true };
  });
  return {
    firstSnapshot: first.snapshot,
    secondSnapshot: second.snapshot,
    equal: second.value.equal,
    reused: second.value.equal,
    reread: second.value.reread,
    firstKeywords: first.value,
    keywordsUsed: second.value.keywordsUsed,
    vectors: second.value.vectors,
  };
}

async function readSingleSnapshotReference(
  client: pg.Client,
  phrase: string,
  documentIds: readonly string[],
): Promise<ReferenceRows> {
  return withPlainSnapshotTransaction(client, async (reader) => ({
    keywords: await queryKeywordRows(reader, phrase),
    vectors: await queryVectorRows(reader, documentIds),
  }));
}

function catalogPrices(rows: readonly CatalogVersionRow[]): Record<string, string> {
  return Object.fromEntries([...rows].sort(compareCatalogRows).map((row) => [row.itemCode, row.itemPrice]));
}

function recordGuardOutcome(
  metrics: GuardMetrics,
  outcome: SnapshotReadOutcome,
  reference: ReferenceRows,
): void {
  metrics.comparisons += 1;
  if (outcome.reused) metrics.reused += 1;
  else metrics.rereads += 1;
  const firstPrices = JSON.stringify(catalogPrices(outcome.firstKeywords));
  const usedPrices = JSON.stringify(catalogPrices(outcome.keywordsUsed));
  const vectorPrices = JSON.stringify(catalogPrices(outcome.vectors));
  const referenceKeywords = JSON.stringify(catalogPrices(reference.keywords));
  const referenceVectors = JSON.stringify(catalogPrices(reference.vectors));
  if (outcome.equal && outcome.reread) metrics.errors += 1;
  if (!outcome.equal) {
    if (firstPrices === usedPrices) metrics.falseMismatches += 1;
    else metrics.necessaryMismatches += 1;
  }
  if (usedPrices !== vectorPrices || usedPrices !== referenceKeywords || vectorPrices !== referenceVectors) {
    metrics.staleReuse += 1;
  }
}

function summarize(samples: readonly number[]): {
  samples: number;
  p50: number;
  p95: number;
  min: number;
  max: number;
} {
  const sorted = [...samples].sort((left, right) => left - right);
  const pick = (percentile: number): number => {
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1));
    return sorted[index] ?? 0;
  };
  return {
    samples: sorted.length,
    p50: pick(50),
    p95: pick(95),
    min: sorted[0] ?? 0,
    max: sorted[sorted.length - 1] ?? 0,
  };
}

function round(value: number, digits = 3): number {
  return Number(value.toFixed(digits));
}

function roundedSummary(samples: readonly number[]): {
  samples: number;
  p50: number;
  p95: number;
  min: number;
  max: number;
} {
  const summary = summarize(samples);
  return {
    samples: summary.samples,
    p50: round(summary.p50),
    p95: round(summary.p95),
    min: round(summary.min),
    max: round(summary.max),
  };
}

test('snapshot guard preserves repeatable-read visibility on two real clients', async () => {
  const databaseUrl = await snapshotFixtureDatabase();
  const readerA = new pg.Client({ connectionString: databaseUrl });
  const readerB = new pg.Client({ connectionString: databaseUrl });
  const writer = new pg.Client({ connectionString: databaseUrl });
  const reference = new pg.Client({ connectionString: databaseUrl });
  await Promise.all([readerA.connect(), readerB.connect(), writer.connect(), reference.connect()]);
  try {
    const pidRows = await Promise.all([
      readerA.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
      readerB.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
    ]);
    assert.ok(pidRows[0].rows[0]?.pid && pidRows[1].rows[0]?.pid);
    assert.notEqual(pidRows[0].rows[0].pid, pidRows[1].rows[0].pid, 'guard reads must use two backends');

    const metrics: GuardMetrics = {
      comparisons: 0,
      reused: 0,
      rereads: 0,
      falseMismatches: 0,
      necessaryMismatches: 0,
      staleReuse: 0,
      errors: 0,
    };

    for (let repeat = 0; repeat < SNAPSHOT_REPEATS; repeat += 1) {
      // Stable data: equal snapshots reuse the first read.
      await resetSnapshotCatalog(reference, SNAPSHOT_V1);
      const stable = await runGuardedSnapshotRead(readerA, readerB, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS, async () => undefined);
      assert.equal(stable.equal, true);
      assert.equal(stable.reused, true);
      assert.equal(stable.reread, false);
      assert.equal(stable.firstSnapshot, stable.secondSnapshot);
      assert.deepEqual(catalogPrices(stable.keywordsUsed), SNAPSHOT_V1.prices);
      assert.deepEqual(catalogPrices(stable.vectors), SNAPSHOT_V1.prices);
      const stableReference = await readSingleSnapshotReference(reference, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS);
      assert.deepEqual(catalogPrices(stableReference.keywords), SNAPSHOT_V1.prices);
      assert.deepEqual(catalogPrices(stableReference.vectors), SNAPSHOT_V1.prices);
      recordGuardOutcome(metrics, stable, stableReference);

      // Unrelated commit: snapshot changes conservatively even though catalog rows do not.
      await resetSnapshotCatalog(reference, SNAPSHOT_V1);
      const unrelated = await runGuardedSnapshotRead(
        readerA, readerB, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS,
        async () => { await writer.query("UPDATE public.task1_unrelated SET note = $1 WHERE id = 1", [`unrelated-${repeat}`]); },
      );
      assert.equal(unrelated.equal, false);
      assert.equal(unrelated.reused, false);
      assert.equal(unrelated.reread, true);
      assert.deepEqual(catalogPrices(unrelated.firstKeywords), SNAPSHOT_V1.prices);
      assert.deepEqual(catalogPrices(unrelated.keywordsUsed), SNAPSHOT_V1.prices);
      assert.deepEqual(catalogPrices(unrelated.vectors), SNAPSHOT_V1.prices);
      const unrelatedReference = await readSingleSnapshotReference(reference, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS);
      recordGuardOutcome(metrics, unrelated, unrelatedReference);

      // In-flight replacement across both reads: both snapshots see pre-publication rows.
      await resetSnapshotCatalog(reference, SNAPSHOT_V1);
      await beginCatalogReplacement(writer, SNAPSHOT_V2);
      const inFlight = await runGuardedSnapshotRead(readerA, readerB, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS, async () => undefined);
      assert.equal(inFlight.equal, true);
      assert.equal(inFlight.reused, true);
      assert.deepEqual(catalogPrices(inFlight.keywordsUsed), SNAPSHOT_V1.prices);
      assert.deepEqual(catalogPrices(inFlight.vectors), SNAPSHOT_V1.prices);
      const inFlightReference = await readSingleSnapshotReference(reference, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS);
      assert.deepEqual(catalogPrices(inFlightReference.keywords), SNAPSHOT_V1.prices);
      recordGuardOutcome(metrics, inFlight, inFlightReference);
      await writer.query('COMMIT');
      const afterCommit = await runGuardedSnapshotRead(readerA, readerB, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS, async () => undefined);
      assert.equal(afterCommit.equal, true);
      assert.deepEqual(catalogPrices(afterCommit.keywordsUsed), SNAPSHOT_V2.prices);
      assert.deepEqual(catalogPrices(afterCommit.vectors), SNAPSHOT_V2.prices);
      const afterReference = await readSingleSnapshotReference(reference, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS);
      assert.deepEqual(catalogPrices(afterReference.keywords), SNAPSHOT_V2.prices);
      recordGuardOutcome(metrics, afterCommit, afterReference);

      // A writer that starts (but does not commit) after the keyword read leaves the
      // visibility snapshot unchanged (its new xid is not visible in either snapshot),
      // so reuse is safe; once it commits, later snapshots must change.
      await resetSnapshotCatalog(reference, SNAPSHOT_V1);
      const startsBetween = await runGuardedSnapshotRead(
        readerA, readerB, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS,
        async () => { await beginCatalogReplacement(writer, SNAPSHOT_V2); },
      );
      assert.equal(startsBetween.equal, true);
      assert.equal(startsBetween.reused, true);
      assert.equal(startsBetween.reread, false);
      assert.deepEqual(catalogPrices(startsBetween.firstKeywords), SNAPSHOT_V1.prices);
      assert.deepEqual(catalogPrices(startsBetween.keywordsUsed), SNAPSHOT_V1.prices);
      assert.deepEqual(catalogPrices(startsBetween.vectors), SNAPSHOT_V1.prices);
      const startsBetweenReference = await readSingleSnapshotReference(reference, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS);
      assert.deepEqual(catalogPrices(startsBetweenReference.keywords), SNAPSHOT_V1.prices);
      recordGuardOutcome(metrics, startsBetween, startsBetweenReference);
      await writer.query('COMMIT');
      const afterBetweenCommit = await runGuardedSnapshotRead(readerA, readerB, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS, async () => undefined);
      assert.equal(afterBetweenCommit.reread, false);
      assert.deepEqual(catalogPrices(afterBetweenCommit.keywordsUsed), SNAPSHOT_V2.prices);
      assert.deepEqual(catalogPrices(afterBetweenCommit.vectors), SNAPSHOT_V2.prices);
      const betweenReference = await readSingleSnapshotReference(reference, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS);
      assert.deepEqual(catalogPrices(betweenReference.keywords), SNAPSHOT_V2.prices);
      recordGuardOutcome(metrics, afterBetweenCommit, betweenReference);

      // Production-like replacement committed between reads: stale keyword rows are never reused.
      await resetSnapshotCatalog(reference, SNAPSHOT_V1);
      const replacement = await runGuardedSnapshotRead(
        readerA, readerB, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS,
        async () => {
          await beginCatalogReplacement(writer, SNAPSHOT_V2);
          await writer.query('COMMIT');
        },
      );
      assert.equal(replacement.equal, false);
      assert.equal(replacement.reused, false);
      assert.equal(replacement.reread, true);
      assert.deepEqual(catalogPrices(replacement.firstKeywords), SNAPSHOT_V1.prices);
      assert.deepEqual(catalogPrices(replacement.keywordsUsed), SNAPSHOT_V2.prices);
      assert.deepEqual(catalogPrices(replacement.vectors), SNAPSHOT_V2.prices);
      const replacementReference = await readSingleSnapshotReference(reference, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS);
      assert.deepEqual(catalogPrices(replacementReference.keywords), SNAPSHOT_V2.prices);
      assert.deepEqual(catalogPrices(replacementReference.vectors), SNAPSHOT_V2.prices);
      recordGuardOutcome(metrics, replacement, replacementReference);

      // Replacement already in flight at the first snapshot, committed before the second.
      await resetSnapshotCatalog(reference, SNAPSHOT_V1);
      await beginCatalogReplacement(writer, SNAPSHOT_V2);
      const commitBetween = await runGuardedSnapshotRead(
        readerA, readerB, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS,
        async () => { await writer.query('COMMIT'); },
      );
      assert.equal(commitBetween.equal, false);
      assert.equal(commitBetween.reused, false);
      assert.deepEqual(catalogPrices(commitBetween.firstKeywords), SNAPSHOT_V1.prices);
      assert.deepEqual(catalogPrices(commitBetween.keywordsUsed), SNAPSHOT_V2.prices);
      assert.deepEqual(catalogPrices(commitBetween.vectors), SNAPSHOT_V2.prices);
      const commitBetweenReference = await readSingleSnapshotReference(reference, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS);
      assert.deepEqual(catalogPrices(commitBetweenReference.keywords), SNAPSHOT_V2.prices);
      recordGuardOutcome(metrics, commitBetween, commitBetweenReference);
    }

    // Direct UPDATE committed between reads is also detected.
    await resetSnapshotCatalog(reference, SNAPSHOT_V2);
    const directUpdate = await runGuardedSnapshotRead(
      readerA, readerB, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS,
      async () => {
        await writer.query("UPDATE public.products SET item_price = '30.00' WHERE chain_id = $1 AND item_code = 'A1'", [SNAPSHOT_CHAIN]);
      },
    );
    assert.equal(directUpdate.equal, false);
    assert.equal(directUpdate.reread, true);
    assert.deepEqual(catalogPrices(directUpdate.firstKeywords), SNAPSHOT_V2.prices);
    assert.deepEqual(catalogPrices(directUpdate.keywordsUsed), { A1: '30.00', A2: SNAPSHOT_V2.prices.A2 });
    assert.deepEqual(catalogPrices(directUpdate.vectors), { A1: '30.00', A2: SNAPSHOT_V2.prices.A2 });
    const directReference = await readSingleSnapshotReference(reference, SNAPSHOT_PHRASE, SNAPSHOT_DOCUMENT_IDS);
    assert.deepEqual(catalogPrices(directReference.keywords), { A1: '30.00', A2: SNAPSHOT_V2.prices.A2 });
    recordGuardOutcome(metrics, directUpdate, directReference);

    assert.equal(metrics.staleReuse, 0, 'guard reused rows that did not match the resolution snapshot reference');
    assert.equal(metrics.errors, 0);
    assert.deepEqual(metrics, {
      comparisons: SNAPSHOT_REPEATS * 8 + 1,
      reused: SNAPSHOT_REPEATS * 5,
      rereads: SNAPSHOT_REPEATS * 3 + 1,
      falseMismatches: SNAPSHOT_REPEATS,
      necessaryMismatches: SNAPSHOT_REPEATS * 2 + 1,
      staleReuse: 0,
      errors: 0,
    });

    // Snapshot query cost measured inside repeatable-read transactions on both clients.
    const snapshotSamples: number[] = [];
    const selectSamples: number[] = [];
    for (const client of [readerA, readerB]) {
      for (let warmup = 0; warmup < 5; warmup += 1) {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await client.query('SELECT pg_current_snapshot()::text');
        await client.query('COMMIT');
      }
      for (let index = 0; index < SNAPSHOT_COST_SAMPLES; index += 1) {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        const start = performance.now();
        await client.query('SELECT pg_current_snapshot()::text');
        snapshotSamples.push((performance.now() - start) * 1000);
        await client.query('COMMIT');

        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        const selectStart = performance.now();
        await client.query('SELECT 1');
        selectSamples.push((performance.now() - selectStart) * 1000);
        await client.query('COMMIT');
      }
    }

    await resetSnapshotCatalog(reference, SNAPSHOT_V1);
    const costPhrases = ['oat milk', 'barista'];
    const costDocumentIds = [['9101'], ['9102']];
    const singleSnapshotCosts: number[] = [];
    const guardedStableCosts: number[] = [];
    const guardedMismatchCosts: number[] = [];
    for (let warmup = 0; warmup < 5; warmup += 1) {
      await measureSingleSnapshotLocalMs(readerA, costPhrases, costDocumentIds);
      await measureGuardedLocalMs(readerA, readerB, costPhrases, costDocumentIds, async () => undefined);
      await measureGuardedLocalMs(readerA, readerB, costPhrases, costDocumentIds, async () => {
        await writer.query("UPDATE public.task1_unrelated SET note = 'mismatch-warmup' WHERE id = 1");
      });
    }
    await resetSnapshotCatalog(reference, SNAPSHOT_V1);
    for (let index = 0; index < SNAPSHOT_COST_SAMPLES; index += 1) {
      singleSnapshotCosts.push(await measureSingleSnapshotLocalMs(readerA, costPhrases, costDocumentIds));
      guardedStableCosts.push((await measureGuardedLocalMs(readerA, readerB, costPhrases, costDocumentIds, async () => undefined)).localMs);
      const mismatch = await measureGuardedLocalMs(
        readerA, readerB, costPhrases, costDocumentIds,
        async () => { await writer.query("UPDATE public.task1_unrelated SET note = $1 WHERE id = 1", [`mismatch-${index}`]); },
      );
      assert.equal(mismatch.reread, true);
      guardedMismatchCosts.push(mismatch.localMs);
    }

    const snapshotReport = {
      task: 'Task 1 snapshot guard validation',
      percentileMethod: 'nearest-rank',
      clients: 'two distinct PostgreSQL backends (pg.Client)',
      scenarios: {
        stable: 'equal snapshots, keyword rows reused',
        unrelatedCommit: 'snapshot changes, conservative reread, catalog rows unchanged',
        inFlightReplacement: 'equal snapshots, pre-publication rows visible to both reads',
        writerStartsBetweenReads: 'snapshot unchanged (uncommitted xid invisible in both), pre-publication rows reused safely',
        replacementCommittedBetweenReads: 'snapshot changes, stale keyword rows rejected, reread sees new prices',
        replacementInFlightThenCommitted: 'snapshot changes when in-flight xid commits, reread sees new prices',
        directUpdateCommittedBetweenReads: 'snapshot changes, reread sees updated price',
      },
      guardMetrics: metrics,
      snapshotQueryCostUs: {
        samples: snapshotSamples.length,
        p50: round(summarize(snapshotSamples).p50, 2),
        p95: round(summarize(snapshotSamples).p95, 2),
      },
      select1CostUs: {
        samples: selectSamples.length,
        p50: round(summarize(selectSamples).p50, 2),
        p95: round(summarize(selectSamples).p95, 2),
      },
      localReadCostMs: {
        singleSnapshot: roundedSummary(singleSnapshotCosts),
        guardedStable: roundedSummary(guardedStableCosts),
        guardedMismatchWithReread: roundedSummary(guardedMismatchCosts),
      },
    };
    console.log(`TASK1_SNAPSHOT ${JSON.stringify(snapshotReport)}`);
  } finally {
    await Promise.all([readerA, readerB, writer, reference].map((client) => client.end().catch(() => undefined)));
  }
});

async function measureSingleSnapshotLocalMs(
  client: pg.Client,
  phrases: readonly string[],
  documentIds: readonly (readonly string[])[],
): Promise<number> {
  const start = performance.now();
  await withPlainSnapshotTransaction(client, async (reader) => {
    for (const [index, phrase] of phrases.entries()) {
      await queryKeywordRows(reader, phrase);
      const ids = documentIds[index];
      if (ids) await queryVectorRows(reader, ids);
    }
  });
  return performance.now() - start;
}

async function measureGuardedLocalMs(
  keywordClient: pg.Client,
  resolutionClient: pg.Client,
  phrases: readonly string[],
  documentIds: readonly (readonly string[])[],
  between: () => Promise<void>,
): Promise<{ localMs: number; reread: boolean }> {
  let localMs = 0;
  let firstStart = performance.now();
  const first = await withSnapshotTransaction(keywordClient, async (reader) => {
    for (const phrase of phrases) await queryKeywordRows(reader, phrase);
  });
  localMs += performance.now() - firstStart;
  await between();
  let reread = false;
  firstStart = performance.now();
  await withSnapshotTransaction(resolutionClient, async (reader, snapshot) => {
    for (const ids of documentIds) await queryVectorRows(reader, ids);
    if (snapshot !== first.snapshot) {
      reread = true;
      for (const phrase of phrases) await queryKeywordRows(reader, phrase);
    }
  });
  localMs += performance.now() - firstStart;
  return { localMs, reread };
}

// --- Task 1: sequential hybrid-search baseline ---

const BASELINE_DB_NAME = 'supermarket_api_test_catalog_baseline';
const BASELINE_CHAIN_IDS = ['shufersal', 'carrefour'] as const;
const BASELINE_RUN_V1 = '00000000-0000-4000-8000-000000000201';
const BASELINE_RUN_V2 = '00000000-0000-4000-8000-000000000202';
const BASELINE_WARMUPS = 3;
const BASELINE_SEQUENTIAL_SAMPLES = 24;
const BASELINE_CONCURRENCY = 8;
const BASELINE_WAVES = 4;

type BaselineSku = 'B01' | 'B02' | 'B03' | 'B04';
type BaselinePhraseMode = 'one' | 'two';

interface BaselineProduct {
  chainId: string;
  itemCode: BaselineSku;
  itemName: string;
  manufactureName: string;
  documentId: string;
}

interface BaselineVersion {
  label: 'v1' | 'v2';
  runId: string;
  prices: Readonly<Record<BaselineSku, string>>;
}

interface BaselineResponseItem {
  itemCode: string;
  chainId: string;
  itemPrice: string;
  score: number;
}

interface BaselineScenarioSpec {
  name: string;
  phraseMode: BaselinePhraseMode;
  mode: 'sequential' | 'concurrent';
  sequentialSamples?: number;
  concurrency?: number;
  waves?: number;
  refreshWriter?: boolean;
}

interface BaselineScenarioResult {
  name: string;
  phraseMode: BaselinePhraseMode;
  mode: 'sequential' | 'concurrent';
  samples: number;
  errors: number;
  requestErrors: string[];
  latencyMs: ReturnType<typeof roundedSummary>;
  poolAcquisitions: number;
  poolConnectErrors: number;
  poolWaitMs: ReturnType<typeof roundedSummary>;
  refresh?: {
    replacementsCommitted: number;
    errors: number;
    errorMessages: string[];
  };
}

const BASELINE_PRODUCTS: readonly BaselineProduct[] = [
  {
    chainId: 'shufersal',
    itemCode: 'B01',
    itemName: 'oat milk',
    manufactureName: 'Oatly',
    documentId: '9201',
  },
  {
    chainId: 'shufersal',
    itemCode: 'B02',
    itemName: 'barista oat drink',
    manufactureName: 'Oatly',
    documentId: '9202',
  },
  {
    chainId: 'carrefour',
    itemCode: 'B03',
    itemName: 'oat milk barista',
    manufactureName: 'Oatly',
    documentId: '9203',
  },
  {
    chainId: 'carrefour',
    itemCode: 'B04',
    itemName: 'milk chocolate',
    manufactureName: 'Milka',
    documentId: '9204',
  },
];

const BASELINE_V1: BaselineVersion = {
  label: 'v1',
  runId: BASELINE_RUN_V1,
  prices: { B01: '10.90', B02: '14.50', B03: '13.20', B04: '8.00' },
};
const BASELINE_V2: BaselineVersion = {
  label: 'v2',
  runId: BASELINE_RUN_V2,
  prices: { B01: '11.90', B02: '15.50', B03: '13.20', B04: '8.00' },
};

const BASELINE_QUERY_ONE = { queryType: 'name' as const, q: 'oat milk' };
const BASELINE_QUERY_TWO = { queryType: 'name' as const, q: 'oat milk', alternativeQuery: 'barista' };
const BASELINE_ONE_URL = `/v1/search?country=IL&queryType=name&q=${encodeURIComponent('oat milk')}`;
const BASELINE_TWO_URL =
  `/v1/search?country=IL&queryType=name&q=${encodeURIComponent('oat milk')}` +
  `&alternativeQuery=${encodeURIComponent('barista')}`;

const BASELINE_EMBEDDING_DELAYS_MS: Readonly<Record<string, number>> = { 'oat milk': 12, barista: 24 };
const BASELINE_ZILLIZ_DELAYS_MS: Readonly<Record<string, number>> = { 'oat milk': 18, barista: 12 };
const BASELINE_RERANK_DELAY_MS = 15;
const BASELINE_RERANK_SCORES: Readonly<Record<string, number>> = {
  'oat milk': 9,
  'barista oat drink': 6,
  'oat milk barista': 4,
  'milk chocolate': 2,
};
const BASELINE_VECTOR_HITS: Readonly<Record<string, readonly { documentId: string; similarity: number }[]>> = {
  'oat milk': [
    { documentId: '9203', similarity: 0.93 },
    { documentId: '9201', similarity: 0.88 },
  ],
  barista: [
    { documentId: '9202', similarity: 0.91 },
    { documentId: '9203', similarity: 0.84 },
  ],
};

let baselineDatabase: Promise<string> | undefined;

function baselineFixtureDatabase(): Promise<string> {
  baselineDatabase ??= provisionBaselineFixtureDatabase();
  return baselineDatabase;
}

async function provisionBaselineFixtureDatabase(): Promise<string> {
  const baseUrl = await localTestDatabase();
  const admin = new pg.Pool({ connectionString: baseUrl });
  try {
    await admin.query(`CREATE DATABASE ${BASELINE_DB_NAME}`);
  } finally {
    await admin.end();
  }
  const url = new URL(baseUrl);
  url.pathname = `/${BASELINE_DB_NAME}`;
  const databaseUrl = url.toString();
  assertLocalTestDatabase(databaseUrl);
  const pool = createPool(databaseUrl, 15_000);
  try {
    await applyScraperSchema(pool);
    await pool.query("ALTER TABLE public.products ADD COLUMN country_code text NOT NULL DEFAULT 'IL'");
    await pool.query('ALTER TABLE public.chains ADD COLUMN country_code text');
    await pool.query(`
      CREATE TABLE public.fixture_ready_embeddings (
        document_id bigint PRIMARY KEY, chain_id text, item_code text, country_code text
      );
      CREATE VIEW public.ready_product_embeddings AS SELECT * FROM public.fixture_ready_embeddings;
    `);
  } finally {
    await pool.end();
  }
  return databaseUrl;
}

async function insertBaselineProducts(
  client: pg.Client,
  version: BaselineVersion,
  chainIds: readonly string[] = BASELINE_CHAIN_IDS,
): Promise<void> {
  for (const product of BASELINE_PRODUCTS) {
    if (!chainIds.includes(product.chainId)) continue;
    await insertCatalogProduct(client, {
      chainId: product.chainId,
      itemCode: product.itemCode,
      itemName: product.itemName,
      manufactureName: product.manufactureName,
      itemPrice: version.prices[product.itemCode],
      quantity: '1',
      unitQty: 'L',
      runId: version.runId,
    });
  }
}

async function resetBaselineCatalog(client: pg.Client): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(`
      UPDATE public.chains
      SET current_run_id = NULL, catalog_updated_at = NULL, source_updated_at = NULL, product_count = 0
    `);
    await client.query('DELETE FROM public.fixture_ready_embeddings');
    await client.query('DELETE FROM public.products');
    await client.query('DELETE FROM public.chain_leases');
    await client.query('DELETE FROM public.schedule_claims');
    await client.query('DELETE FROM public.refresh_run_chains');
    await client.query('DELETE FROM public.refresh_runs');
    await client.query("UPDATE public.chains SET country_code = 'IL' WHERE id = ANY($1::text[])", [BASELINE_CHAIN_IDS]);
    await client.query(
      `INSERT INTO public.refresh_runs(id, origin, status, requested_chains, dispatch_state, started_at)
       VALUES ($1, 'MANUAL', 'RUNNING', $3::text[], 'ACKNOWLEDGED', now()),
              ($2, 'MANUAL', 'RUNNING', $3::text[], 'ACKNOWLEDGED', now())`,
      [BASELINE_RUN_V1, BASELINE_RUN_V2, BASELINE_CHAIN_IDS],
    );
    for (const runId of [BASELINE_RUN_V1, BASELINE_RUN_V2]) {
      for (const chainId of BASELINE_CHAIN_IDS) {
        await client.query(
          `INSERT INTO public.refresh_run_chains(
             run_id, chain_id, status, attempt_count, successful_branch_count, product_count, started_at)
           VALUES ($1, $2, 'RUNNING', 1, 0, 0, now())`,
          [runId, chainId],
        );
      }
    }
    for (const product of BASELINE_PRODUCTS) {
      await client.query(
        `INSERT INTO public.fixture_ready_embeddings(document_id, chain_id, item_code, country_code)
         VALUES ($1, $2, $3, 'IL')`,
        [product.documentId, product.chainId, product.itemCode],
      );
    }
    await insertBaselineProducts(client, BASELINE_V1);
    for (const chainId of BASELINE_CHAIN_IDS) {
      await client.query(
        `UPDATE public.chains
         SET current_run_id = $1, catalog_updated_at = now(), source_updated_at = now(), product_count = 2
         WHERE id = $2`,
        [BASELINE_V1.runId, chainId],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function beginBaselineReplacement(client: pg.Client, version: BaselineVersion): Promise<void> {
  await client.query('BEGIN');
  await client.query('SELECT id FROM public.chains WHERE id = $1 FOR NO KEY UPDATE', ['shufersal']);
  await client.query('DELETE FROM public.products WHERE chain_id = $1', ['shufersal']);
  await insertBaselineProducts(client, version, ['shufersal']);
  await client.query(
    `UPDATE public.refresh_run_chains
     SET status = 'SUCCEEDED', attempt_count = 1, successful_branch_count = 1, product_count = 2,
         source_updated_at = now(), started_at = coalesce(started_at, now()), finished_at = now()
     WHERE run_id = $1 AND chain_id = 'shufersal'`,
    [version.runId],
  );
  await client.query(
    `UPDATE public.chains
     SET current_run_id = $1, catalog_updated_at = now(), source_updated_at = now(), product_count = 2
     WHERE id = 'shufersal'`,
    [version.runId],
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateBaselineResponse(
  body: unknown,
  phraseMode: BaselinePhraseMode,
  allowRefreshVersions: boolean,
): void {
  const expected = phraseMode === 'one'
    ? [['B01', 9], ['B03', 4]]
    : [['B01', 9], ['B02', 6], ['B03', 4]];
  assert.ok(Array.isArray(body), 'baseline search response must be an array');
  const items = body as BaselineResponseItem[];
  assert.deepEqual(items.map((item) => [item.itemCode, item.score]), expected);
  const versions = allowRefreshVersions ? [BASELINE_V1, BASELINE_V2] : [BASELINE_V1];
  const matchesVersion = versions.some((version) => items.every((item) => {
    const product = BASELINE_PRODUCTS.find(({ itemCode }) => itemCode === item.itemCode);
    if (!product) return false;
    return item.chainId === product.chainId && item.itemPrice === version.prices[product.itemCode];
  }));
  assert.equal(
    matchesVersion,
    true,
    `baseline response did not match a single catalog version: ` +
      JSON.stringify(items.map(({ itemCode, chainId, itemPrice, score }) => ({ itemCode, chainId, itemPrice, score }))),
  );
}

test('sequential hybrid search baseline records rankings, latency, and pool waits', async () => {
  const databaseUrl = await baselineFixtureDatabase();
  const pool = createPool(databaseUrl, 15_000);
  const logger = createLoggerFactory({
    level: 'error',
    environment: 'test',
    version: 'test',
    transports: [createMemoryTransport()],
  }).create();
  const resetClient = new pg.Client({ connectionString: databaseUrl });
  await resetClient.connect();
  await resetBaselineCatalog(resetClient);

  const localBinding: SourceBinding = {
    country: 'IL',
    kind: 'local',
    adapterId: 'catalog',
    enabled: true,
    chainIds: [...BASELINE_CHAIN_IDS],
  };
  const markets = createMarketRegistry([localBinding]);
  const catalog = new PgCatalog(pool, logger);
  const hybridSearch = createHybridSearch({
    catalog,
    logger,
    chainCap: 6,
    rerankCap: 60,
    resultLimit: 10,
    async searchVectors(phrase) {
      const embeddingDelay = BASELINE_EMBEDDING_DELAYS_MS[phrase];
      const zillizDelay = BASELINE_ZILLIZ_DELAYS_MS[phrase];
      const hits = BASELINE_VECTOR_HITS[phrase];
      if (embeddingDelay === undefined || zillizDelay === undefined || !hits) return [];
      await delay(embeddingDelay);
      await delay(zillizDelay);
      return hits.map((hit) => ({ ...hit }));
    },
    async rerank(_query, passages) {
      await delay(BASELINE_RERANK_DELAY_MS);
      return passages.map((passage) => {
        const name = passage.split('\n')[0] ?? '';
        const score = BASELINE_RERANK_SCORES[name];
        if (score === undefined) throw new Error(`Missing baseline rerank score for ${name}`);
        return score;
      });
    },
  });
  const app = buildApp({
    config: createTestConfig({ databaseUrl, serviceDatabaseUrl: databaseUrl }),
    logger,
    catalog,
    rateLimit: { take: () => ({ allowed: true, retryAfterSeconds: 0 }) },
    searchConfig: { markets, chainShortlistCap: 6, hybridSearch },
  });

  try {
    const directOne = await hybridSearch(BASELINE_QUERY_ONE, 'IL', markets.sourcesFor('IL'));
    const directTwo = await hybridSearch(BASELINE_QUERY_TWO, 'IL', markets.sourcesFor('IL'));
    assert.ok(directOne.trace && directTwo.trace);

    const expectedOneRrf = 1 / 61 + 1 / 62;
    const expectedTwoRrf = {
      B03: 1 / 62 + 1 / 61 + 1 / 62 + 1 / 62,
      B02: 2 / 61,
      B01: 1 / 61 + 1 / 62,
    };
    const oneFused = directOne.trace.stageOutputs.fusedResults;
    const twoFused = directTwo.trace.stageOutputs.fusedResults;
    assert.deepEqual(oneFused.map(({ sku, chainId }) => [sku, chainId]), [
      ['B03', 'carrefour'],
      ['B01', 'shufersal'],
    ]);
    for (const row of oneFused) {
      assert.ok(Math.abs(row.rrfScore - expectedOneRrf) < 1e-12, `one-phrase RRF score mismatch: ${row.rrfScore}`);
    }
    assert.deepEqual(twoFused.map(({ sku, chainId }) => [sku, chainId]), [
      ['B03', 'carrefour'],
      ['B02', 'shufersal'],
      ['B01', 'shufersal'],
    ]);
    assert.ok(Math.abs((twoFused[0]?.rrfScore ?? 0) - expectedTwoRrf.B03) < 1e-12);
    assert.ok(Math.abs((twoFused[1]?.rrfScore ?? 0) - expectedTwoRrf.B02) < 1e-12);
    assert.ok(Math.abs((twoFused[2]?.rrfScore ?? 0) - expectedTwoRrf.B01) < 1e-12);
    assert.deepEqual(directOne.items.map((item) => [item.itemCode, item.score]), [
      ['B01', 9],
      ['B03', 4],
    ]);
    assert.deepEqual(directTwo.items.map((item) => [item.itemCode, item.score]), [
      ['B01', 9],
      ['B02', 6],
      ['B03', 4],
    ]);

    // Warm all four pooled connections before instrumenting acquisition waits.
    const warmedClients = await Promise.all(Array.from({ length: 4 }, () => pool.connect()));
    for (const client of warmedClients) client.release();

    const poolWaitSamples: number[] = [];
    let poolAcquisitions = 0;
    let poolConnectErrors = 0;
    const realPoolConnect = pool.connect.bind(pool);
    pool.connect = (async () => {
      const started = performance.now();
      try {
        const client = await realPoolConnect();
        poolWaitSamples.push(performance.now() - started);
        poolAcquisitions += 1;
        return client;
      } catch (error) {
        poolConnectErrors += 1;
        throw error;
      }
    }) as typeof pool.connect;
    const resetPoolMetrics = (): void => {
      poolWaitSamples.length = 0;
      poolAcquisitions = 0;
      poolConnectErrors = 0;
    };

    const runScenario = async (spec: BaselineScenarioSpec): Promise<BaselineScenarioResult> => {
      const url = spec.phraseMode === 'one' ? BASELINE_ONE_URL : BASELINE_TWO_URL;
      const sequentialSamples = spec.sequentialSamples ?? BASELINE_SEQUENTIAL_SAMPLES;
      const concurrency = spec.concurrency ?? BASELINE_CONCURRENCY;
      const waves = spec.waves ?? BASELINE_WAVES;
      const durations: number[] = [];
      const requestErrors: string[] = [];

      await resetBaselineCatalog(resetClient);
      for (let warmup = 0; warmup < BASELINE_WARMUPS; warmup += 1) {
        const response = await app.inject(url);
        assert.equal(response.statusCode, 200);
        validateBaselineResponse(response.json(), spec.phraseMode, false);
      }
      resetPoolMetrics();

      let errors = 0;
      const measure = async (allowRefreshVersions: boolean): Promise<void> => {
        const started = performance.now();
        try {
          const response = await app.inject(url);
          const durationMs = performance.now() - started;
          if (response.statusCode !== 200) {
            throw new Error(`status ${response.statusCode}: ${response.body.slice(0, 200)}`);
          }
          validateBaselineResponse(response.json(), spec.phraseMode, allowRefreshVersions);
          durations.push(durationMs);
        } catch (error) {
          errors += 1;
          requestErrors.push(error instanceof Error ? error.message : String(error));
        }
      };
      const runWorkload = async (allowRefreshVersions: boolean): Promise<void> => {
        if (spec.mode === 'sequential') {
          for (let index = 0; index < sequentialSamples; index += 1) {
            await measure(allowRefreshVersions);
          }
          return;
        }
        for (let wave = 0; wave < waves; wave += 1) {
          await Promise.all(Array.from({ length: concurrency }, () => measure(allowRefreshVersions)));
        }
      };

      let refresh: BaselineScenarioResult['refresh'];
      if (spec.refreshWriter) {
        const writerClient = new pg.Client({ connectionString: databaseUrl });
        await writerClient.connect();
        let stopWriter = false;
        let replacementsCommitted = 0;
        let writerErrors = 0;
        const errorMessages: string[] = [];
        const writerTask = (async () => {
          let useV2 = true;
          while (!stopWriter) {
            const version = useV2 ? BASELINE_V2 : BASELINE_V1;
            try {
              await beginBaselineReplacement(writerClient, version);
              await writerClient.query('COMMIT');
              replacementsCommitted += 1;
              useV2 = !useV2;
            } catch (error) {
              writerErrors += 1;
              errorMessages.push(error instanceof Error ? error.message : String(error));
              await writerClient.query('ROLLBACK').catch(() => undefined);
              break;
            }
            await delay(2);
          }
        })();
        try {
          await runWorkload(true);
        } finally {
          stopWriter = true;
          await writerTask;
          await writerClient.end().catch(() => undefined);
        }
        refresh = { replacementsCommitted, errors: writerErrors, errorMessages };
      } else {
        await runWorkload(false);
      }

      return {
        name: spec.name,
        phraseMode: spec.phraseMode,
        mode: spec.mode,
        samples: durations.length,
        errors,
        requestErrors,
        latencyMs: roundedSummary(durations),
        poolAcquisitions,
        poolConnectErrors,
        poolWaitMs: roundedSummary(poolWaitSamples),
        ...(refresh ? { refresh } : {}),
      };
    };

    const scenarios = [
      await runScenario({
        name: 'sequential_one_phrase',
        phraseMode: 'one',
        mode: 'sequential',
        sequentialSamples: BASELINE_SEQUENTIAL_SAMPLES,
      }),
      await runScenario({
        name: 'sequential_two_phrases',
        phraseMode: 'two',
        mode: 'sequential',
        sequentialSamples: BASELINE_SEQUENTIAL_SAMPLES,
      }),
      await runScenario({
        name: 'concurrent_one_phrase',
        phraseMode: 'one',
        mode: 'concurrent',
        concurrency: BASELINE_CONCURRENCY,
        waves: BASELINE_WAVES,
      }),
      await runScenario({
        name: 'concurrent_two_phrases',
        phraseMode: 'two',
        mode: 'concurrent',
        concurrency: BASELINE_CONCURRENCY,
        waves: BASELINE_WAVES,
      }),
      await runScenario({
        name: 'concurrent_one_phrase_with_refresh',
        phraseMode: 'one',
        mode: 'concurrent',
        concurrency: BASELINE_CONCURRENCY,
        waves: BASELINE_WAVES,
        refreshWriter: true,
      }),
      await runScenario({
        name: 'concurrent_two_phrases_with_refresh',
        phraseMode: 'two',
        mode: 'concurrent',
        concurrency: BASELINE_CONCURRENCY,
        waves: BASELINE_WAVES,
        refreshWriter: true,
      }),
    ];

    const fusedSummary = (rows: typeof oneFused) => rows.map(({ sku, chainId, rrfScore }) => ({
      sku,
      chainId,
      rrfScore: round(rrfScore, 10),
    }));
    const finalSummary = (items: typeof directOne.items) => items.map((item, index) => ({
      rank: index + 1,
      sku: item.itemCode,
      chainId: item.chainId,
      price: item.itemPrice,
      score: item.score,
    }));
    const baselineReport = {
      task: 'Task 1 sequential hybrid-search baseline',
      percentileMethod: 'nearest-rank',
      fixture: {
        database: BASELINE_DB_NAME,
        chains: BASELINE_CHAIN_IDS,
        products: BASELINE_PRODUCTS.map(({ chainId, itemCode, itemName, documentId }) => ({
          chainId,
          itemCode,
          itemName,
          documentId,
        })),
        readyDocumentIds: BASELINE_PRODUCTS.map(({ documentId }) => documentId),
        rerankScores: BASELINE_RERANK_SCORES,
      },
      workload: {
        onePhrase: BASELINE_QUERY_ONE,
        twoPhrases: BASELINE_QUERY_TWO,
        fixedRemoteDelaysMs: {
          embedding: BASELINE_EMBEDDING_DELAYS_MS,
          zilliz: BASELINE_ZILLIZ_DELAYS_MS,
          rerank: BASELINE_RERANK_DELAY_MS,
        },
        poolMax: 4,
        warmupRequestsPerScenario: BASELINE_WARMUPS,
        sequentialSamplesPerScenario: BASELINE_SEQUENTIAL_SAMPLES,
        concurrent: {
          concurrency: BASELINE_CONCURRENCY,
          wavesPerScenario: BASELINE_WAVES,
          samplesPerScenario: BASELINE_CONCURRENCY * BASELINE_WAVES,
        },
      },
      ranking: {
        onePhrase: {
          rrf: fusedSummary(oneFused),
          final: finalSummary(directOne.items),
        },
        twoPhrases: {
          rrf: fusedSummary(twoFused),
          final: finalSummary(directTwo.items),
        },
      },
      scenarios,
    };
    console.log(`TASK1_BASELINE ${JSON.stringify(baselineReport)}`);

    for (const scenario of scenarios) {
      assert.equal(scenario.errors, 0, `${scenario.name}: ${scenario.requestErrors.join('; ')}`);
      assert.equal(scenario.poolConnectErrors, 0, `${scenario.name}: pool connect errors`);
      assert.ok(scenario.samples > 0, `${scenario.name}: no successful samples`);
      assert.equal(scenario.poolAcquisitions, scenario.samples, `${scenario.name}: expected one acquisition per request`);
      assert.equal(scenario.poolWaitMs.samples, scenario.poolAcquisitions);
      if (scenario.refresh) {
        assert.equal(scenario.refresh.errors, 0, `${scenario.name}: ${scenario.refresh.errorMessages.join('; ')}`);
        assert.ok(scenario.refresh.replacementsCommitted > 0, `${scenario.name}: refresh writer made no commits`);
      }
    }
  } finally {
    await app.close().catch(() => undefined);
    await resetClient.end().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
});
