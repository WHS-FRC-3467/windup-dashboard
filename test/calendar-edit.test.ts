import { describe, it, expect, vi, afterEach } from "vitest";
import { cancelledDescription, cancelledTitle, restoredDescription, stripCancelledPrefix, calendarEditsOn } from "../src/google/calendarEdit";
import { getGoogleAccessToken } from "../src/google/auth";
import { parseConfigYaml } from "../src/config/schema";
import { TEST_CONFIG_YAML } from "./helpers/config";

describe("calendar cancel marks", () => {
  it("prefixes the title once and strips it again", () => {
    expect(cancelledTitle("Team Meeting")).toBe("❌ CANCELLED: Team Meeting");
    expect(cancelledTitle("❌ CANCELLED: Team Meeting")).toBe("❌ CANCELLED: Team Meeting");
    expect(stripCancelledPrefix("❌ CANCELLED: Team Meeting")).toBe("Team Meeting");
    expect(stripCancelledPrefix("Team Meeting")).toBe("Team Meeting");
  });

  it("round-trips plain, HTML and empty descriptions", () => {
    for (const d of ["Bring safety glasses.\nPizza after.", "<b>Bring</b> safety glasses<br>Pizza after", ""]) {
      for (const reason of ["Snow day", null]) {
        const c = cancelledDescription(d, reason);
        expect(c.startsWith("❌ Cancelled in Windup Dashboard")).toBe(true);
        if (reason) expect(c).toContain("Snow day");
        expect(restoredDescription(c)).toBe(d);
      }
    }
    expect(cancelledDescription("Pizza", "Snow day")).toBe("❌ Cancelled in Windup Dashboard: Snow day\n\nPizza");
    expect(cancelledDescription("<p>Pizza</p>", "<b>Snow</b>")).toBe("❌ Cancelled in Windup Dashboard: &lt;b&gt;Snow&lt;/b&gt;<br><br><p>Pizza</p>");
  });

  it("replaces an older note instead of stacking them", () => {
    const twice = cancelledDescription(cancelledDescription("Pizza", "Snow day"), "Power outage");
    expect(twice).toBe("❌ Cancelled in Windup Dashboard: Power outage\n\nPizza");
  });

  it("leaves descriptions without our note alone", () => {
    expect(restoredDescription("Cancelled? No.")).toBe("Cancelled? No.");
    expect(restoredDescription(null)).toBe("");
  });
});

describe("calendar_edits config", () => {
  it("is off by default and needs act_as when on", () => {
    const parse = (y: string) => {
      const r = parseConfigYaml(y);
      if (!r.ok) throw new Error(r.errors.join("; "));
      return r.config;
    };
    expect(calendarEditsOn(parse(TEST_CONFIG_YAML))).toBe(false);
    expect(() => parse(`${TEST_CONFIG_YAML}\ncalendar_edits: { enabled: true }\n`)).toThrow(/act_as/);
    expect(calendarEditsOn(parse(`${TEST_CONFIG_YAML}\ncalendar_edits: { enabled: true, act_as: admin@team3467.org }\n`))).toBe(true);
  });
});

describe("service account tokens", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("acts as a user (sub claim) only when asked, with separate cached tokens", async () => {
    const kp = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
    const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
    const env = { GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "bot@proj.iam.gserviceaccount.com", private_key: pem }) } as any;

    const claims: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const assertion = new URLSearchParams(init.body as string).get("assertion")!;
        claims.push(JSON.parse(Buffer.from(assertion.split(".")[1], "base64url").toString()));
        return new Response(JSON.stringify({ access_token: `tok${claims.length}`, expires_in: 3600 }));
      }),
    );
    const scope = ["https://www.googleapis.com/auth/calendar.events"];
    const plain = await getGoogleAccessToken(env, scope);
    const asAdmin = await getGoogleAccessToken(env, scope, "admin@team3467.org");
    expect(plain).not.toBe(asAdmin);
    expect(claims[0].sub).toBeUndefined();
    expect(claims[1]).toMatchObject({ iss: "bot@proj.iam.gserviceaccount.com", sub: "admin@team3467.org", scope: scope[0] });
    // cached per subject
    expect(await getGoogleAccessToken(env, scope, "admin@team3467.org")).toBe(asAdmin);
    expect(claims).toHaveLength(2);
  });
});
