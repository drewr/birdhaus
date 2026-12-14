import "dotenv/config";
import express from "express";
import Stripe from "stripe";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentBatch } from "./batch.js";
import { unitPrice, formatUsd, formatTotal, DELIVERY_FEE_CENTS } from "./price.js";
import { readCart, writeCart, clearCart, MAX_COMMENTS } from "./cart.js";
import { formatOrder } from "./order-format.js";
import { photoView, products, productName, visibleProduct, visibleTo } from "./products.js";
import * as auth from "./auth.js";
import * as emailLogin from "./email-login.js";
import * as db from "./db.js";
import * as orders from "./orders.js";
import * as copy from "./copy.js";
import * as inventory from "./inventory.js";
import * as mail from "./mail.js";

const app = express();
const port = Number(process.env.PORT || 4242);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const batch = currentBatch();
db.migrateInBackground();

// Set once SIGTERM arrives (see the end of this file). A draining instance
// closes each connection after its response, so the edge's pooled connections
// move to the other instance instead of waiting here to be cut.
let draining = false;
app.use((_request, response, next) => {
  if (draining) response.set("Connection", "close");
  next();
});

// Pages are rendered by PureScript (src/Server/Render.purs). In the image that
// is pre-bundled to server/views.js (the image ships no PureScript toolchain or
// output/); in dev we import the compiled module tree directly, so iterating
// needs only `spago build`, not a bundle step.
const prod = process.env.NODE_ENV === "production";
const views = await import(prod ? "./views.js" : "../output/Server.Render/index.js");

// Vite writes content-hashed asset names; the server-rendered <head> links them
// from the manifest. Read once in prod (fail fast if missing), per request in
// dev where the hashes change on each watch rebuild.
function readManifest() {
  try {
    return JSON.parse(readFileSync(path.join(dist, ".vite", "manifest.json"), "utf8"));
  } catch {
    return null;
  }
}
let manifest = readManifest();
function assets() {
  if (!prod) manifest = readManifest();
  const entry = manifest?.["src/client-entry.js"];
  if (!entry) return { css: "", js: "" };
  return { js: entry.file ? `/${entry.file}` : "", css: entry.css?.[0] ? `/${entry.css[0]}` : "" };
}

// Set by run.hs on the workload; /api/health and the footer report them. A
// local run asks git instead, marking uncommitted changes, so a screenshot
// from a dev machine is never mistaken for a deploy.
const appVersion = process.env.APP_VERSION || "local";
const appCommit = process.env.APP_COMMIT || localCommit();

function localCommit() {
  try {
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const sha = git("rev-parse", "HEAD");
    return git("status", "--porcelain", "--untracked-files=no") ? `${sha}-dirty` : sha;
  } catch {
    return "unknown";
  }
}

// The shared header/head/analytics fields every full page needs.
function chrome(request, reason = "open") {
  const account = auth.accountOf(request);
  const { css, js } = assets();
  return {
    css,
    js,
    accountId: account?.sub ?? "",
    accountLabel: account ? account.name || account.email : "",
    signedIn: Boolean(account),
    isAdmin: Boolean(account?.admin),
    cartQty: cartLine(request).qty,
    reason,
    version: appVersion,
    commit: appCommit.replace(/^([0-9a-f]{7})[0-9a-f]*/, "$1")
  };
}

// The cart's product and quantity, or { product: null, qty: 0 } when it's empty
// or holds a product this visitor can no longer see (an admin's groups lapse).
function cartLine(request) {
  const cart = readCart(request);
  const product = visibleProduct(cart.product, auth.accountOf(request));
  return product && cart.qty > 0 ? { product, qty: cart.qty } : { product: null, qty: 0 };
}

// The cart's fulfillment choice: { method, feeCents, comments }, or null until
// the buyer has chosen at /checkout. The fee is the server's, never the cookie's.
function cartChoice(request) {
  const { method, comments } = readCart(request);
  if (!method) return null;
  return { method, feeCents: method === "delivery" ? DELIVERY_FEE_CENTS : 0, comments };
}

const METHOD_NAMES = { delivery: "Local Nashville delivery", pickup: "Local Nashville pick-up" };

// The fulfillment line on the product and cart pages.
const fulfillmentNote = () => "Local Nashville pick-up is free; local delivery within Davidson County for a fee.";

// The inventory decides (server/inventory.js): { open, reason, remaining },
// remaining null for no limit.
const availability = (product) => inventory.stock(product);

// Whether checkout can go ahead with the cart as it is; when not, /cart says why.
async function cartFits(line) {
  if (!line.product) return false;
  const status = await availability(line.product);
  return status.open && (status.remaining === null || line.qty <= status.remaining);
}

