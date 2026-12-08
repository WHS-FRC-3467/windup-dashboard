/**
 * Admin corrections to a placed order (#38), on Tracking and History:
 * "Edit order…" (PATCH /orders/:id: order number, date, amounts, notes), "Undo Mark ordered"
 * (POST /orders/:id/unplace: back to the vendor's cart) and cancelling one line
 * (POST /items/:id/cancel: its estimate comes off the order's subtotal and total).
 * Only admins see these; the server checks again.
 */
import { useId, useState } from "react";
import type { OrderDto, PlaceOrder, PurchasesMeta } from "../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../api";
import { ErrorBox } from "../../components";
import { dayStart, isoDay } from "../../format";
import { centsToInput, money, parseDollars } from "./logic";
import { API, Modal, MoneyField } from "./shared";

type Flash = (tone: "good" | "bad" | "warn", text: string) => void;
type Item = OrderDto["items"][number];

/** "Edit order…" and, for orders marked ordered from a cart, "Undo Mark ordered". Admins only. */
export function OrderAdminActions({ o, meta, onChange, onRemoved, flash }: { o: OrderDto; meta: PurchasesMeta; onChange: (o: OrderDto) => void; onRemoved: () => void; flash: Flash }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!meta.canApprove || o.status === "cart") return null;
  const canUndo = o.origin === "cart" && o.status === "ordered";

  const undo = async () => {
    const ok = confirm(
      `Undo "Mark ordered" for this ${o.vendorName} order${o.vendorOrderNo ? ` #${o.vendorOrderNo}` : ""}?\n\n` +
        `Its parts go back to the ${o.vendorName} cart (joined with the cart already open for ${o.vendorName}, if there is one). ` +
        `The order number, date, amounts, spending account and Needs review mark are cleared, and its spending counts as committed again. ` +
        `Quantities stay as ordered, and receipts stay with the parts.\n\n` +
        `This isn't possible once anything on it was received, or while it has tracking numbers (remove them first).`,
    );
    if (!ok) return;
    setBusy(true);
    try {
      const cart = await api<OrderDto>(`${API}/orders/${encodeURIComponent(o.id)}/unplace`, { method: "POST", body: {} });
      flash("good", cart.id === o.id ? `Back in the ${o.vendorName} cart. Find it on the Carts tab.` : `Back in the ${o.vendorName} cart, together with the parts already there. Find it on the Carts tab.`);
      onRemoved();
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="btn-row">
        <button type="button" className="btn btn-small" aria-haspopup="dialog" disabled={busy} onClick={() => setEditing(true)}>
          Edit order…
        </button>
        {canUndo && (
          <button type="button" className="btn btn-small btn-danger-outline" disabled={busy} onClick={() => void undo()}>
            Undo Mark ordered
          </button>
        )}
      </div>
      {editing && (
        <EditOrderForm
          o={o}
          onCancel={() => setEditing(false)}
          onSaved={(n) => {
            setEditing(false);
            onChange(n);
            flash("good", "Order updated.");
          }}
        />
      )}
    </>
  );
}

