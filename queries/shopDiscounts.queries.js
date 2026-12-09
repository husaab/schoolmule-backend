// queries/shopDiscounts.queries.js
//
// SQL for the School Shop's discount codes (slice 8, services/shop/
// discountCodes.js): the office's list and changes, a code checked for a
// cart, and the orders that used it. Every statement is scoped by school; a
// code's uses also by the server's Stripe mode.

const { OFFICE_SEES } = require('./shopOrders.queries');

/** A code's columns, its days as 'YYYY-MM-DD' (school time). */
const CODE_COLUMNS = `
  d.code_id, d.school, d.code, d.kind, d.percent, d.amount_cents, d.product_ids,
  to_char(d.starts_on, 'YYYY-MM-DD') AS starts_on, to_char(d.ends_on, 'YYYY-MM-DD') AS ends_on,
  d.min_subtotal_cents, d.max_uses, d.once_per_family, d.active, d.note, d.created_by, d.created_at, d.updated_at
`;

/** A code's uses: its orders of this school and Stripe mode ($2) that aren't cancelled. */
const USES = `(SELECT COUNT(*)::int FROM shop_orders uo
                WHERE uo.discount_code_id = d.code_id AND uo.school = d.school AND uo.livemode = $2 AND uo.status <> 'cancelled')`;

/**
 * Has any order used it (any mode or status, except a card order cancelled
 * because it was never paid)? Such a code can only be turned off.
 */
const EVER_USED = `EXISTS (SELECT 1 FROM shop_orders eo
                            WHERE eo.discount_code_id = d.code_id
                              AND NOT (eo.status = 'cancelled' AND eo.cancel_reason IS NOT DISTINCT FROM 'unpaid'))`;

const shopDiscountQueries = {
  CODE_COLUMNS,

  /** The school's codes ($1), newest first, with their uses in this mode ($2) and whether one was ever used. */
  selectCodes: `
    SELECT ${CODE_COLUMNS}, ${USES} AS uses, ${EVER_USED} AS ever_used
      FROM shop_discount_codes d
     WHERE d.school = $1
     ORDER BY d.created_at DESC, d.code_id DESC
  `,

  /** One code ($3) of the school, the same way. */
  selectCode: `
    SELECT ${CODE_COLUMNS}, ${USES} AS uses, ${EVER_USED} AS ever_used
      FROM shop_discount_codes d
     WHERE d.school = $1 AND d.code_id = $3
  `,

  /** One code's row, locked for a change (its advisory lock is taken first). */
  lockCode: `SELECT ${CODE_COLUMNS}, ${EVER_USED} AS ever_used FROM shop_discount_codes d WHERE d.school = $1 AND d.code_id = $2 FOR UPDATE`,

  /** A code by what was typed (in capitals). */
  selectCodeByText: `SELECT ${CODE_COLUMNS} FROM shop_discount_codes d WHERE d.school = $1 AND d.code = $2`,

  /** A code by its id, read again after its lock. */
  selectCodeById: `SELECT ${CODE_COLUMNS} FROM shop_discount_codes d WHERE d.school = $1 AND d.code_id = $2`,

  /** Another code of the school with this text ($3 the code to leave out, or null). */
  selectSameCode: `
    SELECT code_id FROM shop_discount_codes WHERE school = $1 AND code = $2 AND ($3::uuid IS NULL OR code_id <> $3::uuid)
  `,

  /** A code's lock (services/shop/discountCodes.js), held until the transaction ends. */
  lockCodeKey: 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',

  /** How many orders of this mode ($3) that aren't cancelled used the code ($2). */
  countUses: `
    SELECT COUNT(*)::int AS n FROM shop_orders
     WHERE school = $1 AND discount_code_id = $2 AND livemode = $3 AND status <> 'cancelled'
  `,

  /**
   * Has this family used the code ($2) on an order of this mode ($3) that
   * isn't cancelled: an order placed by one of its people ($4, as a parent or
   * as staff), or with a line for one of its children ($5)?
   */
  familyUsed: `
    SELECT EXISTS (
      SELECT 1 FROM shop_orders o
       WHERE o.school = $1 AND o.discount_code_id = $2 AND o.livemode = $3 AND o.status <> 'cancelled'
         AND (o.parent_user_id = ANY($4::uuid[]) OR o.staff_user_id = ANY($4::uuid[])
              OR EXISTS (SELECT 1 FROM shop_order_lines l WHERE l.order_id = o.order_id AND l.student_id = ANY($5::uuid[])))
    ) AS used
  `,

  /** A new code; answers its id. */
  insertCode: `
    INSERT INTO shop_discount_codes (school, code, kind, percent, amount_cents, product_ids, starts_on, ends_on,
                                     min_subtotal_cents, max_uses, once_per_family, active, note, created_by)
    VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7::date, $8::date, $9, $10, $11, $12, $13, $14)
    RETURNING code_id
  `,

  updateCode: `
    UPDATE shop_discount_codes
       SET code = $3, kind = $4, percent = $5, amount_cents = $6, product_ids = $7::uuid[], starts_on = $8::date, ends_on = $9::date,
           min_subtotal_cents = $10, max_uses = $11, once_per_family = $12, active = $13, note = $14, updated_at = now()
     WHERE school = $1 AND code_id = $2
  `,

  deleteCode: 'DELETE FROM shop_discount_codes WHERE school = $1 AND code_id = $2',

  /** The school's products among these ids ($2), any status, with their names, in the office's order. */
  selectProductNames: `
    SELECT p.product_id, p.name FROM shop_products p
     WHERE p.school = $1 AND p.product_id = ANY($2::uuid[])
     ORDER BY p.sort_order, lower(p.name), p.product_id
  `,

  /**
   * The orders the office sees ($2 the mode) that used the code ($3): the
   * cancelled ones too, newest first.
   */
  selectCodeOrders: `
    SELECT o.order_id, o.order_number, o.created_at, o.buyer_name, o.discount_cents, o.status
      FROM shop_orders o
     WHERE o.school = $1 AND o.livemode = $2 AND o.discount_code_id = $3 AND ${OFFICE_SEES}
     ORDER BY o.order_number DESC
     LIMIT 500
  `,

  /**
   * The parents (accounts or emails on the links) of these students ($1), to
   * find a family at the counter: one row per student and parent.
   */
  selectFamilyLinks: `
    SELECT DISTINCT ps.student_id, ps.parent_id, COALESCE(ps.parent_id::text, 'email:' || LOWER(TRIM(ps.parent_email))) AS parent_key
      FROM parent_students ps
     WHERE ps.student_id = ANY($1::uuid[])
       AND (ps.parent_id IS NOT NULL OR NULLIF(TRIM(ps.parent_email), '') IS NOT NULL)
  `,
};

module.exports = shopDiscountQueries;
