import { normalizeQuery, tokenize } from './score.ts';

export interface StoredCandidate {
  itemCode: string;
  itemName: string | null;
  nameTokens: readonly string[];
}

export function matchesStoredCandidate(
  product: StoredCandidate,
  query: string,
): boolean {
  const q = query.trim();
  if (q.length === 0) return false;
  if (product.itemCode === q) return true;
  if (
    product.itemName !== null &&
    normalizeQuery(product.itemName) === normalizeQuery(q)
  )
    return true;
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

export function nameCandidatesBatchSql(
  phraseCount: number,
  projection: 'full' | 'ranking' = 'full',
): string {
  if (phraseCount < 1) {
    throw new Error('nameCandidatesBatchSql requires at least one phrase');
  }
  const branches: string[] = [];
  const columns =
    projection === 'ranking'
      ? 'chain_id, item_code, item_name, manufacture_name, ARRAY[]::text[] AS name_tokens'
      : '*';
  let param = 3;
  for (let index = 0; index < phraseCount; index += 1) {
    const code = param++;
    const name = param++;
    const tokens = param++;
    branches.push(
      [
        `SELECT ${columns}, ${index} AS phrase_idx`,
        'FROM public.products',
        'WHERE country_code = $1 AND chain_id = ANY($2::text[])',
        `AND (item_code = $${code}`,
        `   OR lower(btrim(item_name)) = $${name}`,
        `   OR name_tokens && $${tokens}::text[])`,
      ].join('\n'),
    );
  }
  return branches.join('\nUNION ALL\n');
}

export const KEYWORD_PRODUCTS_BATCH_SQL = `
SELECT product.*
FROM unnest($1::text[], $2::text[]) AS hit(chain_id, item_code)
JOIN public.products AS product USING (chain_id, item_code)
WHERE product.country_code = $3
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

export const READY_VECTOR_PRODUCTS_BATCH_SQL = `
SELECT hit.phrase_idx, hit.hit_idx, product.*
FROM unnest($1::bigint[], $2::int[], $3::int[]) AS hit(document_id, phrase_idx, hit_idx)
JOIN public.ready_product_embeddings AS ready ON ready.document_id = hit.document_id
JOIN public.products AS product ON product.chain_id = ready.chain_id AND product.item_code = ready.item_code
WHERE ready.country_code = $4 AND product.country_code = $4 AND product.chain_id = ANY($5::text[])
ORDER BY hit.phrase_idx, hit.hit_idx
`;
