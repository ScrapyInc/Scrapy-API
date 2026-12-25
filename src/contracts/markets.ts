import { z } from 'zod';

import { type CountryCode, parseCountryCode } from './chains.ts';

type SourceKind = 'local' | 'live';
export type SourceAdapters = Readonly<Record<string, SourceKind>>;
export const LOCAL_CATALOG_ADAPTER = 'catalog';

const IdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
const CountryCodeSchema = z.string().transform((value, ctx): CountryCode => {
  const parsed = parseCountryCode(value);
  if (parsed === undefined) {
    ctx.addIssue({ code: 'custom', message: 'Invalid country code' });
    return z.NEVER;
  }
  return parsed;
});

const CatalogIdentityManifestSchema = z.object({
  schemaVersion: z.literal(1),
  chains: z.array(
    z.object({
      id: IdSchema,
      countryCode: CountryCodeSchema,
    }),
  ),
  feeds: z.array(
    z.object({
      id: IdSchema,
      chainId: IdSchema,
      countryCode: CountryCodeSchema,
    }),
  ),
});

const SourceBindingEntrySchema = z.discriminatedUnion('kind', [
  z.object({
    country: CountryCodeSchema,
    adapterId: IdSchema,
    enabled: z.boolean(),
    kind: z.literal('local'),
    chainIds: z.array(IdSchema).min(1),
  }),
  z.object({
    country: CountryCodeSchema,
    adapterId: IdSchema,
    enabled: z.boolean(),
    kind: z.literal('live'),
    chainIds: z.undefined().optional(),
  }),
]);

type SourceBindingEntry = z.infer<typeof SourceBindingEntrySchema>;
const SourceBindingsSchema = z.array(SourceBindingEntrySchema);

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
  const parsed = CatalogIdentityManifestSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }

  const chains = new Map<string, CountryCode>();
  for (const chain of parsed.data.chains) {
    if (chains.has(chain.id)) {
      return undefined;
    }
    chains.set(chain.id, chain.countryCode);
  }

  const feedIds = new Set<string>();
  for (const feed of parsed.data.feeds) {
    if (chains.get(feed.chainId) !== feed.countryCode || feedIds.has(feed.id)) {
      return undefined;
    }
    feedIds.add(feed.id);
  }
  return chains;
}

function toFrozenBinding(
  entry: SourceBindingEntry,
  adapters: SourceAdapters,
  seen: Set<string>,
): SourceBinding | undefined {
  const { country, adapterId, enabled, kind } = entry;
  if (!Object.hasOwn(adapters, adapterId) || adapters[adapterId] !== kind) {
    return undefined;
  }
  const key = `${country}/${adapterId}`;
  if (seen.has(key)) {
    return undefined;
  }
  seen.add(key);

  if (entry.kind === 'local') {
    if (new Set(entry.chainIds).size !== entry.chainIds.length) {
      return undefined;
    }
    return Object.freeze({
      country,
      adapterId,
      enabled,
      kind: 'local',
      chainIds: Object.freeze([...entry.chainIds]),
    });
  }
  return Object.freeze({ country, adapterId, enabled, kind: 'live' });
}

export function parseSourceBindings(
  value: unknown,
  adapters: SourceAdapters,
): SourceBinding[] | undefined {
  const parsed = SourceBindingsSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }

  const bindings: SourceBinding[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.data) {
    const binding = toFrozenBinding(entry, adapters, seen);
    if (binding === undefined) {
      return undefined;
    }
    bindings.push(binding);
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