/** The "Edit order" popup, like "Mark ordered": only fields that changed are sent. */
function EditOrderForm({ o, onCancel, onSaved }: { o: OrderDto; onCancel: () => void; onSaved: (o: OrderDto) => void }) {
  const uid = useId();
  const sumNow = (o.subtotalCents ?? o.estimatedCents) + (o.shippingCents ?? 0) + (o.taxCents ?? 0);
  // The total box starts blank (follows the amounts) unless the recorded total differs from their sum.
  const init = {
    orderNo: o.vendorOrderNo ?? "",
    date: o.placedAt ? isoDay(o.placedAt) : "",
    subtotal: centsToInput(o.subtotalCents),
    shipping: centsToInput(o.shippingCents),
    tax: centsToInput(o.taxCents),
    total: o.totalCents !== null && o.totalCents !== sumNow ? centsToInput(o.totalCents) : "",
    notes: o.notes ?? "",
  };
  const [v, setV] = useState(init);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const set = (k: keyof typeof init) => (x: string) => setV((cur) => ({ ...cur, [k]: x }));

  const sub = parseDollars(v.subtotal);
  const computed = (sub ?? o.estimatedCents) + (parseDollars(v.shipping) ?? 0) + (parseDollars(v.tax) ?? 0);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    for (const [label, raw] of [
      ["Subtotal", v.subtotal],
      ["Shipping", v.shipping],
      ["Tax", v.tax],
      ["Total", v.total],
    ] as const) {
      if (raw.trim() && parseDollars(raw) === null) return setProblem(`${label} isn't a dollar amount.`);
    }
    const body: PlaceOrder = {};
    if (v.orderNo.trim() !== init.orderNo) body.vendorOrderNo = v.orderNo.trim() || null;
    if (v.date && v.date !== init.date) body.placedAt = dayStart(v.date) + 12 * 3_600_000;
    if (v.notes.trim() !== init.notes.trim()) body.notes = v.notes.trim() || null;
    if ((["subtotal", "shipping", "tax", "total"] as const).some((k) => v[k].trim() !== init[k])) {
      body.subtotalCents = parseDollars(v.subtotal);
      body.shippingCents = parseDollars(v.shipping);
      body.taxCents = parseDollars(v.tax);
      body.totalCents = parseDollars(v.total);
    }
    if (!Object.keys(body).length) return onCancel();
    setBusy(true);
    setProblem(null);
    try {
      onSaved(await api<OrderDto>(`${API}/orders/${encodeURIComponent(o.id)}`, { method: "PATCH", body }));
    } catch (err) {
      setProblem(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Modal labelledBy={`${uid}-h`} onClose={() => !busy && onCancel()}>
      <form onSubmit={submit}>
        <h2 id={`${uid}-h`}>Edit the {o.vendorName} order</h2>
        <p className="muted small">Fix what was entered when it was marked ordered. Spending uses the total, spread over the items.</p>
        <div className="grid-2">
          <div className="field">
            <label htmlFor={`${uid}-no`}>Order number</label>
            <input id={`${uid}-no`} type="text" maxLength={80} value={v.orderNo} onChange={(e) => set("orderNo")(e.target.value)} autoFocus />
          </div>
          <div className="field">
            <label htmlFor={`${uid}-date`}>Order date</label>
            <input id={`${uid}-date`} type="date" value={v.date} onChange={(e) => set("date")(e.target.value)} />
          </div>
        </div>
        <div className="pu-money-grid">
          <MoneyField label="Subtotal ($)" value={v.subtotal} onChange={set("subtotal")} placeholder={centsToInput(o.estimatedCents)} hint={`Blank = items' estimate (${money(o.estimatedCents)})`} />
          <MoneyField label="Shipping ($)" value={v.shipping} onChange={set("shipping")} />
          <MoneyField label="Tax ($)" value={v.tax} onChange={set("tax")} />
          <MoneyField label="Total ($)" value={v.total} onChange={set("total")} placeholder={centsToInput(computed)} hint="Blank = subtotal + shipping + tax" />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-notes`}>Notes (optional)</label>
          <input id={`${uid}-notes`} type="text" maxLength={2000} value={v.notes} onChange={(e) => set("notes")(e.target.value)} />
        </div>
        {problem && <ErrorBox message={problem} />}
        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? "Saving…" : "Save changes"}
          </button>
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Can this line of a placed order be cancelled? (Ordered, nothing of it arrived.) */
export const canCancelLine = (o: OrderDto, i: Item) => (o.status === "ordered" || o.status === "received") && i.status === "ordered" && i.receivedQty === 0;

/** Admins: cancel one line of a placed order (the vendor dropped it), after a confirm. */
export function CancelLineButton({ o, i, onChange, flash }: { o: OrderDto; i: Item; onChange: (o: OrderDto) => void; flash: Flash }) {
  const [busy, setBusy] = useState(false);
  const cancel = async () => {
    const last = o.items.filter((x) => x.status !== "cancelled").length <= 1;
    const ok = confirm(
      `Cancel ${i.name} (${i.qty} × ${money(i.unitPriceCents)}) on this ${o.vendorName} order?\n\n` +
        `It's marked cancelled${i.requesterName ? ` for ${i.requesterName}` : ""}, and ${money(i.lineCents)} comes off the order's subtotal and total. ` +
        `If the store refunded a different amount, use Edit order afterwards.` +
        (last ? `\n\nIt's the last part on the order, so the whole order is cancelled and no longer counts as spent.` : ""),
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api(`${API}/items/${encodeURIComponent(i.id)}/cancel`, { method: "POST", body: {} });
      onChange(await api<OrderDto>(`${API}/orders/${encodeURIComponent(o.id)}`));
      flash("good", `${i.name} cancelled.`);
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className="btn btn-xs btn-ghost danger" disabled={busy} onClick={() => void cancel()} aria-label={`Cancel ${i.name}`}>
      Cancel line
    </button>
  );
}
