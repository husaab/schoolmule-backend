// queries/shopOrders.queries.js
//
// SQL for the School Shop's orders (services/shop/orders.js and friends):
// the storefront's reads, placing an order, its life afterwards, and what
// the office's catalogue reads about orders. Every statement is scoped by
// school, by an order's id, or by its secret token.

const ORDER_COLUMNS = `
  o.order_id, o.school, o.livemode, o.order_number, o.public_token, o.client_key, o.status, o.method, o.fulfilment,
  o.buyer_name, o.buyer_email, o.buyer_phone, o.parent_user_id, o.student_name, o.student_grade, o.note, o.tax_mode,
  o.subtotal_cents, o.tax_cents, o.total_cents, o.charge_id, o.pay_by, o.hold_until, o.cancelled_at, o.cancel_reason,
  o.office_note, o.ready_at, o.handed_over_at, o.reminded_at, o.cancel_note, o.cancelled_by, o.channel, o.placed_by,
  o.created_at, o.updated_at, o.discount_code_id, o.discount_code, o.discount_cents, o.staff_user_id
`;

/**
 * The orders that reached the office (alias o): every pay-at-the-office
 * order, and card orders once paid. A card order still waiting for its
 * payment, and one cancelled because it was never paid, are in none of the
 * office's screens, counts or emails. The one place this rule is written.
 */
const OFFICE_SEES = `(o.status <> 'awaiting_payment' AND (o.status <> 'cancelled' OR o.cancel_reason IS DISTINCT FROM 'unpaid'))`;

/**
 * The orders a family's My orders lists (alias o): every one, a card order
 * still waiting for its payment included, except a card order cancelled
 * because it was never paid. OFFICE_SEES is this less the waiting card orders.
 */
const FAMILY_SEES = `(o.status <> 'cancelled' OR o.cancel_reason IS DISTINCT FROM 'unpaid')`;

/**
 * A size (combination) with what pricing and ordering it needs: its product
 * (any status: one that isn't on sale is "gone"; its kind, a bundle being
 * priced as one), its tax rate (archived ones too: a product keeps the rate
 * it has), its cover's thumbnail, and (slice 8) the staff prices (its own,
 * its product's) and whether discounts apply to it. Scoped by $1, the school.
 */
const CART_VARIANT_SELECT = `
    SELECT v.variant_id, v.label, v.price_cents, v.stock_qty, v.is_hidden, v.option_values, v.sort_order,
           p.product_id, p.name AS product_name, p.status AS product_status, p.price_cents AS product_price_cents,
           p.has_sizes, p.who_can_order, p.max_per_order, to_char(p.order_by, 'YYYY-MM-DD') AS order_by,
           p.grades, p.limit_qty, p.limit_per, p.kind AS product_kind,
           v.staff_price_cents, p.staff_price_cents AS product_staff_price_cents, p.discountable,
           p.tax_rate_id, t.name AS tax_name, t.rate_milli AS tax_rate_milli,
           (SELECT i.thumb_path FROM shop_product_images i
             WHERE i.product_id = p.product_id
             ORDER BY i.sort_order, i.created_at, i.image_id LIMIT 1) AS thumb_path
      FROM shop_variants v
      JOIN shop_products p ON p.product_id = v.product_id
      LEFT JOIN tax_rates t ON t.tax_rate_id = p.tax_rate_id AND t.school = p.school`;

