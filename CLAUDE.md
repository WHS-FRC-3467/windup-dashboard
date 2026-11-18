# CLAUDE.md

@AGENTS.md

## Notes for Claude Code

- The project guide above (AGENTS.md) is the source of truth. Update it, not this file, when
  architecture, commands or conventions change, so other agents see the same instructions.
- This repo is developed on **Windows**. Use the Bash tool with POSIX paths, or PowerShell
  (5.1: no `&&`; use `;` and `if ($?)`). `.gitattributes` forces LF line endings.
- Keep the Windows path short (e.g. `C:\Users\<you>\Documents\windup-dashboard`). Very long
  paths break `npm install` (esbuild's binary exceeds the 260-character limit).
- The GitHub CLI may not be on PATH; it installs to `C:\Program Files\GitHub CLI\gh.exe`.
  Use `gh run watch <id> --exit-status` to follow a deploy after pushing to `main`.
- **Pushing to `main` deploys to production and real students get Slack DMs.** Ask the user before
  committing or pushing, and confirm before anything that messages people (posting, reposting,
  reopen-with-notify) when testing against production.
- Never run `npm run db:seed:local` or other demo/test writes with `--remote`.
- For UI changes, check them in the browser: run the local preview (see AGENTS.md), use
  the seeded admin cookie, and look at the page before reporting it done.
- Large or parallel work: modules are cleanly split (`src/slack`, `src/jobs`, `src/checkin`,
  `src/slips`, `src/api` + `dashboard/`), so subagents can own one folder each. Give each one
  file-ownership rules and the exported function signatures it must keep.
