-- shop_extras_migration.sql
--
-- School Shop, slice 5: office extras.
--
--   shop_settings  banner_path, banner_small_path (the shop's banner: a
--                  WebP at most 2000 px wide and an 800 px copy for phones,
--                  in the shop-products bucket under <school>/banner/);
--                  low_stock_alerts (email the office when an order takes a
--                  counted size to the low mark or below, on by default) and
--                  low_stock_at (the mark, 1 to 50, default 3; the office's
--                  own "low" call-outs use it too)
--   shop_orders    channel ('online', or 'counter' for an order the office
--                  made for someone in front of them) and placed_by (the
--                  staff member who made a counter order). buyer_email may
--                  now be empty: a counter order for someone who gave no
--                  email (no email is then sent to the family).
--
-- New history detail: a counter order's `placed` event says channel
-- 'counter' and carries who made it (user_id).
--
-- Entirely additive and safe to re-run. Apply after shop_office_migration.sql.

BEGIN;

ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS banner_path TEXT;
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS banner_small_path TEXT;
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS low_stock_alerts BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS low_stock_at INTEGER NOT NULL DEFAULT 3 CHECK (low_stock_at BETWEEN 1 AND 50);
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS channel VARCHAR(10) NOT NULL DEFAULT 'online' CHECK (channel IN ('online','counter'));
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS placed_by UUID REFERENCES users(user_id) ON DELETE SET NULL;
ALTER TABLE shop_orders ALTER COLUMN buyer_email DROP NOT NULL;

COMMIT;
