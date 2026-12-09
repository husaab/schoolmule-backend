// queries/shopOffice.queries.js
//
// SQL for the office's side of the School Shop's orders (slice 3): the
// Orders list and its counts, one order, the office's changes to it,
// packing slips, totals by item, the hold reminder and expiry, and the daily
// summary. Every staff read is scoped by school, by the server's Stripe mode
// and by OFFICE_SEES (shopOrders.queries.js), so an order the office never
// sees answers as not found.

const { ORDER_COLUMNS, OFFICE_SEES } = require('./shopOrders.queries');

/** A staff member's name ("Sara Ahmed"), null when the account has none. */
const STAFF_NAME = (u) => `NULLIF(TRIM(CONCAT_WS(' ', NULLIF(TRIM(${u}.first_name), ''), NULLIF(TRIM(${u}.last_name), ''))), '')`;

/** Midnight at the start of this month, school time. */
const MONTH_START = `(date_trunc('month', now() AT TIME ZONE 'America/Toronto') AT TIME ZONE 'America/Toronto')`;

/** 4 p.m. school time on the day of $1. */
const FOUR_PM = `((date_trunc('day', $1::timestamptz AT TIME ZONE 'America/Toronto') + interval '16 hours') AT TIME ZONE 'America/Toronto')`;

/** The day an order was placed, school time. */
const PLACED_DAY = `(o.created_at AT TIME ZONE 'America/Toronto')::date`;

/** When an order reached the office: placed (pay at the office), or paid (card). Null for a card order not yet paid. */
const REACHED_AT = `(CASE WHEN o.method = 'card'
  THEN (SELECT MIN(e.created_at) FROM shop_order_events e WHERE e.order_id = o.order_id AND e.kind = 'paid')
  ELSE o.created_at END)`;

/** What the office reads of an order's charge (all null once the charge is gone). */
const CHARGE_FACTS = `
  c.status AS charge_status, c.amount_cents AS charge_amount_cents, c.amount_paid_cents AS charge_paid_cents,
  c.amount_refunded_cents AS charge_refunded_cents
`;

/** Nothing on a line handed over yet. */
const NOTHING_HANDED_OVER = `NOT EXISTS (SELECT 1 FROM shop_order_lines hl WHERE hl.order_id = o.order_id AND hl.handed_over_qty > 0)`;

