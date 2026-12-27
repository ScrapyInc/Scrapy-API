import { z } from 'zod';

import type { CountryCode } from '../contracts/chains.ts';
import { HttpError } from '../http/errors.ts';
import type { Logger } from '../logger/types.ts';
import {
  KEYWORD_PRODUCTS_BATCH_SQL,
  NAME_CANDIDATE_SQL,
  nameCandidatesBatchSql,
  READY_VECTOR_PRODUCTS_BATCH_SQL,
  READY_VECTOR_PRODUCTS_SQL,
  SKU_SQL,
} from '../search/candidates.ts';
import {
  rankKeywordCandidates,
  rankProducts,
  type Scored,
  type SearchQuery,
  type StoredProduct,
  searchPhrases,
} from '../search/rank.ts';
import type { SearchResult } from '../search/row-result.ts';
import { normalizeQuery, tokenize } from '../search/score.ts';
import type { createConcurrencyGate } from './limiter.ts';
import {
  attachDatabaseErrorMeta,
  databasePoolCounts,
  describeDatabaseError,
  readDatabaseErrorMeta,
} from './pool.ts';
import {
  PgIntSchema,
  type SqlClient,
  type SqlPool,
  toCamelCase,
} from './rows.ts';

const StoredProductRowSchema = z.looseObject({
  chain_id: z.string(),
  item_code: z.string(),
  item_name: z.string().nullable().optional(),
  manufacture_name: z.string().nullable().optional(),
  name_tokens: z.array(z.string()),
});

const NameBatchRowSchema = StoredProductRowSchema.extend({
  phrase_idx: PgIntSchema,
});

const VectorBatchRowSchema = StoredProductRowSchema.extend({
  phrase_idx: PgIntSchema,
  hit_idx: PgIntSchema,
});

const SnapshotRowSchema = z.object({
  snapshot: z.string().nullable(),
});

const RESERVED_PRODUCT_COLUMNS = new Set([
  'chain_id',
  'item_code',
  'item_name',
  'manufacture_name',
  'name_tokens',
  'phrase_idx',
  'hit_idx',
]);

function materializeStoredProduct(
  data: z.infer<typeof StoredProductRowSchema>,
): StoredProduct {
  const product: StoredProduct = {
    chainId: data.chain_id,
    itemCode: data.item_code,
    itemName: data.item_name ?? null,
    manufactureName: data.manufacture_name ?? null,
    nameTokens: data.name_tokens,
  };
  for (const [column, value] of Object.entries(data)) {
    if (!RESERVED_PRODUCT_COLUMNS.has(column)) {
      product[toCamelCase(column)] = value;
    }
  }
  return product;
}

function invalidCatalogRow(logger: Logger): never {
  logger.error('Invalid catalog row shape', {
    flow: 'search',
    step: 'catalog_row_decode',
  });
  throw new HttpError(503, 'UNAVAILABLE', 'Database unavailable', undefined, 5);
}

function decodeStoredProduct(row: unknown, logger: Logger): StoredProduct {
  const parsed = StoredProductRowSchema.safeParse(row);
  if (!parsed.success) {
    return invalidCatalogRow(logger);
  }
  return materializeStoredProduct(parsed.data);
}

export interface CatalogReader {
  findBySku(itemCode: string, scope: CatalogScope): Promise<StoredProduct[]>;
  findNameCandidates(
    query: string,
    scope: CatalogScope,
  ): Promise<StoredProduct[]>;
  findNameCandidatesBatch?(
    phrases: readonly string[],
    scope: CatalogScope,
  ): Promise<{ phrase: string; products: StoredProduct[] }[]>;
  findRankedNameCandidates?(
    phrases: readonly string[],
    scope: CatalogScope,
  ): Promise<RankedKeywordList[]>;
  readSnapshotIdentity?(): Promise<string | null>;
}

export interface VectorDocumentRequest {
  readonly phrase: string;
  readonly documentIds: readonly string[];
}

