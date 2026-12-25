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

const CHAIN_ID_MAP: ReadonlyMap<string, ChainId> = new Map(
  CHAIN_IDS.map((id) => [id, id]),
);

export function parseChainId(value: unknown): ChainId | undefined {
  return typeof value === 'string' ? CHAIN_ID_MAP.get(value) : undefined;
}

const UPPER_ASCII_LETTERS = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'J',
  'K',
  'L',
  'M',
  'N',
  'O',
  'P',
  'Q',
  'R',
  'S',
  'T',
  'U',
  'V',
  'W',
  'X',
  'Y',
  'Z',
] as const;

type UpperAsciiLetter = (typeof UPPER_ASCII_LETTERS)[number];

const UPPER_ASCII_MAP: ReadonlyMap<string, UpperAsciiLetter> = new Map(
  UPPER_ASCII_LETTERS.map((letter) => [letter, letter]),
);

export type CountryCode = Uppercase<string>;

export function parseCountryCode(value: unknown): CountryCode | undefined {
  if (typeof value !== 'string' || value.length !== 2) {
    return undefined;
  }
  const first = UPPER_ASCII_MAP.get(value.charAt(0));
  const second = UPPER_ASCII_MAP.get(value.charAt(1));
  if (first === undefined || second === undefined) {
    return undefined;
  }
  const code: `${UpperAsciiLetter}${UpperAsciiLetter}` = `${first}${second}`;
  return code;
}
