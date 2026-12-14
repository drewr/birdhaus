import { cookies, sign, unsign, cookieOptions, now } from "./cookies.js";

// The cart holds one product at a time: its slug and quantity plus the buyer's
// fulfillment choice ("pickup" or "delivery") and comments, in a signed cookie
// (bh_cart). It is not an authorization boundary: product, quantity, price and
// fee are re-validated server-side at checkout, so a tampered cookie can only
// change the display. Prices and fees are never stored here.
const CART_COOKIE = "bh_cart";
const CART_TTL = 30 * 24 * 60 * 60;

// Stripe caps a metadata value at 500 characters, which is where comments go.
export const MAX_COMMENTS = 500;
export const METHODS = ["delivery", "pickup"];

const clampQty = (value) => {
  const q = Number.parseInt(value, 10);
  return Number.isInteger(q) ? Math.min(Math.max(q, 0), 99) : 0;
};

const methodOf = (value) => (METHODS.includes(value) ? value : "");
const commentsOf = (value) => (typeof value === "string" ? value.slice(0, MAX_COMMENTS) : "");

export function readCart(request) {
  const payload = unsign(cookies(request)[CART_COOKIE]);
  const qty = payload && Number.isInteger(payload.qty) ? Math.min(Math.max(payload.qty, 0), 99) : 0;
  // Carts from before there was a second product hold Bluebird Houses.
  const product = typeof payload?.product === "string" ? payload.product : "bluebird-house";
  // method is "" until the buyer chooses at /checkout. A cart from the slot era
  // may name a method too; it just loses its slot.
  return { product, qty, method: methodOf(payload?.method), comments: commentsOf(payload?.comments) };
}

// Writes { product, qty, method, comments }; an empty cart clears the cookie.
export function writeCart(response, cart) {
  const qty = clampQty(cart.qty);
  if (qty <= 0) return clearCart(response);
  const value = { product: cart.product, qty, method: methodOf(cart.method), comments: commentsOf(cart.comments), exp: now() + CART_TTL };
  response.cookie(CART_COOKIE, sign(value), cookieOptions(CART_TTL));
  return qty;
}

export function clearCart(response) {
  response.clearCookie(CART_COOKIE, cookieOptions(0));
  return 0;
}
