# Windup MCP server: plan

_Status: BUILT (2026-11-19) on branch `mcp-plan`; ships switched off (`mcp.enabled: false`). Every app offers its own tools (`src/apps/<id>/mcp.ts`): Attendance and Transport read-only, Purchases read and write. Its `OAUTH_KV` namespace exists and is set in `wrangler.toml`. Not built: service tokens (§5.5), the plugin (§8). Open questions are in §12._
_Runs inside the hub described in [HUB_PLAN.md](HUB_PLAN.md); its first tools wrap
[Windup Purchases](PURCHASES_PLAN.md) and Windup Attendance._

## 1. Goal

Let mentors use Windup Dashboard **from Claude** (claude.ai, Claude Desktop, mobile, Claude Code)
through tools, with **no setup beyond one click**. Two first uses:

1. **Import orders from email.** Claude reads vendor order confirmations and shipping notices in a
   mentor's mailbox and records them in Purchases: places the matching cart, or records a past order,
   then adds tracking.
2. **Ask about attendance.** "Who's checked in right now?", "Who is under 50 hours this season?",
   "Who still owes a permission slip for Saturday?"

## 2. Decisions so far

| Area | Decision |
|---|---|
| What it is | A remote **MCP server** at `/mcp` on the same Worker and D1. In Claude it shows up as a **connector**. |
| How the team gets it | The Claude org owner adds it once as an **org custom connector**. Each mentor clicks **Connect** once. |
| Sign-in | **OAuth**, with our **existing Google sign-in** as the login step. No tokens to make or copy. |
| Who can connect | Staff on the access list (`access.admins` / `access.viewers`). Students (Slack sign-in) and Claude members not on the list are refused. |
| What each person can do | Their **dashboard role**, re-read from config on every call, as `requireMentor` / `requireAdmin` do. |
| Transport | MCP **Streamable HTTP**, stateless (no Durable Objects, no SSE sessions). |
| Who reads email | **Claude, with its own Gmail connector.** The Worker never gets Gmail access and stores no mail. |
| Messaging | **No tool sends a Slack message or DM in v1** (no publish, cancel, RSVP, reopen-with-notify). |
| Code reuse | Tools call the functions the dashboard API calls (`src/apps/purchases/ops.ts`, `computePeopleStats`, …). No second copy of any rule. |
| Unattended jobs | Not in v1. A scheduled import with no person to click Connect would need service tokens (§5.5). |

## 3. How it fits together

```
 Claude (claude.ai / Desktop / mobile / Claude Code), signed in to the team's Claude org
   ├── Gmail connector ─────────────▶ reads order + shipping emails   (Gmail access stays in Claude)
   └── "Windup Dashboard" connector ─▶ https://windham-watcher.team3467.workers.dev/mcp
                                         │  OAuth access token (issued by our Worker)
                                         │  → grant props {email, name} → role re-read from config → Actor
                                         ├── purchases_* tools → src/apps/purchases/ops.ts, db.ts, vendors/
                                         └── attendance_* tools → computePeopleStats, events queries, activity

 First Connect:  Claude ─▶ /oauth/authorize ─▶ /auth/google/login?redirect=… (existing) ─▶ consent page
                 ─▶ back to Claude with a code ─▶ /oauth/token ─▶ access + refresh tokens
```

Claude decides what an email means. The server only checks inputs, applies the same rules as the
dashboard, and logs every change.

## 4. Server code

```
src/mcp/
  index.ts        the MCP handler for /mcp: Actor from the grant, then the MCP transport
  oauth.ts        OAuthProvider setup and the /oauth/authorize page (sign-in check, consent)
  grants.ts       list / revoke connected sessions (Settings page)
  tools/
    purchases.ts  the purchases_* tools (§6)
    attendance.ts the attendance_* tools (§7)
  schema.ts       zod input schemas shared by tools and tests
```

- **MCP library:** `@modelcontextprotocol/sdk` (`McpServer`, tools declared with zod schemas), served
  statelessly. Cloudflare's `agents` package (`createMcpHandler`) wraps it for Workers; use it if it
  keeps the code smaller. Check both against `nodejs_compat` before choosing.