// Units the stepper may reach: what's left (when tracked) or 99.
function stepperLimit(status) {
  return status.remaining === null ? 99 : Math.max(Math.min(99, status.remaining), 1);
}

// When the webhook last failed to write to the database; /api/health reports it.
let lastWebhookFailure = 0;


// Stripe signs the raw body, so this route is registered before express.json().
// A database error returns 500 so that Stripe retries the event (for up to
// three days), which rides out a database restore.
app.post("/api/stripe-webhook", express.raw({ type: "application/json" }), async (request, response) => {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secretKey || !webhookSecret || !db.isConfigured()) {
    return response.status(503).json({ error: "Webhook is not configured." });
  }

  let event;
  try {
    event = new Stripe(secretKey).webhooks.constructEvent(request.body, request.get("stripe-signature"), webhookSecret);
  } catch (error) {
    return response.status(400).json({ error: `Invalid signature: ${error.message}` });
  }

  try {
    let change = null;
    if (event.type === "payment_intent.succeeded") {
      change = await db.recordOrder(event.data.object);
    } else if (event.type === "charge.refunded") {
      // Refunds don't restock: a returned house may not be sellable.
      const charge = event.data.object;
      if (charge.refunded && charge.payment_intent) await db.markRefunded(charge.payment_intent);
    }
    response.json({ received: true });
    await inventory.alertIfLow(change);
  } catch (error) {
    lastWebhookFailure = Date.now();
    console.error(`Could not record ${event.type} ${event.id}:`, error.message);
    response.status(500).json({ error: "Could not record the event." });
  }
});

app.use(express.json());
// HTMX and the no-JS form fallbacks post application/x-www-form-urlencoded.
app.use(express.urlencoded({ extended: false }));

// Accounts (auth/README.md). Sign-in is optional; a missing configuration or
// an unreachable identity service must never affect checkout.
app.use("/api/auth", auth.routes());
app.get("/api/me", auth.me);

// Probed every 5 minutes by birdhaus-watch (ops/watch). 503 names what failed.
app.get("/api/health", async (_request, response) => {
  response.set("Cache-Control", "no-store");
  // run.hs waits for the version it deployed, so it knows the rollout is done.
  const health = {
    version: appVersion,
    commit: appCommit,
    migrations: db.migrationStatus(),
    db: "not configured",
    webhook: "ok",
  };
  if (db.isConfigured()) {
    try {
      await Promise.race([db.query("select 1"), new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 3000))]);
      health.db = "ok";
    } catch (error) {
      health.db = `failing: ${error.message}`;
    }
  }
  if (Date.now() - lastWebhookFailure < 15 * 60 * 1000) {
    health.webhook = `failing: a Stripe event could not be recorded at ${new Date(lastWebhookFailure).toISOString()}`;
  }
  const ok = health.db !== "not configured" && !health.db.startsWith("failing") && health.migrations === "ok" && health.webhook === "ok";
  response.status(ok ? 200 : 503).json(health);
});

// Checkout needs an account (docs/design/login-page.md), as do restock requests. Pages
// send a signed-out buyer to /login and back; the APIs answer 401.
function requireAccount(request, response, next) {
  if (auth.accountOf(request)) return next();
  if (request.path.startsWith("/api/")) return response.status(401).json({ error: "Please sign in to check out." });
  const back = request.method === "GET" ? request.originalUrl : "/checkout";
  response.redirect(303, `/login?next=${encodeURIComponent(auth.safeNext(back))}`);
}

// The product and quantity are the server's cart cookie, never a
// browser-supplied amount.
app.post("/api/create-payment-intent", requireAccount, async (request, response) => {
  const { product, qty: quantity } = cartLine(request);
  if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
    return response.status(400).json({ error: "Your cart is empty." });
  }

  const secretKey = process.env.STRIPE_SECRET_KEY;
  const publishableKey = process.env.VITE_STRIPE_PUBLISHABLE_KEY || process.env.STRIPE_PUBLISHABLE_KEY;
  if (!secretKey || !publishableKey) {
    return response.status(503).json({ error: "Checkout is not configured yet. Please try again later." });
  }

  const status = await availability(product);
  if (!status.open) {
    const unavailable = status.reason === "unavailable";
    return response.status(409).json({ soldOut: !unavailable, error: unavailable ? "We can't check stock right now. Please try again shortly." : `The ${product.name} has sold out.` });
  }
  if (status.remaining !== null && quantity > status.remaining) {
    return response.status(409).json({ error: `Only ${status.remaining} left. Go back to your cart to lower the quantity.` });
  }

  // Pick-up or local delivery. The fee is the server's, never the browser's.
  const choice = cartChoice(request);
  if (!choice) return response.status(409).json({ error: "Choose delivery or pick-up first." });

  const account = auth.accountOf(request);
  // Unbatched orders are recorded as "unbatched".
  const metadata = {
    product: product.slug,
    quantity: String(quantity),
    fulfillment: choice.method
  };
  if (product.batched) metadata.batch = batch.id;
  if (choice.feeCents > 0) metadata.fee_cents = String(choice.feeCents);
  if (choice.comments) metadata.comments = choice.comments;
  if (account) metadata.account_sub = account.sub;
  try {
    const stripe = new Stripe(secretKey);
    const intent = await stripe.paymentIntents.create({
      amount: quantity * unitPrice(product) + choice.feeCents,
      currency: "usd",
      automatic_payment_methods: { enabled: true },
      description: `Birdhaus ${product.name} × ${quantity}, ${METHOD_NAMES[choice.method].toLowerCase()}`,
      metadata
    });
    response.json({ clientSecret: intent.client_secret, publishableKey });
  } catch (error) {
    console.error("Unable to create Stripe PaymentIntent:", error.message);
    response.status(500).json({ error: "We could not start checkout. Please try again." });
  }
});

