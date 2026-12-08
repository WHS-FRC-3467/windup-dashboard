/** Size limits on request bodies (src/api/bodyLimit.ts, limits per route in src/index.ts; issue #47). */
import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";
import { app as worker } from "../src/index";
import { DEFAULT_BODY_LIMIT, requestBodyLimit } from "../src/api/bodyLimit";
import { jsonBody, jsonErrorHandler } from "../src/api/http";
import { hmacHex } from "../src/lib/crypto";
import { makeEnv } from "./helpers/d1";
import { TestKV } from "./helpers/kv";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";
import type { AppEnv } from "../src/env";
import { z } from "zod";

const MiB = 1024 * 1024;
const enc = new TextEncoder();

/** A body sent in chunks with no Content-Length, as a chunked upload arrives. */
function chunked(bytes: Uint8Array, chunk = 64 * 1024): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(ctl) {
      if (at >= bytes.length) return ctl.close();
      ctl.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}

function post(path: string, body: BodyInit, headers: Record<string, string> = {}): Request {
  return new Request(`https://ww.test${path}`, { method: "POST", headers, body, duplex: "half" } as RequestInit);
}

const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
let env: any;
let admin: string;

beforeEach(async () => {
  env = makeEnv({ CAM_FILES: new TestKV() });
  await seedConfig(env, `${TEST_CONFIG_YAML}\nhub:\n  apps:\n    cam: { enabled: true }\n`);
  const id = `s_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', 'admin@team3467.org', 'Admin', ?2, ?3)")
    .bind(id, Date.now(), Date.now() + 86_400_000)
    .run();
  admin = `att_dash=${id}`;
});

describe("JSON body limit on the Worker", () => {
  const overDefault = () => enc.encode(JSON.stringify({ yaml: "x".repeat(DEFAULT_BODY_LIMIT + 10) }));

  it("answers 413 to a body over the default limit on a normal JSON route", async () => {
    const res = await worker.request(post("/api/config/validate", overDefault(), { cookie: admin, "content-type": "application/json" }), undefined, env, ctx);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: "payload_too_large", message: expect.stringContaining("1 MB") });
  });

  it("counts a chunked body with no Content-Length and refuses it once over the limit", async () => {
    const req = post("/api/config/validate", chunked(overDefault()), { cookie: admin, "content-type": "application/json" });
    expect(req.headers.get("content-length")).toBeNull();
    const res = await worker.request(req, undefined, env, ctx);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: "payload_too_large" });
  });

  it("does not read an oversized chunked body before the route's sign-in check", async () => {
    let pulled = 0;
    const big = overDefault();
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (pulled >= big.length) return ctl.close();
        ctl.enqueue(big.slice(pulled, pulled + 64 * 1024));
        pulled += 64 * 1024;
      },
    });
    const res = await worker.request(post("/api/config/validate", body, { "content-type": "application/json" }), undefined, env, ctx);
    expect(res.status).toBe(401);
    expect(pulled).toBeLessThan(DEFAULT_BODY_LIMIT);
  });

  it("still takes the largest legitimate Settings body: a config YAML at its 200,000-character cap", async () => {
    const pad = "€".repeat(97); // 3 bytes each in UTF-8
    let yaml = TEST_CONFIG_YAML;
    while (yaml.length + pad.length + 3 <= 200_000) yaml += `\n# ${pad}`;
    yaml += "\n#".padEnd(200_000 - yaml.length, "x");
    expect(yaml.length).toBe(200_000);
    const body = JSON.stringify({ yaml });
    expect(enc.encode(body).length).toBeGreaterThan(550_000);
    const res = await worker.request(post("/api/config/validate", body, { cookie: admin, "content-type": "application/json" }), undefined, env, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, errors: [] });
  });

  it("lets a CAM part at the 8 MB DXF cap through to the route (its own larger limit)", async () => {
    const line = "  0\r\nLINE\r\n 10\r\n1.2345\r\n";
    const dxf = line.repeat(Math.floor((8 * MiB) / line.length));
    const body = JSON.stringify({ name: "big", dxf });
    expect(enc.encode(body).length).toBeGreaterThan(8 * MiB);
    const res = await worker.request(post("/api/cam/parts", chunked(enc.encode(body)), { cookie: admin, "content-type": "application/json" }), undefined, env, ctx);
    // The body was read and parsed: browser mode then refuses to load a part from the API.
    expect(res.status).not.toBe(413);
    expect(await res.json()).toMatchObject({ error: "cam_browser_mode" });
  });

  it("keeps the Slack signature check working on the counted body", async () => {
    const body = `payload=${encodeURIComponent(JSON.stringify({ type: "shortcut" }))}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${await hmacHex("test-signing-secret", `v0:${ts}:${body}`)}`;
    const headers = { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": sig };
    expect((await worker.request(post("/slack/interactions", body, headers), undefined, env, ctx)).status).toBe(200);
    const bad = { ...headers, "x-slack-signature": "v0=00" };
    expect((await worker.request(post("/slack/interactions", body, bad), undefined, env, ctx)).status).toBe(401);
  });
});

describe("requestBodyLimit", () => {
  const app = new Hono<AppEnv>();
  app.onError(jsonErrorHandler);
  app.use("*", requestBodyLimit((path) => (path === "/upload" ? 16 * MiB : 1000)));
  app.post("/json", async (c) => c.json(await jsonBody(c, z.object({ s: z.string() }))));
  app.post("/upload", async (c) => {
    const f = (await c.req.raw.formData()).get("file") as File;
    return c.json({ size: f.size });
  });

  it("passes bodies at the limit and refuses one byte more", async () => {
    const at = JSON.stringify({ s: "a".repeat(1000 - 8) });
    expect(at.length).toBe(1000);
    expect((await app.request(post("/json", chunked(enc.encode(at), 100)))).status).toBe(200);
    const over = JSON.stringify({ s: "a".repeat(1000 - 7) });
    const res = await app.request(post("/json", chunked(enc.encode(over), 100)));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "payload_too_large", message: "The request is too large (over 1 KB)." });
  });

  it("refuses a declared Content-Length over the limit without reading", async () => {
    const res = await app.request(post("/json", "x".repeat(2000), { "content-type": "application/json", "content-length": "2000" }));
    expect(res.status).toBe(413);
  });

  it("takes a 15 MB multipart file on a route with the 16 MB upload limit", async () => {
    const fd = new FormData();
    fd.set("file", new File([new Uint8Array(15 * MiB)], "receipt.pdf", { type: "application/pdf" }));
    const res = await app.request(post("/upload", fd));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ size: 15 * MiB });
  });
});