const shopOrderQueries = {
  ORDER_COLUMNS,
  OFFICE_SEES,
  FAMILY_SEES,

  // ─── The storefront ────────────────────────────────────────────────

  /**
   * The sizes a cart names, with what pricing and ordering them needs: the
   * product (any status: one that isn't on sale is "gone"), its tax rate
   * (archived ones too: a product keeps the rate it has) and its cover's
   * thumbnail.
   */
  selectCartVariants: `${CART_VARIANT_SELECT}
     WHERE p.school = $1 AND v.variant_id = ANY($2::uuid[])
  `,

  /** Every combination of these products ($2), the same way: a bundle's items, to choose from. */
  selectCartVariantsOfProducts: `${CART_VARIANT_SELECT}
     WHERE p.school = $1 AND p.product_id = ANY($2::uuid[])
     ORDER BY p.product_id, v.sort_order, v.created_at, v.variant_id
  `,

  // ─── Limits per student or family (slice 6) ────────────────────────

  /**
   * The day a limit counts from ("this school year"): the day after the
   * school's latest school year that ended before today (school time). Null
   * when none has ended yet: every order counts.
   */
  selectLimitSince: `
    SELECT to_char(MAX(end_date) + 1, 'YYYY-MM-DD') AS since
      FROM school_years
     WHERE school = $1 AND end_date < (now() AT TIME ZONE 'America/Toronto')::date
  `,

  /**
   * How many of each product ($3) each child ($4) already has on orders of
   * this school and Stripe mode that aren't cancelled, placed on or after $5
   * (school time; null: any day). A bundle counts its own lines (bundles); an
   * item inside a bundle (a `part` line) never counts against its product's
   * own limit (slice 7).
   */
  selectStudentTotals: `
    SELECT l.product_id, l.student_id, SUM(l.quantity)::int AS n
      FROM shop_order_lines l
      JOIN shop_orders o ON o.order_id = l.order_id
     WHERE o.school = $1 AND o.livemode = $2 AND o.status <> 'cancelled' AND l.kind <> 'part'
       AND l.product_id = ANY($3::uuid[]) AND l.student_id = ANY($4::uuid[])
       AND ($5::date IS NULL OR (o.created_at AT TIME ZONE 'America/Toronto')::date >= $5::date)
     GROUP BY l.product_id, l.student_id
  `,

  /**
   * The same for a family: lines on the parent's own orders ($4) or for any
   * of their children ($5), whoever placed them (another parent, the counter).
   */
  selectFamilyTotals: `
    SELECT l.product_id, SUM(l.quantity)::int AS n
      FROM shop_order_lines l
      JOIN shop_orders o ON o.order_id = l.order_id
     WHERE o.school = $1 AND o.livemode = $2 AND o.status <> 'cancelled' AND l.kind <> 'part'
       AND l.product_id = ANY($3::uuid[])
       AND (o.parent_user_id = $4::uuid OR l.student_id = ANY($5::uuid[]))
       AND ($6::date IS NULL OR (o.created_at AT TIME ZONE 'America/Toronto')::date >= $6::date)
     GROUP BY l.product_id
  `,

  /** One key of the limits' locks (see services/shop/limits.js), held until the transaction ends. */
  lockLimitKey: 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',

  /** A signed-in parent's name and address, to fill in the checkout. */
  selectViewer: `
    SELECT u.email, NULLIF(TRIM(CONCAT_WS(' ', NULLIF(TRIM(u.first_name), ''), NULLIF(TRIM(u.last_name), ''))), '') AS name
      FROM users u
     WHERE u.user_id = $1
  `,

  // ─── Placing an order ──────────────────────────────────────────────

  selectOrderByClientKey: `SELECT ${ORDER_COLUMNS} FROM shop_orders o WHERE o.school = $1 AND o.client_key = $2`,

  /**
   * Takes `$2` of a size, only if there are enough ("subtract if enough"). A
   * size that isn't counted always has enough and stays uncounted. No row:
   * not enough left.
   */
  takeStock: `
    UPDATE shop_variants
       SET stock_qty = CASE WHEN stock_qty IS NULL THEN NULL ELSE stock_qty - $2 END
     WHERE variant_id = $1 AND (stock_qty IS NULL OR stock_qty >= $2)
    RETURNING stock_qty
  `,

  /** The school's next order number (1001 first), never handed out twice. */
  takeOrderNumber: `
    UPDATE shop_settings SET next_order_number = next_order_number + 1
     WHERE school = $1
    RETURNING next_order_number - 1 AS order_number
  `,

  /**
   * $23 the channel ('online' or 'counter'), $24 the staff member who made a
   * counter order, $25 the office's note. Slice 8: $26 the code used (its id),
   * $27 the code as typed in capitals, $28 everything that came off, $29 the
   * staff member whose own order it is.
   */
  insertOrder: `
    INSERT INTO shop_orders (order_id, school, livemode, order_number, public_token, client_key, status, method, fulfilment,
                             buyer_name, buyer_email, buyer_phone, parent_user_id, student_name, student_grade, note,
                             tax_mode, subtotal_cents, tax_cents, total_cents, pay_by, hold_until, channel, placed_by, office_note,
                             discount_code_id, discount_code, discount_cents, staff_user_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
            CASE WHEN $21::int IS NULL THEN NULL ELSE now() + make_interval(mins => $21::int) END,
            CASE WHEN $22::int IS NULL THEN NULL ELSE now() + make_interval(days => $22::int) END,
            $23, $24, $25, $26, $27, $28, $29)
    RETURNING *
  `,

  setOrderCharge: 'UPDATE shop_orders SET charge_id = $2 WHERE order_id = $1',

  /**
   * $17 the line's id, $18 its kind ('item', 'bundle', or 'part': an item of
   * a bundle, no price of its own), $19 a part's bundle line (else null).
   * Slice 8: $9 is what is paid for the line; $20 what it would have cost
   * (null: nothing came off), $21 what came off, $22 why.
   */
  insertOrderLine: `
    INSERT INTO shop_order_lines (order_id, product_id, variant_id, product_name, variant_label, image_path, unit_price_cents,
                                  quantity, amount_cents, tax_cents, tax_name, tax_rate_milli, tax_included, student_id,
                                  student_name, sort_order, line_id, kind, parent_line_id, list_amount_cents, discount_cents,
                                  discount_label)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
  `,

  insertOrderEvent: `
    INSERT INTO shop_order_events (order_id, kind, detail, user_id, created_at)
    VALUES ($1, $2, $3, $4, clock_timestamp())
  `,

  /**
   * A stock change an order made: reason 'order' (placed), 'swap' (a size
   * changed), or the stock given back ('expire', 'cancel', 'refund'). $7 the
   * staff member who made it (null for the family or the worker).
   */
  insertOrderMovement: `
    INSERT INTO shop_stock_movements (school, variant_id, delta, resulting_qty, reason, order_id, user_id, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
  `,

  // ─── After it is placed ────────────────────────────────────────────

  selectOrderById: `SELECT ${ORDER_COLUMNS} FROM shop_orders o WHERE o.order_id = $1`,

  lockOrder: `SELECT ${ORDER_COLUMNS} FROM shop_orders o WHERE o.order_id = $1 FOR UPDATE`,

  /** The family's link, with the school's name and link name. */
  selectOrderByToken: `
    SELECT ${ORDER_COLUMNS}, s.name AS school_name, s.slug AS school_slug
      FROM shop_orders o
      LEFT JOIN schools s ON s.school_code = o.school
     WHERE o.public_token = $1
  `,

  /** In order: a bundle's line, then its parts (kind 'part', parent_line_id the bundle's). */
  selectOrderLines: `
    SELECT line_id, order_id, product_id, variant_id, product_name, variant_label, image_path, unit_price_cents, quantity,
           amount_cents, tax_cents, tax_name, tax_rate_milli, tax_included, student_id, student_name, sort_order,
           handed_over_qty, handed_over_at, handed_over_by, kind, parent_line_id, list_amount_cents, discount_cents, discount_label
      FROM shop_order_lines
     WHERE order_id = $1
     ORDER BY sort_order, line_id
  `,

  /** Paid: an order waiting for its card payment becomes new. Only the first caller gets a row back. */
  markPaid: `
    UPDATE shop_orders SET status = 'new', updated_at = now()
     WHERE order_id = $1 AND status = 'awaiting_payment'
    RETURNING *
  `,

  /**
   * What the order still holds of each counted size: everything it took
   * (placed, swapped to) less everything it gave back (swapped from, put back
   * when cancelled or refunded), by size id (the order stock is given back in).
   */
  selectHeldStock: `
    SELECT variant_id, (-SUM(delta))::int AS quantity
      FROM shop_stock_movements
     WHERE order_id = $1
     GROUP BY variant_id
    HAVING -SUM(delta) > 0
     ORDER BY variant_id
  `,

  /** Gives stock back to a size that is still counted. No row: it isn't counted any more. */
  returnStock: `
    UPDATE shop_variants SET stock_qty = stock_qty + $2
     WHERE variant_id = $1 AND stock_qty IS NOT NULL
    RETURNING stock_qty
  `,

  /** $2 the reason (unpaid, hold_expired, office, refunded), $3 the office's note for the family, $4 who. */
  cancelOrder: `
    UPDATE shop_orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2, cancel_note = $3, cancelled_by = $4,
                           updated_at = now()
     WHERE order_id = $1
  `,

  /** Card orders past their time, in this Stripe mode, the longest overdue first. */
  selectOverdueOrders: `
    SELECT o.order_id
      FROM shop_orders o
     WHERE o.livemode = $1 AND o.status = 'awaiting_payment' AND o.pay_by < now()
     ORDER BY o.pay_by
     LIMIT 50
  `,

  /** Is the card order's time up ($2: minutes of grace for Stripe's clock)? */
  isOverdue: `
    SELECT (pay_by IS NOT NULL AND pay_by <= now() + make_interval(mins => $2::int)) AS overdue
      FROM shop_orders WHERE order_id = $1
  `,

  /** The order's `placed` history entry (a card order keeps there the sizes it took to the low mark). */
  selectPlacedEvent: `
    SELECT detail FROM shop_order_events WHERE order_id = $1 AND kind = 'placed' ORDER BY created_at LIMIT 1
  `,

  /** Every line of the order handed over in full, now, by $2 (a counter order taken away at once). */
  handOverAllLines: `
    UPDATE shop_order_lines SET handed_over_qty = quantity, handed_over_at = now(), handed_over_by = $2
     WHERE order_id = $1
  `,

  /** Sizes of the school's ($2 ids) as they stand now, for the low-stock email. */
  selectStockNow: `
    SELECT v.variant_id, v.label, v.stock_qty, p.product_id, p.name AS product_name, p.has_sizes, p.status AS product_status
      FROM shop_variants v
      JOIN shop_products p ON p.product_id = v.product_id
     WHERE p.school = $1 AND v.variant_id = ANY($2::uuid[])
  `,

  // ─── The office's catalogue ────────────────────────────────────────

  /**
   * How many of each size are on orders that aren't cancelled: an item inside
   * a bundle counts under its own product and size (a `part` line), and a
   * bundle counts the bundles sold (its own line).
   */
  selectSoldCounts: `
    SELECT l.product_id, l.variant_id, SUM(l.quantity)::int AS sold
      FROM shop_order_lines l
      JOIN shop_orders o ON o.order_id = l.order_id
     WHERE l.product_id = ANY($1::uuid[]) AND o.status <> 'cancelled'
     GROUP BY l.product_id, l.variant_id
  `,

  /** The products, of these, that have ever been ordered (cancelled orders too). */
  selectOrderedProducts: 'SELECT DISTINCT product_id FROM shop_order_lines WHERE product_id = ANY($1::uuid[])',

  /** The sizes, of these, that have ever been ordered (cancelled orders too). */
  selectOrderedVariants: 'SELECT DISTINCT variant_id FROM shop_order_lines WHERE variant_id = ANY($1::uuid[])',

  countProductsOnSale: "SELECT COUNT(*)::int AS n FROM shop_products WHERE school = $1 AND status = 'active'",
};

module.exports = shopOrderQueries;
