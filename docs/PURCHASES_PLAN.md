# Windup Purchases: plan

_Status: BUILT (2026-11-19) on branch `purchases-app`; ships switched off (`hub.apps.purchases.enabled: false`). Open questions answered in §13. Not built: Board drag-and-drop (read-only board), invoice upload while recording a past order (upload afterwards from Tracking). Runs inside the hub described in
[HUB_PLAN.md](HUB_PLAN.md). Modeled on the ordering app in midtownrobotics/Gearbox._

## 1. Goal

Anyone on the team builds a **request** for parts, from FRC vendors (with live price and stock from
the vendors' own stores, the same sources the FRC Vendor Tracker "VendorDiff" uses) or from anywhere else (Amazon, Home Depot, McMaster…), and
submits it from the dashboard or from Slack. Admins approve or deny it item by item. Approved items
land in a **cart per vendor**, so several requests go out as one order. An admin exports the cart,
places the order on the vendor's site by hand, then records the order number, cost and tracking.
Tracking updates on its own, items are marked received, and every dollar counts toward the season
budget.

## Decisions so far (2026-11-19)

| Area | Decision |
|---|---|
| Who requests | Everyone signed in: students (Sign in with Slack) and mentors (Google). |
| Who approves | **Dashboard admins** (`access.admins`). No new people list. |
| Part data | **Straight from the vendors** (Shopify Storefront API and search, REV's product feed), the way VendorDiff and Gearbox do it. VendorDiff is only linked to for price history. Generic stores are entered by link plus name/price. |
| Slack | Full request flow in a Slack modal: pick a vendor, then search that vendor's parts. |
| Budget | **One total budget per season, $5,000 to start**; tags are for reporting only. |
| Tags | Requesters **pick one or more tags or type a new one** (e.g. "Shop cleaning supplies"). New tags are saved for everyone. Admins can rename, merge or hide tags. These replace the fixed category list and the separate "projects". |
| Spending tab | **All mentors** (viewers and admins); **never students**. |
| Receipts folder | `purchases.drive_folder_id`, **set later in Settings**. Until it's set, uploads are off and Settings shows a note. |
| Approvals | **Dashboard only** in v1; no Slack approvals channel. |
| Orders | **One order per vendor cart**: order #, shipping, tax and one or more tracking numbers per cart. Items are received individually (partial shipments). |
| Tracking | **17TRACK API**, with manual status and a carrier link as the fallback when no key is set. |
| Extras in v1 | Auto tracking, **receipts to Drive**, **reimbursements**. Requester status DMs were added later, behind `send_messages` (§7). |

## 2. Part data: straight from the vendors

We read prices and stock from the **vendors' own public sources**. These are the same sources
VendorDiff uses (its code is public, `tervay/public-vendordiff`) and the same ones Gearbox uses.
**We never fetch VendorDiff itself**; we only link to it ("price & stock history ↗", its search for
the SKU at that vendor). We write our own code, not Gearbox's, which is AGPL while this repo is MIT.

Checked from the command line on 2026-11-19, with an honest user agent and no API key:

| Vendor | Search (typeahead) | Product details (variants, SKU, price, stock) |
|---|---|---|
| **Shopify stores**: WCP, AndyMark, CTRE, The Thrifty Bot, SDS, Armabot, Last Anvil, Limelight, Swyft | The store's own search, `GET /search/suggest.json?q=<text>&resources[type]=product&resources[limit]=10` (~0.3 s). Product title, handle, price range, available, image. | **Storefront API**, `POST /api/<version>/graphql.json` `product(handle:)` (~0.2 s). Every variant's **Shopify variant id**, title, SKU, price and `availableForSale`. |
| **REV** (BigCommerce) | Searched **locally** in our copy of REV's feed | **REV's product feed**, `dashboard.revrobotics.com/feeds/usa/products.json` (~320 KB, every US product with SKU, name, price, availability, URL, image). Fetched at most once an hour. |
| **Other stores** (Amazon, Home Depot, McMaster…) | None; pick "Other store" | Paste a link. We read the page's `og:` / JSON-LD product tags when the site allows it; otherwise the requester types name and price. |

Not used: Shopify's `/products.json` catalog dump. It answered **429 on the first request** at
every store tested, a clear sign stores don't want catalogs crawled. Nothing in this app crawls.

The vendor list (`VENDORS` in `src/apps/purchases/vendors/sites.ts`) maps each vendor to its
hosts, platform (`shopify` | `rev`), VendorDiff slug and display name. A new Shopify vendor is one
line. Product URLs: `/<products>/<handle>` on Shopify, `revrobotics.com/<sku>/` on REV; a known
store's short link (e.g. `andymark.com/am-0028`) is followed one redirect to its product page.

Design:

- `src/apps/purchases/vendors/` (`shopify.ts`, `rev.ts`, `generic.ts`, `fetcher.ts`, `sites.ts`)
  is the only code that contacts a vendor. Each module returns the same shape:
  `{ vendor, handle, name, imageUrl, url, variants: [{ variantId?, sku, label, priceCents, inStock }] }`.
  Parsing is covered by **fixture tests** (saved JSON responses), so a vendor change breaks one
  module and its test.
- `purchase_catalog` (D1) keeps what we've seen, keyed by vendor + SKU. It serves repeat lookups,
  feeds the dashboard's "recent / popular parts", and is the stale fallback when a vendor is down.
- **Stock re-check**: when an admin approves an item, and once a day for items in open carts,
  the product is looked up again (one request each). Out-of-stock or changed-price items are
  flagged in the request, the cart and the export.
- **Shopify variant ids enable one-click carts.** Shopify's cart permalink
  `https://<store>/cart/<variantId>:<qty>,<variantId>:<qty>` opens the store with the whole cart
  filled in. The Carts tab gets an **"Open cart at WCP"** button. REV and generic stores use the
  CSV / `SKU qty` copy list instead.
- If a lookup fails, the form falls back to manual name/price, so requests never get stuck.

### Staying a polite client (no rate limits, no bans)

Each vendor sees roughly what one person shopping would cause: a few dozen searches and product
views a day across the team. Every outgoing request goes through one guarded fetcher
(`vendors/fetcher.ts` → `vendorFetch()`):

1. **Honest identity.** `User-Agent: WindupDashboard/1.0 (FRC Team 3467; +<repo URL>)`. No fake
   browser headers: Gearbox found that Shopify answers a fake Chrome user agent with 429s. Plain
   GET/POST only, no cookies, no rotating anything.
2. **Cache first.** Searches are cached per `(vendor, normalized query)` and products per handle
   for **1 h**. REV's feed is fetched at most hourly and searched in memory/D1. Two layers: the
   Workers Cache API (`caches.default`, or `cf: { cacheTtl, cacheEverything }` on the fetch) and D1
   (shared, and the stale fallback).
3. **Fewer searches at the source.** Slack's external select uses `min_query_length: 3`. The
   dashboard search waits 400 ms after the last keystroke and cancels superseded requests. A
   query that extends a cached one is filtered locally when the cached result wasn't truncated.
4. **A budget per vendor host** (token bucket in D1): at most **20 requests/min and 500/day per
   host** (configurable). Over the limit, users get cached or stale results with a note
   ("prices from 2 h ago"), never an error.
5. **Back off on any sign of trouble, per host.** A 429, 403 or 5xx, a timeout (2.5 s for
   typeahead, 10 s otherwise) or a bot-check page opens that host's **circuit breaker**: no requests
   for 15 min, doubling up to 6 h on repeats, honoring `Retry-After`. Other vendors are unaffected.
   While the breaker is open, search serves the cache and manual entry still works. Trips are
   logged (visible in `wrangler tail`) and shown to admins on the Carts tab.
6. **Background work is slow and small.** The stock re-check looks only at items in open carts,
   due ones first, and makes at most 2 vendor lookups per 5-minute cron run (`RECHECK_PER_TICK`;
   each lookup is about 5 of the run's 50 subrequests), so a full pass is spread over many runs.
   Anything fetched in the last hour comes from the cache.
7. **Generic stores are best-effort.** One request when a link is pasted, never retried. A CAPTCHA
   or bot page (common on Amazon) means "fill it in by hand", not a retry.

## 3. Request lifecycle

Approval is **per item**; a request's status is derived from its items.

```
item:  pending ──approve──▶ in_cart ──order placed──▶ ordered ──▶ shipped ──▶ received
          │                    │                                   (partial: received_qty < qty)
          ├──deny (note)──▶ denied
          └──requester edits/withdraws (only while pending)──▶ withdrawn
   admin can also pull an item back out of a cart (back to pending) or cancel it.

request: draft → submitted → (partly approved | approved | denied) → ordered → received
```

- **Request fields**: title (optional), reason/what it's for, **tags** (pick existing ones or type a new one), "needed by" date
  (optional), priority (normal / urgent), items.
- **Item fields**: vendor, source (`vendor` | `link`), Shopify variant id, SKU, name, variant label, URL, image,
  unit price, quantity, stock when requested, stock at last check, notes.
- **Generic vendors**: an "Other store" option takes a URL, store name (picked from a list such as
  Amazon, Home Depot, McMaster-Carr, DigiKey, or typed), name, unit price and quantity. Carts are
  keyed by the normalized store name, so two Amazon requests share one cart.
- Admins can **edit quantity** or swap a variant while approving (logged), and approve all items
  in a request at once.

## 4. Carts, orders, tracking

- **Cart** = the open `purchase_orders` row for a vendor (`status = 'cart'`). Approved items join
  it automatically. One open cart per vendor at a time.
- **Export** (admin, per cart):
  - **"Open cart at <vendor>"** (Shopify vendors): a cart permalink that fills the vendor's cart
    in one click (§2). The admin checks it out on the vendor's site as usual.
  - CSV: vendor, SKU, name, variant, qty, unit price, line total, requester(s), tags, request link.
  - "Copy for vendor site": one `SKU qty` per line, the format the REV / AndyMark quick-order boxes
    accept. Sites that take something else get the CSV.
  - A printable/PDF view for the purchasing mentor or school bookkeeper.
  - Items flagged out of stock or with a changed price are highlighted at the top.
- **Place order**: the admin enters vendor order #, order date, final subtotal, shipping, tax and
  total (actuals, since they differ from the estimates), and optionally uploads the invoice. The cart
  becomes `ordered`; a new empty cart opens for that vendor on the next approval. The dashboard sends
  the ids of the items the admin was shown (`itemIds`): if the cart holds anything else by then
  (another admin approved or removed a part), nothing is ordered and the admin is asked to reload.
  An item approved at the same moment never lands on the placed order; it goes into the new cart.
- **Quantities ordered**: when the real order doesn't match the request (sold in packs, not enough in
  stock), the admin changes each item's quantity in the Mark ordered popup, or later with **Change
  quantities…** on the Tracking tab (`PATCH /orders/:id/quantities`). The item keeps what was asked for
  (`requested_qty`, migration 0020; also set when an admin approves a different quantity) and shows
  "asked for N". Received counts above the new quantity drop to it. On a placed order the recorded subtotal and
  total move by price × the change in quantity, so Spending counts what was really ordered (shipping
  and tax stay; edit the order if the store charged otherwise).
- **Shipments**: one or more tracking numbers per order (carrier auto-detected, editable).
  - With `SEVENTEENTRACK_API_KEY` set: numbers are registered with 17TRACK, and a cron job polls
    active numbers every 2 h (`purchases-tracking`). It stores status (info received / in transit /
    out for delivery / delivered / exception), the latest event, location and ETA. The free tier
    has a monthly quota of new numbers (check the current quota when signing up), and a delivered
    number stops being polled.
  - Without a key: admin sets the status by hand; the page links to the carrier's tracking page.
- **Receiving**: on the tracking tab, tick items received (with quantity, for partial shipments),
  and a "Received all" button for the order. Who received it and when is logged. The order is
  `received` when every item is.

### Recording past orders

Orders placed before this app existed (or outside it) can be entered so history and spending
are complete. **Admins** use **"Record a past order"** (History tab, and Tracking):

- Vendor (supported vendor or any store), order date, vendor order #, optional requester name,
  tags, notes.
- Line items: typed one by one (paste a product link to fill one in, or type SKU, name, unit
  price, qty), or **pasted as CSV** (`sku,name,qty,unit_price[,variant]`) for long orders.
- Subtotal, shipping, tax and total (actuals; the subtotal defaults to the line items' sum).
- Status: **received** (with a received date) or **still on the way** (then add tracking numbers,
  and it shows on the Tracking tab like any other order).
- Receipts/invoices can be uploaded once the Drive folder is set.

It's stored as a normal order with `origin = 'past_order'` plus a request with
`source = 'past_order'`, so every report treats it like any other order. Approval is skipped, and
the log records who entered it. History marks these orders with a "Recorded" badge, and they can
be edited or deleted (admin, logged).

## 5. Spending

- `purchases.budget`: season total and the season's start date (default Jun 1, which suits FRC
  seasons; changeable). Budget amounts are not personal data, so they can live in the YAML.
- **Spent** = actual totals of placed orders (with shipping and tax) + paid reimbursements.
  **Committed** = estimated totals of items in carts. **Pending** = estimated totals of items
  awaiting approval. Shown as a bar against the budget, plus a breakdown **by tag** and by vendor, month
  by month, with a CSV export. A request with two tags counts toward both, so the per-tag totals
  can add up to more than the total spent (the page says so); the budget bar uses each dollar once.
- Orders under **Needs review** (recorded through the Claude connector, or a probable duplicate)
  still count as spent; the page, the By account table, the CSV status column and the connector's
  `purchases_spending` also show how much of Spent they make up until an admin presses "Looks right".
- Shipping and tax are recorded per order, not per item. For the tag breakdown they are split
  across the order's items in proportion to their cost.
- **Who sees it:** every mentor (`requireMentor`: mentors and admins). Students never see the tab,
  and the API refuses student sessions.

### Tags

- Starter list from config (`purchases.tags`), for example Drivetrain, Mechanisms, Electrical, Pneumatics, Tools,
  Raw stock, Outreach, Competition, Shop supplies, Other. Tags people add later live in D1
  (`purchase_tags`), so adding one doesn't commit to the repo.
- **On the dashboard:** a tag box that suggests as you type and offers "➕ Add “Shop cleaning
  supplies”" when nothing matches.
- **In Slack:** a multi-select whose options load as you type (`purchases:tag_search`). The typed
  text is always offered as "➕ New tag: …", so a requester can create a tag without leaving Slack.
- New tags are cleaned up when saved (trimmed, case-insensitive duplicates folded into the existing
  tag). Admins can rename, merge, hide or recolor tags on the Settings page, and a merge updates
  past requests.

## 6. Reimbursements

For things someone bought with their own money (a mentor's run to Home Depot):

- Anyone signed in submits: store, date, amount, tags, what it was for, and **a receipt photo**.
  The photo goes to the Shared Drive like permission slips (`uploadToDrive`), in
  `purchases.drive_folder_id` / `<season>` / `Reimbursements`. Until that folder is set in
  Settings, uploads are off: a reimbursement can be submitted without a photo and is marked
  "receipt needed", and admins see a note pointing to Settings.
- Admin approves or denies it, then marks it **paid** (date and check/reference # as free text). It
  counts toward spending when approved (committed) and when paid (spent).
- **We never store bank details.** Payee is the signed-in person.

**Receipts** for vendor orders (invoices, packing slips) upload the same way, into `<season>/Orders/<vendor> <order #>`.

## 7. Slack

New hub plumbing (benefits every app): the `HubApp` contract gains
`slack.commands` (slash commands), `slack.shortcuts` (global shortcuts) and `slack.options`
(`block_suggestion` typeahead), dispatched by `src/slack/routes.ts` like actions and views.
New routes: `POST /slack/commands` and `POST /slack/options`. Both are signature-checked.
**Slack app config changes** (done once by you, listed in SETUP.md): add the `/purchase` slash
command, a "Request parts" global shortcut, and set the **Select Menus "Options Load URL"** to
`https://windham-watcher.team3467.workers.dev/slack/options`. Scope `commands` is required.

**Request modal** (`/purchase` or the shortcut):

1. **Vendor**: static select of the supported vendors (§2) plus "Other store / paste a link".
2. **Part**: external select (`purchases:part_search`). As the user types, Slack calls
   `/slack/options`; we read the chosen vendor from `view.state`, search that vendor's store (REV: our cached feed), and return up to 100 options such as `Kraken X60 · WCP-0940 · $210.00 · ✅ In stock`
   (⚠️ Backordered, ❌ Out of stock). **Slack caps a dropdown at 100 options, so this is
   type-to-search, not a scrollable full inventory** (Gearbox works the same way).
3. **Variant** (when the product has several; loaded after the part is picked via `views.update`),
   **quantity**, then **Add item**. The modal shows the running item list with an estimated total
   and a remove button per item.
4. "Other store" swaps in fields for URL, store, name, unit price and qty.
5. Final fields: tags (pick or type new), reason, needed-by, priority → **Submit** (`purchases:request_submit`).

The item list is kept in the view's `private_metadata` (Slack allows 3,000 characters, about
15–20 items). Bigger orders get a link to finish on the dashboard. Students also get an
"Open in dashboard" link to edit a request.

**Approvals happen on the dashboard only** in v1. Slack Approve/Deny buttons are a later
option (§9).

**Message switch**: `purchases.send_messages` (default **false**) gates every DM to requesters. Approver
reminders (below) have their own switches. All go through the single send path `dmQueue()` in
`notify.ts`. The modal itself works either way.

**Requester DMs** (`notifyRequesters()` in `notify.ts`, DM kind `purchases`): the person who asked
for a part gets one DM when it is

- **approved** (with the quantity, and what they asked for if an admin changed it),
- **denied** (with the admin's note),
- **shipped** (when the order gets its first tracking number; the number itself is not sent),
- **arrived** (when the item becomes fully received).

One DM per person per action, listing their items (ten at most, the rest counted) with a link to
My requests. Nobody is told about their own action, past orders and withdrawn requests are
skipped, and a request made with Google sign-in reaches the one roster account with that email
(none or several: no DM). The DMs are queued in the DM outbox, so the admin's request makes no
Slack call, and they are sent from the dashboard API only: tracking added through the Claude
connector messages nobody. Marking a cart ordered sends nothing.

**Approver reminders** (`reminders.ts`, added 2026-12-31): the people in `purchases.reminders.people`
(private Google emails, reached through their linked Slack account) get DMs from the cron:

- **New requests** (`new_requests`, on): one DM per 5-minute run listing the requests that came in and
  still wait for approval, however they were made (dashboard, Slack, Claude connector). Never their own.
- **Waiting too long** (`stale`, off): items in Approvals or a cart for more than `stale_days` days
  without a change, in one digest after 9 AM. At most one a day, sent when an item newly passes the
  limit or when `stale_days` days have passed since the last digest.

- **Send Slack reminder** (admin button on Approvals and Carts, `POST /reminders/send`): everything waiting
  for approval and every unordered cart, now, whatever the two switches above say.

None of these depend on `send_messages` (decided 2026-12-31): they message only the reminder recipients,
never requesters, and nobody while the list is empty. The button says why when nothing can be sent. What was sent is recorded in `job_runs`.

## 8. Dashboard

App `purchases`, base path `/purchases`, gold-on-dark like the rest. Tabs:

| Tab | Audience | What |
|---|---|---|
| **Request** | all | Cart-builder: vendor picker, debounced part search (vendor stores via `/api/purchases/search`), variant table with price/stock, qty, "Other store" form; running total; submit. |
| **My requests** | all | The signed-in person's requests with item statuses, tracking and receive state. Edit/withdraw while pending. |
| **Approvals** | admin | Queue of pending items grouped by request; approve/deny/edit qty; stock re-check button; filters. |
| **Carts** | admin | One card per vendor cart with live stock flags, totals, export (CSV / copy / print), remove item, **Mark ordered**. |
| **Tracking** | staff (students see own in My requests) | Open orders with shipments, 17TRACK status timeline, add tracking #, receive items. |
| **History** | staff ("Record a past order": admin) | Received/cancelled orders, searchable by vendor, SKU, requester, tag, date; reorder button (copies items into a new request). |
| **Spending** | mentors (viewers + admins), never students | Budget bar (spent / committed / pending / left), by tag, by vendor, by month; CSV. |
| **Reimbursements** | all submit; admin decides | Submit with receipt photo; admin approve/deny/mark paid. |

Home card: for students, "your open requests"; for admins, "N to approve · M carts · K arriving
today". Settings section `s-purchases` (budget, season start, tags, store list, Drive folder ID,
message switch). The app ships **switched off** (`APPS_OFF_BY_DEFAULT`).

## 8a. Ideas taken from orders.frctools.com (frctools/order-list)

Worth adding (proposed for v1 unless you say otherwise):

- **Paste-a-link import.** Paste a product URL from a supported vendor and the form fills in name,
  variants, price and stock (Storefront API by handle, or REV's feed by SKU). For other stores we read the page's standard `og:`/JSON-LD product
  tags when the site allows it (Amazon and Home Depot often block bots, so they fall back to
  manual entry).
- **Board view.** A kanban of every item across Requested → Approved/In cart → Ordered → Shipped →
  Received, next to the table views. Admins can drag cards between columns where it makes sense
  (e.g. received).
- **Colored tags in place of projects.** A project is just a tag (e.g. "2027 robot", "Practice
  bot"), so spending per project comes from the tag breakdown (§5). It's still one budget.

Skipped: multiple organizations (we're one team) and their read-only API/MCP server (our CSV
exports cover it; easy to add later).

## 9. Not in v1 (candidates for later)

- Inventory / "we already have 12 of these" lookups.
- Slack Approve/Deny panels in an approvals channel.
- Separate budgets per tag, multi-season comparisons, purchase-order PDFs for the school.
- 17TRACK webhooks instead of polling.

## 10. Data model (migration `0011_purchases.sql`)

```
purchase_catalog       (vendor, sku PK pair, handle, shopify_variant_id, name, variant_label,
                        price_cents, in_stock, image_url, vendor_url, fetched_at)
purchase_requests      (id, requester_kind 'slack'|'google', requester_id, requester_name,
                        title, reason, needed_by, priority, status, source 'dashboard'|'slack',
                        slack_channel, slack_ts, created_at, updated_at)
purchase_items         (id, request_id, vendor, vendor_key, source, sku, name, variant_label, url,
                        image_url, unit_price_cents, qty, stock_at_request, stock_now, price_now_cents,
                        checked_at, status, decided_by, decided_at, decision_note, order_id,
                        received_qty, received_by, received_at)
purchase_orders        (id, vendor, vendor_key, status 'cart'|'ordered'|'shipped'|'received'|'cancelled',
                        vendor_order_no, placed_by, placed_at, subtotal_cents, shipping_cents,
                        tax_cents, total_cents, notes, season)
purchase_shipments     (id, order_id, carrier, tracking_no, status, last_event, last_location,
                        eta, delivered_at, provider_registered, checked_at)
purchase_files         (id, order_id, reimbursement_id, drive_file_id, name, mime, uploaded_by, at)
purchase_reimbursements(id, submitter_kind, submitter_id, submitter_name, store, purchased_on,
                        amount_cents, description, status, decided_by, decided_at,
                        paid_on, paid_ref, season)
purchase_log           (id, at, actor, entity, entity_id, action, detail_json)   -- activity + audit
purchase_tags          (id, name UNIQUE NOCASE, color, hidden, created_by, created_at)
purchase_request_tags  (request_id | reimbursement_id, tag_id)
purchase_search_cache  (vendor, query PK pair, result_json, truncated, fetched_at)
purchase_fetch_guard   (host PK: tokens, refilled_at, day, day_count, breaker_until, breaker_level)
```

Money is integer cents. Times are ms since epoch. Names are copied in at write time so history
survives roster changes. No personal data goes in the YAML. Reimbursement payees are the signed-in
user and nothing more.

## 11. Config (`purchases:` in `config/config.yaml`)

```yaml
purchases:
  send_messages: false          # DMs to requesters
  reminders: { people: [], new_requests: true, stale: false, stale_days: 3 }   # DMs to approvers
  budget: { season_total: 5000, season_start: "06-01" }   # dollars
  tags: [Drivetrain, Mechanisms, Electrical, Pneumatics, Tools, Raw stock, Outreach, Competition, Shop supplies, Other]  # starters; people add more
  other_stores: [Amazon, Home Depot, Lowe's, McMaster-Carr, DigiKey, Mouser]
  drive_folder_id: ""           # Shared Drive folder for receipts; empty = uploads off (service account needs access)
  stock_recheck: daily          # for items in open carts
```

Secret: `SEVENTEENTRACK_API_KEY` (`wrangler secret put`, optional).

## 12. Code layout and build order

```
src/apps/purchases/   index.ts (HubApp) · api.ts · db.ts · vendors/ (shopify, rev, generic, fetcher, sites) · tracking.ts (17TRACK)
                      slack.ts (modal, options, approvals) · notify.ts · jobs.ts · export.ts · types.ts
dashboard/src/apps/purchases/  index.tsx · pages/* · HomeCard.tsx · shared.tsx
test/purchases*.test.ts        (vendor parsing fixtures, fetch guard, lifecycle, carts, spending math, Slack options)
```

1. Schema + config + migration + `db.ts` lifecycle (with tests).
2. `vendors/` lookups, search, fetch guard + cache (fixture tests).
3. API + dashboard: Request, My requests, Approvals, Carts + export.
4. Orders, shipments, receiving, History, 17TRACK job.
5. Spending, Reimbursements, Drive receipts.
6. Hub Slack plumbing (`commands`, `shortcuts`, `options`) + Purchases modal (part and tag typeahead).
7. Settings section, Help text, SETUP.md (Slack config, 17TRACK key), AGENTS.md layout row.

Steps 3–5 (dashboard) and 6 (Slack) can be built in parallel once 1–2 exist.

## 13. Decisions on the open questions (2026-11-19)

1. Budget **$5,000** for the season; season start stays **Jun 1** unless changed. Tags in place of
   fixed categories (starter list in §11).
2. **Spending**: every mentor, never students.
3. Receipts folder: **configurable**, set later (`purchases.drive_folder_id`).
4. Approve/Deny: **dashboard only** for now.
5. Dropped: we don't fetch VendorDiff.
6. All three frctools ideas are **in v1**. Requesters can pick tags or type a new one.
7. **Record past orders** (added 2026-11-19): admins enter orders placed before the app existed, so history and spending are complete (§4).

## 14. Treasurer tab (added 2026-12-15)

Purchases → **Treasurer** (staff; writes are admin-only) serves the Booster Treasurer's monthly
financial report and the bylaws' Booster approvals. Code: `src/apps/purchases/treasurer.ts`,
`dashboard/src/apps/purchases/pages/Treasurer.tsx`, migration `0030_treasurer.sql`.

- **Budget categories.** `purchases.budget_categories` lists the report's categories
  ("Category: Subcategory"; defaults follow the team's report). Each tag maps to one
  (`purchase_tags.budget_category`; NULL = the built-in default for a starter tag, `""` = none on
  purpose). An order or reimbursement may have its own category (`budget_category`), which wins
  over its tags. An item whose tags map to several categories goes under the one listed first.
- **Month-end report** (`GET /treasurer/month-end?month=YYYY-MM`, CSV `lines` or `summary`):
  orders placed and reimbursements paid in the month, with the Spending page's amounts (actual
  total split over items), one line per order and category. It also lists reimbursements still
  owed, WHS purchase orders requested or open, and Booster requests made, decided or waiting.
  With no month: this month, or last month during the first week.
- **Booster requests.** A written request for Boosters money (`purchase_booster_requests`) needs
  the President and the Treasurer (two different people) and, when marked outside the budget, a
  Board vote. Who may sign: `purchases.boosters.presidents` / `treasurers` (private emails, may be
  mentors); empty = any admin records it. A new amount, title or out-of-budget flag clears the
  approvals. A request links to the cart, order or reimbursement it covers. Orders and paid
  reimbursements on a `purchases.boosters.accounts` account with no approved request are
  **flagged, not blocked** (Boosters approvals happen at meetings and by email, and orders are
  also recorded after the fact).
- **WHS purchase orders** (`purchase_school_pos`): vendor, amount, PO number, status
  (requested → approved → ordered → received → paid, or denied / cancelled), account, category.
  They are tracked only and never counted in Spending, so an order placed in Windup and its PO
  are not counted twice.
- Claude connector: `purchases_month_end` (read).
