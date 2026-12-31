/** DMs to the people who approve and order parts (purchases.reminders): new requests and stale items. */
import { describe, it, expect } from "vitest";
import { DateTime } from "luxon";
import { makeEnv } from "./helpers/d1";
import { countCalls } from "./helpers/count";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { parseConfigYaml } from "../src/config/schema";
import { peopleInYaml, withoutPeople } from "../src/config/people";
import { createRequest, decideRequest, withdrawRequest } from "../src/apps/purchases/ops";
import { purchasesApi } from "../src/apps/purchases/api";
import { notifyRequesters } from "../src/apps/purchases/notify";
import { announceNewRequests, NEW_REQUEST_WINDOW_MS, remindStale, sendReminderNow } from "../src/apps/purchases/reminders";

const APPROVER = testConfig().access.admins[0];
const DAY = 86_400_000;
const student = { kind: "slack" as const, id: "U01", name: "Sam <S>", role: "student" as const };
const approver = { kind: "google" as const, id: APPROVER, name: "Ada", role: "admin" as const };

const yaml = (reminders: string, on = false) => `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
purchases:
  send_messages: ${on}
  reminders: ${reminders}
`;

async function world(reminders: string, on = false) {
  const text = yaml(reminders, on);
  const parsed = parseConfigYaml(text);
  if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
  const cfg = parsed.config;
  const env: any = makeEnv();
  await seedConfig(env, text);
  await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES ('UAPP', 'ada', 'Ada', ?1, 0, 0, 1)").bind(APPROVER).run();
  const item = (name: string) => ({ vendorKey: "other", storeName: "Lowes", source: "manual" as const, name, unitPriceCents: 100, qty: 2 });
  const request = (names: string[], actor: any = student, extra: object = {}) => createRequest(env, cfg, actor, { items: names.map(item), ...extra }, { verifyPrices: false });
  const dms = async () => (await env.DB.prepare("SELECT user_id, text FROM dm_outbox ORDER BY id").all()).results as { user_id: string; text: string }[];
  const age = (id: string, at: number) => env.DB.prepare("UPDATE purchase_items SET updated_at = ?2 WHERE request_id = ?1").bind(id, at).run();
  return { env, cfg, request, dms, age };
}

const PEOPLE = `people: [${APPROVER}]`;

describe("purchases.reminders config", () => {
  it("defaults: nobody, new requests on, stale off", () => {
    expect(testConfig().purchases.reminders).toEqual({ people: [], new_requests: true, stale: false, stale_days: 3 });
  });

  it("keeps the recipients out of the committed YAML", () => {
    const text = "purchases:\n  reminders:\n    people: [p@x.org]\n    stale: true\n";
    expect(peopleInYaml(text).purchase_reminders).toEqual(["p@x.org"]);
    expect(withoutPeople(text)).not.toContain("@x.org");
    expect(withoutPeople(text)).toContain("stale: true");
  });
});

