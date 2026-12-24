import { type CountryCode, isCountryCode } from './chains.ts';

export type SourceKind = 'local' | 'live';
export type SourceAdapters = Readonly<Record<string, SourceKind>>;
export const LOCAL_CATALOG_ADAPTER = 'catalog';

interface Binding {
  readonly country: CountryCode;
  readonly adapterId: string;
  readonly enabled: boolean;
}

export type SourceBinding = Binding &
  (
    | { readonly kind: 'local'; readonly chainIds: readonly string[] }
    | { readonly kind: 'live' }
  );

export interface MarketRegistry {
  readonly supportedCountries: readonly CountryCode[];
  sourcesFor(country: CountryCode): readonly SourceBinding[];
}

export function parseCatalogIdentityManifest(
  value: unknown,
): ReadonlyMap<string, CountryCode> | undefined {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.chains) ||
    !Array.isArray(value.feeds)
  ) {
    return undefined;
  }

  const chains = new Map<string, CountryCode>();
  for (const chain of value.chains as unknown[]) {
    if (
      !isRecord(chain) ||
      !isId(chain.id) ||
      !isCountryCode(chain.countryCode) ||
      chains.has(chain.id)
    ) {
      return undefined;
    }
    chains.set(chain.id, chain.countryCode);
  }

  const feedIds = new Set<string>();
  for (const feed of value.feeds as unknown[]) {
    if (
      !isRecord(feed) ||
      !isId(feed.id) ||
      !isId(feed.chainId) ||
      !isCountryCode(feed.countryCode) ||
      chains.get(feed.chainId) !== feed.countryCode ||
      feedIds.has(feed.id)
    ) {
      return undefined;
    }
    feedIds.add(feed.id);
  }
  return chains;
}

export function parseSourceBindings(
  value: unknown,
  adapters: SourceAdapters,
): SourceBinding[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const bindings: SourceBinding[] = [];
  const seen = new Set<string>();
  for (const entry of value as unknown[]) {
    if (!isRecord(entry)) return undefined;
    const { country, adapterId, enabled, kind, chainIds } = entry;
    if (
      !isCountryCode(country) ||
      !isId(adapterId) ||
      typeof enabled !== 'boolean' ||
      (kind !== 'local' && kind !== 'live') ||
      !Object.hasOwn(adapters, adapterId) ||
      adapters[adapterId] !== kind
    ) {
      return undefined;
    }

    const key = `${country}/${adapterId}`;
    if (seen.has(key)) return undefined;
    seen.add(key);

    if (kind === 'local') {
      if (
        !Array.isArray(chainIds) ||
        chainIds.length === 0 ||
        !chainIds.every(isId) ||
        new Set(chainIds).size !== chainIds.length
      ) {
        return undefined;
      }
      bindings.push(
        Object.freeze({
          country,
          adapterId,
          enabled,
          kind,
          chainIds: Object.freeze([...chainIds]),
        }),
      );
    } else {
      if (chainIds !== undefined) return undefined;
      bindings.push(Object.freeze({ country, adapterId, enabled, kind }));
    }
  }
  return bindings;
}

export function createMarketRegistry(
  bindings: readonly SourceBinding[],
): MarketRegistry {
  const markets = new Map<CountryCode, SourceBinding[]>();
  for (const binding of bindings) {
    if (!binding.enabled) continue;
    const sources = markets.get(binding.country);
    if (sources) {
      sources.push(binding);
    } else {
      markets.set(binding.country, [binding]);
    }
  }
  for (const sources of markets.values()) Object.freeze(sources);
  return {
    supportedCountries: Object.freeze([...markets.keys()].sort()),
    sourcesFor: (country) => markets.get(country) ?? [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(value);
}
