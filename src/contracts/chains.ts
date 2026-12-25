export const CHAIN_IDS = [
  'shufersal',
  'carrefour',
  'rami-levy',
  'yochananof',
  'osher-ad',
  'victory',
  'mahsanei-hashuk',
  'hatzi-hinam',
  'tiv-taam',
  'keshet-teamim',
] as const;

export type ChainId = (typeof CHAIN_IDS)[number];

const CHAIN_ID_SET: ReadonlySet<string> = new Set(CHAIN_IDS);

export function isChainId(value: string): value is ChainId {
  return CHAIN_ID_SET.has(value);
}

export type CountryCode = Uppercase<string>;

export function isCountryCode(value: unknown): value is CountryCode {
  return typeof value === 'string' && /^[A-Z]{2}$/.test(value);
}
