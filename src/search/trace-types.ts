import { buildRerankPassage } from './rerank.ts';
import type { SearchResult } from './row-result.ts';

export type SearchTraceSource = 'search' | 'playground_search';
export type SearchTraceMode = 'hybrid' | 'keyword_only';
export type SearchTraceStatus = 'ok' | 'error';
export type SearchTraceErrorStage =
  'semantic' | 'local_db' | 'rerank' | 'unknown' | `live:${string}`;

export interface SearchTraceConfigSnapshot {
  appVersion: string;
  chainShortlistCap: number;
  rerankLenCap: number;
  rerankResultLimit: number;
  rrfK: number;
  embeddingModel: string | null;
  vectorDimensions: number | null;
  vectorTopK: number | null;
  similarityThreshold: number | null;
  zillizCollection: string | null;
  rerankModel: string | null;
}

export interface SearchTraceTimingsMs {
  totalMs: number;
  semanticMs: number;
  localDbMs: number;
  liveMs: number;
  fusionMs: number;
  rerankMs: number;
}

export interface TraceVectorRawHit {
  phrase: string;
  rank: number;
  documentId: string;
  similarity: number;
}

export interface TraceVectorResolvedHit {
  phrase: string;
  rank: number;
  chainId: string;
  sku: string;
  itemName: string | null;
}

export interface TraceKeywordHit {
  phrase: string;
  rank: number;
  chainId: string;
  sku: string;
  itemName: string | null;
}

export interface TraceLiveHit {
  sourceId: string;
  phrase: string;
  rank: number;
  chainId: string;
  sku: string | null;
  itemName: string | null;
}

export interface TraceFusedResult {
  rank: number;
  productKey: string;
  chainId: string;
  sku: string | null;
  rrfScore: number;
}

export interface TraceRerankShortlistItem {
  preRank: number;
  productKey: string;
  chainId: string;
  sku: string | null;
  passage: string;
}

export interface TraceFinalResult {
  rank: number;
  chainId: string;
  sku: string | null;
  itemName: string | null;
  manufactureName: string | null;
  itemPrice: string | number | null;
  quantity: string | number | null;
  unitQty: string | null;
  score: number;
  passage: string;
}

export interface SearchTraceStageOutputs {
  vectorRawHits: TraceVectorRawHit[];
  vectorResolved: TraceVectorResolvedHit[];
  keywordHits: TraceKeywordHit[];
  liveHits: TraceLiveHit[];
  fusedResults: TraceFusedResult[];
  rerankShortlist: TraceRerankShortlistItem[];
  finalResults: TraceFinalResult[];
}

export interface SearchTraceRecord {
  requestId: string;
  createdAt: string;
  source: SearchTraceSource;
  country: string;
  queryType: 'name' | 'sku';
  q: string;
  alternativeQuery: string | null;
  searchMode: SearchTraceMode;
  status: SearchTraceStatus;
  errorStage: SearchTraceErrorStage | null;
  errorCode: string | null;
  configSnapshot: SearchTraceConfigSnapshot;
  timingsMs: SearchTraceTimingsMs;
  stageOutputs: SearchTraceStageOutputs;
  candidatesScored: number;
  shortlistCount: number;
  resultCount: number;
}

export interface SearchTraceSink {
  record(trace: SearchTraceRecord): void;
  drain(timeoutMs?: number): Promise<void>;
}

export interface HybridSearchTrace {
  timingsMs: Omit<SearchTraceTimingsMs, 'totalMs'>;
  stageOutputs: SearchTraceStageOutputs;
  shortlistCount: number;
}

export interface SearchStageErrorTrace {
  errorStage: SearchTraceErrorStage;
  errorCode: string;
  timingsMs: Omit<SearchTraceTimingsMs, 'totalMs'>;
  stageOutputs: SearchTraceStageOutputs;
  candidatesScored: number;
  shortlistCount: number;
}

const errorTraces = new WeakMap<object, SearchStageErrorTrace>();

export function emptyStageOutputs(): SearchTraceStageOutputs {
  return {
    vectorRawHits: [],
    vectorResolved: [],
    keywordHits: [],
    liveHits: [],
    fusedResults: [],
    rerankShortlist: [],
    finalResults: [],
  };
}

export function emptyStageTimings(): Omit<SearchTraceTimingsMs, 'totalMs'> {
  return {
    semanticMs: 0,
    localDbMs: 0,
    liveMs: 0,
    fusionMs: 0,
    rerankMs: 0,
  };
}

export function attachSearchErrorTrace(
  error: Error,
  trace: SearchStageErrorTrace,
): void {
  errorTraces.set(error, trace);
}

export function readSearchErrorTrace(
  error: unknown,
): SearchStageErrorTrace | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  return errorTraces.get(error);
}

export function buildTraceFinalResults(
  items: readonly SearchResult[],
): TraceFinalResult[] {
  return items.map((item, index) => ({
    rank: index + 1,
    chainId: readNullableString(item.chainId) ?? '',
    sku: readNullableString(item.itemCode),
    itemName: readNullableString(item.itemName),
    manufactureName: readNullableString(item.manufactureName),
    itemPrice: readNullableStringOrNumber(item.itemPrice),
    quantity: readNullableStringOrNumber(item.quantity),
    unitQty: readNullableString(item.unitQty),
    score: item.score,
    passage: buildRerankPassage(item),
  }));
}

export function readNullableString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  return null;
}

function readNullableStringOrNumber(value: unknown): string | number | null {
  if (typeof value === 'string' || typeof value === 'number') return value;
  return null;
}
