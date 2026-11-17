// Generates demo data for LOCAL development only:  npm run db:seed:local
// Writes .wrangler/seed-demo.sql and applies it to the local D1 database.
// Also creates a dashboard session for admin@team3467.org; set the cookie printed at the end.
import { DateTime } from "luxon";
import { writeFileSync, mkdirSync } from "node:fs";
import { execSync } from "node:child_process";

const tz = "America/New_York";
const now = Date.now();
const t = (iso) => DateTime.fromISO(iso, { zone: tz }).toMillis();
const q = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const insert = (table, row) => `INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.values(row).map(q).join(",")});`;

const CAL = "c_22c32bfaa6f2de88588a11344c0a26c31ff11d551d82534087b3ee07073210a6@group.calendar.google.com";
const WHS = "Windham High School, 64 London Bridge Rd, Windham, NH 03087";
const sql = [
  "DELETE FROM slip_log; DELETE FROM response_log; DELETE FROM responses; DELETE FROM checkins; DELETE FROM slips; DELETE FROM events;",
  "DELETE FROM slack_users; DELETE FROM usergroups; DELETE FROM usergroup_members; DELETE FROM sessions WHERE id = 'demo-admin-session';",
];

const students = [
  ["U01", "Avery Chen"], ["U02", "Jordan Patel"], ["U03", "Sam Rivera"], ["U04", "Riley Brooks"],
  ["U05", "Morgan Lee"], ["U06", "Casey Nguyen"], ["U07", "Taylor Kim"], ["U08", "Drew Murphy"],
];
for (const [id, name] of students) {
  sql.push(insert("slack_users", { user_id: id, name: name.toLowerCase().replace(" ", "."), real_name: name, display_name: name.split(" ")[0], email: `${name.split(" ")[0].toLowerCase()}@students.example`, avatar_url: null, is_bot: 0, deleted: 0, updated_at: now }));
  sql.push(insert("usergroup_members", { usergroup_id: "S0000STUDENTS", user_id: id }));
}
sql.push(insert("usergroups", { id: "S0000STUDENTS", handle: "students", name: "Students", updated_at: now }));

const ev = (id, o) =>
  sql.push(insert("events", {
    id, calendar_id: CAL, gcal_event_id: `demo_${id}`, description: null, all_day: 0, html_link: "https://calendar.google.com/", status: "scheduled",
    channel_id: null, message_ts: null, published_at: null, fingerprint: null, change_note: null, slip_folder_id: null, created_at: now, updated_at: now, ...o,
  }));

ev("ev-oct29", { type_id: "meeting", title: "Team Meeting - WHS", location: WHS, start_at: t("2026-10-29T18:00"), end_at: t("2026-10-29T20:00"), channel_id: "C0000MEETING", message_ts: "1.1", published_at: t("2026-10-25T18:00") });
ev("ev-nov4", { type_id: "meeting", title: "Team Meeting - WHS", location: WHS, start_at: t("2026-11-04T18:00"), end_at: t("2026-11-04T20:00"), channel_id: "C0000MEETING", message_ts: "1.2", published_at: t("2026-11-01T18:00") });
ev("ev-nov10", { type_id: "meeting", title: "Team Meeting - WHS", location: WHS, start_at: t("2026-11-10T18:00"), end_at: t("2026-11-10T20:00"), channel_id: "C0000MEETING", message_ts: "1.3", published_at: t("2026-11-01T18:00"), change_note: "Time changed (was Tue, Nov 10 · 6:30 – 8:30 PM)" });
ev("ev-nov3", { type_id: "meeting", title: "Team Meeting - WHS", location: WHS, start_at: t("2026-11-03T18:00"), end_at: t("2026-11-03T20:00"), channel_id: "C0000MEETING", message_ts: "1.4", published_at: t("2026-11-01T18:00"), status: "cancelled", change_note: "Elections" });
ev("ev-riverrage", { type_id: "competition", title: "River Rage Offseason Event", location: "Manchester Memorial High School, 1 Crusader Way, Manchester, NH", start_at: t("2026-10-24T00:00"), end_at: t("2026-10-25T00:00"), all_day: 1, channel_id: "C0000COMPETE", message_ts: "2.1", published_at: t("2026-10-03T09:00"), slip_folder_id: "demo-folder" });
ev("ev-district", { type_id: "competition", title: "NE District Championship", location: "Eastern States Exposition, West Springfield, MA", start_at: t("2027-04-14T00:00"), end_at: t("2027-04-18T00:00"), all_day: 1 });
ev("ev-kickoff", { type_id: "outreach", title: "Season Kickoff", location: WHS, start_at: t("2027-01-09T10:00"), end_at: t("2027-01-09T14:00") });

