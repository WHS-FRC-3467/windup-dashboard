// Writes wrangler.cam-dev.toml: the normal wrangler.toml plus the two Windup CAM bindings,
// for LOCAL development only (npm run dev:cam). The file is git-ignored.
//
// wrangler.toml leaves those bindings commented out so production deploys don't depend on
// them. Locally, `wrangler dev` connects the CAM service binding to a windup-cam Worker
// running in another terminal (in the PenguinCAM repo: cd worker && npx wrangler dev), and
// the KV namespace is a local one, so its id here is a placeholder.
import { readFileSync, writeFileSync } from "node:fs";

const base = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const marker = "[vars]";
if (!base.includes(marker)) throw new Error("wrangler.toml has no [vars] section to insert before");
// --browser: no service binding, so the app runs in browser mode (the generator runs in the
// browser tab from the engine bundle in the local KV namespace; docs/CAM_PLAN.md).
const browserMode = process.argv.includes("--browser");
const serviceBinding = browserMode
  ? ""
  : `[[services]]
binding = "CAM"
service = "windup-cam"

`;
const bindings = `# Added by scripts/cam-dev.mjs for local development.
${serviceBinding}[[kv_namespaces]]
binding = "CAM_FILES"
id = "local-cam-files"

`;
writeFileSync(new URL("../wrangler.cam-dev.toml", import.meta.url), base.replace(marker, bindings + marker));
console.log(`Wrote wrangler.cam-dev.toml (local only, ${browserMode ? "browser mode: no CAM service" : "with the CAM service binding"}).`);