export interface VectorCatalogReader extends CatalogReader {
  findByDocumentIds(
    documentIds: readonly string[],
    scope: CatalogScope,
  ): Promise<StoredProduct[]>;
  findByDocumentIdsBatch?(
    requests: readonly VectorDocumentRequest[],
    scope: CatalogScope,
  ): Promise<{ phrase: string; products: StoredProduct[] }[]>;
}

interface SnapshotOptions {
  priority?: 'normal' | 'continuation';
  onAdmitted?: () => void;
}

export interface CatalogSnapshotStore {
  withSnapshot<T>(
    fn: (reader: VectorCatalogReader) => Promise<T>,
    options?: SnapshotOptions,
  ): Promise<T>;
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
  readonly lists: RankedKeywordList[];
  readonly snapshot: string | null;
}

export interface VectorProductList {
  readonly phrase: string;
  readonly products: StoredProduct[];
}

export interface LocalVectorResolution {
  readonly keywordLists: RankedKeywordList[];
  readonly vectorLists: VectorProductList[];
  readonly reread: boolean;
  readonly hydrated: boolean;
  readonly snapshot: string | null;
}

export class PgCatalog implements CatalogStore, CatalogSnapshotStore {
  private readonly pool: SqlPool;
  private readonly logger: Logger;
  private readonly gate: ReturnType<typeof createConcurrencyGate> | undefined;

  constructor(
    pool: SqlPool,
    logger: Logger,
    gate?: ReturnType<typeof createConcurrencyGate>,
  ) {
    this.pool = pool;
    this.logger = logger;
    this.gate = gate;
  }

  async withSnapshot<T>(
    fn: (reader: VectorCatalogReader) => Promise<T>,
    options: SnapshotOptions = {},
  ): Promise<T> {
    const started = performance.now();
    let admissionWaitMs = 0;
    let connectStarted = started;
    let connectedAt: number | undefined;
    const read = async (waitMs: number) => {
      admissionWaitMs = waitMs;
      options.onAdmitted?.();
      connectStarted = performance.now();
      let checkoutEnded = connectStarted;
      const result = await this.readSnapshot(fn, () => {
        checkoutEnded = performance.now();
        connectedAt = checkoutEnded;
      });
      this.logger.debug('Catalog snapshot complete', {
        admissionWaitMs,
        connectMs: checkoutEnded - connectStarted,
        snapshotMs: performance.now() - checkoutEnded,
      });
      return result;
    };
    try {
      if (this.gate) return await this.gate.run(read, options);
      return await read(0);
    } catch (error) {
      const ended = performance.now();
      const queryStarted = connectedAt ?? ended;
      const admissionError = readDatabaseErrorMeta(error);
      const meta =
        admissionError?.phase === 'admission'
          ? admissionError
          : describeDatabaseError(error, {
              phase: connectedAt === undefined ? 'connect' : 'query',
              admissionWaitMs,
              connectMs: queryStarted - connectStarted,
              queryMs: ended - queryStarted,
            });
      this.logger.error('Database operation failed', {
        ...meta,
        databaseMs: ended - started,
        ...databasePoolCounts(this.pool),
      });
      const failure =
        error instanceof HttpError
          ? error
          : new HttpError(
              503,
              'UNAVAILABLE',
              'Database unavailable',
              undefined,
              5,
            );
      attachDatabaseErrorMeta(failure, meta);
      throw failure;
    }
  }

  private async readSnapshot<T>(
    fn: (reader: VectorCatalogReader) => Promise<T>,
    onConnected: () => void,
  ): Promise<T> {
    const client = await this.pool.connect();
    onConnected();
    let discardClient = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const result = await fn(new PgReader(client, this.logger));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discardClient = true;
      }
      throw error;
    } finally {
      client.release(discardClient);
    }
  }
}

class PgReader implements VectorCatalogReader {
  private readonly client: SqlClient;
  private readonly logger: Logger;

  constructor(client: SqlClient, logger: Logger) {
    this.client = client;
    this.logger = logger;
  }

  async findBySku(
    itemCode: string,
    scope: CatalogScope,
  ): Promise<StoredProduct[]> {
    const result = await this.client.query(SKU_SQL, [
      itemCode,
      scope.country,
      scope.chainIds,
    ]);
    return result.rows.map((row) => decodeStoredProduct(row, this.logger));
  }

