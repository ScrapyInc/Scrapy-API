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