- **OAuth library:** `@cloudflare/workers-oauth-provider`. It implements what Claude expects from a
  remote connector: metadata at `/.well-known/oauth-authorization-server`, dynamic client
  registration, PKCE, the token endpoint, refresh tokens, and checking the access token on every
  `/mcp` call. Tokens and grants are stored hashed in Workers KV.
- **The Worker's entry changes shape.** The provider wraps the `fetch` export: `/mcp` goes to the MCP
  handler (`apiRoute`), the OAuth endpoints are handled by the provider, and **everything else goes to
  today's Hono app unchanged** (`defaultHandler`). The `scheduled` export (cron) stays as it is.
  Test that every existing route still works through the wrapper.
- `wrangler.toml`:
  - new KV namespace binding `OAUTH_KV` (created with `wrangler kv namespace create`), for production
    and for local dev;
  - add `"/mcp"`, `"/oauth/*"` and `"/.well-known/*"` to `[assets] run_worker_first`.
- **App switches:** a tool whose app is off (`appEnabled(cfg, "purchases")`) isn't listed and errors
  if called anyway. `tools/list` is built per request from the caller's role, the `mcp:` settings (§5.4)
  and the app switches.
- **Errors:** an `ApiError` from `ops.ts` becomes an MCP tool error carrying its message (the messages
  are already written for people, e.g. "Order date must be a date (YYYY-MM-DD)."), so Claude can fix
  its input and try again.
- **Logging:** Purchases changes already go to `purchase_log` through `logPurchase`. The actor label
  becomes `"<mentor name> via Claude"`, so the Purchases log shows where a change came from. Each call
  is also `audit()`ed (`mcp.call`, tool name, no arguments that hold personal data).
- **Limits:** at most 60 tool calls a minute per person (D1 counter, like the vendor fetcher's daily
  cap). Responses are capped at about 100 rows, with a cursor for more.

## 5. Sign-in and access

### 5.1 The first Connect

1. Claude registers itself as an OAuth client (automatic, through the provider) and opens
   `/oauth/authorize` in the mentor's browser.
2. `oauth.ts` parses the request (`parseAuthRequest`). No `att_dash` session → redirect to the
   **existing** `/auth/google/login?redirect=<this authorize URL>`. Google's redirect URI stays ours
   (`/auth/google/callback`), so **nothing changes in the Google Cloud console**.
3. Signed in, but not on the access list → a plain "You don't have access to Windup Dashboard" page,
   and no grant.
4. Signed in and on the list → a server-rendered **consent page** in the team theme (like the
   check-in pages): "Claude wants to use Windup Dashboard as *you* (admin)", with what that allows
   (§6, §7) and **Allow** / **Cancel**. Allow is a POST with the same-origin check.
5. Allow → `completeAuthorization` with props `{ email, name }` → back to Claude. `audit()`:
   `mcp.connect`.

### 5.2 Every call

Access token → grant props → **re-read the role** from the active config → `Actor {kind: "google",
id: email, name, role}`. Off the access list → the call fails with 401, and Claude asks the person to
reconnect, which then fails at step 3. Moving someone from admin to viewer takes effect on their next call.

### 5.3 Settings page

New section **General → Claude connector (MCP)** (`id="s-mcp"`, added to `navTree`):

- The settings in §5.4.
- **The address to give Claude**, `https://windham-watcher.team3467.workers.dev/mcp`, with a copy
  button and the setup steps of §8.
- **Your connections:** each Claude client you've connected (client name, connected, last used) with
  **Disconnect**. Admins also see **everyone's**, with Disconnect.