// A PaymentIntent, gated by its client_secret (possession proves it's the
// buyer, as Stripe appends it to the return URL). Null when anything is off.
async function intentForSecret(id, clientSecret) {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (typeof id !== "string" || !/^pi_[A-Za-z0-9]+$/.test(id)) return null;
  if (typeof clientSecret !== "string" || !clientSecret.startsWith(`${id}_secret_`)) return null;
  if (!secretKey) return null;
  try {
    const intent = await new Stripe(secretKey).paymentIntents.retrieve(id);
    return intent.client_secret === clientSecret ? intent : null;
  } catch (error) {
    if (error.code !== "resource_missing") console.error("Unable to retrieve Stripe PaymentIntent:", error.message);
    return null;
  }
}

// The order behind the return URL, as a trimmed view, or null.
async function lookupOrder(id, clientSecret) {
  const intent = await intentForSecret(id, clientSecret);
  if (!intent) return null;
  return {
    id: intent.id,
    status: intent.status,
    created: intent.created,
    amount: intent.amount,
    currency: intent.currency,
    product: productName(intent.metadata.product || "bluebird-house"),
    quantity: Number(intent.metadata.quantity) || 1,
    email: intent.receipt_email,
    shipping: intent.shipping && { name: intent.shipping.name, address: intent.shipping.address },
    fulfillment: ["pickup", "delivery"].includes(intent.metadata.fulfillment) ? intent.metadata.fulfillment : "ship",
    comments: intent.metadata.comments || "",
    error: intent.last_payment_error?.message
  };
}

// Kept as JSON too, for any out-of-band lookup.
app.get("/api/order/:id", async (request, response) => {
  response.set("Cache-Control", "no-store");
  const order = await lookupOrder(request.params.id, request.query.client_secret);
  if (!order) return response.status(404).json({ error: "Order not found." });
  response.json(order);
});

// -------------------------------------------------------------- cart mutations

// Add the chosen amount to what's already in the cart (form POST, 303 to /cart).
// The cart holds one product, so adding a different one replaces it.
// Never more than is left: asking for more fills the cart to what's left and
// /cart says so.
app.post("/cart/add", async (request, response) => {
  const product = visibleProduct(request.body?.product, auth.accountOf(request));
  if (!product) return response.redirect(303, "/products");
  const status = await availability(product);
  if (!status.open) return response.redirect(303, `/products/${product.slug}`);
  const line = cartLine(request);
  const held = line.product === product ? line.qty : 0;
  const add = Number.parseInt(request.body?.quantity, 10);
  const wanted = Number.isInteger(add) && add > 0 ? Math.min(held + add, 99) : Math.max(held, 1);
  const qty = Math.min(wanted, stepperLimit(status));
  writeCart(response, { ...readCart(request), product: product.slug, qty });
  response.redirect(303, qty < wanted ? "/cart?adjusted=1" : "/cart");
});

// The cart stepper. HTMX gets the re-rendered #cart fragment; no-JS gets a 303.
app.post("/cart/update", async (request, response) => {
  const hx = Boolean(request.get("HX-Request"));
  const { product, qty: held } = cartLine(request);
  if (!product) return hx ? response.set("HX-Redirect", "/products").end() : response.redirect(303, "/products");
  const status = await availability(product);
  // Sold out since the page loaded: /cart empties the cart and says so.
  if (!status.open && status.reason !== "unavailable") return hx ? response.set("HX-Redirect", "/cart").end() : response.redirect(303, "/cart");
  const target = Number.parseInt(request.body?.quantity, 10);
  const wanted = Number.isInteger(target) ? Math.min(Math.max(target, 1), 99) : held;
  const qty = status.open ? Math.min(wanted, stepperLimit(status)) : wanted;
  writeCart(response, { ...readCart(request), qty });
  if (hx) {
    const vm = await cartView(request, product, qty, status, qty < wanted ? adjustedNotice(qty) : "");
    return response.set("Cache-Control", "no-cache").type("html").send(views.cartFragment(vm));
  }
  response.redirect(303, "/cart");
});

