# Windup Dashboard: plan for a multi-app hub

_Status: DRAFT (2026-11-08), for discussion. Nothing here is built yet._
_Companion plan: [TRANSPORT_PLAN.md](TRANSPORT_PLAN.md) (Windup Transport, the first new app)._

## 1. Goal

Turn Windham Watcher from a single attendance tool into **Windup Dashboard**: one site, one
sign-in, one Slack bot, with several **apps** inside it. Today's product is renamed
**Windup Attendance** and becomes the first app. **Windup Transport** is the second. Later apps
can be added without touching the others.

## Decisions so far (2026-11-08)

| Area | Decision |
|---|---|
| Names | Hub: **Windup Dashboard**. Apps: **Windup Attendance** (formerly Windham Watcher), **Windup Transport**. |
| Student sign-in | Sign in with Slack; any member of the team workspace sees their own data. |
| Parents | No sign-in. A **view-only page** reachable without logging in (see §4a). |

### Rename checklist

- Visible text: page titles, sign-in card, top bar, `index.html` `<title>`, Slack app display
  name and bot name (Slack app settings, manual), DM wording that says "Windham Watcher", docs.
- **Not renamed** (renaming would break things for no visible gain): the GitHub repo, the Worker
  name `windham-watcher` and its URL, the D1 database name, cookie names, `wrangler tail` commands.
  A custom domain (e.g. `dashboard.team3467.org`) can be added later without renaming the Worker.

## 2. What exists today, and what it means for the hub

| Today | Consequence for the hub |
|---|---|
| One Cloudflare Worker + one D1 database serve everything (`src/index.ts`). | Keep it that way. Apps are folders in the same Worker, not separate services. No extra cost, cookies keep working, one deploy. |
| Dashboard sign-in is **Google, allowlist only** (`access.admins` / `access.viewers`). Students never see the dashboard. | The biggest change. Students need to sign in to see their own transport (and RSVPs, hours, slips). See §4. |
| Students already sign in with **Slack (OpenID)** for QR check-in (`att_student` cookie, 180 days). | Reuse it. Students sign in to the hub with Slack; mentors keep Google. |
| Calendar events, Slack users and user groups live in shared tables (`events`, `slack_users`, `usergroups`). | These become **core** services every app can read. Transport hangs off the same `events`. |
| The Slack interaction route checks a few hard-coded `action_id`s (`src/slack/routes.ts`). | Replace with a dispatcher: each app registers its own action ids / modal callback ids under a prefix. |
| The cron runs one fixed list of jobs (`src/jobs/index.ts`). | Each app contributes jobs; the runner keeps isolating each in try/catch. |
| `config/config.yaml` is one flat document with attendance settings at the top level. | Keep the existing keys where they are (no breaking change). Add `hub:` and one block per new app (`transport:`). |

## 3. Architecture

```
                         ┌──────────────── one Worker, one D1 ────────────────┐
 Browser ── /            │  core/  auth (Google + Slack), people, events,     │
   hub home (launcher)   │         config, audit, Slack client, cron runner   │
 Browser ── /attendance/*│  apps/attendance/  (today's code, moved)           │
 Browser ── /transport/* │  apps/transport/   (new)                           │
 Slack  ── /slack/*  ───▶│  dispatcher → app by action_id prefix              │
 Cron (5 min) ──────────▶│  runner → each enabled app's jobs                  │
                         └────────────────────────────────────────────────────┘
```

### App contract (server)

Each app is a folder `src/apps/<id>/` that exports one manifest:

```ts
export interface HubApp {
  id: "attendance" | "transport" | string;
  name: string;                       // "Transportation"
  api?: Hono<AppEnv>;                 // mounted at /api/<id>
  slack?: {
    actions?: Record<string, SlackActionHandler>;   // action_id → handler, ids prefixed "<id>:"
    views?: Record<string, SlackViewHandler>;       // modal callback_id → handler
  };
  jobs?: Array<{ name: string; run(env: Env, now: Date): Promise<void> }>;
  onRsvpChange?(env: Env, e: RsvpChange): Promise<void>;   // core event hook (transport needs this)
  summary?(env: Env, viewer: Viewer): Promise<HomeCard[]>; // cards for the hub home page
}
```

`src/apps/index.ts` lists the registered apps. An app can be switched off in config
(`hub.apps.transport.enabled: false`), which hides its nav, its routes (404) and its jobs.

### App contract (dashboard)

`dashboard/src/apps/<id>/` exports `{ id, name, icon, routes, nav, adminNav }`. The shell
(`App.tsx`) draws the top bar with an **app switcher**, the current app's tabs, and the user
menu. Each app owns its pages, so subagents can work on one app folder at a time.

### URLs

| Old | New | Notes |
|---|---|---|
| `/` → `/events` | `/` = hub home | |
| `/events`, `/activity`, `/people`, `/settings` | `/attendance/events`, … | Old paths redirect (bookmarks, links in docs). |
| `/api/events`, … | unchanged for now | Moving APIs to `/api/attendance/*` is optional churn; I'd leave them. New apps use `/api/<id>/*`. |
| `/checkin*`, `/slack/*`, `/auth/*` | unchanged | The QR URL and Slack request URL must not change. |

