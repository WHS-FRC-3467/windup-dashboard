# Windup Dashboard — Setup Guide

This guide takes you from nothing to a running bot. Budget about an hour. You need admin access to:
the **WHS-FRC-3467** GitHub org, the team **Slack** workspace, the team **Google Workspace**
(calendar + the "E-SIGNED FORMS" Shared Drive), and a free **Cloudflare** account.

**Live address:** <https://windham-watcher.team3467.workers.dev>

Throughout, `HOST` means the Worker's hostname: `windham-watcher.team3467.workers.dev`.
If you deploy to a different Cloudflare account or add a custom domain, substitute that hostname.

---

## 1. GitHub repository

1. Create `WHS-FRC-3467/windup-dashboard` (public or private) and push this folder to `main`.
   The repo holds no personal data: dashboard access emails are kept in the database (see step 7).
2. Optional: publish these docs with GitHub Pages: **Settings → Pages → Deploy from a branch → `main` / `/docs`**.

## 2. Cloudflare (Worker + database)

```bash
npm install
npx wrangler login
npx wrangler d1 create windham-watcher
```

1. Copy the printed `database_id` into `wrangler.toml` (`[[d1_databases]]`).
2. Apply the schema and do a first deploy to learn your hostname:
   ```bash
   npm run db:migrate:remote
   npm run deploy
   ```
3. Put the printed URL into `wrangler.toml` → `[vars] PUBLIC_BASE_URL` (no trailing slash). Commit.
   (Already set to `https://windham-watcher.team3467.workers.dev`.)
   (A custom domain such as `attendance.team3467.org` also works: Workers → your worker → Settings → Domains.)
4. For automatic deploys, add two **GitHub Actions secrets** (repo → Settings → Secrets and variables → Actions):
   - `CLOUDFLARE_ACCOUNT_ID`: Cloudflare dashboard → Workers & Pages → right sidebar.
   - `CLOUDFLARE_API_TOKEN`: My Profile → API Tokens → *Create token* → template **Edit Cloudflare Workers**, then add the permission **Account → D1 → Edit**.

From now on every push to `main` (including Settings saves from the dashboard) runs tests and deploys.

## 3. Google Cloud

Create (or reuse) a project at <https://console.cloud.google.com> under the team Workspace.

**APIs:** APIs & Services → Library → enable **Google Calendar API** and **Google Drive API**.

**Service account (reads the calendar, uploads permission slips):**
1. IAM & Admin → Service accounts → *Create*. Name it `windup-dashboard` (the existing one is `windham-watcher`). No roles needed.
2. Keys → *Add key* → JSON. Keep this file safe; it becomes the `GOOGLE_SERVICE_ACCOUNT_JSON` secret.
3. **Calendar:** in Google Calendar, open the team calendar's *Settings and sharing* → *Share with specific people* → add the service account email with **See all event details**. Copy the **Calendar ID** from *Integrate calendar* into `config/config.yaml → calendars`.
4. **Optional, marking dashboard cancels on the calendar** (`calendar_edits` in the config): the
   service account can't be given edit access directly (Workspace blocks outside accounts from
   changing calendars), so it acts as a team account instead. In admin.google.com → Security →
   API controls → **Domain-wide delegation** → *Add new*: Client ID = the service account's
   **Unique ID** (IAM & Admin → Service accounts, or `client_id` in the JSON key), OAuth scopes =
   `https://www.googleapis.com/auth/calendar.events` only. Then set `calendar_edits.act_as` to an
   account that can edit the team calendar and switch it on in Settings → Google Calendar edits.
   Changes can take up to an hour to apply.
5. **Optional, dashboard access from Google Groups** (`access.admin_groups` / `access.mentor_groups`,
   Settings → Dashboard access → Google Groups): the bot asks Google whether a person is in a
   group, acting as a Workspace admin. In the Cloud project, APIs & Services → Library → enable
   **Admin SDK API**. In admin.google.com → Security → API controls → **Domain-wide delegation**,
   edit the service account's entry (or add one as in step 4) and add the scope
   `https://www.googleapis.com/auth/admin.directory.group.member.readonly`. One entry holds every
   scope, comma-separated, so keep `calendar.events` if it's there. The bot acts as
   `access.groups_act_as`, or `calendar_edits.act_as` when that is empty; the account must be a
   Workspace admin who can see the groups (a super admin, or a role with *Groups → Read*).
   Answers are cached for 15 minutes. Group members with personal Gmail addresses can sign in
   only if the OAuth consent screen below is **External**.
6. **Permission slips:** the "E-SIGNED FORMS" folder is in a Shared Drive. Open that Shared Drive → *Manage members* → add the service account email as **Content manager**. The bot creates one sub-folder per event automatically (e.g. `2027-03-06 District Competition`).

**Dashboard sign-in (OAuth client):**
1. APIs & Services → OAuth consent screen → User type **Internal** (only `@team3467.org` accounts) or **External** if some mentors use other Google accounts. App name "Windup Dashboard".
2. Credentials → *Create credentials* → OAuth client ID → **Web application**.
   Authorized redirect URI: `https://windham-watcher.team3467.workers.dev/auth/google/callback`
