// Validates config/config.yaml against the schema. Used in CI and by `npm run validate-config`.
import { readFileSync } from "node:fs";
import { parseConfigYaml } from "../src/config/schema.ts";

const path = process.argv[2] ?? "config/config.yaml";
const result = parseConfigYaml(readFileSync(path, "utf8"));
if (result.ok) {
  console.log(`✔ ${path} is valid (${result.config.event_types.length} event types).`);
} else {
  console.error(`✘ ${path} is invalid:`);
  for (const e of result.errors) console.error(`  - ${e}`);
  process.exit(1);
}
