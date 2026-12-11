import { useId, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { OrderDto, PastOrderInput, PastOrderLine, PurchasesMeta } from "../../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { fmtDate } from "../../../format";
import { centsToInput, emptyDraft, itemsArrived, itemsAsNew, itemsToCome, loadDraft, lineTotal, money, parseDollars, parsePastedCsv, partlyReceived, plural, saveDraft, todayIso } from "../logic";
import { OrderItemsTable, OrderMetaBar } from "../OrderDetails";
import { AccountSelect, API, FileLinks, MoneyField, OrderStatusBadge, ShipmentBadge, TagPicker, type TagValue, WithMeta } from "../shared";

/** Finished orders, searchable; admins record orders placed outside the app. */
export function PurchaseHistoryPage() {
  const { data, error, loading, reload, setData } = useApi<OrderDto[]>(`${API}/orders?view=history`);
  const flash = useFlash();
  const [q, setQ] = useState("");
  const [recording, setRecording] = useState(false);
  const t = q.trim().toLowerCase();
  const orders = (data ?? []).filter(
    (o) =>
      !t ||
      [o.vendorName, o.vendorOrderNo, o.notes, ...o.items.flatMap((i) => [i.sku, i.name, i.requesterName, ...i.tags.map((x) => x.name)])].some(
        (s) => s && s.toLowerCase().includes(t),
      ),
  );

  return (
    <WithMeta>
      {(meta) => (
        <>
          <PageHeader title="History">
            {meta.canApprove && (
              <button type="button" className="btn btn-small" aria-expanded={recording} onClick={() => setRecording(!recording)}>
                + Record a past order
              </button>
            )}
          </PageHeader>
          <p className="muted small">
            Orders that were received or cancelled. When part of an order has arrived, that part is here, marked <Badge tone="warn">Partly received</Badge>, and the rest is on Tracking. Orders entered by
            hand are marked <Badge tone="info">Recorded</Badge>.
          </p>
          {flash.node}
          {recording && (
            <PastOrderForm
              meta={meta}
              onCancel={() => setRecording(false)}
              onSaved={(o) => {
                setRecording(false);
                flash.show("good", o.status === "received" ? "Past order recorded." : "Past order recorded. It's on the Tracking tab until it arrives.");
                reload();
              }}
            />
          )}
          <div className="toolbar">
            <label className="inline-field">
              Search
              <input type="search" value={q} placeholder="Store, SKU, part, person, tag…" onChange={(e) => setQ(e.target.value)} />
            </label>
          </div>
          {error && <ErrorBox message={error} onRetry={reload} />}
          {loading && !data ? (
            <Loading />
          ) : orders.length === 0 && !error ? (
            <div className="empty">{data?.length ? "Nothing matches." : "No finished orders yet."}</div>
          ) : (
            <div className="table-wrap">
              <table className="table pu-table pu-history">
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Store</th>
                    <th scope="col">Items</th>
                    <th scope="col" className="num">
                      Total
                    </th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => (
                    <HistoryRow
                      key={o.id}
                      o={o}
                      meta={meta}
                      flash={flash.show}
                      onDeleted={() => setData((cur) => (cur ?? []).filter((x) => x.id !== o.id))}
                      onChange={(n) => setData((cur) => (cur ?? []).map((x) => (x.id === n.id ? n : x)))}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </WithMeta>
  );
}

function HistoryRow({
  o,
  meta,
  flash,
  onDeleted,
  onChange,
}: {
  o: OrderDto;
  meta: PurchasesMeta;
  flash: (tone: "good" | "bad" | "warn", text: string) => void;
  onDeleted: () => void;
  onChange: (o: OrderDto) => void;
}) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const when = o.placedAt ?? o.createdAt;
  // Partly received: History shows only what arrived; the rest is still on Tracking.
  const partial = partlyReceived(o);
  const arrived = partial ? itemsArrived(o.items) : null;
  const toCome = partial ? itemsToCome(o.items) : [];
  const shown = arrived ?? o.items;
  const lastIn = arrived ? Math.max(...arrived.map((i) => i.receivedAt ?? 0)) || null : o.receivedAt;

  const del = async () => {
    if (!confirm(`Delete this recorded ${o.vendorName} order (${money(o.totalCents ?? o.estimatedCents)})? This can't be undone.`)) return;
    try {
      await api<{ ok: boolean }>(`${API}/orders/${encodeURIComponent(o.id)}`, { method: "DELETE" });
      flash("good", "Recorded order deleted.");
      onDeleted();
    } catch (e) {
      flash("bad", errorMessage(e));
    }
  };
  const reorder = () => {
    const d = loadDraft(meta.me) ?? emptyDraft();
    saveDraft(meta.me, { ...d, items: [...d.items, ...itemsAsNew(o.items, meta.vendors)] });
    navigate("/purchases/request");
  };

  return (
    <>
      <tr className="pu-click" onClick={() => setOpen(!open)}>
        <td data-label="Date" className="nowrap">
          {fmtDate(when)}
        </td>
        <td data-label="Store">
          <button type="button" className="btn-link" aria-expanded={open} onClick={(e) => (e.stopPropagation(), setOpen(!open))}>
            {o.vendorName}
          </button>
          {o.vendorOrderNo && <span className="muted small block">#{o.vendorOrderNo}</span>}
        </td>
        <td data-label="Items">
          {arrived ? `${arrived.length} of ${plural(arrived.length + toCome.filter((i) => i.receivedQty === 0).length, "item")}` : plural(o.items.length, "item")}
          <span className="muted small block">{shown.slice(0, 3).map((i) => i.name).join(", ")}{shown.length > 3 ? "…" : ""}</span>
        </td>
        <td data-label="Total" className="num">
          {money(o.totalCents ?? o.estimatedCents)}
        </td>
        <td data-label="Status">
          <span className="badges">
            {partial ? <Badge tone="warn">Partly received</Badge> : <OrderStatusBadge status={o.status} />}
            {o.origin === "past_order" && <Badge tone="info">Recorded</Badge>}
          </span>
        </td>
      </tr>
      {open && (
        <tr className="pu-detail-row">
          <td colSpan={5}>
            <div className="pu-hist-detail">
              <dl className="pu-facts">
                <div>
                  <dt>Subtotal</dt>
                  <dd>{money(o.subtotalCents ?? o.estimatedCents)}</dd>
                </div>
                <div>
                  <dt>Shipping</dt>
                  <dd>{money(o.shippingCents)}</dd>
                </div>
                <div>
                  <dt>Tax</dt>
                  <dd>{money(o.taxCents)}</dd>
                </div>
                <div>
                  <dt>Total</dt>
                  <dd className="pu-money">{money(o.totalCents ?? o.estimatedCents)}</dd>
                </div>
                <div>
                  <dt>Ordered by</dt>
                  <dd>{o.placedBy ?? "—"}</dd>
                </div>
                <div>
                  <dt>Received</dt>
                  <dd>{lastIn ? fmtDate(lastIn) : "—"}</dd>
                </div>
              </dl>
              {o.notes && (
                <div className="pu-notes">
                  <h3 className="pu-sub-h">Notes</h3>
                  <p>{o.notes}</p>
                </div>
              )}
              <OrderMetaBar o={o} meta={meta} onChange={onChange} onRemoved={onDeleted} flash={flash} />
              {partial && (
                <p className="note small" role="note">
                  {plural(toCome.length, "item")} still to come: {toCome.map((i) => `${i.toCome} × ${i.name}`).join(", ")}. {toCome.length === 1 ? "It's" : "They're"} on{" "}
                  <Link to="/purchases/tracking">Tracking</Link> until {toCome.length === 1 ? "it arrives" : "they arrive"}.
                </p>
              )}
              <details className="pu-collapse">
                <summary>
                  <span className="pu-sub-h">{arrived ? "Items received" : "Items"}</span> <span className="muted small">{plural(shown.length, "item")}</span>
                </summary>
                {arrived ? (
                  <OrderItemsTable o={{ ...o, items: arrived }} meta={meta} onChange={onChange} flash={flash} ofQty={Object.fromEntries(arrived.map((i) => [i.id, i.orderedQty]))} />
                ) : (
                  <OrderItemsTable o={o} meta={meta} onChange={onChange} flash={flash} />
                )}
              </details>
              {o.shipments.length > 0 && (
                <>
                  <h3 className="pu-sub-h">Shipments</h3>
                  <ul className="pu-plain-list small">
                    {o.shipments.map((s) => (
                      <li key={s.id}>
                        <span className="mono">{s.trackingNo}</span> <ShipmentBadge status={s.status} />
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <FileLinks files={o.files} />
              <div className="btn-row pu-hist-actions">
                <button type="button" className="btn btn-small" onClick={reorder}>
                  Reorder (copy into a new request)
                </button>
                {meta.canApprove && o.origin === "past_order" && (
                  <button type="button" className="btn btn-small btn-danger-outline" onClick={del}>
                    Delete
                  </button>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

interface LineRow {
  sku: string;
  name: string;
  variant: string;
  qty: string;
  price: string;
}
const blankLine = (): LineRow => ({ sku: "", name: "", variant: "", qty: "1", price: "" });

function PastOrderForm({ meta, onCancel, onSaved }: { meta: PurchasesMeta; onCancel: () => void; onSaved: (o: OrderDto) => void }) {
  const uid = useId();
  const [vendor, setVendor] = useState(meta.vendors[0]?.key ?? "other");
  const [store, setStore] = useState("");
  const [date, setDate] = useState(todayIso());
  const [orderNo, setOrderNo] = useState("");
  const [account, setAccount] = useState("");
  const [requester, setRequester] = useState("");
  const [tags, setTags] = useState<TagValue>({ tagIds: [], newTags: [] });
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<LineRow[]>([blankLine()]);
  const [paste, setPaste] = useState("");
  const [pasteMsg, setPasteMsg] = useState<string | null>(null);
  const [subtotal, setSubtotal] = useState("");
  const [shipping, setShipping] = useState("");
  const [tax, setTax] = useState("");
  const [total, setTotal] = useState("");
  const [received, setReceived] = useState(true);
  const [receivedOn, setReceivedOn] = useState(todayIso());
  const [tracking, setTracking] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const parsed: Array<PastOrderLine | null> = lines.map((l) => {
    const price = parseDollars(l.price);
    const qty = Math.floor(Number(l.qty));
    if (!l.name.trim() || price === null || !Number.isInteger(qty) || qty < 1) return null;
    return { sku: l.sku.trim() || null, name: l.name.trim(), variantLabel: l.variant.trim() || null, qty, unitPriceCents: price };
  });
  const good = parsed.filter((x): x is PastOrderLine => !!x);
  const linesSum = lineTotal(good);
  const sub = parseDollars(subtotal) ?? linesSum;
  const computedTotal = sub + (parseDollars(shipping) ?? 0) + (parseDollars(tax) ?? 0);

  const setLine = (k: number, patch: Partial<LineRow>) => setLines(lines.map((l, j) => (j === k ? { ...l, ...patch } : l)));
  const importCsv = () => {
    const r = parsePastedCsv(paste);
    if (r.lines.length) {
      const rows = r.lines.map((l) => ({ sku: l.sku ?? "", name: l.name, variant: l.variantLabel ?? "", qty: String(l.qty), price: centsToInput(l.unitPriceCents) }));
      setLines([...lines.filter((l) => l.name.trim() || l.sku.trim() || l.price.trim()), ...rows]);
      setPaste("");
    }
    setPasteMsg(`${plural(r.lines.length, "line")} added.${r.errors.length ? ` Skipped: ${r.errors.join(" ")}` : ""}`);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const filled = lines.filter((l) => l.name.trim() || l.sku.trim() || l.price.trim());
    if (!filled.length) return setProblem("Add at least one line item.");
    if (parsed.some((p, k) => !p && filled.includes(lines[k]))) return setProblem("Every line needs a name, a whole-number quantity and a price.");
    if (vendor === "other" && !store.trim()) return setProblem("Which store was it?");
    if (meta.accounts.length && !account) return setProblem("Pick the account this order was paid from.");
    for (const [label, raw] of [
      ["Subtotal", subtotal],
      ["Shipping", shipping],
      ["Tax", tax],
      ["Total", total],
    ] as const)
      if (raw.trim() && parseDollars(raw) === null) return setProblem(`${label} isn't a dollar amount.`);
    const body: PastOrderInput = {
      ...(vendor === "other" ? { storeName: store.trim() } : { vendorKey: vendor }),
      vendorOrderNo: orderNo.trim() || null,
      orderedOn: date,
      requesterName: requester.trim() || null,
      tagIds: tags.tagIds,
      newTags: tags.newTags,
      notes: notes.trim() || null,
      lines: good,
      subtotalCents: sub,
      shippingCents: parseDollars(shipping),
      taxCents: parseDollars(tax),
      totalCents: parseDollars(total) ?? computedTotal,
      account: account || null,
      received,
      receivedOn: received ? receivedOn || null : null,
      trackingNumbers: received ? [] : tracking.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean),
    };
    setBusy(true);
    setProblem(null);
    try {
      onSaved(await api<OrderDto>(`${API}/orders/past`, { method: "POST", body }));
    } catch (err) {
      setProblem(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <form className="card pu-past" onSubmit={submit} aria-labelledby={`${uid}-h`}>
      <h2 id={`${uid}-h`}>Record a past order</h2>
      <p className="muted small">For orders placed before this app, or outside it, so history and spending are complete. No approval needed.</p>
      <div className="grid-3">
        <div className="field">
          <label htmlFor={`${uid}-v`}>Store</label>
          <select id={`${uid}-v`} value={vendor} onChange={(e) => setVendor(e.target.value)}>
            {meta.vendors.map((v) => (
              <option key={v.key} value={v.key}>
                {v.name}
              </option>
            ))}
            <option value="other">Other store…</option>
          </select>
        </div>
        {vendor === "other" && (
          <div className="field">
            <label htmlFor={`${uid}-s`}>Store name</label>
            <input id={`${uid}-s`} type="text" list={`${uid}-stores`} value={store} onChange={(e) => setStore(e.target.value)} />
            <datalist id={`${uid}-stores`}>
              {meta.otherStores.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          </div>
        )}
        <div className="field">
          <label htmlFor={`${uid}-d`}>Order date</label>
          <input id={`${uid}-d`} type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-no`}>Order number</label>
          <input id={`${uid}-no`} type="text" value={orderNo} onChange={(e) => setOrderNo(e.target.value)} />
        </div>
        {meta.accounts.length > 0 && (
          <div className="field">
            <label htmlFor={`${uid}-acct`}>Spending account</label>
            <AccountSelect id={`${uid}-acct`} accounts={meta.accounts} value={account} onChange={setAccount} required />
          </div>
        )}
        <div className="field">
          <label htmlFor={`${uid}-r`}>Requested by (optional)</label>
          <input id={`${uid}-r`} type="text" value={requester} onChange={(e) => setRequester(e.target.value)} />
        </div>
      </div>
      <TagPicker tags={meta.tags} value={tags} onChange={setTags} />
      <div className="field">
        <label htmlFor={`${uid}-n`}>Notes (optional)</label>
        <input id={`${uid}-n`} type="text" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>

      <h3>Line items</h3>
      <div className="table-wrap">
        <table className="table pu-table pu-lines">
          <thead>
            <tr>
              <th scope="col">SKU</th>
              <th scope="col">Name</th>
              <th scope="col">Variant</th>
              <th scope="col">Qty</th>
              <th scope="col">Each ($)</th>
              <th scope="col">
                <span className="sr-only">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l, k) => (
              <tr key={k}>
                <td data-label="SKU">
                  <input type="text" className="mono" aria-label={`Line ${k + 1} SKU`} value={l.sku} onChange={(e) => setLine(k, { sku: e.target.value })} />
                </td>
                <td data-label="Name">
                  <input type="text" aria-label={`Line ${k + 1} name`} value={l.name} onChange={(e) => setLine(k, { name: e.target.value })} />
                </td>
                <td data-label="Variant">
                  <input type="text" aria-label={`Line ${k + 1} variant`} value={l.variant} onChange={(e) => setLine(k, { variant: e.target.value })} />
                </td>
                <td data-label="Qty">
                  <input type="number" className="pu-qty" min={1} step={1} aria-label={`Line ${k + 1} quantity`} value={l.qty} onChange={(e) => setLine(k, { qty: e.target.value })} />
                </td>
                <td data-label="Each ($)">
                  <input type="text" inputMode="decimal" className="pu-price" aria-label={`Line ${k + 1} price each`} value={l.price} onChange={(e) => setLine(k, { price: e.target.value })} />
                </td>
                <td>
                  <button type="button" className="btn btn-xs btn-ghost danger" onClick={() => setLines(lines.length > 1 ? lines.filter((_, j) => j !== k) : [blankLine()])} aria-label={`Remove line ${k + 1}`}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="btn-row">
        <button type="button" className="btn btn-small" onClick={() => setLines([...lines, blankLine()])}>
          + Add line
        </button>
        <span className="muted small">Lines total {money(linesSum)}</span>
      </div>
      <details className="pu-paste">
        <summary>Paste many lines as CSV</summary>
        <p className="hint">
          One line per item: <code>sku,name,qty,unit_price[,variant]</code>, e.g. <code>WCP-0940,Kraken X60,2,210.00</code>. A header row is fine.
        </p>
        <textarea rows={5} className="mono" aria-label="CSV lines" value={paste} onChange={(e) => setPaste(e.target.value)} />
        <button type="button" className="btn btn-small" onClick={importCsv} disabled={!paste.trim()}>
          Add these lines
        </button>
        {pasteMsg && (
          <p className="small" role="status">
            {pasteMsg}
          </p>
        )}
      </details>

      <h3>Amounts</h3>
      <div className="pu-money-grid">
        <MoneyField label="Subtotal ($)" value={subtotal} onChange={setSubtotal} placeholder={centsToInput(linesSum)} hint="Blank = sum of the lines" />
        <MoneyField label="Shipping ($)" value={shipping} onChange={setShipping} />
        <MoneyField label="Tax ($)" value={tax} onChange={setTax} />
        <MoneyField label="Total ($)" value={total} onChange={setTotal} placeholder={centsToInput(computedTotal)} hint="Blank = subtotal + shipping + tax" />
      </div>

      <fieldset className="pu-fieldset">
        <legend>Has it arrived?</legend>
        <label className="checkbox">
          <input type="radio" name={`${uid}-rec`} checked={received} onChange={() => setReceived(true)} /> Received
        </label>
        <label className="checkbox">
          <input type="radio" name={`${uid}-rec`} checked={!received} onChange={() => setReceived(false)} /> Still on the way
        </label>
        {received ? (
          <div className="field">
            <label htmlFor={`${uid}-ro`}>Received on</label>
            <input id={`${uid}-ro`} type="date" value={receivedOn} onChange={(e) => setReceivedOn(e.target.value)} />
          </div>
        ) : (
          <div className="field">
            <label htmlFor={`${uid}-tr`}>Tracking numbers (optional)</label>
            <input id={`${uid}-tr`} type="text" className="mono" placeholder="Separate several with commas" value={tracking} onChange={(e) => setTracking(e.target.value)} />
          </div>
        )}
      </fieldset>
      {problem && <ErrorBox message={problem} />}
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Saving…" : "Record order"}
        </button>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}
