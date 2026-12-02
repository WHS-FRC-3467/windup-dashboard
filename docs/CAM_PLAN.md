# Windup CAM

Windup CAM turns DXF parts into G-code for the shop's CNC router (the Omio X8 on Mach3). It is
a hub app for mentors and admins only. It is **off by default** and sends no Slack messages.

The CAM work itself is not in this repo. It is done by **windup-cam**, a small stateless Python
Worker built from the team's copy of PenguinCAM (`WHS-FRC-3467/PenguinCAM`, folder `worker/`).
This dashboard signs people in, stores parts and jobs, and talks to that Worker through a
service binding.

```
Browser / Claude
   |
Windup Dashboard Worker (this repo)        sign-in, roles, storage, Drive, Claude connector
   |  service binding CAM (no public URL, no shared secret)
windup-cam Worker (Python)                 stateless: DXF + settings in, G-code out
```

## What is in this repo

| Path | What it is |
|---|---|
| `src/apps/cam/index.ts` | The `HubApp`: API at `/api/cam`, pages at `/cam/x`, connector tools |
| `src/apps/cam/ops.ts` | Parts, jobs, file bodies, size-based cleanup, Drive, the team CAM config |
| `src/apps/cam/api.ts` | `/api/cam`: meta, settings, parts, jobs, files |
| `src/apps/cam/pages.ts` | `/cam/x`: the wizard page and the calls the wizard makes |
| `src/apps/cam/service.ts` | Client for the windup-cam Worker |
| `src/apps/cam/onshape.ts` | Onshape: connect an account (OAuth), encrypted token storage, import, the panel page |
| `src/apps/cam/mcp.ts` | `cam_*` tools for the Claude connector |
| `src/apps/cam/types.ts` | DTOs and the windup-cam JSON contract |
| `dashboard/src/apps/cam/` | Pages: New job (the wizard, in a frame), History, a job, Machine config |
| `migrations/0016_cam.sql` | `cam_parts`, `cam_jobs`, `cam_job_parts`, `cam_files`, `cam_settings` |
| `migrations/0017_cam_onshape.sql` | `cam_onshape_tokens` |

## How it works

- **New job** (`/cam/new`) shows the PenguinCAM wizard in a frame. The page and its scripts come
  from windup-cam; `src/apps/cam/pages.ts` serves them under `/cam/x` after checking the staff
  sign-in, and answers the wizard's calls (`/part-outline`, `/process-job`, `/process`,
  `/download`, `/drive`). Every generation is stored as a job.
- **History** (`/cam/jobs`) lists jobs. A job page shows the settings used, the generator's
  notes, and its files, with download, save to Drive and "generate again".
- **Machine config** (`/cam/config`) is the team CAM config: a PenguinCAM version 2 YAML file
  with machines, materials, feeds and speeds, tabs and skim defaults. It is one row in D1
  (`cam_settings`), not part of `config/config.yaml`. Admins change it; windup-cam must accept
  it before it is saved, and the save is audited.
- **Export options** come from the generator: millimeter output for machines whose profile
  says so, split export (interior file, then exterior file) and an optional skim pass.

### Onshape

"Import a part from Onshape" on the New job page. Each staff member connects their own Onshape
account once (OAuth, read-only scope `OAuth2Read`). Their tokens are kept in
`cam_onshape_tokens`, encrypted with a key derived from `SESSION_SECRET`, and refreshed when
they expire; if Onshape stops accepting them they are deleted and the page offers Connect
again. For an import the dashboard passes a fresh access token to windup-cam, which runs
PenguinCAM's Onshape client, exports the part's largest flat face as a DXF and returns it. The
part is stored like any other, with its Onshape link. Nothing is ever written to Onshape.

Paste the address of a Part Studio tab, pick the part, and it is added to the job. The model's
thickness is shown when it can be read, but is not filled in: the person still enters the
stock thickness under Setup. Flat (2D) parts only.

