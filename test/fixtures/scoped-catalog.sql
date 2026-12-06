-- Country-tagged test rows for the API's read contract.
ALTER TABLE public.products ADD COLUMN country_code text NOT NULL DEFAULT 'IL';

INSERT INTO public.chains (id, display_name)
VALUES ('carrefour-es', 'Carrefour Spain'), ('fixture-es', 'Disabled Spanish chain');

INSERT INTO public.refresh_run_chains (run_id, chain_id, status)
SELECT $1, id, 'PENDING' FROM public.chains WHERE id IN ('carrefour-es', 'fixture-es');

INSERT INTO public.products (chain_id, item_code, item_name, item_price, sample_count, run_id, name_tokens, country_code)
VALUES
  ('shufersal', '00123', 'oat milk', '12.90', 1, $1, ARRAY['oat', 'milk'], 'IL'),
  ('carrefour-es', '00123', 'unsweetened oat milk', '2.30', 1, $1, ARRAY['unsweetened', 'oat', 'milk'], 'ES'),
  ('fixture-es', '00123', 'oat milk', '3.40', 1, $1, ARRAY['oat', 'milk'], 'ES');
