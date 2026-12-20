-- Vendored read-only copy of public.search_traces DDL for Scrapy-API integration tests.
-- Authoritative schema ownership lives in Scrapy-Evals/db/schema.sql.

CREATE TABLE IF NOT EXISTS public.search_traces (
  request_id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source TEXT NOT NULL CHECK (source IN ('search', 'playground_search')),
  country TEXT NOT NULL,
  query_type TEXT NOT NULL CHECK (query_type IN ('name', 'sku')),
  q TEXT NOT NULL,
  alternative_query TEXT,
  search_mode TEXT NOT NULL CHECK (search_mode IN ('hybrid', 'keyword_only')),
  status TEXT NOT NULL CHECK (status IN ('ok', 'error')),
  error_stage TEXT,
  error_code TEXT,
  config_snapshot JSONB NOT NULL,
  timings_ms JSONB NOT NULL,
  stage_outputs JSONB NOT NULL,
  candidates_scored INTEGER NOT NULL,
  shortlist_count INTEGER NOT NULL,
  result_count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS search_traces_created_at_idx
  ON public.search_traces (created_at DESC);

CREATE INDEX IF NOT EXISTS search_traces_country_query_type_created_at_idx
  ON public.search_traces (country, query_type, created_at DESC);

CREATE INDEX IF NOT EXISTS search_traces_status_error_stage_created_at_idx
  ON public.search_traces (status, error_stage, created_at DESC);
