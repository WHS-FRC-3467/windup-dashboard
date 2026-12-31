# Setting up Windup Dashboard

This guide sets up your own copy of Windup Dashboard, from nothing to a running bot. It is
written for any team. Where FRC Team 3467's own values show up, they are only examples.

Expect it to take **an afternoon**. Most of that time goes into clicking through the Google
and Slack consoles. You don't need to know TypeScript to get it running.

> **Just want to look around first?** You can run the dashboard on your own computer with demo
> data and no accounts at all. See [Try it locally](#try-it-locally-no-accounts-needed).

## Contents

0. [What you need](#0-what-you-need)
1. [Copy the repository](#1-copy-the-repository)
2. [Cloudflare: Worker, database and storage](#2-cloudflare-worker-database-and-storage)
3. [Google Cloud](#3-google-cloud)
4. [Slack app](#4-slack-app)
5. [GitHub token (lets Settings saves commit)](#5-github-token-lets-settings-saves-commit)
6. [Worker secrets](#6-worker-secrets)
7. [Your team's config](#7-your-teams-config)
8. [Deploy and sign in](#8-deploy-and-sign-in)
9. [Try it end to end](#9-try-it-end-to-end)
10. [Optional apps and features](#10-optional-apps-and-features)
11. [Make it look like your team](#11-make-it-look-like-your-team)
12. [Keeping your copy up to date](#12-keeping-your-copy-up-to-date)

Also: [Try it locally](#try-it-locally-no-accounts-needed) · [Troubleshooting](#troubleshooting)

---

## 0. What you need

| Account | Why | Cost |
|---|---|---|
| **GitHub** (an organization or a personal account) | Holds your copy of the code. GitHub Actions tests and deploys it. | Free |
| **Cloudflare** | Runs the Worker (the server) and its D1 database. | Free plan is enough |
| **Slack** workspace, where you can create apps | Event posts, RSVP buttons, reminders, student sign-in. | Free plan works |
| **Google Workspace** (recommended) or a Google account | Reads the team calendar, saves permission-slip photos to Drive, runs mentor sign-in. | Free for most schools and nonprofits |
| **Node.js 20+** and **git** on your computer | To run the setup commands. | Free |

You'll need to be an admin of the Slack workspace (or have one help you), able to create a
Google Cloud project, and able to share the team calendar.

Some features need more. Each one is optional and can stay off:

- **Calendar edits on cancel** and **Google Groups for access** need a Google Workspace admin,
  for domain-wide delegation.
- **Purchases tracking** needs a free 17TRACK API key.
- **CAM worker mode** needs Cloudflare Workers Paid. Browser mode is free.

Throughout this guide, `HOST` means your Worker's address, for example
`windup-dashboard.yourteam.workers.dev` (3467's is `windham-watcher.team3467.workers.dev`).

## 1. Copy the repository

1. Make your own repository from this one:
   - **Fork it** on GitHub. Forks of a public repository are public.
   - **Or make a private copy**: create an empty repository, then
     ```bash
     git clone https://github.com/WHS-FRC-3467/windup-dashboard.git
     cd windup-dashboard
     git remote set-url origin https://github.com/<you>/<your-repo>.git
     git push -u origin main
     ```
   Either works. The code keeps personal data out of the repository: dashboard access emails
   live in the database, not in the config file (see [Privacy](../README.md#privacy)). A
   public copy is fine.
2. Install the dependencies:
   ```bash
   npm install
   ```

> **On Windows**, keep the folder path short (e.g. `C:\Users\you\code\windup-dashboard`).
> Very long paths break `npm install`.

## 2. Cloudflare: Worker, database and storage

```bash
npx wrangler login
npx wrangler d1 create windup-dashboard          # the database
npx wrangler kv namespace create OAUTH_KV         # sign-in grants for the Claude connector
npx wrangler kv namespace create CAM_FILES        # file store for Windup CAM (optional, see below)
```

Open **`wrangler.toml`** and change it to your team's values:

| Setting | Change it to |
|---|---|
| `name` | Your Worker's name, e.g. `windup-dashboard`. It becomes part of `HOST`. |
| `[[d1_databases]]` → `database_name`, `database_id` | The name and id that `d1 create` printed. Keep `binding = "DB"`. |
| `[[kv_namespaces]]` `OAUTH_KV` → `id` | The id printed for `OAUTH_KV`. |
| `[[kv_namespaces]]` `CAM_FILES` → `id` | The id printed for `CAM_FILES`. **If you won't use Windup CAM, delete or comment out this block instead.** A binding to a namespace that doesn't exist fails the deploy. |
| `[vars]` `GITHUB_REPO` | **Your** repository, `owner/name`. Settings saves commit here. |
| `[vars]` `PUBLIC_BASE_URL` | Fill in after the first deploy (step 3 below). |

Then create the tables and deploy once to find out your address:

```bash
npm run db:migrate:remote
npm run deploy                   # builds the dashboard and deploys the Worker
```

3. Put the printed URL into `wrangler.toml` → `[vars] PUBLIC_BASE_URL`, with no trailing
   slash, and commit. A custom domain also works: Cloudflare dashboard → Workers → your Worker
   → Settings → Domains.
4. Turn on automatic deploys. In GitHub, go to your repo → Settings → Secrets and variables →
   Actions, and add two secrets:
   - `CLOUDFLARE_ACCOUNT_ID`: Cloudflare dashboard → Workers & Pages, in the right sidebar.
   - `CLOUDFLARE_API_TOKEN`: My Profile → API Tokens → *Create token*. Use the
     **Edit Cloudflare Workers** template, then add the permission **Account → D1 → Edit**.

From then on, **every push to `main` runs the tests and deploys**
(`.github/workflows/deploy.yml`), and so does every Settings save, because a save commits the
config file.

## 3. Google Cloud

Create a project at <https://console.cloud.google.com>, under your Workspace if you have one.

**APIs:** go to APIs & Services → Library and enable **Google Calendar API** and
**Google Drive API**.

### Service account (reads the calendar, uploads permission slips)

1. IAM & Admin → Service accounts → *Create*. Name it, e.g. `windup-dashboard`. It needs no roles.
2. Keys → *Add key* → JSON. Keep the file safe: its contents become the
   `GOOGLE_SERVICE_ACCOUNT_JSON` secret.
3. **Calendar:** in Google Calendar, open your team calendar's *Settings and sharing* →
   *Share with specific people*. Add the service account's email with **See all event
   details**. Copy the **Calendar ID** from *Integrate calendar* for step 7.
4. **Permission slips:** create (or pick) a folder in a **Shared Drive**. Open the Shared Drive
   → *Manage members* and add the service account's email as **Content manager**. Copy the
   folder's id from its URL (`drive.google.com/drive/folders/<id>`) for step 7. The bot makes a
   sub-folder per event, e.g. `2027-03-06 District Competition`.
   (Service accounts have no Drive storage of their own, so this has to be a Shared Drive.)

### Dashboard sign-in (OAuth client)

1. APIs & Services → OAuth consent screen. Choose User type **Internal** if every mentor has an
   account in your Workspace, or **External** if some use other Google accounts. App name:
   "Windup Dashboard" (or your own).
2. Credentials → *Create credentials* → OAuth client ID → **Web application**.
   Authorized redirect URI: `https://HOST/auth/google/callback`
3. Keep the client ID and secret for step 6.

Google doesn't decide who may sign in. The dashboard's access lists do (step 8).

### Optional: marking dashboard cancels on the calendar

When an admin cancels an event on the dashboard, the bot can rename the calendar event to
"❌ CANCELLED: …". Workspace won't let an outside service account edit the calendar, so the bot
acts as one of your team's accounts instead:

1. In admin.google.com → Security → API controls → **Domain-wide delegation** → *Add new*.
   Client ID: the service account's **Unique ID** (`client_id` in the JSON key). OAuth scopes:
   `https://www.googleapis.com/auth/calendar.events`.
2. In Settings → Google Calendar edits, switch it on and set **Edit the calendar as** to an
   account that can edit the team calendar. Use a shared team account, not a person's: this
   value is committed to the config file.

Delegation can take up to an hour to apply.

### Optional: dashboard access from Google Groups

Instead of listing every mentor, you can let members of a Google Group in.

1. In the Cloud project, enable **Admin SDK API**.
2. In the domain-wide delegation entry from above (or a new one), add the scope
   `https://www.googleapis.com/auth/admin.directory.group.member.readonly`. One entry holds
   every scope, comma-separated.
3. In Settings → Dashboard access, add the groups and set **Read groups as** to a Workspace
   admin who can see them.
4. Check it with **Test group access** on the same page.

Answers are cached for 15 minutes. Members with personal Gmail addresses can sign in only if
the consent screen is **External**.

## 4. Slack app

0. Turn on **two-factor authentication** on your Slack account first. Without it, Slack refuses
   to create apps and only shows a vague "Invalid app" or "Something went wrong" error.
1. Open **`slack-app-manifest.yaml`** and replace every `windham-watcher.team3467.workers.dev`
   with your `HOST`. Change `name`, `display_name` and `description` to whatever your team wants
   the bot to be called.
2. Go to <https://api.slack.com/apps> → *Create New App* → *From a manifest*, pick your
   workspace and paste the edited manifest.
3. *Install to Workspace*.
4. Collect these values for step 6:
   - **OAuth & Permissions → Bot User OAuth Token** (`xoxb-…`) → `SLACK_BOT_TOKEN`
   - **Basic Information → Signing Secret** → `SLACK_SIGNING_SECRET`
   - **Basic Information → Client ID** and **Client Secret** → `SLACK_CLIENT_ID`,
     `SLACK_CLIENT_SECRET`. Students use these to sign in with Slack.
5. For **private** channels, invite the bot: `/invite @YourBotName`. Public channels work
   without an invite.
6. Create Slack **user groups** for the people who should answer, e.g. `@students` and
   `@travel-team`. The bot reminds members of these groups and asks them for permission slips.
   (Creating user groups may need a paid Slack plan. Without any, everyone who answers is tracked
   and asked for slips.)

The manifest already includes the `/purchase` command and the "Request parts" shortcut for
Windup Purchases. They answer "That command isn't available" until Purchases is switched on.

## 5. GitHub token (lets Settings saves commit)

The Settings page saves to the database right away and also commits `config/config.yaml` to
your repository, so the file stays the record of your settings. To do that it needs a token.
Without one, saves still work but aren't committed.

GitHub → Settings → Developer settings → **Fine-grained tokens** → *Generate new token*:

- Resource owner: your organization (an org owner may need to approve the token)
- Repository access: *Only select repositories* → your copy
- Permissions: **Contents → Read and write**
- Expiration: up to a year. Set a reminder to replace it.

If you protect `main` with branch rules, the token's owner must be able to bypass them (a repo
admin), or Settings saves will stop committing.

## 6. Worker secrets

Run each command and paste the value when it asks:

```bash
npx wrangler secret put SLACK_BOT_TOKEN
npx wrangler secret put SLACK_SIGNING_SECRET
npx wrangler secret put SLACK_CLIENT_ID
npx wrangler secret put SLACK_CLIENT_SECRET
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON   # the whole JSON key, on one line
npx wrangler secret put GOOGLE_OAUTH_CLIENT_ID
npx wrangler secret put GOOGLE_OAUTH_CLIENT_SECRET
npx wrangler secret put SESSION_SECRET                # e.g. the output of: openssl rand -base64 48
npx wrangler secret put GITHUB_TOKEN
```

Secrets live only in Cloudflare. Never commit them. `npx wrangler secret list` shows which are set.

## 7. Your team's config

`config/config.yaml` holds the bot's settings: which calendar to read, which Slack channels to
post in, when to post and remind, and which apps are on. **The copy in this repo is Team 3467's.
Replace the values below with yours.** Every setting is explained by the comment above it.
Once the dashboard is running you can change almost everything on its Settings page instead.

| Setting | What to put there |
|---|---|
| `timezone` | Your team's time zone, e.g. `America/Chicago` |
| `calendars` | Your calendar ID from step 3 |
| `roster.default_usergroups` | Your Slack user group ids (`S…`). Find them in Slack → People → User groups → the group → ⋮ → *Copy group ID*. You can also pick them on the Settings page later. |
| `slips.drive_parent_folder` | Your Shared Drive folder id from step 3 |
| `slips.form` (optional) | A pre-filled permission form linked from the slip prompt. Leave it out unless your slips are the UNH 4-H form; for another fillable form, put the PDF in `dashboard/public/forms/` and change `FORM_FIELDS` in `src/slips/form.ts` to its field names |
| `calendar_edits` | Set `enabled: false` and delete `act_as`, unless you set up the optional calendar edits |
| `event_types[].channel` | Your Slack channel ids (`C…`). In Slack: channel name → *View channel details*, at the bottom. |
| `event_types[].audience.usergroups` | Your user group ids |
| `event_types[].match` | Words in your calendar's event titles, e.g. `meeting`, `competition` |
| `event_types[].blackout` | Titles of all-day entries that cancel that day's events, e.g. "No meeting" |
| `hub.apps.*.enabled` | **Set `transport`, `purchases`, `cam` and `pit` to `false`** to start. Switch them on later, one at a time. |
| `mcp.enabled` | `false` until you set up the Claude connector |
| `transport.pickup_locations`, `bus_templates` | Placeholders for 3467. Edit them when you switch Transport on. |
| `purchases.*` | Budget, tags and spending accounts. These are 3467's; edit them when you switch Purchases on. `purchases.send_messages` controls DMs to requesters; `purchases.reminders` controls DMs to the people who approve parts. |

Leave `access.admins` and the other people lists empty for now. Step 8 explains why.

Check your edits before pushing:

```bash
npm run validate-config
```

## 8. Deploy and sign in

**Add the first admin.** The repo copy of the config keeps the access lists empty, because the
file may be public. For the very first deploy, put your own Google email in
`config/config.yaml` → `access.admins`. Then commit and push to `main`. The deploy workflow
tests and deploys it.

Open `https://HOST`, sign in with Google, open **Settings** and press **Save** once. The save
moves every email into the dashboard's private database and commits the config with the lists
empty again. From then on, add and remove admins, mentors and coordinators only on the Settings
page.

**Roles:**

- **Admins** can change everything.
- **Mentors** (`access.viewers`) can see everything, request parts, add tracking numbers and
  check people in.
- **Students** sign in with Slack and see only their own RSVPs, hours, slips and rides.

Then open **Settings → Preview matching events**. It shows whether your meetings and
competitions are recognized and when each will be posted.

## 9. Try it end to end

1. Dashboard → Events → pick an upcoming event → **Post now**. The post appears in its channel.
2. Click **I will attend** in Slack. The post updates with your name, and **Activity** shows
   the answer.
3. On an event type that needs a permission slip, the bot DMs an **Upload permission slip**
   button. Upload a photo: it lands in the event's Drive folder and shows on the event page.
4. During an event's check-in window, press **Show check-in QR** and scan it with a phone. Sign
   in with Slack, and you're checked in.

Once that works, the bot runs by itself: every 5 minutes it syncs the calendar, posts events
when they're due, sends reminders and locks answers.

## 10. Optional apps and features

Switch apps on under **Settings → Apps**. Each one is independent.

### Windup Transport (rides to events)

Buses, carpools, student drivers, roll call and a no-login page for parents.

1. Edit `transport.pickup_locations` and `bus_templates`, on the Settings page or in the YAML.
2. Switch it on. It works on the dashboard straight away, but **it sends no Slack messages
   while `transport.send_messages` is false** (the default). Try it out first, then switch
   messages on when you're ready for students and drivers to get DMs.

Design and details: [TRANSPORT_PLAN.md](TRANSPORT_PLAN.md).

### Windup Purchases (part requests and spending)

Students request parts with `/purchase` in Slack or on the dashboard. Admins approve them,
group them into per-vendor carts, and track orders, spending and reimbursements.

1. Switch it on. Then set up spending accounts, budgets and tags under Settings → Windup
   Purchases.
2. **If your Slack app was created from an older manifest** without `/purchase`, add the
   following in the Slack app settings:
   - Slash command `/purchase`, with request URL `https://HOST/slack/commands`.
   - A global shortcut with callback ID `purchases:request`.
   - Interactivity → Select Menus → Options Load URL `https://HOST/slack/options`.
   - The `commands` bot scope.

   Then reinstall the app.
3. Optional, **receipts:** make a folder in the Shared Drive and paste its id into Settings →
   Windup Purchases → Receipts folder.
4. Optional, **automatic tracking:** create a 17TRACK API account (<https://api.17track.net>)
   and run `npx wrangler secret put SEVENTEENTRACK_API_KEY`. Without it, tracking numbers link
   to the carrier and mentors set the status by hand.

Design and details: [PURCHASES_PLAN.md](PURCHASES_PLAN.md).

### Windup Pit (shifts, checklist and the pit TV)

1. Turn on **Windup Pit** in Settings → Hub apps.
2. Under Windup Pit → Shifts, add who is in the pit and when.
3. Under Windup Pit → Checklist and pit computer, make a key and paste it into the Setup screen on the pit TV
   ([pit/README.md](../pit/README.md)). If your dashboard has another address, set `dashboardUrl` in the pit computer's
   `config.json` first.
4. For call to pit: invite the bot to the channel, then pick the channel and turn on messages in Settings → Windup Pit.
   Try it with a private test channel first.

### Windup CAM (G-code for a CNC router)

Turns DXF parts into G-code with [PenguinCAM](https://github.com/WHS-FRC-3467/PenguinCAM).
Staff only. **It makes programs that run a real machine.** Read
[CAM_PLAN.md](CAM_PLAN.md) → "Switching it on" before you use it. In short:

1. Upload the engine bundle to `CAM_FILES`.
2. Switch the app on.
3. Paste your machine's config.
4. Run the machine check before cutting anything.

If you don't have a CNC router, leave it off and remove the `CAM_FILES` block from
`wrangler.toml`.

### Claude connector

Lets mentors use the dashboard from Claude (claude.ai), each with their own role
([MCP_PLAN.md](MCP_PLAN.md)).

1. Settings → General → **Claude connector**: switch it on, choose which apps' tools are
   offered, and save. Tools that read student data are off by default.
2. A Claude organization owner: claude.ai admin settings → **Connectors** → **Add custom
   connector**. URL: `https://HOST/mcp`.
3. Each mentor: claude.ai → Settings → Connectors → **Connect**, sign in with Google, then
   **Allow**.

No connector tool sends Slack messages.

## 11. Make it look like your team

Team 3467's name, logo and colors are written into a few files, not into the config. **None of
this is required:** your copy works without changing any of it. These are the places to edit to
make it yours. (Searching the code for `3467` and `Windham` finds them all.)

**Must change** (it points at Team 3467's things, not yours)

| What | Where |
|---|---|
| Repository the dashboard commits Settings to | `GITHUB_REPO` in `wrangler.toml` (step 2) |
| Slack app URLs and bot name | `slack-app-manifest.yaml` (step 4) |
| Calendar, channels, user groups, Drive folder | `config/config.yaml` (step 7) |
| Permission form: the UNH 4-H form, the club name and its wording | `dashboard/public/forms/4h-permission-release.pdf`, `slips.form` in `config/config.yaml`, `FORM_FIELDS` in `src/slips/form.ts` (or leave `slips.form` out) |
| Vendor-site user agent | `USER_AGENT` in `src/apps/purchases/vendors/fetcher.ts`. Point it at your repo, so stores know who is asking. |
| Commit author email for Settings saves | `committer` in `src/api/github.ts` |
| "Set up your own copy" link on the Help page | `dashboard/src/pages/Help.tsx` (search for `SETUP.md`). Point it at your repo, or leave it. |

**Branding** (shows Team 3467's name or look)

| What | Where |
|---|---|
| Logo and browser icon | `dashboard/public/logo.png`, `dashboard/public/favicon.jpg` |
| Logo alt text and "· Team 3467" footers on the check-in, parent and Claude sign-in pages | `src/checkin/html.ts`, `src/apps/transport/parent.ts`, `src/mcp/oauth.ts` (`FOOTER`) |
| Colors | CSS variables at the top of `dashboard/src/styles.css` (`--accent`, `--heading` and friends); `PANEL_COLOR` in `src/slack/blocks.ts` for the bar beside Slack posts |
| Page title | `dashboard/index.html` |
| Home page tagline | `dashboard/src/App.tsx` (search for "Team tools") |
| Claude connector description | `INSTRUCTIONS` in `src/mcp/server.ts` |
| Bot name in the Help page ("/invite @Windham Watcher") | `dashboard/src/pages/Help.tsx` |
| Package description | `package.json` |

**Examples and hints only** (harmless; change them if they confuse your users)

| What | Where |
|---|---|
| Handbook sections cited in the Roster review column popups | `HANDBOOK` in `dashboard/src/apps/attendance/pages/RosterReview.tsx` |
| "NO 3467 Meeting" blackout example | `dashboard/src/pages/Help.tsx`, `dashboard/src/settings/EventTypeEditor.tsx` |
| `@team3467.org` placeholder emails | `dashboard/src/pages/Settings.tsx`, `dashboard/src/settings/GroupTest.tsx`, `dashboard/src/apps/transport/pages/Board.tsx` |
| "Windham High School" placeholder pickup spot | `dashboard/src/settings/TransportSettingsEditor.tsx`, `dashboard/src/apps/transport/pages/My.tsx` |
| Treasurer report categories, starter-tag defaults, "Boosters" and "WHS purchase orders" wording | `purchases.budget_categories` and `purchases.boosters` in `config/config.yaml` (Settings); `DEFAULT_TAG_CATEGORIES` in `src/apps/purchases/treasurer.ts`; `dashboard/src/apps/purchases/pages/Treasurer.tsx` |

The app names (Windup Attendance, Windup Transport, …) are the product's names, and fine to keep.
Run `npm test`, `npm run typecheck` and `npm run build` after changing code. That's what the
deploy workflow runs.

## 12. Keeping your copy up to date

To pull in improvements from Team 3467's repository:

```bash
git remote add upstream https://github.com/WHS-FRC-3467/windup-dashboard.git   # once
git fetch upstream
git merge upstream/main
```

When a merge touches `config/config.yaml` or `wrangler.toml`, **keep your values**. New settings
always have defaults, so your config stays valid. Database changes arrive as new files in
`migrations/`, and the deploy workflow applies them. Read the commit messages before merging, and
merge into a branch first if you've changed code.

---

## Try it locally (no accounts needed)

```bash
npm install
cp .dev.vars.example .dev.vars      # fake values are fine for a demo
npm run db:migrate:local
npm run db:seed:local               # demo events, students, RSVPs, slips and check-ins
npm run dev                         # builds the dashboard, then serves http://127.0.0.1:8787
```

Open <http://127.0.0.1:8787>. In the browser console, run
`document.cookie = "att_dash=demo-admin-session; path=/"` and reload: you're now a demo admin.
Slack and Google calls fail locally with fake secrets; that's expected, and the pickers fall
back to typing ids. Never run the seed against the remote database.

For real development you'll want your own test Slack workspace and app. Slack buttons need a
public URL, so use `npx cloudflared tunnel --url http://localhost:8787` and point the test app at
it. `npm run dev:dashboard` gives a hot-reloading dashboard on :5173.

## Troubleshooting

`npx wrangler tail <worker-name> --format pretty` shows the live logs. Run it and try again:
errors are logged with the reason.

| Symptom | Fix |
|---|---|
| Deploy fails with "KV namespace … not found" or a missing service | A binding in `wrangler.toml` points at something that doesn't exist in *your* Cloudflare account. Create it (step 2) or comment the block out. |
| Deploy fails at "Validate config" | Run `npm run validate-config` locally. It names the setting that's wrong. |
| Buttons show "This app responded with an error" | The interactivity URL is wrong, or `SLACK_SIGNING_SECRET` doesn't match. |
| Not sure the bot can DM people | Settings → General → **Slack test messages**: save your own Slack member id and press *Send test DMs*. It shows Slack's error if the DM is refused, and messages nobody else. |
| Slack won't create the app ("Invalid app") | Turn on two-factor authentication on your Slack account. |
| Nothing gets posted | Settings → Preview: does the event match a type? Has its publish time come? Can the bot post in the channel? (For a private channel, invite it.) |
| Calendar errors 404 | Share the calendar with the service account's email. |
| Slip upload says "Upload failed", and the logs say "Google Drive API has not been used in project …" | Enable the **Google Drive API** in the Cloud project, wait a few minutes and retry. |
| Slip upload fails with 403/404 | Add the service account to the Shared Drive as **Content manager**. |
| "Not on the access list" | An admin adds the email on Settings → Dashboard access. If no admin can sign in, put an email in `access.admins` in `config/config.yaml` and deploy, then save Settings once to move it out of the file. |
| A mentor in a Google Group gets "not on the access list" | Settings → Dashboard access → **Test group access** shows Google's answer for each group, with a hint. `unauthorized_client`: the scope isn't delegated yet (wait up to an hour). 403 "Not Authorized": the act-as account isn't a Workspace admin who can read groups. "Admin SDK API has not been used": enable it. |
| "Google Calendar couldn't be updated: … unauthorized_client" on cancel | Domain-wide delegation is missing or not applied yet (wait up to an hour), or its scope isn't exactly `https://www.googleapis.com/auth/calendar.events`. |
| "… events.get failed 404/403" on cancel | The `calendar_edits.act_as` account can't edit the team calendar. |
| Settings save says "not committed" | `GITHUB_TOKEN` is missing or expired, lacks Contents write, or `GITHUB_REPO` isn't your repository. The change is still active. Save again after fixing. |
| Sign-in with Google says "redirect_uri_mismatch" | The OAuth client's redirect URI must be exactly `https://HOST/auth/google/callback`. |