3. Keep the client ID and secret for step 5.

Who may sign in is controlled by the dashboard's access lists (Settings → Dashboard access), not by Google.

## 4. Slack app

0. Turn on **two-factor authentication** for your Slack account first. Without it Slack refuses to create
   apps, with only a vague "Invalid app" / "Something went wrong" error, even for its own demo manifest.
1. <https://api.slack.com/apps> → *Create New App* → *From a manifest* → pick the team workspace → paste `slack-app-manifest.yaml`. Its URLs already point at `https://windham-watcher.team3467.workers.dev`; change them only if `HOST` is different.
2. *Install to Workspace*.
3. Collect:
   - **OAuth & Permissions → Bot User OAuth Token** (`xoxb-…`) → `SLACK_BOT_TOKEN`
   - **Basic Information → Signing Secret** → `SLACK_SIGNING_SECRET`
   - **Basic Information → Client ID / Client Secret** → `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` (used by "Sign in with Slack" when students scan a check-in QR code)
4. For **private** channels, invite the bot: `/invite @Windham Watcher`. Public channels work without an invite.
5. Make sure the roster user groups exist (e.g. `@students`). Their ids (`S…`) are chosen on the Settings page, or found in Slack → People → User groups → the group → ⋮ → *Copy group ID*.

### Windup Purchases in Slack