const shopOfficeQueries = {
  STAFF_NAME,
  REACHED_AT,
  CHARGE_FACTS,

  // ─── Reads ─────────────────────────────────────────────────────────

  /**
   * Orders with their charge's facts, who made a counter order, and their
   * lines (as JSON), newest first. $3 status, $4 a search pattern (ILIKE,
   * already escaped), $5 an order number, $6 the cursor (order numbers below
   * it), $7 how many, $8 order ids, $9 and $10 the days placed (school
   * time), $11 the channel. Any of $3 to $11 may be null.
   */
  selectOrders: `
    SELECT ${ORDER_COLUMNS}, ${CHARGE_FACTS}, ${STAFF_NAME('pb')} AS placed_by_name,
           COALESCE(ol.lines, '[]'::json) AS lines
      FROM shop_orders o
      LEFT JOIN charges c ON c.charge_id = o.charge_id
      LEFT JOIN users pb ON pb.user_id = o.placed_by
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object(
                 'lineId', l.line_id, 'productId', l.product_id, 'variantId', l.variant_id, 'name', l.product_name,
                 'sizeLabel', l.variant_label, 'quantity', l.quantity, 'handedOver', l.handed_over_qty,
                 'unitPriceCents', l.unit_price_cents, 'amountCents', l.amount_cents,
                 'studentId', l.student_id, 'studentName', l.student_name, 'studentGrade', st.grade::text,
                 'kind', l.kind, 'parentLineId', l.parent_line_id,
                 'listAmountCents', l.list_amount_cents, 'discountCents', l.discount_cents, 'discountLabel', l.discount_label
               ) ORDER BY l.sort_order, l.line_id) AS lines
          FROM shop_order_lines l
          LEFT JOIN students_all st ON st.student_id = l.student_id
         WHERE l.order_id = o.order_id
      ) ol ON true
     WHERE o.school = $1 AND o.livemode = $2 AND ${OFFICE_SEES}
       AND ($3::text IS NULL OR o.status = $3)
       AND ($4::text IS NULL
            OR ($5::int IS NOT NULL AND o.order_number = $5)
            OR o.buyer_name ILIKE $4 OR o.buyer_email ILIKE $4 OR o.student_name ILIKE $4
            OR EXISTS (SELECT 1 FROM shop_order_lines ls WHERE ls.order_id = o.order_id AND ls.student_name ILIKE $4))
       AND ($6::int IS NULL OR o.order_number < $6)
       AND ($8::uuid[] IS NULL OR o.order_id = ANY($8::uuid[]))
       AND ($9::date IS NULL OR ${PLACED_DAY} >= $9::date)
       AND ($10::date IS NULL OR ${PLACED_DAY} <= $10::date)
       AND ($11::text IS NULL OR o.channel = $11)
     ORDER BY o.order_number DESC
     LIMIT $7
  `,

  /** The tabs' counts and the four tiles (they ignore the search and the tab). */
  selectOverview: `
    SELECT COUNT(*) FILTER (WHERE o.status = 'new')::int AS new_count,
           COUNT(*) FILTER (WHERE o.status = 'ready')::int AS ready_count,
           COUNT(*) FILTER (WHERE o.status = 'handed_over')::int AS handed_over_count,
           COUNT(*) FILTER (WHERE o.status = 'cancelled')::int AS cancelled_count,
           COUNT(*)::int AS all_count,
           COALESCE(SUM(GREATEST(c.amount_cents - c.amount_paid_cents, 0))
             FILTER (WHERE o.method = 'office' AND o.status <> 'cancelled' AND c.status IN ('unpaid','partially_paid')), 0)::int AS to_collect_cents,
           COUNT(*) FILTER (WHERE o.method = 'office' AND o.status <> 'cancelled' AND c.status IN ('unpaid','partially_paid')
                              AND c.amount_cents > c.amount_paid_cents)::int AS to_collect_orders,
           COALESCE(SUM(o.total_cents) FILTER (WHERE o.status <> 'cancelled' AND o.created_at >= ${MONTH_START}), 0)::int AS sold_cents,
           COUNT(*) FILTER (WHERE o.status <> 'cancelled' AND o.created_at >= ${MONTH_START})::int AS sold_orders
      FROM shop_orders o
      LEFT JOIN charges c ON c.charge_id = o.charge_id
     WHERE o.school = $1 AND o.livemode = $2 AND ${OFFICE_SEES}
  `,

  /** The count beside Shop in the menu. */
  countNewOrders: `
    SELECT COUNT(*)::int AS n FROM shop_orders o
     WHERE o.school = $1 AND o.livemode = $2 AND o.status = 'new' AND ${OFFICE_SEES}
  `,

  /** One order the office sees, with its charge's facts, the shop's pickup note, the last card used and who made a counter order. */
  selectOrder: `
    SELECT ${ORDER_COLUMNS}, ${CHARGE_FACTS}, ss.pickup_note, ${STAFF_NAME('pb')} AS placed_by_name,
           (SELECT jsonb_build_object('brand', p.card_brand, 'last4', p.card_last4)
              FROM charge_payments p
             WHERE p.charge_id = o.charge_id AND p.kind = 'card' AND p.status = 'succeeded'
             ORDER BY p.created_at DESC LIMIT 1) AS card
      FROM shop_orders o
      LEFT JOIN charges c ON c.charge_id = o.charge_id
      LEFT JOIN shop_settings ss ON ss.school = o.school
      LEFT JOIN users pb ON pb.user_id = o.placed_by
     WHERE o.order_id = $1 AND o.school = $2 AND o.livemode = $3 AND ${OFFICE_SEES}
  `,

  /** The same order's row, locked for a change (only the order's row). */
  lockOrder: `
    SELECT ${ORDER_COLUMNS} FROM shop_orders o
     WHERE o.order_id = $1 AND o.school = $2 AND o.livemode = $3 AND ${OFFICE_SEES}
       FOR UPDATE OF o
  `,

  /**
   * An order's lines as the office sees them: the child's grade, who handed
   * it over, and whether its product has other sizes. In order: a bundle's
   * line, then its parts.
   */
  selectLines: `
    SELECT l.line_id, l.product_id, l.variant_id, l.product_name, l.variant_label, l.image_path, l.quantity,
           l.unit_price_cents, l.amount_cents, l.tax_cents, l.tax_name, l.tax_rate_milli, l.tax_included,
           l.student_id, l.student_name, st.grade::text AS student_grade, l.sort_order, l.kind, l.parent_line_id,
           l.list_amount_cents, l.discount_cents, l.discount_label,
           l.handed_over_qty, l.handed_over_at, ${STAFF_NAME('u')} AS handed_over_by_name,
           (SELECT COUNT(*) FROM shop_variants v JOIN shop_products p ON p.product_id = v.product_id
             WHERE v.product_id = l.product_id AND p.has_sizes AND NOT v.is_hidden
               AND v.variant_id IS DISTINCT FROM l.variant_id)::int AS other_sizes
      FROM shop_order_lines l
      LEFT JOIN students_all st ON st.student_id = l.student_id
      LEFT JOIN users u ON u.user_id = l.handed_over_by
     WHERE l.order_id = $1
     ORDER BY l.sort_order, l.line_id
  `,

  /** The order's history, oldest first, with the staff member's name. */
  selectHistory: `
    SELECT e.kind, e.detail, e.created_at, ${STAFF_NAME('u')} AS by_name
      FROM shop_order_events e
      LEFT JOIN users u ON u.user_id = e.user_id
     WHERE e.order_id = $1
     ORDER BY e.created_at, e.event_id
  `,

  /** Payments that stand on a charge (any kind, not voided or failed). */
  countStandingPayments: `
    SELECT COUNT(*)::int AS n FROM charge_payments WHERE charge_id = $1 AND status IN ('succeeded','pending')
  `,

  /** The charge's row, locked (before the order's: the order a payment locks them in). */
  lockCharge: `
    SELECT charge_id, school, livemode, status, amount_cents, amount_paid_cents, checkout_session_id
      FROM charges WHERE charge_id = $1 FOR UPDATE
  `,

  // ─── Changes ───────────────────────────────────────────────────────

  setReady: `UPDATE shop_orders SET status = 'ready', ready_at = now(), updated_at = now() WHERE order_id = $1`,
  setNew: `UPDATE shop_orders SET status = 'new', ready_at = NULL, updated_at = now() WHERE order_id = $1`,
  setHandedOver: `UPDATE shop_orders SET status = 'handed_over', handed_over_at = now(), updated_at = now() WHERE order_id = $1`,
  /** Not every item is handed over any more: back to ready. */
  setBackToReady: `
    UPDATE shop_orders SET status = 'ready', handed_over_at = NULL, ready_at = COALESCE(ready_at, now()), updated_at = now()
     WHERE order_id = $1
  `,
  setOfficeNote: `UPDATE shop_orders SET office_note = $2, updated_at = now() WHERE order_id = $1`,

  /** How many of a line are handed over ($2), when and by whom ($3); none clears both. */
  setLineHandedOver: `
    UPDATE shop_order_lines
       SET handed_over_qty = $2,
           handed_over_at = CASE WHEN $2::int > 0 THEN now() ELSE NULL END,
           handed_over_by = CASE WHEN $2::int > 0 THEN $3::uuid ELSE NULL END
     WHERE line_id = $1
  `,

  /**
   * The sizes a line can be swapped to: the product's other sizes that aren't
   * hidden. $3 the school. staff_price_cents is the staff price each would
   * have (its own, else its product's; slice 8).
   */
  selectSwapOptions: `
    SELECT v.variant_id, v.label, v.stock_qty, COALESCE(v.price_cents, p.price_cents) AS price_cents, v.sort_order, v.option_values,
           COALESCE(v.staff_price_cents, p.staff_price_cents) AS staff_price_cents
      FROM shop_variants v
      JOIN shop_products p ON p.product_id = v.product_id
     WHERE v.product_id = $1 AND p.school = $3 AND p.has_sizes AND NOT v.is_hidden AND v.variant_id IS DISTINCT FROM $2
     ORDER BY v.sort_order, v.created_at, v.variant_id
  `,

  /** One size of the school's, with its price and its staff price (each its own, else its product's). */
  selectVariant: `
    SELECT v.variant_id, v.label, v.stock_qty, v.is_hidden, COALESCE(v.price_cents, p.price_cents) AS price_cents,
           COALESCE(v.staff_price_cents, p.staff_price_cents) AS staff_price_cents,
           p.product_id, p.has_sizes, p.name AS product_name
      FROM shop_variants v
      JOIN shop_products p ON p.product_id = v.product_id
     WHERE v.variant_id = $1 AND p.school = $2
  `,

  swapLine: 'UPDATE shop_order_lines SET variant_id = $2, variant_label = $3 WHERE line_id = $1',

  /** The charge's line that matches an order line (they share their place). */
  relabelChargeLine: 'UPDATE charge_lines SET label = $3 WHERE charge_id = $1 AND sort_order = $2',

  // ─── Totals by item ────────────────────────────────────────────────

  /**
   * Each product and size on orders placed $3 to $4 (school time) that aren't
   * cancelled: what to send the supplier. An item inside a bundle counts
   * under its own product and size (its `part` line, amount 0); a bundle's
   * own line is in selectBundleTotals instead.
   */
  selectItemTotals: `
    SELECT l.product_id, l.variant_id, l.product_name, l.variant_label,
           SUM(l.quantity)::int AS ordered, SUM(l.handed_over_qty)::int AS handed_over, SUM(l.amount_cents)::int AS amount_cents
      FROM shop_order_lines l
      JOIN shop_orders o ON o.order_id = l.order_id
      LEFT JOIN shop_variants v ON v.variant_id = l.variant_id
     WHERE o.school = $1 AND o.livemode = $2 AND ${OFFICE_SEES} AND o.status <> 'cancelled' AND l.kind <> 'bundle'
       AND ${PLACED_DAY} BETWEEN $3::date AND $4::date
     GROUP BY l.product_id, l.variant_id, l.product_name, l.variant_label
     ORDER BY lower(l.product_name), MIN(v.sort_order) NULLS LAST, l.variant_label NULLS FIRST
  `,

  /** The bundles sold on the same orders (their own lines): how many, and for how much. */
  selectBundleTotals: `
    SELECT l.product_id, l.product_name, SUM(l.quantity)::int AS ordered, SUM(l.amount_cents)::int AS amount_cents
      FROM shop_order_lines l
      JOIN shop_orders o ON o.order_id = l.order_id
     WHERE o.school = $1 AND o.livemode = $2 AND ${OFFICE_SEES} AND o.status <> 'cancelled' AND l.kind = 'bundle'
       AND ${PLACED_DAY} BETWEEN $3::date AND $4::date
     GROUP BY l.product_id, l.product_name
     ORDER BY lower(l.product_name), l.product_id NULLS LAST
  `,

  // ─── The hold on unpaid pay-at-the-office orders ───────────────────

  /**
   * New or ready, nothing paid or handed over, not reminded, two days or
   * less left on the hold, and at least a day old. In this Stripe mode.
   */
  selectDueReminders: `
    SELECT o.order_id FROM shop_orders o
      JOIN charges c ON c.charge_id = o.charge_id
     WHERE o.livemode = $1 AND o.method = 'office' AND o.status IN ('new','ready') AND o.reminded_at IS NULL
       AND o.hold_until > now() AND o.hold_until <= now() + interval '2 days'
       AND o.created_at <= now() - interval '1 day'
       AND c.status = 'unpaid' AND c.amount_paid_cents = 0
       AND ${NOTHING_HANDED_OVER}
     ORDER BY o.hold_until
     LIMIT 200
  `,

  /** Only the first caller gets a row back, so the reminder goes once; and only while nothing is paid. */
  claimReminder: `
    UPDATE shop_orders o SET reminded_at = now(), updated_at = now()
      FROM charges c
     WHERE o.order_id = $1 AND o.reminded_at IS NULL AND o.status IN ('new','ready')
       AND c.charge_id = o.charge_id AND c.status = 'unpaid' AND c.amount_paid_cents = 0
    RETURNING o.order_id
  `,

  /** Past their hold, new or ready, nothing paid or handed over. In this Stripe mode. */
  selectExpiredHolds: `
    SELECT o.order_id FROM shop_orders o
      JOIN charges c ON c.charge_id = o.charge_id
     WHERE o.livemode = $1 AND o.method = 'office' AND o.status IN ('new','ready') AND o.hold_until < now()
       AND c.status = 'unpaid' AND c.amount_paid_cents = 0
       AND ${NOTHING_HANDED_OVER}
     ORDER BY o.hold_until
     LIMIT 100
  `,

  /** Is this order's hold over, with nothing handed over? (inside the cancellation, the order locked) */
  isHoldOver: `
    SELECT (o.hold_until IS NOT NULL AND o.hold_until < now() AND ${NOTHING_HANDED_OVER}) AS over
      FROM shop_orders o WHERE o.order_id = $1
  `,

  // ─── Hand out (shop.handout) ────────────────────────────────────────

  /**
   * Orders as the hand-out screen sees them: no money and no contact
   * details, only what is handed over. The charge's facts are read only to
   * say whether it is paid. `grades` is every grade on the order (the typed
   * student's and each line's child's). Without $3 (one order): New or
   * Ready orders only. $4 a grade, $5 pickup or send_home, $6 a search
   * pattern (ILIKE, escaped), $7 an order number, $8 how many. Newest first.
   */
  selectHandoutOrders: `
    SELECT o.order_id, o.order_number, o.created_at, o.status, o.fulfilment, o.student_name, o.student_grade, o.buyer_name,
           o.charge_id, ${CHARGE_FACTS},
           COALESCE(ol.lines, '[]'::json) AS lines, g.grades
      FROM shop_orders o
      LEFT JOIN charges c ON c.charge_id = o.charge_id
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object(
                 'lineId', l.line_id, 'name', l.product_name, 'sizeLabel', l.variant_label, 'imagePath', l.image_path,
                 'quantity', l.quantity, 'handedOver', l.handed_over_qty,
                 'studentId', l.student_id, 'studentName', l.student_name, 'studentGrade', st.grade::text,
                 'kind', l.kind, 'parentLineId', l.parent_line_id
               ) ORDER BY l.sort_order, l.line_id) AS lines
          FROM shop_order_lines l
          LEFT JOIN students_all st ON st.student_id = l.student_id
         WHERE l.order_id = o.order_id
      ) ol ON true
      LEFT JOIN LATERAL (
        SELECT COALESCE(array_agg(DISTINCT x.grade) FILTER (WHERE x.grade IS NOT NULL), '{}'::text[]) AS grades
          FROM (SELECT NULLIF(TRIM(o.student_grade), '') AS grade
                UNION ALL
                SELECT NULLIF(TRIM(gs.grade::text), '')
                  FROM shop_order_lines gl JOIN students_all gs ON gs.student_id = gl.student_id
                 WHERE gl.order_id = o.order_id) x
      ) g ON true
     WHERE o.school = $1 AND o.livemode = $2 AND ${OFFICE_SEES}
       AND (($3::uuid IS NOT NULL AND o.order_id = $3::uuid) OR ($3::uuid IS NULL AND o.status IN ('new','ready')))
       AND ($4::text IS NULL OR $4::text = ANY(g.grades))
       AND ($5::text IS NULL OR o.fulfilment = $5::text)
       AND ($6::text IS NULL
            OR ($7::int IS NOT NULL AND o.order_number = $7::int)
            OR o.student_name ILIKE $6 OR o.buyer_name ILIKE $6
            OR EXISTS (SELECT 1 FROM shop_order_lines ls WHERE ls.order_id = o.order_id AND ls.student_name ILIKE $6))
     ORDER BY o.order_number DESC
     LIMIT $8
  `,

  /** The grades that have an order waiting to be handed over (New or Ready), in this Stripe mode. */
  selectHandoutGrades: `
    SELECT DISTINCT x.grade
      FROM shop_orders o
      CROSS JOIN LATERAL (
        SELECT NULLIF(TRIM(o.student_grade), '') AS grade
        UNION ALL
        SELECT NULLIF(TRIM(gs.grade::text), '')
          FROM shop_order_lines gl JOIN students_all gs ON gs.student_id = gl.student_id
         WHERE gl.order_id = o.order_id
      ) x
     WHERE o.school = $1 AND o.livemode = $2 AND o.status IN ('new','ready') AND x.grade IS NOT NULL
  `,

  /** The order's charge, to say whether it is paid (inside the hand-over, the order locked). */
  selectChargeFacts: 'SELECT status, amount_cents, amount_paid_cents FROM charges WHERE charge_id = $1',

  // ─── Counter sales ─────────────────────────────────────────────────

  /** Students of the school by id (a counter order's lines), with their grade. */
  selectStudentsByIds: `
    SELECT s.student_id, s.name, s.grade::text AS grade
      FROM students s
     WHERE s.school = $1 AND s.student_id = ANY($2::uuid[])
  `,

  /**
   * The guardians of these students, with a name when one is known: the
   * linked parent accounts (their name and sign-in email, unless archived),
   * the email and name on each link, then the mother and father on the
   * student's record. Best first (rank).
   */
  selectGuardians: `
    SELECT ps.student_id, ${STAFF_NAME('u')} AS name, LOWER(TRIM(u.email)) AS email, 1 AS rank, ps.created_at AS at
      FROM parent_students ps JOIN users u ON u.user_id = ps.parent_id
     WHERE ps.student_id = ANY($1::uuid[]) AND u.is_archived = false
    UNION ALL
    SELECT ps.student_id, NULLIF(TRIM(ps.parent_name), ''), LOWER(TRIM(ps.parent_email)), 2, ps.created_at
      FROM parent_students ps
     WHERE ps.student_id = ANY($1::uuid[])
    UNION ALL
    SELECT s.student_id, NULLIF(TRIM(s.mother_name), ''), LOWER(TRIM(s.mother_email)), 3, NULL
      FROM students_all s WHERE s.student_id = ANY($1::uuid[])
    UNION ALL
    SELECT s.student_id, NULLIF(TRIM(s.father_name), ''), LOWER(TRIM(s.father_email)), 4, NULL
      FROM students_all s WHERE s.student_id = ANY($1::uuid[])
    ORDER BY 4, 5 NULLS LAST
  `,

  // ─── The daily summary ─────────────────────────────────────────────

  /** Schools whose summary is due at $1: the daily summary chosen, 4 p.m. passed, none since. */
  selectDueSummaries: `
    SELECT s.school FROM shop_settings s
     WHERE s.notify_mode = 'daily'
       AND $1::timestamptz >= ${FOUR_PM}
       AND (s.last_summary_at IS NULL OR s.last_summary_at < ${FOUR_PM})
     ORDER BY s.school
  `,

  /** The same, for one school, its row locked; answers 4 p.m. today (school time) as `until`. */
  lockDueSummary: `
    SELECT s.school, s.last_summary_at, ${FOUR_PM} AS until
      FROM shop_settings s
     WHERE s.school = $2 AND s.notify_mode = 'daily'
       AND $1::timestamptz >= ${FOUR_PM}
       AND (s.last_summary_at IS NULL OR s.last_summary_at < ${FOUR_PM})
       FOR UPDATE
  `,

  /**
   * Orders of this mode that reached the office from $3 to before $4 and
   * aren't cancelled, by number. Not counter orders: the office made those.
   */
  selectSummaryOrders: `
    SELECT o.order_id FROM shop_orders o
     WHERE o.school = $1 AND o.livemode = $2 AND ${OFFICE_SEES} AND o.status <> 'cancelled' AND o.channel <> 'counter'
       AND ${REACHED_AT} >= $3::timestamptz AND ${REACHED_AT} < $4::timestamptz
     ORDER BY o.order_number
  `,

  setLastSummary: 'UPDATE shop_settings SET last_summary_at = $2 WHERE school = $1',

  /** Starts the daily summary from now when a school first chooses it (orders before were emailed one by one). */
  startSummaries: `
    UPDATE shop_settings SET last_summary_at = now() WHERE school = $1
  `,
};

module.exports = shopOfficeQueries;
