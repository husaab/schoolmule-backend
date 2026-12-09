-- shop_bundles_migration.sql
--
-- School Shop, slice 7: bundles. One price for several items, each with its
-- own choice ("Grade 1 starter kit: a polo, a kilt and an agenda, $70").
--
--   shop_products      kind ('product', or 'bundle'). A product's kind never
--                      changes. A bundle keeps exactly one shop_variants row
--                      ("One size", never counted), so a cart and an order
--                      can name it by its variantId; it has no options and
--                      no stock of its own.
--   shop_bundle_items  a bundle's items, in the office's order: one to
--                      twelve, each one of the school's ordinary products
--                      and how many of it (1 to 10). Deleting a bundle takes
--                      its items with it; a product that is in a bundle
--                      can't be deleted (RESTRICT, and the API's 409
--                      IN_A_BUNDLE before it).
--   shop_order_lines   kind ('item', 'bundle' or 'part') and parent_line_id.
--                      A bundle on an order is one `bundle` line carrying the
--                      price (its variant is the bundle's), and under it one
--                      `part` line per item (parent_line_id the bundle's
--                      line) naming the item's chosen combination, with no
--                      price or tax and a quantity of the item's count times
--                      the number of bundles. Existing lines read as 'item'.
--
-- The charge keeps one line per `item` or `bundle` line (parts cost nothing).
--
-- Entirely additive and safe to re-run. Apply after shop_options_migration.sql.

BEGIN;

ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'product' CHECK (kind IN ('product','bundle'));

CREATE TABLE IF NOT EXISTS shop_bundle_items (
  item_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bundle_id  UUID NOT NULL REFERENCES shop_products(product_id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES shop_products(product_id) ON DELETE RESTRICT,
  quantity   INTEGER NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 10),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shop_bundle_items_bundle ON shop_bundle_items (bundle_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_shop_bundle_items_product ON shop_bundle_items (product_id);
ALTER TABLE shop_bundle_items ENABLE ROW LEVEL SECURITY;

-- On an order: a bundle's own line, and its items under it.
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'item' CHECK (kind IN ('item','bundle','part'));
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS parent_line_id UUID REFERENCES shop_order_lines(line_id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_shop_order_lines_parent ON shop_order_lines (parent_line_id) WHERE parent_line_id IS NOT NULL;

COMMIT;