  async findNameCandidates(
    query: string,
    scope: CatalogScope,
  ): Promise<StoredProduct[]> {
    const result = await this.client.query(NAME_CANDIDATE_SQL, [
      query.trim(),
      normalizeQuery(query),
      tokenize(query),
      scope.country,
      scope.chainIds,
    ]);
    return result.rows.map((row) => decodeStoredProduct(row, this.logger));
  }

  async findNameCandidatesBatch(
    phrases: readonly string[],
    scope: CatalogScope,
    projection: 'full' | 'ranking' = 'full',
  ): Promise<{ phrase: string; products: StoredProduct[] }[]> {
    if (phrases.length === 0) return [];
    const sql = nameCandidatesBatchSql(phrases.length, projection);
    const values: unknown[] = [scope.country, scope.chainIds];
    for (const phrase of phrases) {
      const trimmed = phrase.trim();
      values.push(trimmed, normalizeQuery(trimmed), tokenize(trimmed));
    }
    const result = await this.client.query(sql, values);
    const groups = phrases.map(
      (phrase): { phrase: string; products: StoredProduct[] } => ({
        phrase,
        products: [],
      }),
    );
    for (const row of result.rows) {
      const parsed = NameBatchRowSchema.safeParse(row);
      if (!parsed.success) {
        return invalidCatalogRow(this.logger);
      }
      groups[parsed.data.phrase_idx]?.products.push(
        materializeStoredProduct(parsed.data),
      );
    }
    return groups;
  }

  async findRankedNameCandidates(
    phrases: readonly string[],
    scope: CatalogScope,
  ): Promise<RankedKeywordList[]> {
    const lists = rankKeywordLists(
      await this.findNameCandidatesBatch(phrases, scope, 'ranking'),
    );
    const matched = new Map<string, StoredProduct>();
    for (const { hits } of lists) {
      for (const { product } of hits) matched.set(productKey(product), product);
    }
    if (matched.size === 0) return lists;

    const products = [...matched.values()];
    const result = await this.client.query(KEYWORD_PRODUCTS_BATCH_SQL, [
      products.map(({ chainId }) => chainId),
      products.map(({ itemCode }) => itemCode),
      scope.country,
    ]);
    const hydrated = new Map(
      result.rows.map((row) => {
        const product = decodeStoredProduct(row, this.logger);
        return [productKey(product), product] as const;
      }),
    );
    return lists.map(({ phrase, hits }) => ({
      phrase,
      hits: hits.map(({ product, score }) => ({
        score,
        product:
          hydrated.get(productKey(product)) ?? invalidCatalogRow(this.logger),
      })),
    }));
  }

  async findByDocumentIds(
    documentIds: readonly string[],
    scope: CatalogScope,
  ): Promise<StoredProduct[]> {
    if (documentIds.length === 0) return [];
    const result = await this.client.query(READY_VECTOR_PRODUCTS_SQL, [
      documentIds,
      scope.country,
      scope.chainIds,
    ]);
    return result.rows.map((row) => decodeStoredProduct(row, this.logger));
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
    const slots = requests.map(
      (request) =>
        new Array<StoredProduct | undefined>(request.documentIds.length),
    );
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
      const parsed = VectorBatchRowSchema.safeParse(row);
      if (!parsed.success) {
        return invalidCatalogRow(this.logger);
      }
      const phraseIndex = parsed.data.phrase_idx;
      const hitIndex = parsed.data.hit_idx;
      if (!Number.isInteger(phraseIndex) || !Number.isInteger(hitIndex)) {
        continue;
      }
      const phraseSlots = slots[phraseIndex];
      if (!phraseSlots || hitIndex < 0 || hitIndex >= phraseSlots.length) {
        continue;
      }
      phraseSlots[hitIndex] = materializeStoredProduct(parsed.data);
    }
    return requests.map(({ phrase }, index) => {
      const products: StoredProduct[] = [];
      for (const product of slots[index] ?? []) {
        if (product !== undefined) {
          products.push(product);
        }
      }
      return { phrase, products };
    });
  }

  async readSnapshotIdentity(): Promise<string | null> {
    const result = await this.client.query(
      'SELECT pg_current_snapshot()::text AS snapshot',
    );
    const parsed = SnapshotRowSchema.safeParse(result.rows[0]);
    if (!parsed.success) {
      return null;
    }
    const snapshot = parsed.data.snapshot;
    return typeof snapshot === 'string' && snapshot.trim().length > 0
      ? snapshot
      : null;
  }
}

