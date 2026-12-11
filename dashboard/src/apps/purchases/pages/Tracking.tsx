import { useId, useState } from "react";
import type { OrderDto, PurchasesMeta, ShipmentDto, ShipmentStatus } from "../../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { fmtDate, relative } from "../../../format";
import { arrivedEdits, itemsToCome, money, partlyReceived, plural, receivedEdits } from "../logic";
import { NeedsReview } from "../NeedsReview";
import { orderFor, OrderMetaBar } from "../OrderDetails";
import { CancelLineButton, canCancelLine } from "../OrderAdmin";
import { API, AskedFor, ExtLink, FileLinks, ItemName, OrderStatusBadge, SHIP_LABEL, ShipmentBadge, TrackingSwitch, UploadButton, uploadFile, WithMeta } from "../shared";
import { QtyInputs, qtyChanges } from "../QtyInputs";

type Flash = (tone: "good" | "bad" | "warn", text: string) => void;

/** Placed orders on their way: shipments, receiving, receipts. */
export function PurchaseTrackingPage() {
  const { data, error, loading, reload, setData } = useApi<OrderDto[]>(`${API}/orders?view=open`);
  const flash = useFlash();
  const replace = (o: OrderDto) => setData((cur) => (cur ?? []).map((x) => (x.id === o.id ? o : x)));
  const orders = data ?? [];

  return (
    <>
      <PageHeader title="Tracking">
        <TrackingSwitch current="list" />
        <button type="button" className="btn btn-small" onClick={reload} disabled={loading}>
          Refresh
        </button>
      </PageHeader>
      <WithMeta>
        {(meta) => (
          <>
            <p className="muted small">
              Orders placed and not fully received yet. When only part of an order arrives, receive what came: it moves to History and the rest stays here.{" "}
              {meta.trackingAuto ? "Tracking numbers update on their own every couple of hours." : "Automatic tracking is off (no 17TRACK key), so set each shipment's status by hand."}
            </p>
            {flash.node}
            <NeedsReview meta={meta} flash={flash.show} onChange={reload} />
            {error && <ErrorBox message={error} onRetry={reload} />}
            {loading && !data ? (
              <Loading />
            ) : orders.length === 0 && !error ? (
              <div className="empty">Nothing on the way. Orders show up here after an admin marks a cart ordered.</div>
            ) : (
              orders.map((o) => <OrderCard key={o.id} o={o} meta={meta} onChange={replace} onRemoved={() => setData((cur) => (cur ?? []).filter((x) => x.id !== o.id))} flash={flash.show} />)
            )}
          </>
        )}
      </WithMeta>
    </>
  );
}

const STEPS: ShipmentStatus[] = ["info_received", "in_transit", "out_for_delivery", "delivered"];

function ShipmentSteps({ status }: { status: ShipmentStatus }) {
  const at = STEPS.indexOf(status);
  if (status === "exception" || status === "expired" || at < 0) return null;
  return (
    <ol className="pu-steps" aria-label="Shipment progress">
      {STEPS.map((s, k) => (
        <li key={s} className={k <= at ? "pu-step-on" : undefined} aria-current={k === at ? "step" : undefined}>
          {SHIP_LABEL[s]}
        </li>
      ))}
    </ol>
  );
}

