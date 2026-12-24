export interface CreditPack {
  id: string;
  amountUsd: number;
  amountCents: number;
  credits: number;
}

export const CREDIT_PACKS: readonly CreditPack[] = Object.freeze([
  Object.freeze({
    id: 'pack_10usd',
    amountUsd: 10,
    amountCents: 1000,
    credits: 10000,
  }),
  Object.freeze({
    id: 'pack_50usd',
    amountUsd: 50,
    amountCents: 5000,
    credits: 55000,
  }),
  Object.freeze({
    id: 'pack_100usd',
    amountUsd: 100,
    amountCents: 10000,
    credits: 115000,
  }),
]);

const CREDIT_PACKS_BY_ID = new Map(CREDIT_PACKS.map((pack) => [pack.id, pack]));

export function getCreditPack(packId: string): CreditPack | null {
  return CREDIT_PACKS_BY_ID.get(packId) ?? null;
}

export function listCreditPacks(): CreditPack[] {
  return [...CREDIT_PACKS];
}