app.post("/cart/clear", (request, response) => {
  clearCart(response);
  response.redirect(303, "/products");
});

// -------------------------------------------------------------- restock requests

// "Notify me when available" on a sold-out product. Signed-out shoppers get a
// sign-in link instead of this form; HTMX swaps in the confirmation.
app.post("/notify", async (request, response) => {
  if (!auth.sameOrigin(request)) return response.status(403).type("text").send("Forbidden");
  const account = auth.accountOf(request);
  const product = visibleProduct(request.body?.product, account);
  if (!product) return response.redirect(303, "/products");
  const page = `/products/${product.slug}`;
  const hx = Boolean(request.get("HX-Request"));
  if (!account?.email) {
    const login = `/login?next=${encodeURIComponent(page)}`;
    return hx ? response.set("HX-Redirect", login).end() : response.redirect(303, login);
  }
  let state = "requested";
  try {
    if (!db.isConfigured()) throw new Error("PGHOST is not set");
    await inventory.requestRestock(product.slug, account);
  } catch (error) {
    console.error("Could not save a restock request:", error.message);
    state = "error";
  }
  if (!hx) return response.redirect(303, page);
  response.type("html").send(views.notifyFragment({ slug: product.slug, notifyState: state, notifyEmail: account.email, loginHref: "" }));
});

// -------------------------------------------------------------- static + pages

// Image builds pin every file's mtime, so static's validators can't tell builds
// apart; hashed /assets are immutable, everything else no-cache.
app.use("/assets", express.static(path.join(dist, "assets"), { immutable: true, maxAge: "1y" }));
// Product photo names carry a content hash too (scripts/product-photos.hs).
app.use("/photos", express.static(path.join(dist, "photos"), { immutable: true, maxAge: "1y" }));
app.use(express.static(dist, {
  index: false,
  etag: false,
  lastModified: false,
  setHeaders: (response) => response.setHeader("Cache-Control", "no-cache")
}));

app.get("/", async (request, response) => {
  const text = await copy.html(["home-welcome"]);
  response.set("Cache-Control", "no-cache").type("html").send(views.homePage({ ...chrome(request), welcome: text["home-welcome"] }));
});

// The store's own sign-in (docs/design/login-page.md): log in or create an
// account, with Google (through Rauthy, nothing to do there) or an emailed
// code. A signed-in visitor is told so rather than bounced, since links like
// the hero's "Sign up" reach them too.
function loginView(request, extra = {}) {
  const next = auth.safeNext(extra.next ?? request.query.next);
  return {
    ...chrome(request),
    authEnabled: auth.isConfigured(),
    emailEnabled: emailLogin.isAvailable(),
    googleHref: auth.loginUrl(next, { provider: "google" }),
    loginEmail: "",
    loginError: "",
    signupName: "",
    signupEmail: "",
    signupError: "",
    ...extra,
    next
  };
}

const sendPage = (response, html, status = 200) => response.status(status).set("Cache-Control", "no-store").type("html").send(html);

app.get("/login", (request, response) => sendPage(response, views.loginPage(loginView(request))));

async function startEmail(request, response, purpose) {
  if (!auth.sameOrigin(request)) return response.status(403).type("text").send("Forbidden");
  const next = auth.safeNext(request.body?.next);
  const typedEmail = String(request.body?.email ?? "").trim().slice(0, 254);
  const typedName = String(request.body?.name ?? "").trim().slice(0, 64);
  const email = emailLogin.normalEmail(typedEmail);
  const name = emailLogin.normalName(typedName);
  const form = purpose === "login" ? { loginEmail: typedEmail } : { signupEmail: typedEmail, signupName: typedName };
  const fail = (message, extra = {}) =>
    sendPage(response, views.loginPage(loginView(request, { next, ...form, [`${purpose}Error`]: message, ...extra })), 400);

  if (!emailLogin.isAvailable()) return fail("Email sign-in isn't available right now. Please use Google, or try again shortly.");
  if (!email) return fail("Enter a valid email address.");
  if (purpose === "signup" && !name) return fail("Enter your name: up to 32 letters, spaces, hyphens or apostrophes.");
  let outcome;
  try {
    outcome = await emailLogin.start(email, purpose);
  } catch (error) {
    console.error("Could not send a sign-in code:", error.message);
    return fail("We couldn't send a code just now. Please try again.");
  }
  if (outcome === "unknown") return fail("There's no account with that email yet. You can create one here.", { signupEmail: typedEmail });
  if (outcome === "exists") return fail("You already have an account with that email. Log in with it here.", { loginEmail: typedEmail });
  if (outcome === "limited") return fail("We've sent several codes to that address. Please wait a while, then try again.");
  emailLogin.setPending(response, { email, purpose, name, next });
  response.redirect(303, "/login/code");
}