## 4. People, sign-in and roles

### Who signs in, and how

| Who | Sign-in | Cookie | Notes |
|---|---|---|---|
| Mentors / admins | Google (as today) | `att_dash` | Allowlist in config, re-read per request. |
| Students | **Sign in with Slack** (already built for check-in) | `att_student` | Anyone in the team Slack workspace. Mobile-first pages. |
| Parents | None: a view-only share link (§4a) | — | |

One person record ties these together: a mentor's Google email is matched to their Slack
account through `slack_users.email`, so a mentor who is also a driver or chaperone is one person.

### Roles

- **Hub-wide:** `admin` (everything, incl. hub settings), `mentor` (today's `viewer`: read all
  team data), `student` (own data only).
- **Per app (optional):** e.g. `transport.coordinators` can manage carpools and buses without
  being full admins. Stored as email or Slack-id lists under each app's config block.
- Server-side: `requireViewer`/`requireAdmin` stay; add `requireStudent` (any signed-in Slack
  member) and `requireAppRole(app, role)`. Every student endpoint filters by the session's own
  Slack user id: a student can never ask for someone else's data by changing a URL.

## 4a. Parent view (no login)

Parents get a read-only page without signing in. Because that page lists students' names, rides
and driver phone numbers, "no login" is done with a **secret link**, not a fully public page:

- URL like `/p/<random token>`: a long random token (≥ 128 bits), not a guessable event id.
- **One link per event** (decided), e.g. "Week Zero transport", posted by a mentor to the parent
  email list or the parents' group chat. A leaked link exposes only that one event.
- Admins can **rotate** (invalidate) a link from the event page, and links **expire** a few days
  after the event ends.
- Pages send `noindex` and `Referrer-Policy: no-referrer`, so they don't end up in search results
  or other sites' logs. Server-rendered HTML like the check-in pages: fast on phones, no SPA.
- Shows what a parent needs: the event, departure times and places, each bus/car with its
  driver/chaperone and phone, and who is riding in it. Shows nothing else (no hours, no
  attendance history, no slip photos).
- Each view is counted (not who, just how many), so admins can see if a link is being used.

## 5. Hub home page

- **Students:** "My next events" cards: event, my RSVP (with buttons), slip status, my
  transport (mode, driver/bus, departure time and place), check-in status. Plus my hours.
- **Mentors/admins:** the same cards from the team view: next event headcount, missing slips,
  unassigned riders, empty carpool seats. Each card links into its app.
- App launcher tiles for every enabled app the user can use.

## 6. Build phases

1. ✅ **Refactor, no visible change** (safe to ship): move attendance into `src/apps/attendance`
   and `dashboard/src/apps/attendance`; add the Slack dispatcher, the job runner and the app
   registry; all tests still pass unchanged.
2. ✅ **Shell, names + URLs:** rename to Windup Dashboard / Windup Attendance, hub home, app
   switcher, `/attendance/*` paths with redirects.
3. ✅ **Student sign-in:** Slack sign-in for the dashboard, `student` role, "My stuff" pages for
   attendance (my RSVPs, hours, slips). Useful on its own even before transport.
4. ✅ **Transport app** (see TRANSPORT_PLAN.md).
5. ✅ **Hub settings:** Settings page grouped by app, `hub.apps.<id>.enabled` toggles.

Phases 1–3 are worth doing even if transport were dropped; they're what makes later apps cheap.

## 7. Questions

1. ~~Name~~ decided: Windup Dashboard / Windup Attendance / Windup Transport.
2. ~~Student access~~ decided: any member of the team Slack workspace, via Sign in with Slack,
   sees their own data.
3. **What students can see about others.** Their own data only, or also e.g. who else is in their
   carpool and who's attending an event (they can already see attendee names on Slack posts)?
4. ~~Parents~~ decided: view-only secret link per event, no sign-in (§4a).
5. **Domain.** Stay on `windham-watcher.team3467.workers.dev`, or put the hub on a team domain
   like `hub.team3467.org`?

## 8. Feature options for the hub (pick any)

| Option | Effort | Notes |
|---|---|---|
| A. Student "My stuff" home (RSVPs, hours, slips, transport) | M | Recommended; it's what makes a hub worth opening. |
| B. Installable phone app (PWA: home-screen icon, offline last-known ride info) | S | Good for competition day when signal at venues is bad. |
| C. Slack App Home tab showing the same "My stuff" cards inside Slack | M | Students may never open a website; the Home tab is where they already are. |
| D. Global search (people, events) in the top bar | S | |
| E. Unified notification preferences (which DMs I get, per app) | M | Useful as apps multiply. |
| F. Per-app roles / delegated coordinators | S | Needed if a parent or mentor runs transport without full admin. |
| G. Hub-wide audit/activity feed across apps | S | Extends today's Activity tab. |
| H. Future app ideas: hours/volunteer log, equipment checkout, scouting, travel packing lists, hotel rooming, meal orders, team store orders | — | Each would be a new `src/apps/<id>`; hotel rooming and meal orders reuse most of the transport design. |
