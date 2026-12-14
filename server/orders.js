import { query } from "./db.js";

// The store's zone, for dates shown to admins.
export const ZONE = "America/Chicago";

// The latest orders with how each is fulfilled (docs/design/simple-fulfillment.md).
// Orders placed before it carry a pick-up or delivery slot label instead.
export async function recentOrders(limit = 50) {
  const { rows } = await query(
    `select id, created_at, email, product, quantity, amount, currency, status, fulfillment, comments,
       shipping, pickup_label, delivery_label
     from orders order by created_at desc limit $1`,
    [limit]
  );
  return rows;
}
