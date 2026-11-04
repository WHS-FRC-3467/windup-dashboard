import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeEnv, insertEvent } from "./helpers/d1";
import { testConfig } from "./helpers/config";

vi.mock("../src/google/auth", () => ({
  SCOPES: { drive: "https://www.googleapis.com/auth/drive", calendarRead: "x" },
  googleFetch: async (_env: unknown, _scopes: string[], url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer test-token");
    return fetch(url, { ...init, headers });
  },
}));

import { ensureEventFolder, uploadToDrive, escapeDriveQuery, eventFolderName } from "../src/google/drive";

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

function mockFetch(handler: (url: string, init?: RequestInit) => Response | undefined) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      calls.push({ url, init });
      const r = handler(url, init);
      if (!r) throw new Error(`Unexpected fetch ${url}`);
      return r;
    }),
  );
  return calls;
}

describe("Drive helpers", () => {
  let env: any;
  const cfg = testConfig();
  const start = Date.UTC(2026, 2, 7, 15, 0); // 2026-03-07 10:00 New York
  beforeEach(() => {
    env = makeEnv();
  });
  afterEach(() => vi.unstubAllGlobals());

  async function event(over: Record<string, unknown> = {}) {
    const id = await insertEvent(env, { start_at: start, end_at: start + 3_600_000, title: "District Event", ...over });
    return env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(id).first();
  }

  it("names folders by local date and sanitizes the title", () => {
    expect(eventFolderName("America/New_York", { start_at: start, title: 'NE "District" / Event \\ 2' })).toBe("2026-03-07 NE District Event 2");
    expect(eventFolderName("America/New_York", { start_at: start, title: "x".repeat(200) })).toHaveLength(100);
    expect(escapeDriveQuery("Women's \\ day")).toBe("Women\\'s \\\\ day");
  });

  it("reuses the stored folder id without calling Drive", async () => {
    const ev = await event({ slip_folder_id: "F_STORED" });
    const calls = mockFetch(() => undefined);
    expect(await ensureEventFolder(env, cfg, ev)).toBe("F_STORED");
    expect(calls).toHaveLength(0);
  });

  it("reuses an existing folder found by search and stores its id", async () => {
    const ev = await event({ title: "Women's Day" });
    const calls = mockFetch((url) => (url.startsWith("https://www.googleapis.com/drive/v3/files?") ? json({ files: [{ id: "F_FOUND" }] }) : undefined));
    expect(await ensureEventFolder(env, cfg, ev)).toBe("F_FOUND");
    expect(calls).toHaveLength(1);
    const u = new URL(calls[0].url);
    expect(u.searchParams.get("q")).toBe(
      "'PARENT_FOLDER' in parents and name = '2026-03-07 Women\\'s Day' and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
    );
    expect(u.searchParams.get("supportsAllDrives")).toBe("true");
    expect(u.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    expect(await env.DB.prepare("SELECT slip_folder_id FROM events WHERE id = ?1").bind(ev.id).first("slip_folder_id")).toBe("F_FOUND");
  });

  it("creates the folder when none exists", async () => {
    const ev = await event();
    const calls = mockFetch((url, init) => {
      if (init?.method === "POST") return json({ id: "F_NEW" });
      return json({ files: [] });
    });
    expect(await ensureEventFolder(env, cfg, ev)).toBe("F_NEW");
    const create = calls[1];
    expect(create.url).toContain("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true");
    expect(JSON.parse(String(create.init!.body))).toEqual({
      name: "2026-03-07 District Event",
      mimeType: "application/vnd.google-apps.folder",
      parents: ["PARENT_FOLDER"],
    });
    expect(await env.DB.prepare("SELECT slip_folder_id FROM events WHERE id = ?1").bind(ev.id).first("slip_folder_id")).toBe("F_NEW");
  });

  it("explains permission problems", async () => {
    const ev = await event();
    mockFetch(() => json({ error: { message: "File not found: PARENT_FOLDER" } }, 404));
    await expect(ensureEventFolder(env, cfg, ev)).rejects.toThrow(/Content manager/);
  });

  it("uploads with a multipart/related body", async () => {
    const calls = mockFetch(() => json({ id: "FILE1" }));
    const bytes = new Uint8Array([0xff, 0xd8, 0x00, 0x01, 0x02]);
    expect(await uploadToDrive(env, "F1", "Sam - 2026-03-01 (1/1).jpg", "image/jpeg", bytes.buffer)).toBe("FILE1");
    const { url, init } = calls[0];
    expect(url).toContain("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true");
    expect(init!.method).toBe("POST");
    const ct = new Headers(init!.headers).get("content-type")!;
    const boundary = /^multipart\/related; boundary=(.+)$/.exec(ct)![1];
    expect(new Headers(init!.headers).get("authorization")).toBe("Bearer test-token");
    const body = init!.body as Uint8Array;
    const text = new TextDecoder("latin1").decode(body);
    expect(text.startsWith(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`)).toBe(true);
    expect(text).toContain(JSON.stringify({ name: "Sam - 2026-03-01 (1/1).jpg", parents: ["F1"], mimeType: "image/jpeg" }));
    expect(text).toContain(`--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`);
    expect(text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
    // raw bytes are embedded unchanged
    const idx = text.indexOf("image/jpeg\r\n\r\n") + "image/jpeg\r\n\r\n".length;
    expect([...body.slice(idx, idx + 5)]).toEqual([0xff, 0xd8, 0x00, 0x01, 0x02]);
  });

  it("adds the Shared Drive hint on 403 uploads", async () => {
    mockFetch(() => json({ error: { message: "Insufficient permissions" } }, 403));
    await expect(uploadToDrive(env, "F1", "a.jpg", "image/jpeg", new ArrayBuffer(1))).rejects.toThrow(
      /Add the service account to the Shared Drive as Content manager/,
    );
  });
});
