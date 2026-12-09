// queries/shop.queries.js
//
// SQL for the School Shop's catalogue (services/shop). Every statement is
// scoped by school, directly or through its product's school.

const { PERSON_NAME } = require('./personName');

// Products in the office's order: their place, then their name.
const PRODUCT_ORDER = 'p.sort_order, lower(p.name), p.product_id';

// A product with its category's name and its tax rate (archived ones too:
// a product keeps the rate it already has).
const PRODUCT_SELECT = `
  SELECT p.product_id, p.name, p.description, p.category_id, c.name AS category_name, p.status, p.price_cents,
         p.tax_rate_id, t.name AS tax_name, t.rate_milli AS tax_rate_milli, (t.archived_at IS NOT NULL) AS tax_archived,
         p.who_can_order, p.has_sizes, p.max_per_order, to_char(p.order_by, 'YYYY-MM-DD') AS order_by,
         p.availability_note, p.sort_order, p.created_at, p.updated_at,
         p.options, p.grades, p.limit_qty, p.limit_per, p.kind, p.staff_price_cents, p.discountable
    FROM shop_products p
    LEFT JOIN shop_categories c ON c.category_id = p.category_id AND c.school = p.school
    LEFT JOIN tax_rates t ON t.tax_rate_id = p.tax_rate_id AND t.school = p.school`;

const VARIANT_COLUMNS = 'variant_id, product_id, label, price_cents, stock_qty, is_hidden, sort_order, option_values, staff_price_cents';
const VARIANT_ORDER = 'sort_order, created_at, variant_id';

