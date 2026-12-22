import type pg from 'pg';

import type { CountryCode } from '../contracts/chains.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import {
  NAME_CANDIDATE_SQL,
  READY_VECTOR_PRODUCTS_BATCH_SQL,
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
  /**
   * Optional repeatable-read snapshot proof as `pg_current_snapshot()::text`,
   * read on the same client as the catalog queries. Readers without this method
   * (such as simple test doubles) yield unavailable proof, so cross-transaction
   * keyword reuse conservatively falls back to a same-transaction reread.
   */
  readSnapshotIdentity?(): Promise<string | null>;
}

export interface VectorDocumentRequest {
  readonly phrase: string;
  readonly documentIds: readonly string[];
}

export interface VectorCatalogReader extends CatalogReader {
  findByDocumentIds(documentIds: readonly string[], scope: CatalogScope): Promise<StoredProduct[]>;
  /**
   * Optional batched hydration for ordered phrase hit lists. Receives one
   * request per phrase (document IDs may be empty, repeated, shared between
   * phrases or unresolved) and returns one entry per request in input order
   * with products in that phrase's hit order. Readers without this method fall
   * back to one `findByDocumentIds` call per nonempty phrase.
   */
  findByDocumentIdsBatch?(
    requests: readonly VectorDocumentRequest[],
    scope: CatalogScope,
  ): Promise<{ phrase: string; products: StoredProduct[] }[]>;
}

export interface CatalogSnapshotStore {
  withSnapshot<T>(fn: (reader: VectorCatalogReader) => Promise<T>): Promise<T>;
}

export interface CatalogScope {
  readonly country: CountryCode;
  readonly chainIds: readonly string[];
}

export interface CatalogStore {
  withSnapshot<T>(fn: (reader: CatalogReader) => Promise<T>): Promise<T>;
}

export interface RankedKeywordList {
  readonly phrase: string;
  readonly hits: Scored[];
}

export interface LocalKeywordPhase {
  /** Ranked keyword lists in query phrase order. */
  readonly lists: RankedKeywordList[];
  /** Snapshot proof captured in the keyword transaction; null when unavailable. */
  readonly snapshot: string | null;
}

export interface VectorProductList {
  readonly phrase: string;
  /** Ready products in hit order; unresolved hits are omitted and repeated IDs repeat. */
  readonly products: StoredProduct[];
}

export interface LocalVectorResolution {
  /** Authoritative keyword lists from the resolution snapshot. */
  readonly keywordLists: RankedKeywordList[];
  /** Resolved vector products aligned with the keyword phase phrase order. */
  readonly vectorLists: VectorProductList[];
  /** True when keywords were reread once inside the resolution transaction. */
  readonly reread: boolean;
  /** True when the second short transaction for vector hydration was opened. */
  readonly hydrated: boolean;
  /** Resolution transaction snapshot proof; null when unavailable or skipped. */
  readonly snapshot: string | null;
}

export class PgCatalog implements CatalogStore, CatalogSnapshotStore {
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
    const groups = phrases.map((phrase) => ({ phrase, products: [] as StoredProduct[] }));
    for (const row of result.rows) {
      const { phrase_idx, ...productRow } = row;
      groups[Number(phrase_idx)]?.products.push(asStoredProduct(productRow));
    }
    return groups;
  }

  async findByDocumentIds(documentIds: readonly string[], scope: CatalogScope): Promise<StoredProduct[]> {
    if (documentIds.length === 0) return [];
    const result = await this.client.query(READY_VECTOR_PRODUCTS_SQL, [documentIds, scope.country, scope.chainIds]);
    return result.rows.map(asStoredProduct);
  }

  async findByDocumentIdsBatch(
    requests: readonly VectorDocumentRequest[],
    scope: CatalogScope,
  ): Promise<{ phrase: string; products: StoredProduct[] }[]> {
    const documentIds: string[] = [];
    const phraseIndexes: number[] = [];
    const hitIndexes: number[] = [];
    for (const [phraseIndex, request] of requests.entries()) {
      for (const [hitIndex, documentId] of request.documentIds.entries()) {
        documentIds.push(documentId);
        phraseIndexes.push(phraseIndex);
        hitIndexes.push(hitIndex);
      }
    }
    const slots = requests.map((request) => new Array<StoredProduct | undefined>(request.documentIds.length));
    if (documentIds.length === 0) {
      return requests.map(({ phrase }) => ({ phrase, products: [] }));
    }
    const result = await this.client.query(READY_VECTOR_PRODUCTS_BATCH_SQL, [
      documentIds,
      phraseIndexes,
      hitIndexes,
      scope.country,
      scope.chainIds,
    ]);
    for (const row of result.rows) {
      const { phrase_idx, hit_idx, ...productRow } = row;
      const phraseIndex = Number(phrase_idx);
      const hitIndex = Number(hit_idx);
      if (!Number.isInteger(phraseIndex) || !Number.isInteger(hitIndex)) continue;
      const phraseSlots = slots[phraseIndex];
      if (!phraseSlots || hitIndex < 0 || hitIndex >= phraseSlots.length) continue;
      phraseSlots[hitIndex] = asStoredProduct(productRow);
    }
    return requests.map(({ phrase }, index) => ({
      phrase,
      products: slots[index]!.filter((product): product is StoredProduct => product !== undefined),
    }));
  }

  async readSnapshotIdentity(): Promise<string | null> {
    const result = await this.client.query<{ snapshot: string | null }>(
      'SELECT pg_current_snapshot()::text AS snapshot',
    );
    const snapshot = result.rows[0]?.snapshot;
    return typeof snapshot === 'string' && snapshot.trim().length > 0 ? snapshot : null;
  }
}