app.post("/login/email", (request, response) => startEmail(request, response, "login"));
app.post("/signup/email", (request, response) => startEmail(request, response, "signup"));

function codeView(request, pending, extra = {}) {
  return { ...chrome(request), email: pending.email, signingUp: pending.purpose === "signup", error: "", notice: "", ...extra };
}

app.get("/login/code", (request, response) => {
  const pending = emailLogin.readPending(request);
  if (!pending) return response.redirect(303, "/login");
  sendPage(response, views.codePage(codeView(request, pending)));
});

app.post("/login/code", async (request, response) => {
  if (!auth.sameOrigin(request)) return response.status(403).type("text").send("Forbidden");
  const pending = emailLogin.readPending(request);
  if (!pending) return response.redirect(303, "/login");
  const again = (error) => sendPage(response, views.codePage(codeView(request, pending, { error })), 400);
  const code = String(request.body?.code ?? "").replace(/\D/g, "");
  if (code.length !== 6) return again("Enter the 6-digit code from the email.");
  let checked;
  try {
    checked = await emailLogin.checkCode(pending, code);
  } catch (error) {
    console.error("Could not check a sign-in code:", error.message);
    return again("We couldn't check the code just now. Please try again.");
  }
  if (checked.result === "wrong") return again("That code isn't right. Check the email and try again.");
  if (checked.result !== "ok") return again("That code has expired or had too many tries. Send a new one below.");
  emailLogin.clearPending(response);
  await auth.startSession(response, checked.account);
  response.redirect(303, auth.landing(pending.next));
});

app.post("/login/resend", async (request, response) => {
  if (!auth.sameOrigin(request)) return response.status(403).type("text").send("Forbidden");
  const pending = emailLogin.readPending(request);
  if (!pending) return response.redirect(303, "/login");
  let outcome;
  try {
    outcome = await emailLogin.sendCode(pending.email, pending.purpose);
  } catch (error) {
    console.error("Could not resend a sign-in code:", error.message);
    return sendPage(response, views.codePage(codeView(request, pending, { error: "We couldn't send a code just now. Please try again." })), 400);
  }
  if (outcome === "limited") {
    return sendPage(response, views.codePage(codeView(request, pending, { error: "We've sent several codes already. Please wait a while, then try again." })), 400);
  }
  emailLogin.setPending(response, pending);
  sendPage(response, views.codePage(codeView(request, pending, { notice: "We sent a new code. Only the newest one works." })));
});

// The listing card's availability line.
function availabilityLine(status) {
  if (!status.open) return status.reason === "unavailable" ? "Temporarily unavailable" : "Sold out";
  if (status.remaining !== null && status.remaining <= inventory.LOW) return `Only ${status.remaining} left`;
  return "In stock";
}

app.get("/products", async (request, response) => {
  const account = auth.accountOf(request);
  const visible = products.filter((product) => visibleTo(product, account));
  const statuses = await Promise.all(visible.map(availability));
  const vm = {
    ...chrome(request),
    products: visible.map((product, i) => {
      const photo = product.photos[0] && photoView(product, product.photos[0]);
      return {
        href: `/products/${product.slug}`,
        name: product.name,
        summary: product.summary,
        image: photo ? photo.src : product.image,
        imageAlt: photo ? photo.alt : product.imageAlt,
        srcset: photo ? photo.srcset : "",
        price: formatUsd(unitPrice(product)),
        availability: availabilityLine(statuses[i])
      };
    })
  };
  response.set("Cache-Control", "no-cache").type("html").send(views.productsPage(vm));
});

app.get("/products/:slug", async (request, response) => {
  const product = visibleProduct(request.params.slug, auth.accountOf(request));
  if (!product) return response.redirect(303, "/products");
  const account = auth.accountOf(request);
  const status = await availability(product);
  const line = cartLine(request);
  const inCart = line.product === product ? line.qty : 0;
  // ?photo= picks the photo shown, so the thumbnails work as plain links too.
  const photos = product.photos.map((photo) => photoView(product, photo));
  const shown = photos.find((photo) => photo.name === request.query.photo) ?? photos[0];
  const vm = {
    ...chrome(request, status.reason),
    slug: product.slug,
    name: product.name,
    summary: product.summary,
    image: shown ? shown.src : product.image,
    imageAlt: shown ? shown.alt : product.imageAlt,
    srcset: shown ? shown.srcset : "",
    thumbs: photos.length > 1
      ? photos.map((photo) => ({ ...photo, href: `?photo=${photo.name}`, current: photo === shown }))
      : [],
    open: status.open,
    reason: status.reason,
    details: product.details,
    inCart,
    // Said beside the quantity only when few are left.
    remaining: status.remaining !== null && status.remaining <= inventory.LOW ? status.remaining : -1,
    priceEach: formatUsd(unitPrice(product)),
    // What can still be added on top of the cart; 0 means the cart has it all.
    maxQuantity: status.remaining === null ? 99 : Math.max(Math.min(status.remaining, 99) - inCart, 0),
    notifyState: status.open ? "" : (await inventory.hasRequested(product.slug, account)) ? "requested" : "ready",
    notifyEmail: account?.email ?? "",
    loginHref: `/login?next=${encodeURIComponent(`/products/${product.slug}`)}`,
    fulfillmentNote: fulfillmentNote()
  };
  response.set("Cache-Control", "no-cache").type("html").send(views.productPage(vm));
});