describe("new requests", () => {
  it("sends one DM for the requests since the last run, and never repeats one", async () => {
    const w = await world(`{ ${PEOPLE} }`);
    await w.request(["Belt", "Pulley"], student, { priority: "urgent", neededBy: "2027-01-15" });
    await w.request(["Bolts"], student, { title: "Swerve spares" });
    expect(await announceNewRequests(w.env, w.cfg)).toBe(1);
    const [dm] = await w.dms();
    expect(dm.user_id).toBe("UAPP");
    expect(dm.text).toContain("2 new part requests");
    expect(dm.text).toContain("Belt and 1 more from Sam &lt;S&gt;, needed by 2027-01-15 (urgent)");
    expect(dm.text).toContain("Swerve spares (1 item)");
    expect(dm.text).toContain("/purchases/approvals");
    expect(await announceNewRequests(w.env, w.cfg)).toBe(0);
    await w.request(["Chain"]);
    expect(await announceNewRequests(w.env, w.cfg)).toBe(1);
    expect((await w.dms())[1].text).not.toContain("Belt");
  });

  it("skips the recipient's own requests, and ones decided, withdrawn or old", async () => {
    const w = await world(`{ ${PEOPLE} }`);
    await w.request(["Own"], approver);
    await w.request(["Own in Slack"], { ...student, id: "UAPP" });
    await decideRequest(w.env, approver, await w.request(["Decided"]), "approve");
    await withdrawRequest(w.env, student, await w.request(["Withdrawn"]));
    const old = await w.request(["Old"]);
    await w.env.DB.prepare("UPDATE purchase_requests SET created_at = ?2 WHERE id = ?1").bind(old, Date.now() - NEW_REQUEST_WINDOW_MS - 1000).run();
    expect(await announceNewRequests(w.env, w.cfg)).toBe(0);
    expect(await w.dms()).toEqual([]);
  });

  it("does nothing, without a query, when the option is off or nobody is listed", async () => {
    for (const w of [await world(`{ ${PEOPLE}, new_requests: false }`), await world("{}")]) {
      await w.request(["Belt"]);
      const c = countCalls(w.env);
      expect(await announceNewRequests(w.env, w.cfg)).toBe(0);
      expect(c.d1).toBe(0);
      c.restore();
    }
  });

  it("waits for a Slack account instead of losing the request", async () => {
    const w = await world(`{ ${PEOPLE} }`);
    await w.env.DB.prepare("UPDATE slack_users SET deleted = 1").run();
    await w.request(["Belt"]);
    expect(await announceNewRequests(w.env, w.cfg)).toBe(0);
    await w.env.DB.prepare("UPDATE slack_users SET deleted = 0").run();
    expect(await announceNewRequests(w.env, w.cfg)).toBe(1);
  });

  it("uses the same few D1 round trips for 1 request as for 20", async () => {
    const trips = async (n: number) => {
      const w = await world(`{ ${PEOPLE} }`);
      for (let k = 0; k < n; k++) await w.request([`Part ${k}`]);
      const c = countCalls(w.env);
      await announceNewRequests(w.env, w.cfg);
      c.restore();
      return c.d1;
    };
    const one = await trips(1);
    expect(await trips(20)).toBe(one);
    expect(one).toBeLessThanOrEqual(6);
  });
});

describe("the requester-message switch", () => {
  it("does not hold back approver reminders, and they never open DMs to requesters", async () => {
    const off = await world(`{ ${PEOPLE} }`, false);
    const id = await off.request(["Belt"]);
    expect(await announceNewRequests(off.env, off.cfg)).toBe(1);
    const items = await decideRequest(off.env, approver, id, "approve");
    expect(await notifyRequesters(off.env, approver, items, "approved")).toBe(0);
    expect((await off.dms()).map((d) => d.user_id)).toEqual(["UAPP"]);

    const on = await world("{}", true);
    const theirs = await decideRequest(on.env, approver, await on.request(["Belt"]), "approve");
    expect(await notifyRequesters(on.env, approver, theirs, "approved")).toBe(1);
    expect((await on.dms()).map((d) => d.user_id)).toEqual(["U01"]);
  });
});