const respond = (eventId, userId, status, at, previous = null, source = "channel") => {
  sql.push(`INSERT INTO responses (event_id,user_id,status,first_responded_at,responded_at) VALUES (${q(eventId)},${q(userId)},${q(status)},${at},${at})
            ON CONFLICT(event_id,user_id) DO UPDATE SET status=excluded.status, responded_at=excluded.responded_at;`);
  sql.push(insert("response_log", { event_id: eventId, user_id: userId, action: status, previous, at, source, late: 0, rejected: 0 }));
};
const h = 3_600_000;
// Oct 29 meeting: mostly attended
for (const u of ["U01", "U02", "U03", "U04", "U05", "U06"]) respond("ev-oct29", u, "attending", t("2026-10-26T19:00") + Math.random() * 20 * h);
respond("ev-oct29", "U07", "not_attending", t("2026-10-27T08:00"));
for (const u of ["U01", "U02", "U03", "U05", "U06"]) sql.push(insert("checkins", { event_id: "ev-oct29", user_id: u, checked_in_at: t("2026-10-29T17:55") + Math.random() * 0.3 * h, method: "qr", late: 0, by_email: null }));
sql.push(insert("checkins", { event_id: "ev-oct29", user_id: "U04", checked_in_at: t("2026-10-29T18:25"), method: "qr", late: 1, by_email: null }));
// Today's meeting: a change of answer
respond("ev-nov4", "U01", "attending", t("2026-11-01T18:20"));
respond("ev-nov4", "U02", "attending", t("2026-11-01T19:05"));
respond("ev-nov4", "U02", "not_attending", t("2026-11-03T21:40"), "attending");
respond("ev-nov4", "U03", "attending", t("2026-11-02T07:30"));
respond("ev-nov4", "U05", "not_attending", t("2026-11-02T16:00"), null, "reminder_dm");
respond("ev-nov4", "U06", "attending", t("2026-11-03T18:10"), null, "reminder_dm");
// Nov 10
respond("ev-nov10", "U01", "attending", t("2026-11-02T09:00"));
respond("ev-nov10", "U04", "attending", t("2026-11-02T12:00"));
// River Rage: slips + check-ins
for (const u of ["U01", "U02", "U03", "U04", "U05"]) respond("ev-riverrage", u, "attending", t("2026-10-04T12:00") + Math.random() * 48 * h);
respond("ev-riverrage", "U06", "not_attending", t("2026-10-05T10:00"));
sql.push(insert("slips", { event_id: "ev-riverrage", user_id: "U01", status: "verified", drive_file_ids: '["demo-file-1","demo-file-2"]', submitted_at: t("2026-10-08T20:00"), verified_by: "admin@team3467.org", verified_at: t("2026-10-09T18:00"), note: null, updated_at: now }));
sql.push(insert("slips", { event_id: "ev-riverrage", user_id: "U02", status: "submitted", drive_file_ids: '["demo-file-3"]', submitted_at: t("2026-10-12T21:00"), verified_by: null, verified_at: null, note: null, updated_at: now }));
sql.push(insert("slips", { event_id: "ev-riverrage", user_id: "U03", status: "rejected", drive_file_ids: '["demo-file-4"]', submitted_at: t("2026-10-13T21:00"), verified_by: "admin@team3467.org", verified_at: t("2026-10-14T18:00"), note: "Parent signature missing on page 2", updated_at: now }));
for (const u of ["U01", "U02", "U04"]) sql.push(insert("checkins", { event_id: "ev-riverrage", user_id: u, checked_in_at: t("2026-10-24T07:45"), method: "qr", late: 0, by_email: null }));
sql.push(insert("checkins", { event_id: "ev-riverrage", user_id: "U05", checked_in_at: t("2026-10-24T09:10"), method: "manual", late: 0, by_email: "admin@team3467.org" }));

// Permission slip history (Activity page)
const slipLog = (user_id, action, at, o = {}) => sql.push(insert("slip_log", { event_id: "ev-riverrage", user_id, action, files: null, note: null, by_email: null, at, ...o }));
slipLog("U01", "submitted", t("2026-10-08T20:00"), { files: 2 });
slipLog("U01", "verified", t("2026-10-09T18:00"), { by_email: "admin@team3467.org" });
slipLog("U02", "submitted", t("2026-10-12T21:00"), { files: 1 });
slipLog("U03", "submitted", t("2026-10-13T21:00"), { files: 1 });
slipLog("U03", "rejected", t("2026-10-14T18:00"), { note: "Parent signature missing on page 2", by_email: "admin@team3467.org" });

// Local dashboard session for admin@team3467.org
sql.push(insert("sessions", { id: "demo-admin-session", kind: "google", subject: "admin@team3467.org", name: "Demo Admin", created_at: now, expires_at: now + 7 * 86_400_000 }));
// The repo config keeps the access lists empty; make the demo admin an admin in the private store.
sql.push("DELETE FROM private_people;");
sql.push(insert("private_people", { id: 1, people: JSON.stringify({ admins: ["admin@team3467.org"], viewers: [], coordinators: [] }), updated_by: "seed", updated_at: now }));

mkdirSync(".wrangler", { recursive: true });
writeFileSync(".wrangler/seed-demo.sql", sql.join("\n"));
execSync("npx wrangler d1 execute windham-watcher --local --file .wrangler/seed-demo.sql", { stdio: "inherit" });
console.log("\nDemo data loaded. In the browser at http://localhost:8787 set cookie  att_dash=demo-admin-session  (path /).");