Students request parts with `/purchase` or a "Request parts" shortcut, which open a form that searches
vendor stores as they type. This needs a few more settings in the Slack app (<https://api.slack.com/apps> → the app):

1. **Slash Commands** → *Create New Command*: command `/purchase`, request URL
   `https://windham-watcher.team3467.workers.dev/slack/commands`, short description "Request parts".
2. **Interactivity & Shortcuts**:
   - *Shortcuts* → *Create New Shortcut* → **Global**: name "Request parts", callback ID `purchases:request`.
   - *Select Menus* → **Options Load URL**: `https://windham-watcher.team3467.workers.dev/slack/options`
     (the part and tag search boxes ask this URL for choices).
   - Leave the interactivity request URL as it is (`…/slack/interactions`).
3. **OAuth & Permissions** → *Bot Token Scopes*: add `commands`.
4. Slack then asks you to **reinstall the app** to the workspace; do it (the bot token stays the same).

The form only works while Windup Purchases is switched on (`hub.apps.purchases.enabled`); otherwise
`/purchase` answers "That command isn't available." It sends no messages; approvals happen on the dashboard.

### Windup Purchases: receipts and tracking (optional)

- **Receipts folder.** Make a folder in the Shared Drive (the service account must be a Content
  manager of that Shared Drive, as for permission slips), copy its id from the URL
  (`drive.google.com/drive/folders/<id>`), and paste it into Settings → Windup Purchases → Receipts
  folder. Until then, receipt uploads are off and reimbursements are marked "receipt needed".
- **Automatic tracking.** Create a 17TRACK API account (<https://api.17track.net>; the free plan
  covers a limited number of new tracking numbers a month), then
  `npx wrangler secret put SEVENTEENTRACK_API_KEY`. Without it, tracking numbers link to the
  carrier and mentors set the status by hand.
- **Switching it on.** Settings → Apps → Windup Purchases (`hub.apps.purchases.enabled`).

## 5. GitHub token (lets Settings saves commit to the repo)

GitHub → Settings → Developer settings → **Fine-grained tokens** → *Generate new token*:
- Resource owner: **WHS-FRC-3467** (an org owner may need to approve it / allow fine-grained tokens)
- Repository access: *Only select repositories* → `windup-dashboard`
- Permissions: **Contents → Read and write**
- Expiration: up to a year — put a calendar reminder to rotate it.

## 6. Worker secrets

Run each and paste the value when prompted:

```bash
npx wrangler secret put SLACK_BOT_TOKEN
npx wrangler secret put SLACK_SIGNING_SECRET
npx wrangler secret put SLACK_CLIENT_ID
npx wrangler secret put SLACK_CLIENT_SECRET
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON
npx wrangler secret put GOOGLE_OAUTH_CLIENT_ID
npx wrangler secret put GOOGLE_OAUTH_CLIENT_SECRET
npx wrangler secret put SESSION_SECRET
npx wrangler secret put GITHUB_TOKEN
```

For `SESSION_SECRET`, use a long random value, e.g. `openssl rand -base64 48` (or any 40+ random characters).
For `GOOGLE_SERVICE_ACCOUNT_JSON`, paste the entire JSON key file contents on one line.

## 7. Configure

**First admin.** The repo copy of the config keeps the access lists empty, because it's public.
On a brand-new install, put your own Google email in `config/config.yaml → access.admins` and deploy.
Sign in, open **Settings** and save once: the save moves every email into the dashboard's private
database and commits the config with the lists empty again. From then on, add or remove admins,
viewers and transport coordinators only on the Settings page.

Then edit `config/config.yaml` (or, as an admin, use **Settings** on <https://windham-watcher.team3467.workers.dev>):
- `calendars`: the team calendar id
- `roster.default_usergroups`: Slack user group ids whose members should respond
- each event type's `channel` (Slack channel id `C…`), match rules, publish schedule, reminders, lock, slips, check-in window

Then on **Settings → Preview matching events** check that meetings and competitions are recognized and when each will be posted.

## 8. Try it

1. Dashboard → Events → pick an upcoming event → **Post now**. The post appears in its channel.
2. Click **I will attend** in Slack → the post updates with your name, and **Activity** shows the sign-up.
3. On a competition that needs a slip, the bot DMs an **Upload permission slip** button → upload a photo → it appears in the event's Drive folder and on the event page.
4. During an event's check-in window, **Show check-in QR** → scan with a phone → sign in with Slack → ✅.

## 9. Claude connector (optional)

Lets mentors use Windup Dashboard from Claude ([docs/MCP_PLAN.md](MCP_PLAN.md)).

1. Create the KV namespace that holds the connector's sign-in grants, once:
   ```bash
   npx wrangler kv namespace create OAUTH_KV
   ```
   Put the printed `id` into `wrangler.toml` (`[[kv_namespaces]]`, binding `OAUTH_KV`) and commit. Deploys fail
   until this is done. (Already done for this repo.) (The "Edit Cloudflare Workers" API token template already covers KV.)
2. Dashboard → Settings → General → **Claude connector**: turn it on, choose which apps' tools are offered, save.
3. A Claude organization owner: claude.ai admin settings → **Connectors** → **Add custom connector**,
   name "Windup Dashboard", URL `https://windham-watcher.team3467.workers.dev/mcp`.
4. Each mentor: claude.ai → Settings → Connectors → **Windup Dashboard** → **Connect** → sign in with Google →
   **Allow**. Connections are listed (and can be disconnected) in the same Settings section.

Locally, `npm run dev` serves the connector at `http://localhost:8787/mcp`; try it with
`npx @modelcontextprotocol/inspector` after switching it on in Settings.

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in values; PUBLIC_BASE_URL=http://localhost:8787
npm run db:migrate:local
npm run dev                      # Worker + built dashboard on http://localhost:8787
npm run dev:dashboard            # optional: hot-reloading dashboard on :5173 (proxies the API)
npm test
```

**Demo data (no Slack/Google needed):** `npm run db:seed:local` loads sample meetings, a competition with
slips and check-ins, and students who changed answers. It also creates a local dashboard session: open
<http://127.0.0.1:8787>, run `document.cookie = "att_dash=demo-admin-session; path=/"` in the browser
console, and reload. Never run the seed against the remote database.

Slack needs a public URL for buttons; use `npx cloudflared tunnel --url http://localhost:8787` and point a separate test Slack app at it.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Buttons show "This app responded with an error" | Interactivity URL wrong, or `SLACK_SIGNING_SECRET` mismatch. Check `npx wrangler tail`. |
| Nothing gets posted | Settings → Preview: does the event match a type? Is `publish` time reached? Is the bot able to post in the channel (private → invite it)? |
| Slip upload DMs "Upload failed"; logs say "Google Drive API has not been used in project … or it is disabled" | Enable the **Google Drive API** in the Google Cloud project (APIs & Services → Library), wait a few minutes, retry. |
| Slip upload fails with 403/404 | Add the service account to the Shared Drive as **Content manager**. |
| Anything else failing silently | Run `npx wrangler tail windham-watcher --format pretty` and retry; errors are logged with the reason. |
| Calendar errors 404 | Share the calendar with the service account email. |
| "Google Calendar couldn't be updated: … unauthorized_client" on cancel | Domain-wide delegation is missing, not yet applied (wait up to an hour), or its scope isn't exactly `https://www.googleapis.com/auth/calendar.events`. |
| A mentor in a Google Group gets "not on the access list" | In Settings → Dashboard access, type their email under **Test group access**: it shows Google's answer or error for each group, with a hint. (The Worker logs say "Google group check failed" too.) `unauthorized_client`: the `admin.directory.group.member.readonly` scope isn't delegated yet (wait up to an hour). 403 "Not Authorized": the act-as account isn't a Workspace admin who can read groups. "Admin SDK API has not been used": enable it in the Cloud project. A personal Gmail member can only be a direct member of the group, not of a group inside it. |
| "… events.get failed 404" / "403" on cancel | The `calendar_edits.act_as` account can't edit the team calendar, or the event belongs to another organizer's calendar. |
| Settings save says "not committed" | `GITHUB_TOKEN` expired or lacks Contents write; the change is still active. Re-save after fixing. |
| "Not on the access list" | An admin adds the email on Settings → Dashboard access. If no admin can sign in, put an email in `access.admins` in `config/config.yaml` and deploy (lists in the file are added to the private ones), then save Settings once to move it out of the file. |
