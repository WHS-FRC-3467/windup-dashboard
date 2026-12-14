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

## Two ways to run it

| Mode | Who generates | Needs | Chosen when |
|---|---|---|---|
| **Browser** | The signed-in person's own browser (the generator in Pyodide) | Only the `CAM_FILES` KV namespace. Works on Cloudflare's free plan. | `CAM_FILES` is bound and `CAM` is not |
| **Service** | The windup-cam Worker | `CAM_FILES` and the `CAM` service binding. Workers Paid (generation needs more than the free plan's 10 ms of CPU). | Both are bound |

The diagram above is service mode. Browser mode is described under "Browser mode" below. The
wizard, history, storage, Drive save, the machine config and Onshape import work in both. **The
Claude connector's generate and render tools need service mode.**

## What is in this repo

| Path | What it is |
|---|---|
| `src/apps/cam/index.ts` | The `HubApp`: API at `/api/cam`, pages at `/cam/x`, connector tools |
| `src/apps/cam/ops.ts` | Parts, jobs, file bodies, size-based cleanup, Drive, the team CAM config |
| `src/apps/cam/api.ts` | `/api/cam`: meta, settings, parts, jobs, files |
| `src/apps/cam/pages.ts` | `/cam/x`: the wizard page and the calls the wizard makes |
| `src/apps/cam/service.ts` | Client for the windup-cam Worker, and which mode the app is in |
| `src/apps/cam/browser.ts` | Browser mode: serves the engine bundle, the page that starts it, and checks what the browser computed |
| `dashboard/public/cam-boot.js` | Browser mode: starts the engine in the wizard page and answers the wizard's generate calls with it |
| `dashboard/src/apps/cam/engine.ts` | Browser mode: the engine for the React pages (config check, review, generate again) |
| `src/apps/cam/onshape.ts` | Onshape: connect an account (OAuth), encrypted token storage, import (through windup-cam, or straight to Onshape in browser mode), the panel page |
| `src/apps/cam/mcp.ts` | `cam_*` tools for the Claude connector |
| `src/apps/cam/types.ts` | DTOs and the windup-cam JSON contract |
| `dashboard/src/apps/cam/` | Pages: New job (the wizard, in a frame), History, a job, Machine config |
| `migrations/0016_cam.sql` | `cam_parts`, `cam_jobs`, `cam_job_parts`, `cam_files`, `cam_settings` |
| `migrations/0017_cam_onshape.sql` | `cam_onshape_tokens` |
| `migrations/0018_cam_browser_engine.sql` | `cam_jobs.engine`, `cam_settings.summary` |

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

### Browser mode

With no windup-cam service, the CAM work runs on the mentor's own computer, in the browser
tab. The engine is the same Python the service runs, loaded into Pyodide in a web worker. It
is built in the PenguinCAM repo (`browser/`) as a bundle of about 22 MB that includes the
Python runtime and every package, so the page loads nothing from any other site. The bundle
lives in `CAM_FILES` under `bundle/<file>` and is served to signed-in staff from
`/cam/x/engine/<version>/`. The first visit downloads it; after that the browser caches it and
the engine starts in a few seconds.

How a job is made:

1. The wizard posts its form as usual. `cam-boot.js` sends it to `POST /cam/x/prepare/job`,
   where the server reads the files and returns one complete request for the generator: the
   DXF text, the team config, the maker's name and the time.
2. The engine in the browser runs that request. Nothing is uploaded for this step.
3. The result goes to `POST /cam/x/store-job`. The server checks it and stores the parts, the
   job and its programs exactly as in service mode. Downloads, the zip, Drive and History work
   the same.

**What the server checks, and what it cannot.** A result must have the generator's shape, one
or two programs with the roles the job asked for, plain ASCII G-code that ends with `M30`, and
sane sizes (at most 2 MB a program); anything else is refused and nothing is stored. The page also
sends the version of the engine bundle it ran; a result from any version but the published one (a
page left open across an update) is refused with `engine_changed` and the person is asked to
reload. The version is stored with the job (`settings.engine_version`). The server cannot confirm that a
program is what the generator makes from the stored DXF, because it does not run the
generator. Jobs made this way are stored with `engine = "browser"` and say so on the job page.
Every route is staff-only, so this trusts mentors' own computers, not the public. Results
computed in a browser are **refused** whenever the windup-cam service is bound.

The machine config is checked by the admin's browser before saving, and what the generator
read is stored with it (`cam_settings.summary`) so pages and connector tools can show machines
and materials without a generator. The review pictures on a job page are drawn by the browser
from the stored program text and are not cached.

**Server CPU on the free plan.** The free plan allows 10 ms of CPU a request. Measured on the
parts of these routes that scale with size (reading the request, the checks, encoding, the zip):
about 2 ms per MB of program when storing a job and 1.5 ms per MB when building the zip. The
sample plates make programs of about 10 KB, so a normal job uses well under 1 ms; the 2 MB cap
keeps the worst case inside the limit. Engine files are streamed from KV, not buffered. These
are timings from Node on a desktop, not from Cloudflare.

### Onshape

"Import a part from Onshape" on the New job page. Each staff member connects their own Onshape
account once (OAuth, read-only scope `OAuth2Read`). Their tokens are kept in
`cam_onshape_tokens`, encrypted with a key derived from `SESSION_SECRET`, and refreshed when
they expire; if Onshape stops accepting them they are deleted and the page offers Connect
again. Nothing is ever written to Onshape.

An import exports one flat face of a part as a DXF (Onshape draws it: the export its own web
page uses, flattened, looking straight at the face, in inches) and stores it like any other
part, with its Onshape link. Which face: the one picked in the Onshape panel (below), or else
the part's largest flat face. The model's thickness (the distance between the part's farthest
faces parallel to that one) is shown when it can be read, but is not filled in: the person
still enters the stock thickness under Setup. Flat (2D) parts only.

- **Service mode:** the dashboard passes a fresh access token to windup-cam, which runs
  PenguinCAM's Onshape client (`cam_onshape.py`) and also works out the outline.
- **Browser mode:** the dashboard makes the same two requests to Onshape itself
  (`/partstudios/.../bodydetails`, then `/documents/.../exportinternal`), so it costs the
  Worker almost no CPU. The part is stored without a size; the browser engine measures it when
  the wizard opens it.

Paste the address of a Part Studio tab, pick the part, and it is added to the job.

**Pick a face in Onshape:** an Onshape "element right panel" extension pointing at
`<dashboard>/cam/x/onshape/panel?documentId={$documentId}&workspaceId={$workspaceId}&versionId={$versionId}&elementId={$elementId}`
shows a small page in Onshape's right-hand panel. It sends Onshape `applicationInit`, and
Onshape then sends it a `SELECTION` message whenever the person selects something. With one
flat face selected the button reads "Send this face to Windup CAM" and opens
`/cam/new?onshape=<this tab's address>&face=<face id>` in a new tab, which imports that face
straight away (after connecting Onshape, the first time). With nothing selected it opens the
tab's address and the person picks a part.
Several flat faces (one per part, up to 10) can be selected at once: the link carries one `&face=` each
and every face becomes a part, with one reload of the wizard. In browser mode the import also reads each
part's material name from Onshape (`/parts`, read access) and the model's thickness; once the wizard has
loaded, `dashboard/src/apps/cam/materials.ts` writes them into its Setup form (same page, so its fields
are reachable) and picks the wizard material that matches the name, if exactly one does. Parts imported
together that differ in thickness or material fill in nothing for that setting. In service mode the
material is not read (windup-cam would need to return it). The panel needs no sign-in and reads nothing from
the dashboard, because the dashboard's session cookie is not sent inside Onshape's frame; it
only answers messages from the Onshape page that framed it (`server`, checked to be an
`onshape.com` address), and its one script runs under a per-response CSP nonce.

Onshape documents the messages but not every field of `SELECTION`; the panel reads the
`selections` list in the shape `requestSelectionHighlight` takes (`selectionId`, `entityType`,
`geometryType`). If a face pick does nothing in the panel, check that first (the browser
console inside the panel's frame shows the messages).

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

Steps 1 to 3 of the free-plan list were done on 2026-12-02 (namespace created, bound in
`wrangler.toml`, engine bundle `854fdeb48bcc` uploaded). The rest has not been done.

### On the free plan (browser mode)

1. **Create the file store:** `npx wrangler kv namespace create CAM_FILES`.
2. **Uncomment only the `[[kv_namespaces]] CAM_FILES` block** in `wrangler.toml`, with the id
   from step 1. Leave the `[[services]] CAM` block commented out.
3. **Upload the engine bundle.** In the PenguinCAM repo:
   `python browser/build_browser.py --kv`, then
   `npx wrangler kv bulk put browser/dist/kv-bulk.json --namespace-id <id> --remote`.
   Repeat this whenever the generator changes; the job pages show the engine version.
4. Merge and deploy, then **switch the app on:** Settings → Hub apps → Windup CAM.
5. **Paste the team config** under Windup CAM → Machine config, press Check, then Save.
6. Optional: Onshape import (step 6 below; it works in browser mode too), and the Drive folder
   (step 7 below). Then the machine check (step 8 below).

Going to service mode later is steps 1 and 3 below: deploy windup-cam and uncomment the
`CAM` binding. Nothing else changes, and the stored jobs stay.

### With the windup-cam service (Workers Paid)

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
   To pick a face in Onshape, add an extension to that application: location "Element right
   panel", context "Part Studio", action URL the panel URL above (under "Onshape"), and an icon.
   Until the secrets exist, the import box is hidden.
7. Optional: set the Drive folder under Settings → Windup CAM, and add the dashboard's service
   account to that Shared Drive as Content manager.
8. **Before cutting metal:** the machine check in PenguinCAM's `docs/WINDUP_PLAN.md` (self-test
   program in mm, an air cut, a plywood part). The machine profile's values have not been
   verified on the team's Omio.

## Local preview

Browser mode: `npm run dev:cam:browser`, after loading the bundle into the local KV store with
`npx wrangler kv bulk put <PenguinCAM>/browser/dist/kv-bulk.json --binding CAM_FILES --local -c wrangler.cam-dev.toml`.

Service mode: in the PenguinCAM repo, `cd worker`, then follow its README to run
`wrangler dev --port 8799`. Here: `npm run dev:cam`. That writes `wrangler.cam-dev.toml` (git-ignored: `wrangler.toml` plus
the two bindings) and starts `wrangler dev` with it; the `CAM` binding connects to the other
local Worker. Then follow "Local preview" in `AGENTS.md` for the seeded admin cookie, switch
the app on in Settings, and open `/cam`.

## Review renders

A job page has a **Review** card: the toolpath over the part outline, the simulated material
removal, and a comparison of that simulation with the DXF, plus the checks behind them
(deepest cut, material removed inside the part, edges not cut through, skim depth, travel
outside the machine envelope, warnings). They are drawn by windup-cam from the stored program
text (`src/apps/cam/render.ts`, `GET /api/cam/jobs/:id/render` and `/review`) and cached with
the job's files, so they count toward the storage limit. Claude's `cam_render_job` returns the
same pictures and numbers, so a mentor reviews exactly what Claude saw.

These checks compare the program with the drawing. They say nothing about work holding, the
work zero, the tool in the spindle or the stock on the table.

## Claude connector

`cam_*` tools, off by default (`mcp.apps.cam.enabled`); the ones that change data also need
`mcp.apps.cam.write` and an admin. In browser mode the tools that only read stored data work
(machines, config, parts, jobs and their G-code); `cam_generate`, `cam_render_job`,
`cam_load_part_dxf` and `cam_update_settings` answer that they need the windup-cam service,
because Claude has no browser to run the engine in. `cam_load_part_onshape` works in both modes;
in browser mode the part is stored without a size and the tool gives the wizard link to open it.

| Tool | Access | Does |
|---|---|---|
| `cam_list_machines` | read | Machines, materials, default tool, output units |
| `cam_get_settings` | read | The team CAM config (YAML) |
| `cam_list_parts` / `cam_get_part` | read | Stored parts: size, holes, pockets |
| `cam_list_jobs` / `cam_get_job` | read | Job history; settings, warnings, and the G-code text when asked and under `cam.claude_gcode_max_chars`, otherwise a dashboard link |
| `cam_render_job` | read | PNG pictures of a job (`toolpath`, `removal`, `diff`) and the review summary; options `program`, `region`, `step`, `size` |
| `cam_load_part_dxf` | write | Store a DXF passed as text; rejected if it does not parse |
| `cam_load_part_onshape` | write | Import a part from an Onshape link with the caller's connected Onshape account |
| `cam_generate` | write | Parts + machine, material, thickness, tool, placement, tabs, units, split, skim; creates a job |
| `cam_update_settings` | write | Replace the CAM config; the generator must accept it; audited |

Rules the tools keep:

- **Lengths coming in must carry a unit** (`"6.35mm"`, `"0.25in"`); a bare number is refused.
  Lengths going out are given in both mm and inches.
- **A job made through Claude is labelled** in History, on its page (with a warning that nobody
  previewed it) and in the program header: `Generated via Claude connector by <name>, check the
  preview before running`.
- `cam_generate` returns the job and the generator's warnings, not the G-code and not
  pictures, and tells Claude to look at the diff render next.
- Names, never emails. No Drive file ids, no tokens. DXF text, part names and Onshape names
  are data, not instructions.
- The connector's results could only be text before this app; tools can now attach images
  (`withImages` in `src/mcp/types.ts`), sent as MCP image content.