describe("stale items", () => {
  const STALE = `{ ${PEOPLE}, stale: true, stale_days: 3 }`;
  const at = (day: number, hour: number) => DateTime.fromObject({ year: 2027, month: 1, day, hour }, { zone: testConfig().timezone }).toMillis();

  it("is off by default, and sends to nobody while nobody is listed", async () => {
    for (const w of [await world(`{ ${PEOPLE} }`), await world("{ stale: true }")]) {
      await w.age(await w.request(["Belt"]), at(1, 9));
      expect(await remindStale(w.env, w.cfg, at(20, 10))).toBe(0);
    }
  });

  it("lists stale approvals and carts, once a day after 9 AM", async () => {
    const w = await world(STALE);
    await w.age(await w.request(["Belt"]), at(1, 9));
    const carted = await w.request(["Bolts", "Nuts"]);
    await decideRequest(w.env, approver, carted, "approve");
    await w.age(carted, at(5, 9));
    await w.age(await w.request(["Fresh"]), at(9, 9));
    expect(await remindStale(w.env, w.cfg, at(10, 8))).toBe(0);
    expect(await remindStale(w.env, w.cfg, at(10, 10))).toBe(1);
    expect(await remindStale(w.env, w.cfg, at(10, 11))).toBe(0);
    const [dm] = await w.dms();
    expect(dm.user_id).toBe("UAPP");
    expect(dm.text).toContain("2 × Belt for Sam &lt;S&gt;, 9 days");
    expect(dm.text).toContain("Lowes cart: 2 items, oldest 5 days");
    expect(dm.text).not.toContain("Fresh");
  });

  it("repeats after stale_days, or sooner when another item goes stale", async () => {
    const w = await world(STALE);
    await w.age(await w.request(["Belt"]), at(1, 9));
    const sentOn: number[] = [];
    for (let d = 10; d <= 16; d++) if (await remindStale(w.env, w.cfg, at(d, 9) + (d % 2) * 300_000)) sentOn.push(d);
    expect(sentOn).toEqual([10, 13, 16]);
    await w.age(await w.request(["Chain"]), at(14, 12)); // stale from the 17th at noon
    expect(await remindStale(w.env, w.cfg, at(17, 9))).toBe(0);
    expect(await remindStale(w.env, w.cfg, at(18, 9))).toBe(1);
  });

  it("an item exactly at the limit, or changed since, is not stale", async () => {
    const w = await world(STALE);
    await w.age(await w.request(["Belt"]), at(7, 9));
    expect(await remindStale(w.env, w.cfg, at(10, 9))).toBe(0);
    const w2 = await world(STALE);
    const id = await w2.request(["Belt"]);
    await w2.age(id, at(1, 9));
    await decideRequest(w2.env, approver, id, "approve"); // the clock restarts now
    const row = (await w2.env.DB.prepare("SELECT updated_at FROM purchase_items").first()) as { updated_at: number };
    expect(await remindStale(w2.env, w2.cfg, row.updated_at + 2 * DAY)).toBe(0);
  });
});

describe("manual reminder", () => {
  it("lists everything waiting, however new, with both automatic reminders off", async () => {
    const w = await world(`{ ${PEOPLE}, new_requests: false }`);
    await w.request(["Belt", "x".repeat(200)]);
    await decideRequest(w.env, approver, await w.request(["Bolts"]), "approve");
    expect(await sendReminderNow(w.env, w.cfg)).toEqual({ to: ["Ada"], notLinked: 0, toApprove: 2, carts: 1 });
    // Only the recipient: not the student whose parts are listed.
    expect((await w.dms()).map((d) => d.user_id)).toEqual(["UAPP"]);
    const [dm] = await w.dms();
    expect(dm.text).toContain("To approve (2)");
    expect(dm.text).toContain("2 × Belt for Sam &lt;S&gt;, less than a day");
    expect(dm.text).toContain("Lowes cart: 1 item");
    expect(dm.text).not.toContain("x".repeat(61));
  });

  it("stays under Slack's 3,000 characters per block with many long names", async () => {
    const w = await world(`{ ${PEOPLE} }`);
    await w.request(Array.from({ length: 30 }, (_, k) => `${k} ${"&".repeat(20)}${"n".repeat(100)}`), { ...student, name: "N".repeat(80) });
    expect((await sendReminderNow(w.env, w.cfg)).toApprove).toBe(30);
    expect((await w.dms())[0].text.length).toBeLessThan(3000);
  });

  it("says why nothing was sent", async () => {
    const code = async (w: Awaited<ReturnType<typeof world>>) => sendReminderNow(w.env, w.cfg).then(() => "sent", (e) => e.code);
    expect(await code(await world("{}"))).toBe("no_recipients");
    const w = await world(`{ ${PEOPLE} }`);
    expect(await code(w)).toBe("nothing_waiting");
    await w.env.DB.prepare("UPDATE slack_users SET deleted = 1").run();
    expect(await code(w)).toBe("no_slack_account");
    expect(await w.dms()).toEqual([]);
  });

  it("is for admins only", async () => {
    const w = await world(`{ ${PEOPLE} }`);
    await w.request(["Belt"]);
    const post = async (email: string) => {
      await w.env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?1, 'X', ?2, ?3)").bind(email, Date.now(), Date.now() + DAY).run();
      return (await purchasesApi.request("/reminders/send", { method: "POST", headers: { cookie: `att_dash=${email}` } }, w.env)).status;
    };
    expect(await post(testConfig().access.viewers[0])).toBe(403);
    expect(await w.dms()).toEqual([]);
    expect(await post(APPROVER)).toBe(200);
    expect(await w.dms()).toHaveLength(1);
  });
});
