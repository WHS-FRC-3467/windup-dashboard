import { useState } from "react";
import type { OrderDto, PurchasesMeta } from "../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../api";
import { Badge, useApi } from "../../components";
import { fmtDate } from "../../format";
import { money, plural } from "./logic";
import { OrderAccount } from "./OrderDetails";
import { API, ItemName, OrderStatusBadge } from "./shared";

type Flash = (tone: "good" | "bad" | "warn", text: string) => void;

/**
 * Orders recorded or placed (carts marked ordered) through the Claude connector, e.g. from vendor
 * emails, that no admin has checked yet. Shown only while there are any. "Looks right" clears the flag; "Delete" removes the import.
 */
export function NeedsReview({ meta, flash, onChange }: { meta: PurchasesMeta; flash: Flash; onChange: () => void }) {
  const { data, setData } = useApi<OrderDto[]>(`${API}/orders?view=review`);
  const orders = data ?? [];
  if (!orders.length) return null;
  const drop = (id: string) => {
    setData((cur) => (cur ?? []).filter((x) => x.id !== id));
    onChange();
  };
  return (
    <section className="card" aria-labelledby="pu-review-h">
      <h2 id="pu-review-h">Needs review</h2>
      <p className="muted small">
        {plural(orders.length, "order")} to check once: recorded by Claude from email, a cart Claude marked ordered, quantities Claude changed to match a
        confirmation, or an order that looks like one already recorded (same store and total a few days apart).
      </p>
      <ul className="pu-shipments">
        {orders.map((o) => (
          <ReviewRow key={o.id} o={o} meta={meta} flash={flash} onDone={() => drop(o.id)} />
        ))}
      </ul>
    </section>
  );
}

function ReviewRow({ o: initial, meta, flash, onDone }: { o: OrderDto; meta: PurchasesMeta; flash: Flash; onDone: () => void }) {
  const admin = meta.canApprove;
  // Kept here so a newly picked account shows without reloading the list.
  const [o, setO] = useState(initial);
  const [busy, setBusy] = useState(false);
  const id = encodeURIComponent(o.id);
  const run = async (work: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await work();
      flash("good", ok);
      onDone();
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  // The server starts the note with this when the order looks like one already recorded (probableDuplicateNote).
  const dupNote = o.notes?.split("\n").find((l) => l.startsWith("Possible duplicate:")) ?? null;
  const fromEmail = !!o.sourceRef || o.items.some((i) => i.tags.some((t) => t.name === "from-email"));
  const approve = () => run(() => api<OrderDto>(`${API}/orders/${id}/review`, { method: "POST" }), "Marked as checked.");
  const del = () => {
    if (!confirm(`Delete this recorded ${o.vendorName} order (${money(o.totalCents ?? o.estimatedCents)})? This can't be undone.`)) return;
    void run(() => api<{ ok: boolean }>(`${API}/orders/${id}`, { method: "DELETE" }), "Recorded order deleted.");
  };

  return (
    <li className="pu-shipment">
      <details>
        <summary>
          <strong>{o.vendorName}</strong>
          {o.vendorOrderNo ? <span className="muted small"> · order #{o.vendorOrderNo}</span> : null}
          <span className="muted small">
            {" "}
            · {o.placedAt ? fmtDate(o.placedAt) : "no date"} · {plural(o.items.length, "item")} · <span className="pu-money">{money(o.totalCents ?? o.estimatedCents)}</span>
          </span>{" "}
          <span className="badges">
            <OrderStatusBadge status={o.status} />
            {fromEmail && <Badge tone="warn">From email</Badge>}
            {dupNote && <Badge tone="warn">Possible duplicate</Badge>}
            {o.items.some((i) => i.requestedQty !== null) && <Badge tone="warn">Quantities changed</Badge>}
          </span>
        </summary>
        <ul className="pu-plain-list">
          {o.items.map((i) => (
            <li key={i.id} className="pu-review-line">
              <span className="pu-review-qty">{i.qty} ×</span>
              <ItemName i={i} showVendor={false} />
              <span className="muted small pu-review-each">
                {money(i.unitPriceCents)} each
                {i.requestedQty !== null && <Badge tone="warn">Asked for {i.requestedQty}</Badge>}
              </span>
            </li>
          ))}
        </ul>
        {o.shipments.length > 0 && <p className="muted small">Tracking: {o.shipments.map((s) => s.trackingNo).join(", ")}</p>}
        {o.notes && <p className="muted small">{o.notes}</p>}
      </details>
      {dupNote && <p className="small">{dupNote}</p>}
      <OrderAccount o={o} meta={meta} onChange={setO} flash={flash} />
      {admin && (
        <div className="btn-row">
          <button type="button" className="btn btn-small btn-primary" disabled={busy} onClick={approve}>
            Looks right
          </button>
          {o.origin === "past_order" && (
            <button type="button" className="btn btn-small btn-danger-outline" disabled={busy} onClick={del}>
              Delete
            </button>
          )}
        </div>
      )}
    </li>
  );
}