**One click from Onshape:** an Onshape "element right panel" extension pointing at
`<dashboard>/cam/x/onshape/panel?documentId={$documentId}&workspaceId={$workspaceId}&versionId={$versionId}&elementId={$elementId}`
shows a small page with one button that opens `/cam/new?onshape=<this tab's address>` in a
new tab. The panel itself does nothing else and needs no sign-in, because the dashboard's
session cookie is not sent inside Onshape's frame.

### Storage

DXF, G-code and render bodies are in the KV namespace `CAM_FILES` (`part/<id>`, `file/<id>`).
D1 holds the records and each body's size. **Cleanup is by total size, not age.** After every
save, while the total is over `cam.storage_limit_mb` (default 500 MB), the oldest bodies are
deleted: G-code and renders first, part DXFs only when nothing else is left. The record stays
and is marked, so History shows "file removed" and the job can be generated again while its
parts are still stored. The same drawing (by SHA-256) is stored once. Copies saved to Google
Drive are never touched.

### Who may do what

| Action | Who |
|---|---|
| Open the wizard, generate jobs, download, save to Drive | Mentors and admins |
| Connect their own Onshape account, import parts | Mentors and admins |
| Change the machine config | Admins |
| Students | No access (every route needs a Google staff session) |

Mutating routes reject cross-site `Origin`; generating a job, saving to Drive and changing the
config call `audit()`. Names are shown, never emails: the "Generated by" line in a program and
everything returned to Claude use the person's display name.

## Switching it on

Nothing below has been done yet. Until it is, the app's pages say "not set up".

1. **Deploy windup-cam.** In `WHS-FRC-3467/PenguinCAM`, run the "Deploy Windup CAM Worker"
   workflow (it needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets there, and the
   account on Workers Paid: generation needs more CPU than the free plan's 10 ms).
2. **Create the file store:** `npx wrangler kv namespace create CAM_FILES`.
3. **Uncomment the two bindings** in `wrangler.toml` (`[[services]] CAM` and
   `[[kv_namespaces]] CAM_FILES`, with the id from step 2). They are commented out because
   `wrangler deploy` fails when a bound service or namespace does not exist, and every push to
   `main` deploys.
4. **Switch the app on:** Settings → Hub apps → Windup CAM.
5. **Paste the team config** under Windup CAM → Machine config (start from
   `config/windup-3467.yaml` in the PenguinCAM repo).
6. Optional, for Onshape import: create an OAuth application in the Onshape developer portal
   (redirect URL `<dashboard>/cam/x/onshape/callback`, permission to read documents) and set
   its id and secret: `npx wrangler secret put ONSHAPE_CLIENT_ID`, then `ONSHAPE_CLIENT_SECRET`.
   For one click from Onshape, add an element right panel extension to that application with
   the panel URL above. Until the secrets exist, the import box is hidden.
7. Optional: set the Drive folder under Settings → Windup CAM, and add the dashboard's service
   account to that Shared Drive as Content manager.
8. **Before cutting metal:** the machine check in PenguinCAM's `docs/WINDUP_PLAN.md` (self-test
   program in mm, an air cut, a plywood part). The machine profile's values have not been
   verified on the team's Omio.

## Local preview

In the PenguinCAM repo: `cd worker`, then follow its README to run `wrangler dev --port 8799`.
Here: `npm run dev:cam`. That writes `wrangler.cam-dev.toml` (git-ignored: `wrangler.toml` plus
the two bindings) and starts `wrangler dev` with it; the `CAM` binding connects to the other
local Worker. Then follow "Local preview" in `AGENTS.md` for the seeded admin cookie, switch
the app on in Settings, and open `/cam`.

## Claude connector

`cam_*` tools, off by default (`mcp.apps.cam`). Read tools (any staff): `cam_list_machines`,
`cam_get_settings`, `cam_list_parts`, `cam_get_part`, `cam_list_jobs`, `cam_get_job`.
`cam_get_job` returns G-code text only when asked and only up to
`cam.claude_gcode_max_chars`; longer programs get a dashboard link.
