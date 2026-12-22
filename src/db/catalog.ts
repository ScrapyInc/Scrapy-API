import type pg from 'pg';

import type { CountryCode } from '../contracts/chains.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import {
  NAME_CANDIDATE_SQL,
  READY_VECTOR_PRODUCTS_SQL,
  SKU_SQL,
  nameCandidatesBatchSql,
} from '../search/candidates.ts';
import { rankKeywordCandidates, rankProducts, searchPhrases, type Scored, type SearchQuery, type StoredProduct } from '../search/rank.ts';
import type { SearchResult } from '../search/row-result.ts';
import { normalizeQuery, tokenize } from '../search/score.ts';
import { camelizeRow } from './rows.ts';

export interface CatalogReader {
  findBySku(itemCode: string, scope: CatalogScope): Promise<StoredProduct[]>;
  findNameCandidates(query: string, scope: CatalogScope): Promise<StoredProduct[]>;
  /**
   * Optional batched name lookup for ordered, distinct phrases. Returns one
   * entry per phrase in input order. Implementations may issue a single
   * parameterized statement (for example UNION ALL with a phrase index) instead
   * of one statement per phrase. Readers without this method fall back to
   * per-phrase `findNameCandidates` calls.
   */
  findNameCandidatesBatch?(
    phrases: readonly string[],
    scope: CatalogScope,
  ): Promise<{ phrase: string; products: StoredProduct[] }[]>;
}

export interface VectorCatalogReader extends CatalogReader {
  findByDocumentIds(documentIds: readonly string[], scope: CatalogScope): Promise<StoredProduct[]>;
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

  async withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T> {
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

class PgReader implements VectorCatalogReader {
  private readonly client: pg.PoolClient;

  constructor(client: pg.PoolClient) {
    this.client = client;
  }

  async findBySku(itemCode: string, scope: CatalogScope): Promise<StoredProduct[]> {
    const result = await this.client.query(SKU_SQL, [itemCode, scope.country, scope.chainIds]);
    return result.rows.map(asStoredProduct);
  }

  async findNameCandidates(query: string, scope: CatalogScope): Promise<StoredProduct[]> {
    const result = await this.client.query(NAME_CANDIDATE_SQL, [
      query.trim(), normalizeQuery(query), tokenize(query), scope.country, scope.chainIds,
    ]);
    return result.rows.map(asStoredProduct);
  }

  async findNameCandidatesBatch(
    phrases: readonly string[],
    scope: CatalogScope,
  ): Promise<{ phrase: string; products: StoredProduct[] }[]> {
    if (phrases.length === 0) return [];
    const sql = nameCandidatesBatchSql(phrases.length);
    const values: unknown[] = [scope.country, scope.chainIds];
    for (const phrase of phrases) {
      const trimmed = phrase.trim();
      values.push(trimmed, normalizeQuery(trimmed), tokenize(trimmed));
    }
    const result = await this.client.query(sql, values);
    const byPhrase = new Map<string, StoredProduct[]>();
    for (const phrase of phrases) byPhrase.set(phrase, []);
    for (const row of result.rows) {
      // `phrase_idx` is an internal ordinal; strip it so it never leaks into
      // product data or downstream responses.
      const { phrase_idx, ...productRow } = row;
      const phraseIndex = Number(phrase_idx);
      const phrase = phrases[phraseIndex];
      if (phrase === undefined) continue;
      const product = asStoredProduct(productRow);
      byPhrase.get(phrase)?.push(product);
    }
    return phrases.map((phrase) => ({ phrase, products: byPhrase.get(phrase) ?? [] }));
  }

  async findByDocumentIds(documentIds: readonly string[], scope: CatalogScope): Promise<StoredProduct[]> {
    if (documentIds.length === 0) return [];
    const result = await this.client.query(READY_VECTOR_PRODUCTS_SQL, [documentIds, scope.country, scope.chainIds]);
    return result.rows.map(asStoredProduct);
  }
}

export async function runSearch(
  store: CatalogStore,
  query: SearchQuery,
  limitPerChain: number,
  scope: CatalogScope,
): Promise<{ items: SearchResult[]; candidatesScored: number }> {
  return store.withSnapshot((reader) => readSearch(reader, query, limitPerChain, scope));
}

export async function readSearch(
  reader: CatalogReader,
  query: SearchQuery,
  limitPerChain: number,
  scope: CatalogScope,
): Promise<{ items: SearchResult[]; candidatesScored: number }> {
  if (query.queryType === 'sku') {
    const products = await reader.findBySku(query.q, scope);
    return { items: rankProducts(products, query, limitPerChain), candidatesScored: products.length };
  }
  const lists = await readKeywordLists(reader, query, scope);
  const distinct = new Map(lists.flatMap(({ products }) => products.map((product) => [productKey(product), product] as const)));
  const products = [...distinct.values()];
  return { items: rankProducts(products, query, limitPerChain), candidatesScored: products.length };
}

export async function readRankedKeywordLists(
  reader: CatalogReader,
  query: Pick<SearchQuery, 'q' | 'alternativeQuery'>,
  scope: CatalogScope,
): Promise<{ phrase: string; hits: Scored[] }[]> {
  const lists = await readKeywordLists(reader, query, scope);
  return lists.map(({ phrase, products }) => ({ phrase, hits: rankKeywordCandidates(products, phrase) }));
}

async function readKeywordLists(
  reader: CatalogReader,
  query: Pick<SearchQuery, 'q' | 'alternativeQuery'>,
  scope: CatalogScope,
): Promise<{ phrase: string; products: StoredProduct[] }[]> {
  const phrases = searchPhrases(query);
  if (phrases.length === 0) return [];
  if (phrases.length === 1) {
    // Missing or identical alternatives run a single lookup.
    const products = await reader.findNameCandidates(phrases[0]!, scope);
    return [{ phrase: phrases[0]!, products }];
  }
  // Distinct phrases go through one parameterized statement when the reader
  // supports batching; readers without it fall back to per-phrase lookups.
  const batched = await reader.findNameCandidatesBatch?.(phrases, scope);
  if (batched) return batched;
  const lists: { phrase: string; products: StoredProduct[] }[] = [];
  for (const phrase of phrases) {
    lists.push({ phrase, products: await reader.findNameCandidates(phrase, scope) });
  }
  return lists;
}

function productKey(product: StoredProduct): string {
  return JSON.stringify([product.chainId, product.itemCode]);
}

function asStoredProduct(row: Record<string, unknown>): StoredProduct {
  return camelizeRow(row) as StoredProduct;
}
