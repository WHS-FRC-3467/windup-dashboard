import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Browsers (and Vite) accept a stylesheet with a missing "}" and silently swallow every rule after it,
// which is easy to miss when two branches that both append to styles.css are merged. Catch it here.
const dir = join(__dirname, "..", "dashboard", "src");

describe("dashboard stylesheets", () => {
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".css"))) {
    it(`${file} has balanced braces`, () => {
      const css = readFileSync(join(dir, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ""));
      // Each open block: its line and whether it is an at-rule (@media, @supports), which may hold rules.
      const open: { line: number; at: boolean }[] = [];
      css.split("\n").forEach((text, i) => {
        const line = i + 1;
        const t = text.trim();
        if (t.endsWith("{") && !t.startsWith("@") && open.length > 0 && !open[open.length - 1]!.at) {
          expect.fail(`${file}:${open[open.length - 1]!.line} is never closed ("${t}" starts inside it at line ${line})`);
        }
        for (const ch of text) {
          if (ch === "{") open.push({ line, at: t.startsWith("@") });
          else if (ch === "}") {
            expect(open.length, `${file}:${line} closes a block that was never opened`).toBeGreaterThan(0);
            open.pop();
          }
        }
      });
      expect(open.map((o) => o.line), `${file}: unclosed blocks`).toEqual([]);
    });
  }
});
