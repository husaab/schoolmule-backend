-- shop_office_migration.sql
--
-- School Shop, slice 3: the office's tools. Orders are marked ready and
-- handed over item by item, the office keeps a note, cancels unpaid orders,
-- and unpaid pay-at-the-office orders are reminded once and cancelled when
-- their hold runs out. A school that chose the daily summary gets one email
-- a day (4 p.m. school time) instead of one per order.
--
--   shop_orders       office_note (the office's, never the family's),
--                     ready_at, handed_over_at, reminded_at (the one hold
--                     reminder), cancel_note (the office's note for the
--                     family), cancelled_by
--   shop_order_lines  handed_over_at, handed_over_by (handed_over_qty is
--                     already there from slice 2)
--   shop_settings     last_summary_at (the daily summary's "since")
--
-- cancel_reason is now unpaid, hold_expired, office or refunded. New history
-- kinds: ready, back_to_new, handed_over, handed_back, swapped, note,
-- payment_recorded, refunded, reminded, cancelled.
--
-- Entirely additive and safe to re-run. Apply after shop_orders_migration.sql.

BEGIN;

ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS office_note   TEXT;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS ready_at      TIMESTAMPTZ;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS handed_over_at TIMESTAMPTZ;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS reminded_at   TIMESTAMPTZ;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS cancel_note   TEXT;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS cancelled_by  UUID REFERENCES users(user_id) ON DELETE SET NULL;
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS handed_over_at TIMESTAMPTZ;
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS handed_over_by UUID REFERENCES users(user_id) ON DELETE SET NULL;
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS last_summary_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_shop_orders_hold ON shop_orders (hold_until) WHERE status IN ('new','ready') AND method = 'office';

COMMIT;
