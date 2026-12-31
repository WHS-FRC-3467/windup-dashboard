import { useState } from "react";
import type { PurchasesMeta, ReminderSent } from "../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../api";
import { plural } from "./logic";
import { API } from "./shared";

/** Admins: DM the people under Settings → Approval reminders what waits for approval or in a cart, now. */
export function ReminderButton({ meta, flash }: { meta: PurchasesMeta; flash: (tone: "good" | "bad" | "warn", text: string) => void }) {
  const [busy, setBusy] = useState(false);
  if (!meta.canApprove) return null;
  const send = async () => {
    if (!confirm("Send a Slack reminder now? It lists everything waiting for approval and every cart not ordered yet.")) return;
    setBusy(true);
    try {
      const r = await api<ReminderSent>(`${API}/reminders/send`, { method: "POST" });
      const left = r.notLinked ? ` ${plural(r.notLinked, "other recipient")} skipped: no Slack account linked.` : "";
      flash(r.notLinked ? "warn" : "good", `Reminder on its way to ${r.to.join(", ")}: ${plural(r.toApprove, "item")} to approve, ${plural(r.carts, "cart")} to order.${left}`);
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <p className="no-print">
      <button type="button" className="btn btn-small" onClick={send} disabled={busy}>
        {busy ? "Sending…" : "Send Slack reminder"}
      </button>
    </p>
  );
}
