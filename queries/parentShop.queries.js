// queries/parentShop.queries.js
//
// SQL for the parent portal's Shop (services/shop/parentShop.js): the orders
// a parent placed while signed in. The shop's own facts are read with the
// catalogue's queries (shop.queries.js).

const { ORDER_COLUMNS, FAMILY_SEES } = require('./shopOrders.queries');
const { CHARGE_FACTS } = require('./shopOffice.queries');

const MAX_ORDERS = 50;

const parentShopQueries = {
  MAX_ORDERS,

  /**
   * The parent's orders ($3, shop_orders.parent_user_id) at their school ($1)
   * in this Stripe mode ($2), newest first, with their charge's facts, their
   * lines (as JSON, in the camelCase officeView reads) and the first line's
   * photo. A guest's order never has a parent_user_id, whatever email it
   * carries.
   */
  selectParentOrders: `
    SELECT ${ORDER_COLUMNS}, ${CHARGE_FACTS},
           COALESCE(ol.lines, '[]'::json) AS lines, ol.thumb_path
      FROM shop_orders o
      LEFT JOIN charges c ON c.charge_id = o.charge_id
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object(
                 'name', l.product_name, 'sizeLabel', l.variant_label, 'quantity', l.quantity, 'handedOver', l.handed_over_qty,
                 'studentId', l.student_id, 'studentName', l.student_name,
                 'lineId', l.line_id, 'kind', l.kind, 'parentLineId', l.parent_line_id
               ) ORDER BY l.sort_order, l.line_id) AS lines,
               (array_agg(l.image_path ORDER BY l.sort_order, l.line_id))[1] AS thumb_path
          FROM shop_order_lines l
         WHERE l.order_id = o.order_id
      ) ol ON true
     WHERE o.school = $1 AND o.livemode = $2 AND o.parent_user_id = $3 AND ${FAMILY_SEES}
     ORDER BY o.order_number DESC
     LIMIT ${MAX_ORDERS}
  `,
};

module.exports = parentShopQueries;