const adjustedNotice = (qty) => `Only ${qty} available, so we changed your quantity to ${qty}.`;

// The cart page and its HTMX fragment. qty 0 renders the "sold out and removed"
// state; checkout is offered only when the stock can be checked.
async function cartView(request, product, qty, status, notice) {
  return {
    ...chrome(request),
    cartQty: qty,
    productName: product.name,
    productHref: `/products/${product.slug}`,
    lineTotal: formatTotal(product, qty),
    subtotal: formatTotal(product, qty),
    maxQuantity: stepperLimit(status),
    notice: status.reason === "unavailable" ? "We can't check stock right now, so checkout is paused. Try again shortly." : notice,
    checkoutOk: status.open && qty > 0,
    fulfillmentNote: fulfillmentNote()
  };
}

// The cart is checked against what's left on every visit: more than that is cut
// to what's left, and a sold-out product is removed, saying so either way.
app.get("/cart", async (request, response) => {
  const { product, qty: held } = cartLine(request);
  if (!product) return response.redirect(303, "/products");
  const status = await availability(product);
  let qty = held;
  let notice = request.query.adjusted ? adjustedNotice(held) : "";
  if (!status.open && status.reason !== "unavailable") {
    qty = clearCart(response);
    notice = `The ${product.name} sold out, so we removed it from your cart.`;
  } else if (status.open && status.remaining !== null && held > status.remaining) {
    qty = writeCart(response, { ...readCart(request), qty: status.remaining });
    notice = adjustedNotice(qty);
  }
  const vm = await cartView(request, product, qty, status, notice);
  response.set("Cache-Control", "no-cache").type("html").send(views.cartPage(vm));
});

// Checkout step 1: local Nashville delivery (flat fee) or pick-up (free), and
// optional comments (docs/design/simple-fulfillment.md). Shipping isn't offered.
function deliveryPage(request, response, { error = "", method, comments } = {}) {
  const cart = readCart(request);
  const { product, qty } = cartLine(request);
  const vm = {
    ...chrome(request),
    quantity: qty,
    productName: product.name,
    total: formatTotal(product, qty),
    error,
    method: method ?? cart.method,
    fee: formatUsd(DELIVERY_FEE_CENTS),
    comments: comments ?? cart.comments,
    maxComments: MAX_COMMENTS
  };
  response.set("Cache-Control", "no-cache").type("html").send(views.deliveryPage(vm));
}

app.get("/checkout", requireAccount, async (request, response) => {
  if (!(await cartFits(cartLine(request)))) return response.redirect(303, "/cart");
  return deliveryPage(request, response);
});

// A browser submits a textarea's line breaks as CRLF; count them as one, as its
// maxlength does.
const cleanComments = (value) => String(value ?? "").replace(/\r\n?/g, "\n").trim();

app.post("/checkout/delivery", requireAccount, async (request, response) => {
  if (!(await cartFits(cartLine(request)))) return response.redirect(303, "/cart");
  const method = String(request.body?.method ?? "");
  const comments = cleanComments(request.body?.comments);
  if (!METHOD_NAMES[method]) return deliveryPage(request, response, { error: "Choose local delivery or local pick-up.", method: "", comments });
  if (comments.length > MAX_COMMENTS) {
    return deliveryPage(request, response, { error: `Comments can be at most ${MAX_COMMENTS} characters.`, method, comments });
  }
  writeCart(response, { ...readCart(request), method, comments });
  response.redirect(303, "/checkout/pay");
});

