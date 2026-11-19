import { defineConfig } from "vitest/config";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [
    {
      // Mirror wrangler's Text rule: importing a .yaml file yields its contents as a string.
      name: "yaml-as-text",
      enforce: "pre",
      load(id) {
        if (id.endsWith(".yaml")) return `export default ${JSON.stringify(readFileSync(id, "utf8"))};`;
      },
    },
  ],
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // The OAuth provider imports WorkerEntrypoint from the Workers runtime; tests use a stub.
    alias: { "cloudflare:workers": fileURLToPath(new URL("./test/helpers/cloudflare-workers.ts", import.meta.url)) },
    server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
  },
});
