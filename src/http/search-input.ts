import { type CountryCode, parseCountryCode } from '../contracts/chains.ts';
import type { MarketRegistry } from '../contracts/markets.ts';
import type { SearchQuery } from '../search/rank.ts';
import { HttpError, UnsupportedCountryError } from './errors.ts';

export function parseSearchCountry(
  value: unknown,
  markets: MarketRegistry,
): CountryCode {
  if (typeof value === 'string' && /^[A-Za-z]{2}$/.test(value)) {
    const country = parseCountryCode(value.toUpperCase());
    if (country !== undefined) {
      if (markets.supportedCountries.includes(country)) return country;
      throw new UnsupportedCountryError(markets.supportedCountries);
    }
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    'country must be two ASCII letters',
    [{ path: 'country' }],
  );
}

export function parseSearchQuery(input: {
  queryType: unknown;
  q: unknown;
  alternativeQuery?: unknown;
}): SearchQuery {
  if (input.queryType !== 'name' && input.queryType !== 'sku') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'queryType must be name or sku',
      [{ path: 'queryType' }],
    );
  }
  if (typeof input.q !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'q must be a string', [
      { path: 'q' },
    ]);
  }
  const q = input.q.trim();
  if (q.length < 1 || q.length > 200) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'q must be between 1 and 200 characters',
      [{ path: 'q' }],
    );
  }
  if (input.alternativeQuery === undefined)
    return { queryType: input.queryType, q };
  const details = [{ path: 'alternativeQuery' }];
  if (input.queryType !== 'name') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'alternativeQuery requires a name search',
      details,
    );
  }
  const alternativeQuery =
    typeof input.alternativeQuery === 'string'
      ? input.alternativeQuery.trim()
      : '';
  if (alternativeQuery.length < 1 || alternativeQuery.length > 200) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'alternativeQuery must be between 1 and 200 characters',
      details,
    );
  }
  return { queryType: input.queryType, q, alternativeQuery };
}

export function rejectUnknownQueryKeys(
  query: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const extra = Object.keys(query).find((key) => !allowed.includes(key));
  if (extra)
    throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request', [
      { path: extra },
    ]);
}
