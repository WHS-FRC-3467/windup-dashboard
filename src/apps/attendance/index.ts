/**
 * Windup Attendance: calendar → Slack RSVP posts, reminders,
 * response locks, permission slips and QR check-in.
 *
 * Its code still lives in the original folders (src/slack, src/jobs, src/slips, src/checkin,
 * src/api); this manifest is how the hub wires it up. Its dashboard JSON API stays at /api/*
 * (no /api/attendance prefix) so existing URLs keep working.
 */
import type { HubApp, SlackActionHandler } from "../types";
import type { RsvpStatus } from "../../db/types";
import { ACTION_ATTEND, ACTION_DECLINE } from "../../slack/blocks";
import { handleRsvpClick } from "../../slack/rsvpClick";
import { runRsvpReminders } from "../../slack/jobs";
import { handleSlipSubmission, openSlipModal, runSlipReminders } from "../../slips/index";
import { SLIP_MODAL_CALLBACK, SLIP_UPLOAD_ACTION } from "../../slips/ids";
import { publishDueEvents } from "../../jobs/publish";
import { refreshLockedPosts } from "../../jobs/locks";
import { attendanceMcpTools } from "./mcp";

const rsvp =
  (status: RsvpStatus): SlackActionHandler =>
  ({ env, payload, action, userId }) =>
    handleRsvpClick(env, payload, String(action.value), userId, status);

export const attendanceApp: HubApp = {
  id: "attendance",
  name: "Windup Attendance",
  mcpTools: attendanceMcpTools,
  slack: {
    // Original (unprefixed) ids: posts already in Slack carry them.
    actions: {
      [ACTION_ATTEND]: rsvp("attending"),
      [ACTION_DECLINE]: rsvp("not_attending"),
      [SLIP_UPLOAD_ACTION]: ({ env, payload, action, userId }) => openSlipModal(env, payload.trigger_id, String(action.value), userId),
    },
    views: {
      [SLIP_MODAL_CALLBACK]: ({ env, ctx, payload }) => handleSlipSubmission(env, ctx, payload),
    },
  },
  jobs: [
    {
      name: "publish",
      needsConfig: true,
      async run({ env, cfg, now, summary }) {
        summary.publish = await publishDueEvents(env, cfg!, now);
      },
    },
    {
      name: "response-locks",
      needsConfig: true,
      async run({ env, cfg, now, summary }) {
        summary.locksRefreshed = await refreshLockedPosts(env, cfg!, now.getTime());
      },
    },
    { name: "rsvp-reminders", run: async ({ env, now }) => void (await runRsvpReminders(env, now)) },
    { name: "slip-reminders", run: async ({ env, now }) => void (await runSlipReminders(env, now)) },
  ],
};