export async function readLocalKeywordPhase(
  catalog: CatalogSnapshotStore,
  queryOrPhrases:
    | Pick<SearchQuery, 'q' | 'alternativeQuery'>
    | readonly string[],
  scope: CatalogScope,
  captureSnapshot = true,
  onAdmitted?: () => void,
): Promise<LocalKeywordPhase> {
  const phrases =
    'q' in queryOrPhrases ? searchPhrases(queryOrPhrases) : queryOrPhrases;
  let admitted = false;
  const admit = () => {
    if (admitted) return;
    admitted = true;
    onAdmitted?.();
  };
  return catalog.withSnapshot(
    async (reader) => {
      admit();
      const snapshot = captureSnapshot
        ? await readSnapshotIdentity(reader)
        : null;
      const lists = await readRankedKeywordListsForPhrases(
        reader,
        phrases,
        scope,
      );
      return { lists, snapshot };
    },
    { onAdmitted: admit },
  );
}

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

  return catalog.withSnapshot(
    async (reader) => {
      const snapshot = await readSnapshotIdentity(reader);
      const vectorLists = await resolveVectorLists(reader, requests, scope);
      const reusable =
        keywordPhase.snapshot !== null &&
        snapshot !== null &&
        snapshot === keywordPhase.snapshot;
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
    },
    { priority: 'continuation' },
  );
}

export async function runSearch(
  store: CatalogStore,
  query: SearchQuery,
  limitPerChain: number,
  scope: CatalogScope,
): Promise<{ items: SearchResult[]; candidatesScored: number }> {
  return store.withSnapshot((reader) =>
    readSearch(reader, query, limitPerChain, scope),
  );
}

export async function readSearch(
  reader: CatalogReader,
  query: SearchQuery,
  limitPerChain: number,
  scope: CatalogScope,
): Promise<{ items: SearchResult[]; candidatesScored: number }> {
  if (query.queryType === 'sku') {
    const products = await reader.findBySku(query.q, scope);
    return {
      items: rankProducts(products, query, limitPerChain),
      candidatesScored: products.length,
    };
  }
  const lists = await readKeywordLists(reader, query, scope);
  const distinct = new Map(
    lists.flatMap(({ products }) =>
      products.map((product) => [productKey(product), product] as const),
    ),
  );
  const products = [...distinct.values()];
  return {
    items: rankProducts(products, query, limitPerChain),
    candidatesScored: products.length,
  };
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
  if (reader.findRankedNameCandidates) {
    return reader.findRankedNameCandidates(phrases, scope);
  }
  return rankKeywordLists(
    await readKeywordListsForPhrases(reader, phrases, scope),
  );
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
    lists.push({
      phrase,
      products: await reader.findNameCandidates(phrase, scope),
    });
  }
  return lists;
}

function rankKeywordLists(
  lists: readonly { phrase: string; products: StoredProduct[] }[],
): RankedKeywordList[] {
  return lists.map(({ phrase, products }) => ({
    phrase,
    hits: rankKeywordCandidates(products, phrase),
  }));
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
    const products =
      documentIds.length === 0
        ? []
        : await reader.findByDocumentIds(documentIds, scope);
    lists.push({ phrase, products });
  }
  return lists;
}

async function readSnapshotIdentity(
  reader: CatalogReader,
): Promise<string | null> {
  if (!reader.readSnapshotIdentity) return null;
  const snapshot = await reader.readSnapshotIdentity();
  return typeof snapshot === 'string' && snapshot.trim().length > 0
    ? snapshot
    : null;
}

function productKey(product: StoredProduct): string {
  return JSON.stringify([product.chainId, product.itemCode]);
}