/**
 * First local catalog phase: read ranked keyword candidates and capture the
 * repeatable-read snapshot identity in one short transaction. The transaction
 * commits and its client is released before this resolves, so callers can do
 * remote semantic work before calling resolveLocalVectorPhase.
 */
export async function readLocalKeywordPhase(
  catalog: CatalogSnapshotStore,
  queryOrPhrases: Pick<SearchQuery, 'q' | 'alternativeQuery'> | readonly string[],
  scope: CatalogScope,
  captureSnapshot = true,
): Promise<LocalKeywordPhase> {
  const phrases = 'q' in queryOrPhrases ? searchPhrases(queryOrPhrases) : queryOrPhrases;
  return catalog.withSnapshot(async (reader) => {
    const snapshot = captureSnapshot ? await readSnapshotIdentity(reader) : null;
    const lists = await readRankedKeywordListsForPhrases(reader, phrases, scope);
    return { lists, snapshot };
  });
}

/**
 * Second local catalog phase: hydrate ready vector hits for every phrase in
 * one batched statement inside one short repeatable-read transaction. The
 * phase-1 keyword lists are reused only when both transactions expose the same
 * snapshot proof; a changed or unavailable proof conservatively rereads
 * keyword candidates once in this same transaction and returns only those
 * authoritative rows. Zero-hit input skips this transaction entirely.
 */
export async function resolveLocalVectorPhase(
  catalog: CatalogSnapshotStore,
  keywordPhase: LocalKeywordPhase,
  vectorDocumentIds: ReadonlyMap<string, readonly string[]>,
  scope: CatalogScope,
): Promise<LocalVectorResolution> {
  const phrases = keywordPhase.lists.map(({ phrase }) => phrase);
  const requests: VectorDocumentRequest[] = phrases.map((phrase) => ({
    phrase,
    documentIds: vectorDocumentIds.get(phrase) ?? [],
  }));
  if (!requests.some(({ documentIds }) => documentIds.length > 0)) {
    return {
      keywordLists: keywordPhase.lists,
      vectorLists: requests.map(({ phrase }) => ({ phrase, products: [] })),
      reread: false,
      hydrated: false,
      snapshot: null,
    };
  }

  return catalog.withSnapshot(async (reader) => {
    const snapshot = await readSnapshotIdentity(reader);
    const vectorLists = await resolveVectorLists(reader, requests, scope);
    const reusable = keywordPhase.snapshot !== null && snapshot !== null && snapshot === keywordPhase.snapshot;
    const keywordLists = reusable
      ? keywordPhase.lists
      : await readRankedKeywordListsForPhrases(reader, phrases, scope);
    return {
      keywordLists,
      vectorLists,
      reread: !reusable,
      hydrated: true,
      snapshot,
    };
  });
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
): Promise<RankedKeywordList[]> {
  const lists = await readKeywordLists(reader, query, scope);
  return rankKeywordLists(lists);
}

async function readRankedKeywordListsForPhrases(
  reader: CatalogReader,
  phrases: readonly string[],
  scope: CatalogScope,
): Promise<RankedKeywordList[]> {
  return rankKeywordLists(await readKeywordListsForPhrases(reader, phrases, scope));
}

async function readKeywordLists(
  reader: CatalogReader,
  query: Pick<SearchQuery, 'q' | 'alternativeQuery'>,
  scope: CatalogScope,
): Promise<{ phrase: string; products: StoredProduct[] }[]> {
  return readKeywordListsForPhrases(reader, searchPhrases(query), scope);
}

async function readKeywordListsForPhrases(
  reader: CatalogReader,
  phrases: readonly string[],
  scope: CatalogScope,
): Promise<{ phrase: string; products: StoredProduct[] }[]> {
  if (phrases.length === 0) return [];
  if (phrases.length > 1 && reader.findNameCandidatesBatch) {
    return reader.findNameCandidatesBatch(phrases, scope);
  }
  const lists: { phrase: string; products: StoredProduct[] }[] = [];
  for (const phrase of phrases) {
    lists.push({ phrase, products: await reader.findNameCandidates(phrase, scope) });
  }
  return lists;
}

function rankKeywordLists(
  lists: readonly { phrase: string; products: StoredProduct[] }[],
): RankedKeywordList[] {
  return lists.map(({ phrase, products }) => ({ phrase, hits: rankKeywordCandidates(products, phrase) }));
}

async function resolveVectorLists(
  reader: VectorCatalogReader,
  requests: readonly VectorDocumentRequest[],
  scope: CatalogScope,
): Promise<VectorProductList[]> {
  if (reader.findByDocumentIdsBatch) {
    const groups = await reader.findByDocumentIdsBatch(requests, scope);
    return requests.map(({ phrase }, index) => ({
      phrase,
      products: groups[index]?.products ?? [],
    }));
  }
  const lists: VectorProductList[] = [];
  for (const { phrase, documentIds } of requests) {
    const products = documentIds.length === 0 ? [] : await reader.findByDocumentIds(documentIds, scope);
    lists.push({ phrase, products });
  }
  return lists;
}

async function readSnapshotIdentity(reader: CatalogReader): Promise<string | null> {
  if (!reader.readSnapshotIdentity) return null;
  const snapshot = await reader.readSnapshotIdentity();
  return typeof snapshot === 'string' && snapshot.trim().length > 0 ? snapshot : null;
}

function productKey(product: StoredProduct): string {
  return JSON.stringify([product.chainId, product.itemCode]);
}

function asStoredProduct(row: Record<string, unknown>): StoredProduct {
  return camelizeRow(row) as StoredProduct;
}
