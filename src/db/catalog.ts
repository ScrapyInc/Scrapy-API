import type pg from 'pg';

import { CHAIN_IDS, type CountryCode } from '../contracts/chains.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import { NAME_CANDIDATE_SQL, SCOPED_NAME_CANDIDATE_SQL, SCOPED_SKU_SQL, SKU_SQL } from '../search/candidates.ts';
import { rankProducts, type SearchQuery, type StoredProduct } from '../search/rank.ts';
import type { SearchResult } from '../search/row-result.ts';
import { normalizeQuery, tokenize } from '../search/score.ts';
import { camelizeRow } from './rows.ts';

export interface CatalogReader {
  findBySku(itemCode: string, scope?: CatalogScope): Promise<StoredProduct[]>;
  findNameCandidates(query: string, scope?: CatalogScope): Promise<StoredProduct[]>;
}

export interface CatalogScope {
  readonly country: CountryCode;
  readonly chainIds: readonly string[];
}

export interface CatalogStore {
  withSnapshot<T>(fn: (reader: CatalogReader) => Promise<T>): Promise<T>;
}

export class PgCatalog implements CatalogStore {
  private readonly pool: pg.Pool;
  private readonly logger: Logger;

  constructor(pool: pg.Pool, logger: Logger) {
    this.pool = pool;
    this.logger = logger;
  }

  async withSnapshot<T>(fn: (reader: CatalogReader) => Promise<T>): Promise<T> {
    let client: pg.PoolClient | undefined;
    const started = Date.now();
    try {
      client = await this.pool.connect();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const result = await fn(new PgReader(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
      this.logger.error('Database operation failed', {
        phase: client ? 'query' : 'connect',
        databaseCode: typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'UNKNOWN',
        databaseMs: Date.now() - started,
      });
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'UNAVAILABLE', 'Database unavailable', undefined, 5);
    } finally {
      client?.release();
    }
  }
}

class PgReader implements CatalogReader {
  private readonly client: pg.PoolClient;

  constructor(client: pg.PoolClient) {
    this.client = client;
  }

  async findBySku(itemCode: string, scope?: CatalogScope): Promise<StoredProduct[]> {
    const result = scope
      ? await this.client.query(SCOPED_SKU_SQL, [itemCode, scope.country, scope.chainIds])
      : await this.client.query(SKU_SQL, [itemCode, CHAIN_IDS]);
    return result.rows.map(asStoredProduct);
  }

  async findNameCandidates(query: string, scope?: CatalogScope): Promise<StoredProduct[]> {
    const values = [query.trim(), normalizeQuery(query), tokenize(query)];
    const result = scope
      ? await this.client.query(SCOPED_NAME_CANDIDATE_SQL, [...values, scope.country, scope.chainIds])
      : await this.client.query(NAME_CANDIDATE_SQL, [...values, CHAIN_IDS]);
    return result.rows.map(asStoredProduct);
  }
}

export async function runSearch(
  store: CatalogStore,
  query: SearchQuery,
  limitPerChain: number,
  scope?: CatalogScope,
): Promise<{ items: SearchResult[]; candidatesScored: number }> {
  return store.withSnapshot((reader) => readSearch(reader, query, limitPerChain, scope));
}

export async function readSearch(
  reader: CatalogReader,
  query: SearchQuery,
  limitPerChain: number,
  scope?: CatalogScope,
): Promise<{ items: SearchResult[]; candidatesScored: number }> {
  const primary = query.queryType === 'sku'
    ? await reader.findBySku(query.q, scope)
    : await reader.findNameCandidates(query.q, scope);
  let products = primary;
  if (query.queryType === 'name' && query.alternativeQuery && query.alternativeQuery !== query.q) {
    const alternative = await reader.findNameCandidates(query.alternativeQuery, scope);
    const distinct = new Map([...primary, ...alternative].map((product) => [productKey(product), product]));
    products = [...distinct.values()];
  }
  return { items: rankProducts(products, query, limitPerChain), candidatesScored: products.length };
}

function productKey(product: StoredProduct): string {
  return JSON.stringify([product.chainId, product.itemCode]);
}

function asStoredProduct(row: Record<string, unknown>): StoredProduct {
  return camelizeRow(row) as StoredProduct;
}