export function OrderCard({ o, meta, onChange, onRemoved, flash }: { o: OrderDto; meta: PurchasesMeta; onChange: (o: OrderDto) => void; onRemoved: () => void; flash: Flash }) {
  const uid = useId();
  const admin = meta.canApprove;
  const canTrack = meta.canTrack;
  const id = encodeURIComponent(o.id);
  const [busy, setBusy] = useState(false);

  const call = async (path: string, method: string, body: unknown, ok: string) => {
    setBusy(true);
    try {
      onChange(await api<OrderDto>(path, { method, body }));
      flash("good", ok);
      return true;
    } catch (e) {
      flash("bad", errorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="card pu-order" aria-labelledby={`${uid}-h`}>
      <div className="pu-cart-head">
        <div>
          <h2 id={`${uid}-h`}>
            {o.vendorName}
            {o.vendorOrderNo ? <span className="muted small"> · order #{o.vendorOrderNo}</span> : null}
          </h2>
          <p className="muted small">
            {o.placedAt ? `Ordered ${fmtDate(o.placedAt)}` : "Not placed"}
            {o.placedBy ? ` by ${o.placedBy}` : ""} · {plural(o.items.length, "item")}
            {partlyReceived(o) ? ` (${itemsToCome(o.items).length} still to come)` : ""} · total <span className="pu-money">{money(o.totalCents ?? o.estimatedCents)}</span>
          </p>
        </div>
        <span className="badges">
          {o.origin === "past_order" && <Badge tone="info">Recorded</Badge>}
          {partlyReceived(o) ? <Badge tone="warn">Partly received</Badge> : <OrderStatusBadge status={o.status} />}
        </span>
      </div>
      <OrderMetaBar o={o} meta={meta} onChange={onChange} onRemoved={onRemoved} flash={flash} />

      <h3>Shipments</h3>
      {o.shipments.length === 0 && <p className="muted small">No tracking numbers yet.</p>}
      <ul className="pu-shipments">
        {o.shipments.map((s) => (
          <ShipmentRow key={s.id} s={s} admin={admin} canTrack={canTrack} trackingAuto={meta.trackingAuto} busy={busy} call={call} />
        ))}
      </ul>
      {canTrack && <AddTracking disabled={busy} onAdd={(tracking_no, carrier) => call(`${API}/orders/${id}/shipments`, "POST", { tracking_no, carrier }, "Tracking number added.")} />}

      <ReceivePanel o={o} admin={admin} busy={busy} call={call} onChange={onChange} flash={flash} />

      <h3>Receipts and invoices</h3>
      {o.files.length === 0 && <p className="muted small">None uploaded.</p>}
      <FileLinks files={o.files} />
      {admin &&
        (meta.receiptsEnabled ? (
          <UploadButton label="Upload receipt" onFile={async (f) => {
            setBusy(true);
            try {
              onChange(await uploadFile<OrderDto>(`${API}/orders/${id}/files`, f));
              flash("good", "Receipt uploaded to Drive.");
            } catch (e) {
              flash("bad", errorMessage(e));
            } finally {
              setBusy(false);
            }
          }} disabled={busy} />
        ) : (
          <p className="muted small">Receipt uploads are off. Set the receipts folder in Settings → Windup Purchases.</p>
        ))}
    </article>
  );
}

function ShipmentRow({
  s,
  admin,
  canTrack,
  trackingAuto,
  busy,
  call,
}: {
  s: ShipmentDto;
  admin: boolean;
  /** Mentors may refresh tracking; status edits and removal are admin-only. */
  canTrack: boolean;
  trackingAuto: boolean;
  busy: boolean;
  call: (path: string, method: string, body: unknown, ok: string) => Promise<boolean>;
}) {
  const sid = encodeURIComponent(s.id);
  const manual = s.statusSource === "manual" || !trackingAuto;
  return (
    <li className="pu-shipment">
      <div className="pu-ship-head">
        <span>
          <strong>{s.carrier ?? "Carrier unknown"}</strong> <ExtLink href={s.trackingUrl}><span className="mono">{s.trackingNo}</span></ExtLink>
        </span>
        <ShipmentBadge status={s.status} />
      </div>
      <ShipmentSteps status={s.status} />
      <p className="small pu-ship-info">
        {s.lastEvent && <span className="block">{s.lastEvent}</span>}
        <span className="muted">
          {[s.lastLocation, s.eta && s.status !== "delivered" ? `expected ${s.eta}` : null, s.deliveredAt ? `delivered ${fmtDate(s.deliveredAt)}` : null, s.checkedAt ? `checked ${relative(s.checkedAt)}` : null]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </p>
      {trackingAuto && s.trackingProblem && <TrackingProblemNote s={s} />}
      {(admin || (canTrack && trackingAuto)) && (
        <div className="btn-row">
          {admin && manual && (
            <label className="inline-field">
              Status
              <select value={s.status} disabled={busy} onChange={(e) => call(`${API}/shipments/${sid}`, "PATCH", { status: e.target.value }, "Status updated.")}>
                {(Object.keys(SHIP_LABEL) as ShipmentStatus[]).map((k) => (
                  <option key={k} value={k}>
                    {SHIP_LABEL[k]}
                  </option>
                ))}
              </select>
            </label>
          )}
          {trackingAuto && (
            <button type="button" className="btn btn-xs" disabled={busy} onClick={() => call(`${API}/shipments/${sid}/refresh`, "POST", {}, "Tracking refreshed.")}>
              Refresh tracking
            </button>
          )}
          {admin && (
            <button
              type="button"
              className="btn btn-xs btn-ghost danger"
              disabled={busy}
              onClick={() => confirm(`Remove tracking number ${s.trackingNo}?`) && call(`${API}/shipments/${sid}`, "DELETE", undefined, "Tracking number removed.")}
            >
              Remove
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/** Automatic tracking keeps failing on this number (#41): say so, and whether the cron gave up. */
function TrackingProblemNote({ s }: { s: ShipmentDto }) {
  const p = s.trackingProblem!;
  // The reason is often already the last event ("Automatic tracking couldn't start: …").
  const why = p.reason && !s.lastEvent?.includes(p.reason) ? ` (${p.reason})` : "";
  const what = p.kind === "rejected" ? `Rejected by the carrier lookup${why}.` : `The carrier lookup failed ${plural(p.failures, "time")} in a row${why}.`;
  const next = p.stopped
    ? `Automatic tracking stopped. ${p.kind === "rejected" ? "Check the number and carrier, then press" : "Press"} Refresh tracking to try again.`
    : `Trying again ${p.retryAt && p.retryAt > Date.now() ? relative(p.retryAt) : "soon"}.`;
  return (
    <p className="note small" role="status">
      {what} {next}
    </p>
  );
}

function AddTracking({ disabled, onAdd }: { disabled: boolean; onAdd: (no: string, carrier: string | undefined) => Promise<boolean> }) {
  const uid = useId();
  const [no, setNo] = useState("");
  const [carrier, setCarrier] = useState("");
  return (
    <form
      className="pu-inline-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!no.trim()) return;
        if (await onAdd(no.trim(), carrier.trim() || undefined)) {
          setNo("");
          setCarrier("");
        }
      }}
    >
      <label className="inline-field" htmlFor={`${uid}-no`}>
        Tracking number
        <input id={`${uid}-no`} type="text" className="mono" value={no} onChange={(e) => setNo(e.target.value)} />
      </label>
      <label className="inline-field" htmlFor={`${uid}-c`}>
        Carrier (optional)
        <input id={`${uid}-c`} type="text" placeholder="Detected automatically" value={carrier} onChange={(e) => setCarrier(e.target.value)} />
      </label>
      <button type="submit" className="btn btn-small" disabled={disabled || !no.trim()}>
        Add tracking
      </button>
    </form>
  );
}

/** Admins: set how many of each item were really ordered (PATCH /orders/:id/quantities). */
function ChangeQuantities({ o, busy, call, onClose }: { o: OrderDto; busy: boolean; call: (path: string, method: string, body: unknown, ok: string) => Promise<boolean>; onClose: () => void }) {
  const [qtys, setQtys] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const live = o.items.filter((i) => i.status === "ordered" || i.status === "received");
  const q = qtyChanges(live, qtys);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (q.problem) return setProblem(q.problem);
    if (!q.changes.length) return onClose();
    setProblem(null);
    if (await call(`${API}/orders/${encodeURIComponent(o.id)}/quantities`, "PATCH", { items: q.changes }, q.changes.length === 1 ? "Quantity changed." : "Quantities changed.")) onClose();
  };
  return (
    <form onSubmit={save}>
      <QtyInputs
        items={live}
        values={qtys}
        onChange={setQtys}
        disabled={busy}
        legend="Quantities ordered"
        hint="Set what the store's order really has. The order's recorded total stays as it is."
      />
      {problem && <ErrorBox message={problem} />}
      <div className="btn-row">
        <button type="submit" className="btn btn-small btn-primary" disabled={busy}>
          Save quantities
        </button>
        <button type="button" className="btn btn-small btn-ghost" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function ReceivePanel({
  o,
  admin,
  busy,
  call,
  onChange,
  flash,
}: {
  o: OrderDto;
  admin: boolean;
  busy: boolean;
  call: (path: string, method: string, body: unknown, ok: string) => Promise<boolean>;
  onChange: (o: OrderDto) => void;
  flash: Flash;
}) {
  const uid = useId();
  const [arrived, setArrived] = useState<Record<string, string>>({});
  const [editingQty, setEditingQty] = useState(false);
  const id = encodeURIComponent(o.id);
  const toCome = itemsToCome(o.items);
  const got = o.items.filter((i) => (i.status === "ordered" || i.status === "received") && i.receivedQty > 0);
  // Only whole numbers from 0 to what is still to come are sent; anything else blocks Receive.
  const edits = arrivedEdits(toCome, arrived);
  // One person for the whole order: it's in the bar above, so no "For" column.
  const showFor = orderFor(o).length > 1;
  const units = edits.items.reduce((n, ch) => n + ch.qty - (toCome.find((i) => i.id === ch.id)?.receivedQty ?? 0), 0);

  return (
    <>
      <h3 id={`${uid}-h`}>
        Still to come <span className="muted small">{toCome.length ? plural(toCome.length, "item") : "nothing"}</span>
      </h3>
      {toCome.length === 0 ? (
        <p className="muted small">Everything on this order has arrived. It's in History now.</p>
      ) : (
        <div className="table-wrap">
          <table className="table pu-table" aria-labelledby={`${uid}-h`}>
            <thead>
              <tr>
                <th scope="col">Part</th>
                {showFor && <th scope="col">For</th>}
                <th scope="col" className="num">
                  Ordered
                </th>
                <th scope="col" className="num">
                  Received
                </th>
                <th scope="col" className="num">
                  {admin ? "Arrived now" : "Still to come"}
                </th>
                {admin && (
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {toCome.map((i) => (
                <tr key={i.id}>
                  <td data-label="Part">
                    <ItemName i={i} showVendor={false} />
                  </td>
                  {showFor && <td data-label="For">{i.requesterName ?? "—"}</td>}
                  <td data-label="Ordered" className="num">
                    {i.qty}
                    <AskedFor i={i} />
                  </td>
                  <td data-label="Received" className="num">
                    {i.receivedQty > 0 ? i.receivedQty : <span className="muted">0</span>}
                  </td>
                  <td data-label={admin ? "Arrived now" : "Still to come"} className="num">
                    {admin ? (
                      <span className="pu-arrive">
                        <input
                          type="number"
                          className="pu-qty"
                          min={0}
                          max={i.toCome}
                          step={1}
                          placeholder="0"
                          aria-label={`How many ${i.name} arrived now, of ${i.toCome} still to come`}
                          value={arrived[i.id] ?? ""}
                          aria-invalid={edits.bad.has(i.id) || undefined}
                          onChange={(e) => setArrived({ ...arrived, [i.id]: e.target.value })}
                        />
                        <button type="button" className="btn btn-xs btn-ghost" disabled={busy} onClick={() => setArrived({ ...arrived, [i.id]: String(i.toCome) })}>
                          All {i.toCome}
                        </button>
                      </span>
                    ) : (
                      i.toCome
                    )}
                  </td>
                  {admin && <td>{canCancelLine(o, i) && <CancelLineButton o={o} i={i} onChange={onChange} flash={flash} />}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {admin && editingQty && <ChangeQuantities o={o} busy={busy} call={call} onClose={() => setEditingQty(false)} />}
      {admin && !editingQty && (
        <div className="btn-row">
          {toCome.length > 0 && (
            <button
              type="button"
              className="btn btn-small btn-primary"
              disabled={busy || !edits.ok || edits.items.length === 0}
              onClick={async () => {
                const rest = toCome.length - edits.items.filter((ch) => ch.qty >= (toCome.find((i) => i.id === ch.id)?.qty ?? 0)).length;
                const msg = rest > 0 ? `Received. ${plural(rest, "item")} still to come stay${rest === 1 ? "s" : ""} here; what arrived is in History.` : "Received. The whole order is in History now.";
                if (await call(`${API}/orders/${id}/receive`, "POST", { items: edits.items }, msg)) setArrived({});
              }}
            >
              {units > 0 ? `Receive ${plural(units, "part")}` : "Receive"}
            </button>
          )}
          {toCome.length > 0 && (
            <button
              type="button"
              className="btn btn-small"
              disabled={busy}
              onClick={async () => {
                if (confirm(got.length ? "Mark everything still to come received?" : "Mark every item in this order received?") && (await call(`${API}/orders/${id}/receive`, "POST", { all: true }, "Whole order received."))) setArrived({});
              }}
            >
              {got.length ? "Received the rest" : "Received all"}
            </button>
          )}
          {!edits.ok && <span className="small tr-warn-text">Type how many arrived: a whole number, no more than what's still to come.</span>}
          <button type="button" className="btn btn-small btn-ghost" disabled={busy} onClick={() => setEditingQty(true)}>
            Change quantities…
          </button>
        </div>
      )}
      {got.length > 0 && <AlreadyReceived o={o} items={got} admin={admin} busy={busy} call={call} showFor={showFor} />}
    </>
  );
}

/** Lines (or parts of lines) that already arrived: also listed in History. Admins can correct a count. */
function AlreadyReceived({
  o,
  items,
  admin,
  busy,
  call,
  showFor,
}: {
  o: OrderDto;
  items: OrderDto["items"];
  admin: boolean;
  busy: boolean;
  call: (path: string, method: string, body: unknown, ok: string) => Promise<boolean>;
  showFor: boolean;
}) {
  const [counts, setCounts] = useState<Record<string, string>>({});
  const edits = receivedEdits(items, counts);
  return (
    <details className="pu-collapse">
      <summary>
        <span className="pu-sub-h">Already received</span> <span className="muted small">{plural(items.length, "item")}, also in History</span>
      </summary>
      <div className="table-wrap">
        <table className="table pu-table">
          <thead>
            <tr>
              <th scope="col">Part</th>
              {showFor && <th scope="col">For</th>}
              <th scope="col" className="num">
                Received
              </th>
              <th scope="col">When</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.id} className="row-muted">
                <td data-label="Part">
                  <ItemName i={i} showVendor={false} />
                </td>
                {showFor && <td data-label="For">{i.requesterName ?? "—"}</td>}
                <td data-label="Received" className="num nowrap">
                  {admin ? (
                    <input
                      type="number"
                      className="pu-qty"
                      min={0}
                      max={i.qty}
                      step={1}
                      aria-label={`Received quantity of ${i.name}`}
                      value={counts[i.id] ?? String(i.receivedQty)}
                      aria-invalid={edits.bad.has(i.id) || undefined}
                      onChange={(e) => setCounts({ ...counts, [i.id]: e.target.value })}
                    />
                  ) : (
                    i.receivedQty
                  )}{" "}
                  <span className="muted small">of {i.qty}</span>
                </td>
                <td data-label="When" className="nowrap">
                  {i.receivedAt ? fmtDate(i.receivedAt) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {admin && (
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-small"
            disabled={busy || !edits.ok || edits.items.length === 0}
            onClick={async () => {
              if (await call(`${API}/orders/${encodeURIComponent(o.id)}/receive`, "POST", { items: edits.items }, "Received counts corrected.")) setCounts({});
            }}
          >
            Save corrections
          </button>
          {!edits.ok && <span className="small tr-warn-text">Received counts must be whole numbers from 0 to the ordered quantity.</span>}
          <span className="muted small">Lower a count if something was marked received by mistake; it goes back to Still to come.</span>
        </div>
      )}
    </details>
  );
}
