-- shop_discounts_migration.sql
--
-- School Shop, slice 8: discounts (staff prices, the sibling price, codes).
--
--   shop_products        staff_price_cents (what signed-in staff of the school
--                        pay; null: none; the API keeps it below the price) and
--                        discountable (false: "no discounts", the sibling
--                        percent and codes skip it; a staff price is its own).
--   shop_variants        staff_price_cents (a combination's own staff price;
--                        null: the product's, else none).
--   shop_settings        sibling_percent (1 to 90; null: no sibling price).
--   shop_discount_codes  the office's codes: a percent (1 to 100) or an amount
--                        (from $0.50) off everything that can be discounted,
--                        or only on chosen products (product_ids), with
--                        optional first and last days (school time), a
--                        smallest order, a total number of uses and "once per
--                        family"; one per school and code (stored in capitals).
--   shop_orders          the code used (discount_code_id, and discount_code as
--                        it was, kept if the code is deleted), discount_cents
--                        (everything that came off, all lines) and
--                        staff_user_id (a staff member's own order).
--   shop_order_lines     list_amount_cents (what the line would have cost;
--                        null: nothing came off), discount_cents and
--                        discount_label ("Staff price", "Sibling 10%",
--                        "WELCOME10", or two joined with " + ").
--
-- amount_cents on an order line and on its charge line is what is paid for
-- the line (after reductions); unit_price_cents stays the ordinary unit
-- price. A code's uses are the orders that aren't cancelled, so cancelling an
-- order gives its use back without any write here.
--
-- Entirely additive and safe to re-run. Apply after shop_bundles_migration.sql.

BEGIN;

ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS staff_price_cents INTEGER CHECK (staff_price_cents IS NULL OR staff_price_cents BETWEEN 50 AND 1000000);
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS discountable BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE shop_variants ADD COLUMN IF NOT EXISTS staff_price_cents INTEGER CHECK (staff_price_cents IS NULL OR staff_price_cents BETWEEN 50 AND 1000000);
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS sibling_percent INTEGER CHECK (sibling_percent IS NULL OR sibling_percent BETWEEN 1 AND 90);

CREATE TABLE IF NOT EXISTS shop_discount_codes (
  code_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school           school NOT NULL,
  code             VARCHAR(20) NOT NULL,                 -- stored in capitals
  kind             VARCHAR(10) NOT NULL CHECK (kind IN ('percent','amount')),
  percent          INTEGER CHECK (percent IS NULL OR percent BETWEEN 1 AND 100),
  amount_cents     INTEGER CHECK (amount_cents IS NULL OR amount_cents >= 50),
  product_ids      UUID[] NOT NULL DEFAULT '{}',         -- empty: everything that can be discounted
  starts_on        DATE,
  ends_on          DATE,
  min_subtotal_cents INTEGER CHECK (min_subtotal_cents IS NULL OR min_subtotal_cents > 0),
  max_uses         INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
  once_per_family  BOOLEAN NOT NULL DEFAULT false,
  active           BOOLEAN NOT NULL DEFAULT true,
  note             TEXT,                                 -- for the office only
  created_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_discount_codes ON shop_discount_codes (school, code);
ALTER TABLE shop_discount_codes ENABLE ROW LEVEL SECURITY;

ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS discount_code_id UUID REFERENCES shop_discount_codes(code_id) ON DELETE SET NULL;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS discount_code VARCHAR(20);          -- the code as it was, kept if the code is deleted
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS discount_cents INTEGER NOT NULL DEFAULT 0;   -- everything that came off, all lines
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS staff_user_id UUID REFERENCES users(user_id) ON DELETE SET NULL;  -- a staff member's own order
CREATE INDEX IF NOT EXISTS idx_shop_orders_code ON shop_orders (discount_code_id) WHERE discount_code_id IS NOT NULL;

ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS list_amount_cents INTEGER;      -- what the line would have cost; null: nothing came off
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS discount_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS discount_label TEXT;            -- "Staff price", "Sibling 10%", "WELCOME10", or two joined with " + "

COMMIT;