const shopQueries = {
  // ─── Settings ──────────────────────────────────────────────────────

  selectSettings: `
    SELECT is_open, name, intro, closed_message, who_can_order, offer_pickup, offer_send_home, pickup_note,
           allow_offline, hold_days, notify_mode, notify_extra_emails, tax_mode,
           banner_path, banner_small_path, low_stock_alerts, low_stock_at, sibling_percent
      FROM shop_settings
     WHERE school = $1
  `,

  selectSchoolName: 'SELECT name, slug FROM schools WHERE school_code = $1',

  /** The row the first save writes (every column at its default). */
  ensureSettings: 'INSERT INTO shop_settings (school) VALUES ($1) ON CONFLICT (school) DO NOTHING',

  lockSettings: `
    SELECT is_open, name, intro, closed_message, who_can_order, offer_pickup, offer_send_home, pickup_note,
           allow_offline, hold_days, notify_mode, notify_extra_emails, tax_mode,
           banner_path, banner_small_path, low_stock_alerts, low_stock_at, sibling_percent
      FROM shop_settings
     WHERE school = $1
       FOR UPDATE
  `,

  updateSettings: `
    UPDATE shop_settings
       SET name = $2, intro = $3, closed_message = $4, who_can_order = $5, offer_pickup = $6, offer_send_home = $7,
           pickup_note = $8, allow_offline = $9, hold_days = $10, notify_mode = $11, notify_extra_emails = $12,
           tax_mode = $13, updated_by = $14, is_open = $15, low_stock_alerts = $16, low_stock_at = $17, sibling_percent = $18,
           updated_at = now()
     WHERE school = $1
  `,

  /** The banner's two files ($2, $3; both null removes it). The row exists (ensureSettings) and is locked. */
  setBanner: `
    UPDATE shop_settings SET banner_path = $2, banner_small_path = $3, updated_by = $4, updated_at = now()
     WHERE school = $1
  `,

  // ─── Categories ────────────────────────────────────────────────────

  /** Every category in order, with how many products it holds (any status). */
  selectCategories: `
    SELECT c.category_id, c.name, c.sort_order, COUNT(p.product_id)::int AS product_count
      FROM shop_categories c
      LEFT JOIN shop_products p ON p.category_id = c.category_id AND p.school = c.school
     WHERE c.school = $1
     GROUP BY c.category_id
     ORDER BY c.sort_order, lower(c.name), c.category_id
  `,

  selectCategory: 'SELECT category_id, name FROM shop_categories WHERE category_id = $1 AND school = $2',

  /** A category with this name (any case), other than $3. */
  selectCategoryByName: `
    SELECT category_id, name FROM shop_categories
     WHERE school = $1 AND lower(name) = lower($2) AND ($3::uuid IS NULL OR category_id <> $3::uuid)
     LIMIT 1
  `,

  /** Placed last. */
  insertCategory: `
    INSERT INTO shop_categories (school, name, sort_order)
    VALUES ($1, $2, (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM shop_categories WHERE school = $1))
    RETURNING category_id
  `,

  renameCategory: 'UPDATE shop_categories SET name = $3 WHERE category_id = $1 AND school = $2',

  /** Its products keep going without a category (ON DELETE SET NULL). */
  deleteCategory: 'DELETE FROM shop_categories WHERE category_id = $1 AND school = $2 RETURNING category_id',

  selectCategoryIdsInOrder: `
    SELECT category_id FROM shop_categories WHERE school = $1 ORDER BY sort_order, lower(name), category_id
  `,

  /** $2: every category id in its new order. */
  setCategoryOrder: `
    UPDATE shop_categories c SET sort_order = o.pos - 1
      FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, pos)
     WHERE c.category_id = o.id AND c.school = $1
  `,

  // ─── Products ──────────────────────────────────────────────────────

  /** $2 status or null, $3 an ILIKE pattern for the name or null, $4 'product' or 'bundle' or null. */
  selectProducts: `${PRODUCT_SELECT}
     WHERE p.school = $1
       AND ($2::text IS NULL OR p.status = $2::text)
       AND ($3::text IS NULL OR p.name ILIKE $3::text ESCAPE '\\')
       AND ($4::text IS NULL OR p.kind = $4::text)
     ORDER BY ${PRODUCT_ORDER}
  `,

  selectProductsByIds: `${PRODUCT_SELECT}
     WHERE p.school = $1 AND p.product_id = ANY($2::uuid[])
     ORDER BY ${PRODUCT_ORDER}
  `,

  /** The product row, locked for an edit. */
  lockProduct: `
    SELECT product_id, name, description, category_id, status, price_cents, tax_rate_id, who_can_order, has_sizes,
           max_per_order, to_char(order_by, 'YYYY-MM-DD') AS order_by, availability_note, options, grades, limit_qty, limit_per, kind,
           staff_price_cents, discountable
      FROM shop_products
     WHERE product_id = $1 AND school = $2
       FOR UPDATE
  `,

  countProductsByStatus: 'SELECT status, COUNT(*)::int AS n FROM shop_products WHERE school = $1 GROUP BY status',

  /** A draft, placed last. $4 its kind ('product' or 'bundle'), for good. */
  insertProduct: `
    INSERT INTO shop_products (school, name, created_by, sort_order, kind)
    VALUES ($1, $2, $3, (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM shop_products WHERE school = $1), $4)
    RETURNING product_id
  `,

  /** $15 the staff price (slice 8), $16 whether discounts apply to it. */
  updateProduct: `
    UPDATE shop_products
       SET name = $3, description = $4, category_id = $5, price_cents = $6, tax_rate_id = $7, who_can_order = $8,
           max_per_order = $9, order_by = $10::date, availability_note = $11, grades = $12::text[], limit_qty = $13,
           limit_per = $14, staff_price_cents = $15, discountable = $16, updated_at = now()
     WHERE product_id = $1 AND school = $2
  `,

  setProductStatus: 'UPDATE shop_products SET status = $3, updated_at = now() WHERE product_id = $1 AND school = $2',

  /** The product's options ($2, jsonb) and has_sizes, kept true exactly when it has options. */
  setOptions: `
    UPDATE shop_products SET options = $2::jsonb, has_sizes = jsonb_array_length($2::jsonb) > 0, updated_at = now()
     WHERE product_id = $1
  `,

  touchProduct: 'UPDATE shop_products SET updated_at = now() WHERE product_id = $1',

  /** A new draft with the same details, placed last. */
  duplicateProduct: `
    INSERT INTO shop_products (school, category_id, name, description, status, price_cents, tax_rate_id, who_can_order,
                               has_sizes, max_per_order, order_by, availability_note, options, grades, limit_qty, limit_per,
                               sort_order, created_by, kind, staff_price_cents, discountable)
    SELECT school, category_id, $3, description, 'draft', price_cents, tax_rate_id, who_can_order,
           has_sizes, max_per_order, order_by, availability_note, options, grades, limit_qty, limit_per,
           (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM shop_products WHERE school = $2), $4, kind, staff_price_cents, discountable
      FROM shop_products
     WHERE product_id = $1 AND school = $2
    RETURNING product_id
  `,

  /** The combinations and their prices (staff prices too); the copy's stock isn't counted. */
  duplicateVariants: `
    INSERT INTO shop_variants (product_id, label, price_cents, stock_qty, is_hidden, sort_order, option_values, staff_price_cents)
    SELECT $2, label, price_cents, NULL, is_hidden, sort_order, option_values, staff_price_cents FROM shop_variants WHERE product_id = $1
  `,

  deleteProduct: 'DELETE FROM shop_products WHERE product_id = $1 AND school = $2 RETURNING product_id',

  selectProductIdsInOrder: `SELECT p.product_id FROM shop_products p WHERE p.school = $1 ORDER BY ${PRODUCT_ORDER}`,

  /** $2: every product id in its new order. */
  setProductOrder: `
    UPDATE shop_products p SET sort_order = o.pos - 1
      FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, pos)
     WHERE p.product_id = o.id AND p.school = $1
  `,

  // ─── Variants (combinations; sizes before slice 6) ─────────────────

  selectVariantsOf: `
    SELECT ${VARIANT_COLUMNS} FROM shop_variants WHERE product_id = ANY($1::uuid[]) ORDER BY product_id, ${VARIANT_ORDER}
  `,

  lockVariantsOf: `SELECT ${VARIANT_COLUMNS} FROM shop_variants WHERE product_id = $1 ORDER BY ${VARIANT_ORDER} FOR UPDATE`,

  /** $7 its option values (aligned with the product's options; {} without options), $8 its own staff price (slice 8). */
  insertVariant: `
    INSERT INTO shop_variants (product_id, label, price_cents, stock_qty, is_hidden, sort_order, option_values, staff_price_cents)
    VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8)
    RETURNING variant_id
  `,

  /**
   * Gives kept sizes a label no real one has, for a moment, so two sizes can
   * swap names without the unique index refusing the first rename.
   */
  parkVariantLabels: `UPDATE shop_variants SET label = '~' || variant_id::text WHERE product_id = $1 AND variant_id = ANY($2::uuid[])`,

  /** $9 its own staff price (slice 8). */
  updateVariant: `
    UPDATE shop_variants SET label = $3, price_cents = $4, stock_qty = $5, is_hidden = $6, sort_order = $7, option_values = $8::text[],
           staff_price_cents = $9
     WHERE variant_id = $1 AND product_id = $2
  `,

  deleteVariants: 'DELETE FROM shop_variants WHERE product_id = $1 AND variant_id = ANY($2::uuid[])',

  /**
   * Sizes a save removed that have been ordered: hidden and placed after the
   * listed sizes ($4 on), in the order given. One whose name a listed size
   * now uses ($3, lower case) is renamed "<name> (removed)".
   */
  hideRemovedVariants: `
    UPDATE shop_variants v
       SET is_hidden = true,
           sort_order = $4 + o.pos - 1,
           label = CASE WHEN lower(v.label) = ANY($3::text[]) THEN left(v.label, 30) || ' (removed)' ELSE v.label END
      FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, pos)
     WHERE v.variant_id = o.id AND v.product_id = $1
  `,

  // ─── Bundles (slice 7) ─────────────────────────────────────────────

  /**
   * The items of these bundles ($2), in each bundle's order, with what the
   * catalogue, the storefront and pricing read of the item's product: its
   * name, status, kind, options, price and cover's thumbnail.
   */
  selectBundleItemsOf: `
    SELECT bi.item_id, bi.bundle_id, bi.product_id, bi.quantity, bi.sort_order,
           p.name AS product_name, p.status AS product_status, p.kind AS product_kind, p.options, p.has_sizes,
           p.price_cents AS product_price_cents,
           (SELECT i.thumb_path FROM shop_product_images i
             WHERE i.product_id = p.product_id
             ORDER BY i.sort_order, i.created_at, i.image_id LIMIT 1) AS thumb_path
      FROM shop_bundle_items bi
      JOIN shop_products p ON p.product_id = bi.product_id AND p.school = $1
      JOIN shop_products b ON b.product_id = bi.bundle_id AND b.school = $1
     WHERE bi.bundle_id = ANY($2::uuid[])
     ORDER BY bi.bundle_id, bi.sort_order, bi.created_at, bi.item_id
  `,

  /** The bundles each of these products ($2) is in, in the office's order of the bundles. */
  selectBundlesContaining: `
    SELECT DISTINCT bi.product_id, b.product_id AS bundle_id, b.name, b.status, b.sort_order
      FROM shop_bundle_items bi
      JOIN shop_products b ON b.product_id = bi.bundle_id AND b.school = $1
     WHERE bi.product_id = ANY($2::uuid[])
     ORDER BY b.sort_order, b.name, b.product_id
  `,

  /**
   * These bundles' rows ($2), locked in id order. Archiving a product locks
   * the bundles it is in before its own row (bundles first, then their items'
   * products: the order every bundle change takes them in).
   */
  lockBundles: `
    SELECT product_id FROM shop_products
     WHERE school = $1 AND product_id = ANY($2::uuid[]) AND kind = 'bundle'
     ORDER BY product_id
       FOR UPDATE
  `,

  /**
   * The items' products ($2), held (FOR SHARE, in id order) while a bundle's
   * items are saved or it goes on sale, so none is archived or deleted
   * meanwhile.
   */
  shareProducts: `
    SELECT product_id, name, status, kind FROM shop_products
     WHERE school = $1 AND product_id = ANY($2::uuid[])
     ORDER BY product_id
       FOR SHARE
  `,

  /** One item of a bundle, new; answers its id. */
  insertBundleItem: `
    INSERT INTO shop_bundle_items (bundle_id, product_id, quantity, sort_order)
    VALUES ($1, $2, $3, $4)
    RETURNING item_id
  `,

  updateBundleItem: `
    UPDATE shop_bundle_items SET product_id = $3, quantity = $4, sort_order = $5
     WHERE item_id = $1 AND bundle_id = $2
  `,

  /** The bundle's items other than these ($2). */
  deleteOtherBundleItems: `
    DELETE FROM shop_bundle_items WHERE bundle_id = $1 AND NOT (item_id = ANY($2::uuid[]))
  `,

  /** A copy's items: the same products and counts, in the same order. */
  duplicateBundleItems: `
    INSERT INTO shop_bundle_items (bundle_id, product_id, quantity, sort_order)
    SELECT $2, product_id, quantity, sort_order FROM shop_bundle_items WHERE bundle_id = $1
     ORDER BY sort_order, created_at, item_id
  `,

  /** The bundles on sale that hold this product ($2), back to drafts; answers their names, in the office's order. */
  takeBundlesOffSale: `
    UPDATE shop_products b SET status = 'draft', updated_at = now()
     WHERE b.school = $1 AND b.kind = 'bundle' AND b.status = 'active'
       AND EXISTS (SELECT 1 FROM shop_bundle_items bi WHERE bi.bundle_id = b.product_id AND bi.product_id = $2)
    RETURNING b.product_id, b.name, b.sort_order
  `,

  // ─── Photos ────────────────────────────────────────────────────────

  selectImagesOf: `
    SELECT image_id, product_id, path, thumb_path, alt, sort_order, option_index, option_value
      FROM shop_product_images
     WHERE product_id = ANY($1::uuid[])
     ORDER BY product_id, sort_order, created_at, image_id
  `,

  countImages: 'SELECT COUNT(*)::int AS n FROM shop_product_images WHERE product_id = $1',

  /** Placed last. */
  insertImage: `
    INSERT INTO shop_product_images (image_id, product_id, path, thumb_path, alt, sort_order)
    VALUES ($1, $2, $3, $4, $5, (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM shop_product_images WHERE product_id = $2))
  `,

  updateImageAlt: 'UPDATE shop_product_images SET alt = $3 WHERE image_id = $1 AND product_id = $2 RETURNING image_id',

  /** The choice a photo shows ($3 the option's place, $4 its value; both null: none). */
  updateImageOption: `
    UPDATE shop_product_images SET option_index = $3, option_value = $4
     WHERE image_id = $1 AND product_id = $2
    RETURNING image_id
  `,

  /** The photos tied to a choice, for keeping them on it when the options change. */
  selectTiedImages: `
    SELECT image_id, option_index, option_value FROM shop_product_images
     WHERE product_id = $1 AND option_index IS NOT NULL
  `,

  deleteImage: 'DELETE FROM shop_product_images WHERE image_id = $1 AND product_id = $2 RETURNING path, thumb_path',

  selectImagePaths: 'SELECT path, thumb_path FROM shop_product_images WHERE product_id = $1',

  selectImageIdsInOrder: `
    SELECT image_id FROM shop_product_images WHERE product_id = $1 ORDER BY sort_order, created_at, image_id
  `,

  /** $2: every photo id in its new order. */
  setImageOrder: `
    UPDATE shop_product_images i SET sort_order = o.pos - 1
      FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, pos)
     WHERE i.image_id = o.id AND i.product_id = $1
  `,

  // ─── Stock ─────────────────────────────────────────────────────────

  /** Every size of the products that aren't archived ($2: only this size, or null). Never a bundle's (it has no stock). */
  selectStockRows: `
    SELECT v.variant_id, p.product_id, p.name AS product_name, p.status AS product_status, p.has_sizes,
           v.label, v.stock_qty, v.is_hidden, v.option_values,
           (SELECT i.thumb_path FROM shop_product_images i
             WHERE i.product_id = p.product_id
             ORDER BY i.sort_order, i.created_at, i.image_id LIMIT 1) AS thumb_path
      FROM shop_variants v
      JOIN shop_products p ON p.product_id = v.product_id
     WHERE p.school = $1 AND p.status <> 'archived' AND p.kind = 'product' AND ($2::uuid IS NULL OR v.variant_id = $2::uuid)
     ORDER BY ${PRODUCT_ORDER}, v.sort_order, v.created_at, v.variant_id
  `,

  /** One size, locked for a stock change: adjustments to it wait their turn. */
  lockVariantStock: `
    SELECT v.variant_id, v.stock_qty, p.product_id, p.status AS product_status, p.kind AS product_kind
      FROM shop_variants v
      JOIN shop_products p ON p.product_id = v.product_id
     WHERE v.variant_id = $1 AND p.school = $2
       FOR UPDATE OF v
  `,

  setStock: 'UPDATE shop_variants SET stock_qty = $2 WHERE variant_id = $1',

  selectVariantOfSchool: `
    SELECT v.variant_id FROM shop_variants v JOIN shop_products p ON p.product_id = v.product_id
     WHERE v.variant_id = $1 AND p.school = $2
  `,

  /**
   * Stamped with the moment of the change (clock_timestamp), not the start of
   * its transaction (now()): an adjustment that waited for another's lock is
   * newer than it in the history.
   */
  insertMovement: `
    INSERT INTO shop_stock_movements (school, variant_id, delta, resulting_qty, reason, note, user_id, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
    RETURNING movement_id
  `,

  /** Newest first, with who made each change. */
  selectMovements: `
    SELECT m.movement_id, m.delta, m.resulting_qty, m.reason, m.note, m.created_at,
           NULLIF(${PERSON_NAME('u')}, '') AS user_name
      FROM shop_stock_movements m
      LEFT JOIN users u ON u.user_id = m.user_id
     WHERE m.school = $1 AND ($2::uuid IS NULL OR m.variant_id = $2::uuid) AND ($3::uuid IS NULL OR m.movement_id = $3::uuid)
     ORDER BY m.created_at DESC, m.movement_id DESC
     LIMIT $4
  `,

  /** Visible sizes of products on sale: 1 to $2 left (low, $2 the school's mark), and none left. */
  selectStockSummary: `
    SELECT COUNT(*) FILTER (WHERE v.stock_qty BETWEEN 1 AND $2)::int AS low_stock,
           COUNT(*) FILTER (WHERE v.stock_qty = 0)::int AS sold_out
      FROM shop_variants v
      JOIN shop_products p ON p.product_id = v.product_id
     WHERE p.school = $1 AND p.status = 'active' AND NOT v.is_hidden
  `,
};

module.exports = shopQueries;