// Checkout step 2: pay, with the choice summarized. Delivery adds the address
// (the wallet's or the Address Element's) and the fee; the data attributes only
// drive the wallet sheet's display, the server sets the amount.
app.get("/checkout/pay", requireAccount, async (request, response) => {
  const line = cartLine(request);
  if (!(await cartFits(line))) return response.redirect(303, "/cart");
  const { product, qty } = line;
  const choice = cartChoice(request);
  if (!choice) return response.redirect(303, "/checkout");
  const account = auth.accountOf(request);
  const subtotalCents = qty * unitPrice(product);
  const vm = {
    ...chrome(request),
    quantity: qty,
    productName: product.name,
    subtotal: formatTotal(product, qty),
    total: formatUsd(subtotalCents + choice.feeCents),
    fulfillment: choice.method,
    choiceLabel: METHOD_NAMES[choice.method],
    fee: formatUsd(choice.feeCents),
    comments: choice.comments,
    subtotalCents,
    feeCents: choice.feeCents,
    email: account?.email ?? ""
  };
  response.set("Cache-Control", "no-cache").type("html").send(views.checkoutPage(vm));
});

app.get("/order", async (request, response) => {
  response.set("Cache-Control", "no-store");
  const order = await lookupOrder(request.query.payment_intent, request.query.payment_intent_client_secret);
  const base = chrome(request);
  const vm = order
    ? { ...base, ...formatOrder(order) }
    : { ...base, status: "error", message: "", number: "", date: "", items: "", productName: "", total: "", email: "", shipTo: [], quantity: 1, fulfillment: "ship", comments: "" };
  response.type("html").send(views.confirmationPage(vm));
});

// -------------------------------------------------------------- admin

// Members of the Rauthy admin group (auth.requireAdmin). Pages hold buyer PII,
// so they are no-store; forms post back and redirect.
const orderDate = new Intl.DateTimeFormat("en-US", { timeZone: orders.ZONE, dateStyle: "medium" });

async function adminData(request, load) {
  if (!db.isConfigured()) return { ...chrome(request), error: "The database is not configured." };
  try {
    return { ...chrome(request), error: "", ...(await load()) };
  } catch (error) {
    console.error("Admin page could not load:", error.message);
    return { ...chrome(request), error: "The database is unavailable. Try again shortly." };
  }
}

