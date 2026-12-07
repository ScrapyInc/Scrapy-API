import type { CountryCode } from '../contracts/chains.ts';
import type { CandidateRow } from './fusion.ts';
import type { SearchQuery } from './rank.ts';

interface LiveOffer {
  // The adapter supplies a country only when it can verify market membership.
  countryCode?: CountryCode;
  chainId: string;
  rowId: string;
  retailerSku?: string;
  data: Record<string, unknown>;
}

export interface LiveSearchAdapter {
  timeoutMs: number;
  // Scope the provider query before its result limit and return offers in provider rank order.
  search(
    query: Pick<SearchQuery, 'queryType' | 'q'>,
    country: CountryCode,
    signal: AbortSignal,
  ): Promise<readonly LiveOffer[]>;
}

export async function readLiveCandidates(
  adapter: LiveSearchAdapter,
  sourceId: string,
  sourcePriority: number,
  query: Pick<SearchQuery, 'queryType' | 'q'>,
  country: CountryCode,
): Promise<CandidateRow[]> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Live source deadline exceeded');
      controller.abort(error);
      reject(error);
    }, adapter.timeoutMs);
  });
  try {
    const offers = await Promise.race([adapter.search(query, country, controller.signal), deadline]);
    return offers
      .filter((offer) => offer.countryCode === country && offer.chainId.trim() && offer.rowId.trim())
      .filter((offer) => query.queryType !== 'sku' || offer.retailerSku === query.q)
      .map(({ chainId, retailerSku, rowId, data }) => ({
        chainId, retailerSku, rowId, sourceId, sourcePriority,
        data: { ...data, chainId, countryCode: country, itemCode: retailerSku ?? null },
      }));
  } finally {
    clearTimeout(timer);
  }
}
