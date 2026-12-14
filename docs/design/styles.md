# Plan: Organize the store's styles with Open Props and CSS layers

## Context

All styling is one hand-written file, `src/style.css` (154 lines, ~110 classes, two
custom properties `--line`/`--muted`, hard-coded px sizes and greys). It grew by
appending sections ("Server-rendered additions", "Delivery step", "Store admin"),
so related rules are scattered and values repeat: the 32px/-.04em page heading is
written four times, and the three bordered buttons share most declarations.

We surveyed Tailwind v4, UnoCSS (shortcuts) and Open Props + native cascade
layers. The owner chose **Open Props + layers**: no markup rewrite (the 132 `cls`
literals in `src/Server/*.purs` keep their semantic names), structure lives in CSS
files with an explicit layer order, and sizes and type come from Open Props'
scales instead of ad-hoc px. Vite already bundles the stylesheet via
`src/client-entry.js`; the look (monochrome, square corners, Arial, Architects
Daughter wordmark) must not change.

## Approach

**Dependencies (dev, exact versions):** `open-props` and `postcss-jit-props`.
`postcss-jit-props` (Open Props' recommended setup) emits only the props the CSS
actually uses, so the bundle doesn't grow by the whole Open Props sheet. Wire it
in `vite.config.js` under `css.postcss.plugins` with `OpenProps` as the source;
no separate postcss config file.

**File layout** (replaces `src/style.css`; `client-entry.js` imports the new entry):

```
src/styles/
  index.css        @layer reset, tokens, base, layout, components, pages;
                   then @import of each file below into its layer
  reset.css        box-sizing, body margin, form controls inherit font
  tokens.css       brand tokens on :root, built on Open Props
  base.css         element defaults: body type, links, headings
  layout.css       site header, wordmark, main width, footer, breakpoints
  components/
    buttons.css    .buy-button, .cart-link, .quantity-button, .text-button, .text-link
    forms.css      labels/inputs: quantity field, payment form, admin form
    lists.css      the dt/dd grids: .order-summary, .spec-list; .admin-table
    notes.css      .fine-print, .stock-note, .cart-notice, error lines
    disclosure.css details/summary +/− (FAQ, admin inventory history)
  pages/
    product.css    product grid, media, features, trust strip, info sections
    cart.css       cart screen and cart box
    checkout.css   delivery choice and comments, pay page, Stripe mount spacing
    confirmation.css
    admin.css
```

Layer order makes precedence explicit (a page rule beats a component rule
without specificity tricks); native CSS nesting groups each block's states
(`:hover`, `:disabled`, `[open]`) with it. Vite inlines the `@import`s and
minifies; check during step 1 that `@import … layer(x)` survives Vite's import
inlining, and if it doesn't, wrap each file's body in `@layer x { }` instead.

**Tokens (`tokens.css`):** our names, Open Props values where a scale fits:
- colours: `--ink #111`, `--ink-hover #333`, `--line #d9d9d9`, `--muted #606060`,
  `--body-text #444`, `--danger #a11`, `--wash #fafafa`, `--wash-hover #f1f1f1`;
- fonts: `--font-body` (Arial stack), `--font-hand` (Architects Daughter stack);
- type: `--font-size-*`, `--font-lineheight-*`, `--font-letterspacing-*` from
  Open Props, plus `--title-size` / `--title-tracking` for the repeated page title;
- space: `--size-*` from Open Props for margins, padding and gaps, rounded to the
  nearest step only where it is invisible (e.g. 14px → `--size-3` 1rem is not, so
  keep a literal there with a comment rather than shift the design);
- breakpoints stay literal (760px, 520px) with a comment in `layout.css`, since
  custom media would need another PostCSS plugin.

**Small markup consolidation** (the only `.purs` edits): one shared `page-title`
class for the four repeated h1s (`.product-details h1`, `.cart-screen h1`,
`.confirmation h1`, `.admin h1`) in `Render.purs`/`Admin.purs`; otherwise class
names stay. Drop any rule whose class no longer appears in `src/Server`, `src/Client`
or `server/` (grep each class before deleting).

**Stripe:** `src/Client/Main.js` passes `appearance.variables` (`colorText`,
`colorPrimary`, `borderRadius: "0px"`, `fontFamily`) read with
`getComputedStyle(document.documentElement)` from the tokens, keeping
`theme: "flat"`, so the Payment, Address and Express Checkout elements match.

**Docs:** AGENTS.md conventions: styles live in `src/styles/`, one file per
component or page in its layer; colours, fonts and sizes come from `tokens.css`
(Open Props scales), never literals in component files unless the comment says
why; new layers go in the order line in `index.css`.

## Critical files

- `src/style.css` → removed; `src/styles/**` new
- `src/client-entry.js` (import path), `vite.config.js` (jit-props), `package.json`/lock
- `src/Server/Render.purs`, `src/Server/Admin.purs` (page-title only)
- `src/Client/Main.js` (Stripe appearance variables)
- `AGENTS.md`

## Verification

- `npm run build`: 0 PureScript warnings; built CSS contains each layer and only
  the Open Props variables used; size close to today's 9.5 kB (2.45 kB gzip).
- Pixel comparison, before vs after, with headless Chromium from nix
  (`chromium --headless --screenshot --window-size=1280,2400` and 375 px wide)
  against a local `npm start` on test keys: `/`, sold-out with Notify me, `/cart` with
  items, `/checkout`, `/checkout/pay` (pick-up and delivery), `/order`, and the
  admin pages (local admin session). Differences should be none or explained.
- HTMX swaps (cart quantity, Notify me) render styled fragments.
- Push to `main` deploys dev; check the payment form and Express Checkout on
  dev.birdhaus.store in test mode. Prod only by release, after the owner's OK.

## Revision: Open Props conventions throughout

The first pass kept every pixel by using Open Props' `--size-px-*` steps where
they matched and literals elsewhere, which left half the sizes outside the
framework. The styles now follow Open Props' conventions everywhere:

- spacing on the rem scale (`--size-1…15`), widths on the content, header and
  breakpoint widths, and fluid sizes for the hero;
- type on `--font-size-*`: the owner chose to bring the 13–15px text down to
  12px (`--font-size-0`), so text is 12px or 16px;
- named breakpoints `--md-n-below` (768px) and `--sm-n-below` (480px) through
  `postcss-custom-media`, replacing 760px and 520px;
- borders, letter-spacing, line-heights and aspect ratios on their scales.

Colours and fonts stay brand tokens, as Open Props intends. The admin forms,
which had no field styles, now share the storefront's.

## Revision: datum-ui kit, in sky blue

The owner asked whether datum-ui (github.com/datum-cloud/datum-ui) fits this
direction. As a library it doesn't: it is React 19 on shadcn/Radix, and its CSS
ships uncompiled for the consumer's Tailwind v4 build. Its design does fit, so
it was ported to plain CSS on Open Props as `kit/` (kit/README.md), themed sky
blue instead of Datum's rose, navy and lime, and the store now uses it. The
look changes on purpose: the monochrome, square-cornered Arial store is gone.

- **Kit layer.** `kit/` is standalone. It has its own layers (`kit.tokens`,
  `kit.elements`, `kit.components`), `--ui-*` colour, type and shape roles, and
  `.ui-*` component classes. `index.css` orders `reset, kit, tokens, …`, so every
  store layer wins over the kit.
- **Markup.** The views add kit classes beside the semantic ones:
  - `buy-button ui-button ui-button--block`, and the other button classes;
  - `ui-alert` on notices, `ui-badge` on "Only N left", `ui-status` on inline
    errors;
  - `ui-choice` on delivery options, `ui-disclosure` on the FAQ;
  - admin tables become `ui-table ui-table--mist`, wrapped so they scroll on
    phones.

  The store's component files keep only spacing and layout. Form fields need no
  class: the kit styles bare elements.
- **Tokens.** The store's colour and font tokens are gone. Pages use the kit's
  roles (`--ui-foreground`, `--ui-muted-foreground`, `--ui-border`,
  `--ui-rule`, `--ui-primary`, …). `tokens.css` keeps `--font-hand` (the
  wordmark), the title size, the gutter and the page width.
- **Fonts.** Inter replaces Arial, self-hosted through `@fontsource/inter`.
  Alliance No1, datum-ui's font, is commercial and unlicensed here. The wordmark
  keeps Architects Daughter, and the logo is unchanged. Bold text is now 600
  (`--font-weight-6`), the heaviest Inter weight loaded.
- **Scales.** Open Props steps throughout, so it looks like datum-ui but isn't
  pixel-identical. Text stays 12px or 16px, and every corner is `--radius-2`.
- **Stripe.** `stripeAppearance()` reads the kit's roles and radius. Stripe's
  iframes get Inter from Google Fonts, since they can't load ours.
- **Size.** Built CSS is 38 kB (7.6 kB gzip), up from 18 kB, mostly from the
  kit's component set, part of which the store doesn't use yet.
