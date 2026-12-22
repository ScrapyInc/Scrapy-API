import { normalizeQuery, tokenize } from './score.ts';

export interface StoredCandidate {
  itemCode: string;
  itemName: string | null;
  nameTokens: readonly string[];
}

/**
 * Name-search recall rule shared by SQL and tests. Manufacturer text is not a
 * candidate path. The exact-name branch mirrors `lower(btrim(item_name)) = $2`
 * in the SQL, which is the only exact-name recall path now that
 * `normalized_name` is gone.
 */
export function matchesStoredCandidate(product: StoredCandidate, query: string): boolean {
  const q = query.trim();
  if (q.length === 0) return false;
  if (product.itemCode === q) return true;
  if (product.itemName !== null && normalizeQuery(product.itemName) === normalizeQuery(q)) return true;
  return tokenize(q).some((token) => product.nameTokens.includes(token));
}

const NAME_MATCH = `item_code = $1
   OR lower(btrim(item_name)) = $2
   OR name_tokens && $3::text[]`;

export const NAME_CANDIDATE_SQL = `
SELECT *
FROM public.products
WHERE country_code = $4 AND chain_id = ANY($5::text[])
  AND (${NAME_MATCH})
`;

/**
 * Builds one parameterized candidate statement for ordered, distinct keyword
 * phrases. Every UNION ALL branch repeats the country/chain scoping and the
 * exact-code, normalized-name, and token predicates for its own phrase, tagged
 * with an internal `phrase_idx` ordinal. Results are grouped by that ordinal in
 * the reader and scored separately with `rankKeywordCandidates`; the ordinal is
 * stripped before products are returned so it never leaks into product data or
 * responses. One statement avoids queuing one query per phrase on one client.
 */
export function nameCandidatesBatchSql(phraseCount: number): string {
  if (phraseCount < 1) {
    throw new Error('nameCandidatesBatchSql requires at least one phrase');
  }
  const branches: string[] = [];
  // $1 = country_code, $2 = chain_ids; each phrase adds three match params.
  let param = 3;
  for (let index = 0; index < phraseCount; index += 1) {
    const code = param++;
    const name = param++;
    const tokens = param++;
    branches.push([
      `SELECT *, ${index} AS phrase_idx`,
      'FROM public.products',
      'WHERE country_code = $1 AND chain_id = ANY($2::text[])',
      `AND (item_code = $${code}`,
      `   OR lower(btrim(item_name)) = $${name}`,
      `   OR name_tokens && $${tokens}::text[])`,
    ].join('\n'));
  }
  return branches.join('\nUNION ALL\n');
}

export const SKU_SQL = `
SELECT *
FROM public.products
WHERE item_code = $1
  AND country_code = $2 AND chain_id = ANY($3::text[])
`;

export const READY_VECTOR_PRODUCTS_SQL = `
SELECT product.*
FROM unnest($1::bigint[]) WITH ORDINALITY AS hit(document_id, position)
JOIN public.ready_product_embeddings AS ready ON ready.document_id = hit.document_id
JOIN public.products AS product ON product.chain_id = ready.chain_id AND product.item_code = ready.item_code
WHERE ready.country_code = $2 AND product.country_code = $2 AND product.chain_id = ANY($3::text[])
ORDER BY hit.position
`;

/**
 * Resolves ready vector hits for every phrase in one parameterized statement.
 * Parallel arrays carry document IDs as bigint-compatible strings plus their
 * zero-based phrase and hit ordinals, so repeated IDs, shared products,
 * missing products and empty phrase lists reconstruct each phrase's
 * hit-ordered list. Ordinals stay out of product rows. The ready join, country
 * predicate and chain filter match READY_VECTOR_PRODUCTS_SQL.
 */
export const READY_VECTOR_PRODUCTS_BATCH_SQL = `
SELECT hit.phrase_idx, hit.hit_idx, product.*
FROM unnest($1::bigint[], $2::int[], $3::int[]) AS hit(document_id, phrase_idx, hit_idx)
JOIN public.ready_product_embeddings AS ready ON ready.document_id = hit.document_id
JOIN public.products AS product ON product.chain_id = ready.chain_id AND product.item_code = ready.item_code
WHERE ready.country_code = $4 AND product.country_code = $4 AND product.chain_id = ANY($5::text[])
ORDER BY hit.phrase_idx, hit.hit_idx
`;
