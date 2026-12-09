-- shop_options_migration.sql
--
-- School Shop, slice 6: options, and limits on who can buy.
--
--   shop_products        options (jsonb: [{ "name": "Size", "values": ["Youth S",
--                        "Youth M"] }, ...], 0 to 3 of them, in the office's
--                        order; [] for a product without options). has_sizes
--                        stays, true exactly when options isn't empty.
--                        grades (the school's grades it is for; {} means every
--                        grade), limit_qty (1 to 99) with limit_per ('student'
--                        or 'family'): both or neither, kept by the API.
--   shop_variants        option_values (one value of each option, aligned with
--                        the product's options by position; {} for a product
--                        without options). The label stays, written from the
--                        values joined with " / " ("Youth M / Navy"), so every
--                        order, slip, total and email that shows it is
--                        unchanged; uq_shop_variants_label still holds.
--   shop_product_images  option_index (which option a photo shows, 0-based)
--                        and option_value (which of its values), or both null.
--   shop_orders          an index for counting a family's orders against a limit.
--
-- Backfill: a product with sizes becomes one option "Size" whose values are
-- its sizes' labels in their order (hidden ones too: they are still sizes),
-- and each size's option_values its own label. A product without sizes keeps
-- options [] and its one variant option_values {}.
--
-- Entirely additive and safe to re-run (the backfill only touches rows not
-- yet filled in). Apply after shop_extras_migration.sql.

BEGIN;

-- Options: names on the product, values on the variant (aligned by position).
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '[]';
ALTER TABLE shop_variants ADD COLUMN IF NOT EXISTS option_values TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE shop_product_images ADD COLUMN IF NOT EXISTS option_index INTEGER;   -- which option the photo is tied to (0-based), or null
ALTER TABLE shop_product_images ADD COLUMN IF NOT EXISTS option_value TEXT;      -- and which value

-- Existing products with sizes: one option "Size" whose values are the sizes, in order.
UPDATE shop_products p
   SET options = jsonb_build_array(jsonb_build_object('name', 'Size', 'values',
         (SELECT coalesce(jsonb_agg(v.label ORDER BY v.sort_order, v.created_at), '[]'::jsonb) FROM shop_variants v WHERE v.product_id = p.product_id)))
 WHERE p.has_sizes AND p.options = '[]'::jsonb;
UPDATE shop_variants v
   SET option_values = ARRAY[v.label]
  FROM shop_products p
 WHERE p.product_id = v.product_id AND p.has_sizes AND v.option_values = '{}';

-- Limits.
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS grades TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS limit_qty INTEGER CHECK (limit_qty IS NULL OR limit_qty BETWEEN 1 AND 99);
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS limit_per VARCHAR(10) CHECK (limit_per IS NULL OR limit_per IN ('student','family'));
CREATE INDEX IF NOT EXISTS idx_shop_orders_parent ON shop_orders (parent_user_id, school, livemode) WHERE parent_user_id IS NOT NULL;

COMMIT;
