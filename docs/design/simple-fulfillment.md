# Plan: Simplified fulfillment (local delivery or pick-up, no slots)

## Context

Checkout offered pick-up at admin-defined locations and time slots
(`fulfillment.md`) and, when switched on, radius-checked local delivery in its
own slots (`local-delivery.md`). That was a lot of machinery for a Nashville
store: two slot calendars, a location list, a delivery radius geocoded through
the Census, and three admin pages to keep current.

`/checkout` now offers two choices:

1. **Local Nashville delivery**, for a flat $10 added to the order.
2. **Local Nashville pick-up**, free.

A radio forces the buyer to pick one, and a **Comments** textarea (optional, at
most 500 characters) sits underneath for anything else: delivery instructions,
when they can collect, and so on. Shipping isn't offered, so the greyed-out
"Shipping — coming soon" option is gone too.

## Flow

- `GET /checkout`: the radios (delivery first, none preselected) and the
  textarea. A buyer coming back from the pay page sees their earlier choice and
  comments.
- `POST /checkout/delivery`: `method` must be `delivery` or `pickup`, and
  comments (CRLF counted as one character, as the browser's `maxlength` does)
  at most `MAX_COMMENTS`. A bad submit re-renders the form with the message and
  the comments kept. Otherwise both go in the signed cart cookie and the buyer
  moves to `/checkout/pay`.
- `GET /checkout/pay`: the breakdown (houses, the chosen method with its fee or
  "Free", comments, total). Redirects to `/checkout` if no method is set.
- `POST /api/create-payment-intent`: `amount = qty × unit price` plus
  `DELIVERY_FEE_CENTS` for delivery. Both prices are in `server/price.js`; the
  fee is never read from the cookie or the browser. A cart with no method gets a
  409. Metadata carries `fulfillment`, `fee_cents` (delivery only) and
  `comments` (when given); Stripe caps a metadata value at 500 characters,
  which is why comments have the same limit.

Delivery needs an address. The pay page collects it with Express Checkout
(`shippingAddressRequired`, US only, phone required) or, for cards, the Address
Element in the same Elements group as the Payment Element, so Stripe attaches it
to the payment as `shipping` when it's confirmed. The webhook stores that in
`orders.shipping` as before.

## What was removed

- `server/pickup.js` (now `server/orders.js`, which keeps only `ZONE` and
  `recentOrders`), `server/delivery.js`, `server/geocode.js`, the ZIP centroid
  data and `scripts/zcta-centroids.hs`.
- `/admin/pickup`, `/admin/delivery`, and the `/api/delivery/check-zip` and
  `/verify` endpoints.
- The geocoder line in `/api/health`.

**The radius is gone.** Nothing checks that a delivery address is near
Nashville now; the buyer is told it's local Nashville delivery, and the admin
orders page shows the address so an out-of-area order can be refunded.
Restoring a check would mean bringing back the Census lookup, or a simpler rule
such as limiting the wallet sheet and Address Element to Tennessee.

## Data

Migration `012_simple_fulfillment.sql` adds `orders.comments`. Nothing is
dropped: the slot, location and `delivery_settings` tables and the older orders'
`pickup_slot_id`, `pickup_label`, `delivery_slot_id`, `delivery_label` and
`address_check` columns stay, because a rollout runs old and new instances side
by side and past orders keep their slot labels on `/admin`. New orders leave
those columns empty; `fulfillment` is `pickup` or `delivery` and `fee_amount` is
1000 for delivery. A later migration can drop the unused tables once no old
instance runs.

## Admin

`/admin` lists recent orders with a Delivery column (pick-up, or delivery with
name, phone and address, plus the slot label on older orders) and a Comments
column.

## Verification

- `npm run build` with 0 PureScript warnings.
- Locally, signed in with a test session: `/checkout` has two required,
  unchecked radios and a 500-character textarea; submitting no method or 501
  characters re-renders with an error; `/checkout/pay` totals the $10 fee for
  delivery and nothing extra for pick-up; test-mode PaymentIntents have the
  right amount and metadata; no choice gets a 409; the removed routes fall
  through to the storefront.
- Not covered by a script: paying with the Address Element and with a wallet in
  a browser, and checking that `orders.shipping` and `orders.comments` fill from
  the webhook. Do both on dev before promoting.
