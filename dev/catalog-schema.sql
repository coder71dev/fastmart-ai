-- catalog-schema.sql — pgvector catalog index for fastmart-ai.
--
-- Run once per instance (after the Postgres image is pgvector/pgvector:pg16):
--   node dev/setup-catalog.mjs
-- or manually:
--   docker exec -i fastmart-n8n-postgres psql -U n8n -d fastmart_n8n \
--     -v ON_ERROR_STOP=1 < dev/catalog-schema.sql
--
-- The "fastmart Postgres (fastmart_ai DB)" credential actually points at
-- database fastmart_n8n (see dev/quality-eval-schema.sql). No store DB access:
-- every product fact came from the store's HTTP API.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS catalog_products (
  id                    BIGINT PRIMARY KEY,
  name                  TEXT NOT NULL,
  slug                  TEXT,
  barcode               TEXT,
  brand_id              INT,
  brand                 TEXT,
  category_id           INT,
  category              TEXT,
  category_path         TEXT,
  product_type          TEXT,
  routine_step          TEXT,
  form                  TEXT[] DEFAULT '{}',
  finish                TEXT[] DEFAULT '{}',
  price                 NUMERIC,
  stroked_price         NUMERIC,
  discount_percent      NUMERIC DEFAULT 0,
  save_amount           NUMERIC DEFAULT 0,
  price_per_unit        NUMERIC,
  price_unit            TEXT,
  in_stock              BOOLEAN NOT NULL DEFAULT true,
  stock                 INT DEFAULT 0,
  pre_order             BOOLEAN DEFAULT false,
  allow_stock_out       BOOLEAN DEFAULT false,
  rating                NUMERIC DEFAULT 0,
  reviews               INT DEFAULT 0,
  sold                  INT DEFAULT 0,
  is_new                BOOLEAN DEFAULT false,
  created_at            TIMESTAMPTZ,
  flash_deal            BOOLEAN DEFAULT false,
  flash_deal_title      TEXT,
  flash_deal_ends_at    TIMESTAMPTZ,
  custom_size           TEXT,
  sizes                 JSONB NOT NULL DEFAULT '[]',
  size_values           NUMERIC[] DEFAULT '{}',
  size_units            TEXT[] DEFAULT '{}',
  colors                TEXT[] DEFAULT '{}',
  shades                TEXT[] DEFAULT '{}',
  shade_count           INT DEFAULT 0,
  tags                  TEXT[] DEFAULT '{}',
  spf                   INT,
  pa_level              INT,
  description           TEXT,
  short_description     TEXT,
  meta_description      TEXT,
  custom_fields         JSONB NOT NULL DEFAULT '{}',
  custom_search         TEXT,
  free_from             TEXT[] DEFAULT '{}',
  ingredients           TEXT,
  ingredient_tokens     TEXT[] DEFAULT '{}',
  search_text           TEXT,
  content_hash          TEXT NOT NULL,
  embedding             vector(768),
  concern_embedding     vector(768),
  ingredients_embedding vector(768),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per (product, admin field, value). This is what makes ANY custom
-- field filterable, including fields that do not exist yet.
CREATE TABLE IF NOT EXISTS catalog_facets (
  product_id  BIGINT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
  field_key   TEXT NOT NULL,
  field_label TEXT NOT NULL,
  value       TEXT NOT NULL,
  value_norm  TEXT NOT NULL,
  PRIMARY KEY (product_id, field_key, value_norm)
);

-- Inverted dictionary: facet values, ingredient tokens, categories, brands.
-- The search tool resolves values from the query without knowing their field.
CREATE TABLE IF NOT EXISTS catalog_terms (
  token_norm TEXT NOT NULL,
  kind       TEXT NOT NULL,      -- facet | ingredient | category | brand
  field_key  TEXT,
  value      TEXT,
  weight     NUMERIC NOT NULL DEFAULT 1,
  PRIMARY KEY (token_norm, kind, field_key, value)
);

CREATE TABLE IF NOT EXISTS catalog_field_defs (
  field_key     TEXT PRIMARY KEY,
  field_label   TEXT NOT NULL,
  field_type    TEXT NOT NULL,
  value_count   INT NOT NULL DEFAULT 0,
  sample_values JSONB NOT NULL DEFAULT '[]',
  refreshed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS catalog_search_log (
  id           BIGSERIAL PRIMARY KEY,
  at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_query    TEXT,
  filters      JSONB,
  mode         TEXT,
  result_count INT,
  top_score    NUMERIC,
  relaxed      BOOLEAN DEFAULT false,
  latency_ms   INT
);

CREATE INDEX IF NOT EXISTS cp_category_idx ON catalog_products (category_id);
CREATE INDEX IF NOT EXISTS cp_brand_idx    ON catalog_products (brand_id);
CREATE INDEX IF NOT EXISTS cp_price_idx    ON catalog_products (price);
CREATE INDEX IF NOT EXISTS cp_created_idx  ON catalog_products (created_at);
CREATE INDEX IF NOT EXISTS cp_barcode_idx  ON catalog_products (barcode);
CREATE INDEX IF NOT EXISTS cp_colors_idx   ON catalog_products USING gin (colors);
CREATE INDEX IF NOT EXISTS cp_tags_idx     ON catalog_products USING gin (tags);
CREATE INDEX IF NOT EXISTS cp_free_idx     ON catalog_products USING gin (free_from);
CREATE INDEX IF NOT EXISTS cp_ingred_idx   ON catalog_products USING gin (ingredient_tokens);
CREATE INDEX IF NOT EXISTS cp_name_trgm    ON catalog_products USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS cp_short_trgm   ON catalog_products USING gin (short_description gin_trgm_ops);
CREATE INDEX IF NOT EXISTS cp_desc_trgm    ON catalog_products USING gin (description gin_trgm_ops);
CREATE INDEX IF NOT EXISTS cp_custom_trgm  ON catalog_products USING gin (custom_search gin_trgm_ops);
CREATE INDEX IF NOT EXISTS cp_ing_trgm     ON catalog_products USING gin (ingredients gin_trgm_ops);
CREATE INDEX IF NOT EXISTS cp_custom_gin   ON catalog_products USING gin (custom_fields jsonb_path_ops);
CREATE INDEX IF NOT EXISTS cf_key_val_idx  ON catalog_facets (field_key, value_norm);
CREATE INDEX IF NOT EXISTS cf_product_idx  ON catalog_facets (product_id);
CREATE INDEX IF NOT EXISTS ct_token_idx    ON catalog_terms (token_norm);
