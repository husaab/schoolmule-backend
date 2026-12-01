-- shop_orders_migration.sql
--
-- School Shop, slice 2: the storefront. Families place orders; each order
-- has one charge in the payments ledger (the third source, after forms and
-- payment requests).
--
--   shop_orders        an order: who placed it, how they pay (card or at the
--                      office) and get it (pickup or sent home), its totals
--                      and where it stands. Payment status is never stored
--                      here: it is read from the order's charge. A card
--                      order not paid by pay_by is cancelled and its charge
--                      deleted; the order keeps its own lines and totals.
--   shop_order_lines   a copy of each item as it was ordered (name, size,
--                      photo, price, tax), so editing a product never
--                      rewrites an order
--   shop_order_events  the order's history: placed, paid, cancelled,
--                      email_sent, ...
--   charges            source_type 'shop_order' and shop_order_id
--   charge_lines       quantity, unit_amount_cents and image_path (existing
--                      lines read as one of their amount)
--
-- The charges table has no other rule tied to forms or requests
-- (submission_id, form_id and request_id are all nullable, and nothing
-- requires one of them), so only the source check changes.
--
-- Entirely additive and safe to re-run. RLS on (the backend role bypasses
-- it; this closes the Data API path).

BEGIN;

CREATE TABLE IF NOT EXISTS shop_orders (
  order_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         school NOT NULL,
  livemode       BOOLEAN NOT NULL,
  order_number   INTEGER NOT NULL,
  public_token   UUID NOT NULL UNIQUE,        -- the same token as its charge: /pay/<token>
  client_key     UUID NOT NULL,
  status         VARCHAR(20) NOT NULL CHECK (status IN ('awaiting_payment','new','ready','handed_over','cancelled')),
  method         VARCHAR(10) NOT NULL CHECK (method IN ('card','office')),
  fulfilment     VARCHAR(10) NOT NULL CHECK (fulfilment IN ('pickup','send_home')),
  buyer_name     TEXT NOT NULL,
  buyer_email    TEXT NOT NULL,
  buyer_phone    TEXT,
  parent_user_id UUID REFERENCES users(user_id) ON DELETE SET NULL,
  student_name   TEXT,                        -- typed by a guest
  student_grade  TEXT,
  note           TEXT,
  tax_mode       VARCHAR(10) NOT NULL CHECK (tax_mode IN ('added','included')),
  subtotal_cents INTEGER NOT NULL,            -- the lines, before tax added on top
  tax_cents      INTEGER NOT NULL DEFAULT 0,
  total_cents    INTEGER NOT NULL CHECK (total_cents > 0),
  charge_id      UUID REFERENCES charges(charge_id) ON DELETE SET NULL,
  pay_by         TIMESTAMPTZ,                 -- card: cancelled if unpaid after this
  hold_until     TIMESTAMPTZ,                 -- office: enforced from slice 3
  cancelled_at   TIMESTAMPTZ,
  cancel_reason  VARCHAR(20),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_orders_number ON shop_orders (school, livemode, order_number);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_orders_client_key ON shop_orders (school, client_key);
CREATE INDEX IF NOT EXISTS idx_shop_orders_school ON shop_orders (school, livemode, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_shop_orders_pay_by ON shop_orders (pay_by) WHERE status = 'awaiting_payment';
ALTER TABLE shop_orders ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_order_lines (
  line_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         UUID NOT NULL REFERENCES shop_orders(order_id) ON DELETE CASCADE,
  product_id       UUID REFERENCES shop_products(product_id) ON DELETE SET NULL,
  variant_id       UUID REFERENCES shop_variants(variant_id) ON DELETE SET NULL,
  product_name     TEXT NOT NULL,             -- copies, so editing a product never rewrites an order
  variant_label    TEXT,                      -- null for a product without sizes
  image_path       TEXT,                      -- the cover's thumbnail at the time
  unit_price_cents INTEGER NOT NULL,
  quantity         INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  amount_cents     INTEGER NOT NULL,
  tax_cents        INTEGER NOT NULL DEFAULT 0,
  tax_name         TEXT,
  tax_rate_milli   INTEGER,
  tax_included     BOOLEAN NOT NULL DEFAULT false,
  student_id       UUID REFERENCES students_all(student_id) ON DELETE SET NULL,
  student_name     TEXT,                      -- the child's name at the time
  handed_over_qty  INTEGER NOT NULL DEFAULT 0, -- slice 3
  sort_order       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_shop_order_lines_order ON shop_order_lines (order_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_shop_order_lines_variant ON shop_order_lines (variant_id);
CREATE INDEX IF NOT EXISTS idx_shop_order_lines_product ON shop_order_lines (product_id);
ALTER TABLE shop_order_lines ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_order_events (
  event_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL REFERENCES shop_orders(order_id) ON DELETE CASCADE,
  kind       VARCHAR(30) NOT NULL,            -- placed, paid, cancelled, email_sent, ...
  detail     JSONB NOT NULL DEFAULT '{}',
  user_id    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shop_order_events_order ON shop_order_events (order_id, created_at);
ALTER TABLE shop_order_events ENABLE ROW LEVEL SECURITY;

-- What an order took from stock, to give back exactly that when it is cancelled.
CREATE INDEX IF NOT EXISTS idx_shop_stock_movements_order ON shop_stock_movements (order_id) WHERE order_id IS NOT NULL;

-- The ledger: a third source, and lines that carry a quantity and a photo.
ALTER TABLE charges DROP CONSTRAINT IF EXISTS charges_source_type_check;
ALTER TABLE charges ADD CONSTRAINT charges_source_type_check
  CHECK (source_type IN ('form_submission','request','shop_order'));
ALTER TABLE charges ADD COLUMN IF NOT EXISTS shop_order_id UUID REFERENCES shop_orders(order_id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_charges_shop_order ON charges (shop_order_id) WHERE shop_order_id IS NOT NULL;
ALTER TABLE charge_lines ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1;
ALTER TABLE charge_lines ADD COLUMN IF NOT EXISTS unit_amount_cents INTEGER;
ALTER TABLE charge_lines ADD COLUMN IF NOT EXISTS image_path TEXT;

COMMIT;