- API: `GET /api/mcp/grants`, `DELETE /api/mcp/grants/:id` (`requireMentor` for one's own,
  `requireAdmin` for others'; same-origin check and `audit()`, as for every mutating `/api` call). Built
  on the provider's list and revoke helpers.

### 5.4 Config

New block in `src/config/schema.ts`, defaults off, documented in `config/config.yaml`, edited on the
Settings page:

```yaml
mcp:
  enabled: false            # every connector path answers 404 while false
  apps:                     # one entry per hub app; unlisted apps use MCP_APP_DEFAULTS
    purchases: { enabled: true, write: true }   # write: admins may record orders, carts placed, tracking
    attendance: { enabled: false }              # student data: see §9
    transport: { enabled: false }               # student data: see §9
```

Every hub app offers tools through `HubApp.mcpTools` (`src/apps/<id>/mcp.ts`, contract in
`src/mcp/types.ts`); new apps must too (AGENTS.md).

### 5.5 Later: service tokens for unattended jobs

A scheduled daily import running with nobody to click Connect would need a long-lived token an
admin makes on the Settings page, stored hashed in D1 with scopes and an expiry, sent as
`Authorization: Bearer`. Not in v1. Add it only if scheduled imports are wanted and Claude's own
scheduled tasks can't use the connector.

## 6. Purchases tools

All need Purchases switched on. Read tools: any staff member. Write tools: admins, with
`mcp.purchases_write` on.

| Tool | Input | Does | Built on |
|---|---|---|---|
| `purchases_list_vendors` | none | Vendor keys and names, which ones have live search | `/meta` logic |
| `purchases_list_tags` | none | Tag ids and names, so recorded orders get the most applicable tags (the record tool and the connector instructions ask for this) | `listTags` |
| `purchases_find_orders` | `vendorOrderNo?`, `vendorKey?`, `from?`, `to?`, `status?` | Find orders. **Used before every write** to avoid duplicates | `listOrders` |
| `purchases_get_order` | `orderId` | One order: lines, totals, shipments, files | `orderDtos` |
| `purchases_open_carts` | none | Approved items waiting to be ordered, by vendor | `boardItems` |
| `purchases_list_requests` | `status?`, `from?` | Requests and their items | requests query |
| `purchases_spending` | none | Season budget, spent, committed, by tag | `spendingFor` |
| `purchases_search_parts` | `vendorKey`, `query` | Live part search. **Goes through `vendorFetch()`** with its rate limits and cache | `searchVendor` |
| `purchases_place_cart_order` | `orderId`, `vendorOrderNo`, `orderedOn`, totals, `quantities?` | Email confirms an order placed **from one of our carts**. Lines whose quantity on the confirmation differs from the cart are set to it. The placed order always waits under Needs review (the dashboard's Mark ordered doesn't flag it) | `placeOrder` |
| `purchases_update_order_quantities` | `orderId`, `quantities` | Email confirms an order already marked ordered (e.g. on the dashboard) with different quantities: set them to what was ordered; the order waits under Needs review | `setOrderQuantities` |
| `purchases_update_order_details` | `orderId`, `vendorOrderNo?`, `subtotalCents?`, `shippingCents?`, `taxCents?`, `totalCents?` | Confirmation or receipt for an order already in Windup shows a different (or missing) order number or amounts: set them to what it says. Nothing is cleared; a duplicate order number is refused; the order waits under Needs review | `correctOrderFromConfirmation` → `editOrder` |
| `purchases_create_request` | write | A part request (vendor parts found with `purchases_search_parts`, or any store by link), tagged; waits under Approvals. The same parts from the same person within a day are not requested twice | `createRequest` |
| `purchases_record_order` | `PastOrderInput` (+ `sourceRef`) | Email is an order **not placed through Windup** | `createPastOrder` |
| `purchases_add_tracking` | `orderId`, `trackingNo`, `carrier?` | Shipping email → tracking (17TRACK polls it after) | `addShipment` |
| `purchases_attach_invoice` | `orderId`, `fileName`, `mimeType`, `base64` (≤ 10 MB, PDF/image) | Invoice from the email → the order's Drive folder | `files.ts` + `addFile` |

**Not offered:** approve/deny, cancel items, mark received, reimbursements, tag edits, deleting
orders. Those stay with people on the dashboard.

### 6.1 Keeping imports safe

Email is untrusted text: anyone can send a message that looks like an order confirmation.

- **No duplicates.** `purchases_record_order` takes an optional `sourceRef` (the email's Message-ID).
  It refuses a second order with the same vendor + order number, or the same `sourceRef`, and returns
  the existing order id instead (new column `purchase_orders.source_ref`).
- **Marked for review.** Orders made through the connector get the tag `from-email` and a new
  `needs_review` flag. The Orders page shows them under **Needs review** with **Looks right** /
  **Delete**, so a person checks each import once. (Question 2 in §12.)
- **Writes only add.** Nothing Claude can call approves spending, pays anyone or deletes data. The
  one change it makes to existing rows is setting ordered quantities to what a confirmation says
  (never below 1, so it can't drop a line); that puts the order under **Needs review**, the item
  keeps what was asked for (`purchase_items.requested_qty`, shown as "asked for N"), and the change is logged.

## 7. Attendance tools

Need `mcp.attendance` on. Any staff member. Read-only in v1.

| Tool | Input | Returns | Built on |
|---|---|---|---|
| `attendance_list_events` | `from`, `to`, `typeId?`, `includeCancelled?` | Events with type, times, status, counts of yes / no / no answer / checked in | events query (`GET /api/events`) |
| `attendance_get_event` | `eventId` | RSVPs, check-ins (late ones marked), missing permission slips (roster only) | `GET /api/events/:id` logic |
| `attendance_here_now` | none | The event happening now and who has checked in | events + check-ins |
| `attendance_person` | `name` or `slackUserId` | Hours, check-ins, attendance rate, recent timeline | `computePeopleStats({ userId })` |
| `attendance_hours_report` | `from?`, `to?`, `belowHours?`, `usergroup?` | The `hours.csv` numbers, filterable | `computePeopleStats` |
| `attendance_activity` | `from?`, `to?`, `eventId?` | Recent RSVP changes and slip actions (no bot DMs) | `queryActivity` |
| `attendance_roster_review` | `season?`, `flaggedOnly?`, `slackUserId?` | Monthly core attendance with flags, and membership / varsity letter progress (no staff notes) | `rosterReview`, `personWithProgress` |

Rules that already apply carry over: cancelled events don't count, all-day events credit
`all_day_hours_per_day`, the lock uses `effectiveLockTime`.

**Later (not v1):** record an RSVP, add a manual check-in, publish or cancel an event. Each of these
updates Slack posts or DMs students, so each would need its own setting, an explicit `confirm: true`
argument, and the existing paths (`afterRsvpChange`, `src/slack/cancel.ts`).

## 8. Setting it up in Claude

**Once, by the Claude org owner:**

1. Turn on `mcp.enabled` (Settings → General → Claude connector).
2. In claude.ai: admin settings → **Connectors** → **Add custom connector**. Name "Windup Dashboard",
   URL `https://windham-watcher.team3467.workers.dev/mcp`. It's now listed for everyone in the org.

**Once, by each mentor:**

1. claude.ai → Settings → **Connectors** → **Windup Dashboard** → **Connect**.
2. Sign in with Google (the dashboard account) → **Allow** on the consent page.
3. For email imports, also connect **Gmail** with the mailbox that gets vendor emails.

It then works in claude.ai, Claude Desktop and mobile. Claude Code signed in with the same claude.ai
account should see org connectors too (check this when testing). If not, a mentor runs the command
below, then `/mcp` in Claude Code to sign in through the browser:

```bash
claude mcp add --transport http windup https://windham-watcher.team3467.workers.dev/mcp
```

**Optional: a "Windup" plugin** in the org's plugin catalog, bundling the connector and a skill
**Import vendor orders from email** with §10's steps written in, so every mentor's Claude follows the
same steps from "import orders from email".

## 9. Privacy

- Attendance tools hand student names, hours and slip status to Claude. Check the school's and
  team's rules on sharing student data with AI tools before turning on `mcp.attendance`. The Settings
  page says so next to that switch.
- Leaving the access list cuts access on the next call. Disconnect (by the person or an admin)
  revokes the grant at once.
- The server returns no emails or phone numbers. People are identified by name and Slack id only.
- Nothing from Gmail is stored except what Claude chooses to put in an order (vendor, order number,
  lines, totals, tracking, the invoice file) and the `sourceRef` Message-ID.
- OAuth tokens and grants live hashed in KV. No personal data is committed to the repo.

## 10. The email import, start to finish

A mentor asks Claude (or uses the plugin's skill):

> Import vendor orders from my email since the last import.

1. Gmail search: order confirmations and shipping notices from the vendor domains
   (`purchases_list_vendors` gives the names), newer than the last `from-email` order.
2. For each confirmation: `purchases_find_orders` by order number.
   - Found → skip, or only add what's missing (tracking, invoice). If its quantities differ from the
     confirmation → `purchases_update_order_quantities`.
     If its order number, shipping, tax or total differ (or are missing) → `purchases_update_order_details`.
   - Matches an open cart (`purchases_open_carts`: same vendor, same parts) → `purchases_place_cart_order`,
     with `quantities` for lines the confirmation orders a different number of.
   - Otherwise → `purchases_record_order` with `sourceRef`.
3. For each shipping notice: `purchases_add_tracking`.
4. Invoice PDFs: `purchases_attach_invoice`.
5. Claude reports what it added, and the orders wait under **Needs review**.

## 11. Build order and tests

1. Config block `mcp:` (schema, YAML, Settings switches). Migration `migrations/0012_mcp.sql`:
   `purchase_orders.source_ref`, `needs_review`. New columns optional in `src/db/types.ts`.
2. KV namespace `OAUTH_KV`; wrap the Worker with the OAuth provider; check every existing route
   (API, Slack, check-in, `/p/*`, the SPA) still answers through the wrapper.
3. `/oauth/authorize` (Google sign-in reuse, access-list check, consent page).
4. `/mcp` with the `purchases_*` read tools, then the write tools; Needs review on the Orders page.
5. Settings: connections list and Disconnect.
6. `attendance_*` tools.
7. AGENTS.md: the MCP rules (no messaging tools without a setting and `confirm`, every tool reuses an
   existing function, vendor access only through `vendorFetch()`, the Worker's entry is the OAuth wrapper).

**Testing locally:** `npm run dev` plus the MCP Inspector (`npx @modelcontextprotocol/inspector`)
against `http://127.0.0.1:8787/mcp` runs the whole OAuth flow with the seeded admin. claude.ai has to
reach a public URL, so the real connector is tried on production with `mcp.enabled` on and
`purchases_write` off first. (A `wrangler versions upload` preview URL would use the production
D1 and KV too, so it isn't safer.)

Tests (`test/mcp.test.ts`, D1 shim, KV stub):

- `/mcp` with no token → 401 with the `WWW-Authenticate` header that points Claude at the OAuth metadata.
- `/oauth/authorize` without a session → redirect to `/auth/google/login?redirect=…`.
- Signed in but not on the access list → no grant. On the list → consent page → grant with `{email, name}`.
- Grant whose owner left the list → 401. Admin demoted to viewer → write tools not listed and refused.
- `mcp.enabled: false` → `/mcp` and `/oauth/*` 404. Purchases off → no `purchases_*` tools.
  `mcp.attendance: false` → no `attendance_*` tools.
- `record_order` twice with the same order number or `sourceRef` → one order.
- Imported orders are tagged `from-email`, flagged `needs_review`, logged as "… via Claude".
- `attendance_hours_report` matches `hours.csv` for the same range; cancelled events are skipped.
- No tool calls Slack (stub `fetch` and assert no `slack.com` request).
- Existing suites still pass with the wrapped entry (`test/api.test.ts` and the others go through `app.fetch`).

## 12. Open questions

1. **Needs review step:** keep it (safer against fake order emails), or trust imports and rely on the
   `from-email` tag?
2. **Viewers and attendance:** may viewers (not only admins) use the attendance tools?
3. **Which mailbox:** do vendor emails go to one shared team address, or each mentor's own?
4. **Scheduled imports:** wanted? If Claude's scheduled tasks can use the org connector, nothing more
   is needed; if not, service tokens (§5.5).
5. **Plugin:** publish a "Windup" plugin with the import skill in the org catalog, or keep the steps in
   this doc?
6. **Students:** ever let students connect (Slack sign-in, their own data only)? Not planned for v1.