// Where an order goes: its method, and for delivery the address it was paid
// for. Orders from the slot era keep their slot label.
function fulfillmentOf(order) {
  if (order.fulfillment === "pickup") return `Pick-up${order.pickup_label ? `: ${order.pickup_label}` : ""}`;
  if (order.fulfillment !== "delivery") return "Ship";
  const a = order.shipping?.address ?? {};
  const where = [a.line1, a.line2, [a.city, a.state, a.postal_code].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const who = [order.shipping?.name, order.shipping?.phone].filter(Boolean).join(", ");
  return ["Delivery", order.delivery_label, who, where].filter(Boolean).join(" — ");
}

app.get("/admin", auth.requireAdmin, async (request, response) => {
  const vm = await adminData(request, async () => ({
    orders: (await orders.recentOrders()).map((o) => ({
      number: o.id.slice(-8).toUpperCase(),
      date: orderDate.format(o.created_at),
      email: o.email ?? "",
      product: productName(o.product),
      quantity: o.quantity,
      total: formatUsd(o.amount),
      status: o.status,
      method: fulfillmentOf(o),
      comments: o.comments ?? ""
    }))
  }));
  response.type("html").send(views.adminOrdersPage({ orders: [], ...vm }));
});

// Runs an admin write, logging failures; every form redirects back regardless.
// Why a write was refused. Only these codes travel in the redirect's ?error=,
// so the page shows fixed text, never anything taken from the URL.
const ADMIN_ERRORS = {
  "copy-section": "That section doesn't exist.",
  "copy-length": `Page copy can be at most ${copy.MAX_LENGTH} characters.`,
  "inventory-product": "That product isn't tracked.",
  "inventory-value": "Enter a whole number of 0 or more.",
  "inventory-changed": "The count changed while you were editing, probably from an order. The page now shows the current number; check it and save again.",
  "notify-empty": "Raise the count above 0 before emailing the people waiting.",
  "mail-off": "Email isn't configured, so nobody was emailed.",
  "no-database": "The database is not configured.",
  "save-failed": "That change couldn't be saved. Try again shortly."
};
const adminNotice = (request) => ADMIN_ERRORS[request.query.error] ?? "";

// write() returns an ADMIN_ERRORS code to refuse the change, or nothing.
async function adminWrite(response, write, back) {
  let code = db.isConfigured() ? "" : "no-database";
  if (!code) {
    try {
      code = (await write()) ?? "";
    } catch (error) {
      console.error("Admin change failed:", error.message);
      code = "save-failed";
    }
  }
  response.redirect(303, code ? `${back}?error=${code}` : back);
}

// Page copy (docs/design/site-copy.md): one form per section, Markdown or HTML.
const savedAt = new Intl.DateTimeFormat("en-US", { timeZone: orders.ZONE, dateStyle: "medium", timeStyle: "short" });

app.get("/admin/site", auth.requireAdmin, async (request, response) => {
  const vm = await adminData(request, async () => ({
    sections: (await copy.list()).map((s) => ({
      key: s.key,
      label: s.label,
      page: s.page,
      body: s.row?.body ?? s.fallback,
      saved: s.row ? `Last saved ${savedAt.format(s.row.updated_at)}${s.row.updated_by ? ` by ${s.row.updated_by}` : ""}.` : "Showing the built-in text."
    }))
  }));
  response.type("html").send(views.adminCopyPage({ sections: [], ...vm, error: adminNotice(request) || vm.error }));
});

app.post("/admin/site/:key", auth.requireAdmin, (request, response) => {
  const body = String(request.body?.body ?? "").replace(/\r\n/g, "\n");
  return adminWrite(response, async () => {
    if (!copy.section(request.params.key)) return "copy-section";
    if (body.length > copy.MAX_LENGTH) return "copy-length";
    await copy.save(request.params.key, body, auth.accountOf(request).email || null);
  }, "/admin/site");
});

// Inventory (docs/design/inventory.md): one form per tracked product. The
// hidden expected field is the count the admin saw, so a save never overwrites
// an order that landed meanwhile.
const changeReason = (change) =>
  change.reason === "order" ? `Order ${String(change.order_id ?? "").slice(-8).toUpperCase()}`
    : change.reason === "seed" ? "Starting count, from the batch cap"
    : `Set by ${change.actor ?? "an admin"}`;

app.get("/admin/inventory", auth.requireAdmin, async (request, response) => {
  const vm = await adminData(request, async () => ({
    products: (await inventory.list()).map((row) => ({
      slug: row.product.slug,
      name: row.product.name,
      tracked: row.available !== null,
      available: row.available ?? 0,
      sold: row.sold,
      waiting: row.waiting,
      changes: row.changes.map((c) => ({ at: savedAt.format(c.at), from: c.before === null ? "—" : String(c.before), to: String(c.after), reason: changeReason(c) }))
    }))
  }));
  const sent = Number.parseInt(request.query.sent, 10);
  const failed = Number.parseInt(request.query.failed, 10);
  const notice = Number.isInteger(sent)
    ? `Emailed ${sent} ${sent === 1 ? "person" : "people"}.${failed > 0 ? ` ${failed} couldn't be sent; email them again to retry.` : ""}`
    : "";
  response.type("html").send(views.adminInventoryPage({ products: [], ...vm, error: adminNotice(request) || vm.error, notice }));
});

const trackedProduct = (slug) => products.find((product) => product.slug === slug && product.inventory) ?? null;

app.post("/admin/inventory/:slug", auth.requireAdmin, (request, response) => {
  const value = String(request.body?.available ?? "").trim();
  const expected = String(request.body?.expected ?? "");
  return adminWrite(response, async () => {
    const product = trackedProduct(request.params.slug);
    if (!product) return "inventory-product";
    if (!/^\d{1,6}$/.test(value) || !/^-?\d{1,6}$/.test(expected)) return "inventory-value";
    const saved = await inventory.set(product.slug, Number(value), Number(expected), auth.accountOf(request).email || null);
    if (!saved) return "inventory-changed";
  }, "/admin/inventory");
});

// Emails everyone waiting on a product that's back in stock, then reports how
// many went out.
app.post("/admin/inventory/:slug/notify", auth.requireAdmin, async (request, response) => {
  const back = (query) => response.redirect(303, `/admin/inventory?${query}`);
  const product = trackedProduct(request.params.slug);
  if (!product) return back("error=inventory-product");
  if (!db.isConfigured()) return back("error=no-database");
  if (!mail.isConfigured()) return back("error=mail-off");
  try {
    if (!(await inventory.stock(product)).open) return back("error=notify-empty");
    const { sent, failed } = await inventory.notifyWaiting(product);
    back(`sent=${sent}&failed=${failed}`);
  } catch (error) {
    console.error("Could not email the people waiting:", error.message);
    back("error=save-failed");
  }
});

// Anything else: back to the storefront.
app.get(/.*/, (_request, response) => response.redirect(303, "/"));

const server = app.listen(port, () => console.log(`Birdhaus server listening on http://localhost:${port}`));

// Datum sends SIGTERM when it replaces or removes an instance. Keep answering
// for DRAIN_MS in case the edge still routes here, then stop accepting and let
// in-flight requests finish. run.hs gives the instance
// terminationGracePeriodSeconds to cover both; past that it is killed anyway.
const DRAIN_MS = 10_000;
process.once("SIGTERM", () => {
  console.log(`SIGTERM: draining for ${DRAIN_MS / 1000}s before closing`);
  draining = true;
  setTimeout(() => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
  }, DRAIN_MS);
});
