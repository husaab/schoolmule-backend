-- shop_catalogue_migration.sql
--
-- School Shop, slice 1: the catalogue the office builds before anything is
-- public. One shop per school.
--
--   shop_settings         one row per school, written the first time the
--                         office saves Shop settings (until then the backend
--                         answers with the defaults below)
--   shop_categories       the shop's categories, in the office's order
--   shop_products         a product: draft, on sale (active) or archived;
--                         prices in cents, one of the school's tax rates
--   shop_product_images   up to 6 photos per product; the files live in the
--                         public `shop-products` bucket
--                         (<school>/<productId>/<imageId>.webp and
--                         <imageId>-thumb.webp)
--   shop_variants         a product's sizes. Every product has at least one;
--                         a product without sizes has exactly one, "One
--                         size". stock_qty NULL means not counted.
--   shop_stock_movements  every change to a counted size: who, why, by how
--                         much and what it came to
--
-- Entirely additive and safe to re-run. RLS on (the backend role bypasses
-- it; this closes the Data API path).

BEGIN;

CREATE TABLE IF NOT EXISTS shop_settings (
  school              school PRIMARY KEY,
  is_open             BOOLEAN NOT NULL DEFAULT false,   -- no control for it in this slice
  name                TEXT,                              -- null: "<School name> Shop"
  intro               TEXT,
  closed_message      TEXT,
  who_can_order       VARCHAR(10) NOT NULL DEFAULT 'anyone' CHECK (who_can_order IN ('anyone','families')),
  offer_pickup        BOOLEAN NOT NULL DEFAULT true,
  offer_send_home     BOOLEAN NOT NULL DEFAULT true,
  pickup_note         TEXT,
  allow_offline       BOOLEAN NOT NULL DEFAULT true,     -- pay at the office
  hold_days           INTEGER NOT NULL DEFAULT 7 CHECK (hold_days BETWEEN 1 AND 60),
  notify_mode         VARCHAR(10) NOT NULL DEFAULT 'each' CHECK (notify_mode IN ('each','daily')),
  notify_extra_emails TEXT[] NOT NULL DEFAULT '{}',
  tax_mode            VARCHAR(10) NOT NULL DEFAULT 'added' CHECK (tax_mode IN ('added','included')),
  next_order_number   INTEGER NOT NULL DEFAULT 1001,
  updated_by          UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE shop_settings ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_categories (
  category_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      school NOT NULL,
  name        TEXT NOT NULL,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_categories_name ON shop_categories (school, lower(name));
ALTER TABLE shop_categories ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_products (
  product_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school            school NOT NULL,
  category_id       UUID REFERENCES shop_categories(category_id) ON DELETE SET NULL,
  name              TEXT NOT NULL,
  description       TEXT,
  status            VARCHAR(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
  price_cents       INTEGER CHECK (price_cents IS NULL OR price_cents BETWEEN 50 AND 1000000),
  tax_rate_id       UUID REFERENCES tax_rates(tax_rate_id) ON DELETE SET NULL,
  who_can_order     VARCHAR(10) NOT NULL DEFAULT 'shop' CHECK (who_can_order IN ('shop','families')),
  has_sizes         BOOLEAN NOT NULL DEFAULT false,
  max_per_order     INTEGER NOT NULL DEFAULT 10 CHECK (max_per_order BETWEEN 1 AND 99),
  order_by          DATE,
  availability_note TEXT,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  created_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shop_products_school ON shop_products (school, status, sort_order);
ALTER TABLE shop_products ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_product_images (
  image_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES shop_products(product_id) ON DELETE CASCADE,
  path       TEXT NOT NULL,           -- the large copy, inside the bucket
  thumb_path TEXT NOT NULL,
  alt        TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shop_product_images_product ON shop_product_images (product_id, sort_order);
ALTER TABLE shop_product_images ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_variants (
  variant_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id  UUID NOT NULL REFERENCES shop_products(product_id) ON DELETE CASCADE,
  label       TEXT NOT NULL,
  price_cents INTEGER CHECK (price_cents IS NULL OR price_cents BETWEEN 50 AND 1000000),
  stock_qty   INTEGER CHECK (stock_qty IS NULL OR stock_qty >= 0),
  is_hidden   BOOLEAN NOT NULL DEFAULT false,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_variants_label ON shop_variants (product_id, lower(label));
ALTER TABLE shop_variants ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_stock_movements (
  movement_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school        school NOT NULL,
  variant_id    UUID NOT NULL REFERENCES shop_variants(variant_id) ON DELETE CASCADE,
  delta         INTEGER NOT NULL,          -- 0 when counting starts or stops
  resulting_qty INTEGER,                   -- null when the size is no longer counted
  reason        VARCHAR(12) NOT NULL CHECK (reason IN ('set','delivery','count','correction','order','cancel','expire','refund','swap')),
  note          TEXT,
  order_id      UUID,                      -- slice 2
  user_id       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shop_stock_movements_variant ON shop_stock_movements (variant_id, created_at DESC);
ALTER TABLE shop_stock_movements ENABLE ROW LEVEL SECURITY;

COMMIT;
