# Windup Dashboard

**A team hub for FIRST Robotics teams. It runs on Slack and Google Calendar and keeps track of
who's coming, who showed up, how they're getting there, and what parts the team is buying.**

Built by FRC Team 3467, the Windham Windup, for our own team, and free for any team to copy.
It runs on Cloudflare's free plan, so it costs nothing to host.

## What it does

You keep using the team Google Calendar as usual. Windup Dashboard reads it and handles the rest
in Slack:

> 🔧 **Team Meeting**: Tue Jan 13, 6:00–8:30 PM, Shop
> [ I will attend ] [ I will not make it ]
> ✅ Attending (14): Avery, Jordan, Sam, …

The dashboard is made of four apps. Each one can be switched on or off.

| App | For | What it does |
|---|---|---|
| **Windup Attendance** | Everyone | Posts meetings and competitions to Slack with RSVP buttons, reminds people who haven't answered, closes answers before the event, collects permission-slip photos into Google Drive, and checks people in with a rotating QR code. Counts hours and attendance rate per student. |
| **Windup Transport** | Mentors, parents | Buses, carpools and student drivers for each event, with waitlists, roll call and a no-login page for parents. |
| **Windup Purchases** | Students, mentors | Part requests from Slack (`/purchase`) or the dashboard, approvals, per-vendor carts, order tracking, budgets and reimbursements. |
| **Windup CAM** | Mentors | Turns DXF parts into G-code for a CNC router, using [PenguinCAM](https://github.com/WHS-FRC-3467/PenguinCAM). |
| **Windup Pit** | Mentors and students | Pit shifts, the match checklist, call to pit and pit status, plus the [pit TV](pit/README.md) on a Windows or Mac computer. |

Who sees what:

- **Mentors** sign in with Google, as admins or as mentors.
- **Students** sign in with Slack and see only their own RSVPs, hours, slips, rides and requests.
- **Claude:** mentors can also use the dashboard from Claude through its built-in
  [connector](docs/MCP_PLAN.md).

## Use it for your team

You'll need:

- a **Slack** workspace
- a **Google** calendar (Google Workspace recommended)
- a free **Cloudflare** account
- a **GitHub** account

Setup takes an afternoon and doesn't require writing code. **[docs/SETUP.md](docs/SETUP.md)**
walks you through every step: copying the repo, creating the Slack app and Google service
account, setting your calendar and channels, and adding your own logo and colors.

Start with just attendance. Switch the other apps on when you're ready. Transport sends no Slack
messages until you tell it to.

### Try it on your computer first

You don't need any accounts to look around. With [Node.js](https://nodejs.org) 20 or newer:

```bash
git clone https://github.com/WHS-FRC-3467/windup-dashboard.git
cd windup-dashboard
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run db:seed:local      # demo events, students, RSVPs and check-ins
npm run dev                # http://127.0.0.1:8787
```

Open <http://127.0.0.1:8787>. In the browser's developer console, run
`document.cookie = "att_dash=demo-admin-session; path=/"`, then reload the page.

## How it works

Everything runs in one **Cloudflare Worker** with a **D1** (SQLite) database:

- **Every 5 minutes**, the Worker reads the calendar, posts events that are due, sends
  reminders and locks answers.
- **The dashboard** is a React app served by the same Worker.
- **Every push to `main`** is tested and deployed by GitHub Actions.
- **Settings:** admins change them on the dashboard. Each save also commits
  [`config/config.yaml`](config/config.yaml), so the repo keeps a history of every change.

```
src/                Worker (TypeScript, Hono)
  apps/             the hub's apps: attendance, transport, purchases, cam, pit
  slack/ google/    Slack and Google API clients
  jobs/             the 5-minute scheduler
  checkin/ slips/   QR check-in, permission slips
  api/ auth/ mcp/   dashboard API, sign-in, Claude connector
dashboard/          React dashboard (Vite)
migrations/         database schema
config/config.yaml  settings
docs/               setup guide and design notes
```

## Documentation

| | |
|---|---|
| [docs/SETUP.md](docs/SETUP.md) | Set up your own copy, step by step |
| [docs/PLAN.md](docs/PLAN.md) | How attendance works and why |
| [docs/HUB_PLAN.md](docs/HUB_PLAN.md) | The multi-app hub, roles and sign-in |
| [docs/TRANSPORT_PLAN.md](docs/TRANSPORT_PLAN.md) | Windup Transport |
| [docs/PURCHASES_PLAN.md](docs/PURCHASES_PLAN.md) | Windup Purchases |
| [docs/CAM_PLAN.md](docs/CAM_PLAN.md) | Windup CAM |
| [docs/PIT_PLAN.md](docs/PIT_PLAN.md) | Windup Pit |
| [docs/MCP_PLAN.md](docs/MCP_PLAN.md) | The Claude connector |
| [AGENTS.md](AGENTS.md) | Architecture, conventions and gotchas, for anyone changing the code (people or AI coding agents) |

## Privacy

This repository is public, so it holds no personal data, and the code is built to keep it that
way:

- **Emails.** The people lists (dashboard admins, mentors and transport coordinators) are kept
  in the Worker's private database. Saving Settings strips them out of the config file before
  committing it.
- **Student data.** RSVPs, check-ins, slip photos, rides and purchases live in your D1 database
  and your Shared Drive, never in the repo.
- **Secrets.** These live only in Cloudflare and in GitHub Actions secrets.

If you run your own copy, you control your team's data. Check your school's or district's
rules about student data before you start.

## Contributing

Bug reports, fixes and ideas are welcome, especially from other teams running a copy. Open an
issue or a pull request. Before you open a PR, run:

```bash
npm test && npm run typecheck && npm run validate-config && npm run build
```

[AGENTS.md](AGENTS.md) explains the code layout and the rules the code follows (for example:
every Slack DM is logged, and every new setting has a default).

To report a security problem, please see [SECURITY.md](SECURITY.md) instead of opening a
public issue.

## License

[MIT](LICENSE) © FRC Team 3467 (Windham Windup). Use it, change it, and run it for your team.
