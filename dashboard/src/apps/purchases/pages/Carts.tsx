import { useEffect, useId, useState } from "react";
import type { OrderDto, PlaceOrder, PurchasesMeta, RequestDto } from "../../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../../api";
import { ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { dayStart, relative } from "../../../format";
import { centsToInput, money, parseDollars, plural, todayIso } from "../logic";
import { AccountSelect, API, AskedFor, FlagBadges, ItemName, MoneyField, StockBadge, TagList, WithMeta, Modal } from "../shared";
import { ReminderButton } from "../ReminderButton";
import { QtyInputs, qtyChanges } from "../QtyInputs";

type Flash = (tone: "good" | "bad" | "warn", text: string) => void;

/** One card per vendor cart: export it, order it, record the order. */
export function PurchaseCartsPage() {
  const { data, error, loading, reload, setData } = useApi<OrderDto[]>(`${API}/orders?view=carts`);
  const flash = useFlash();
  const replace = (o: OrderDto) => setData((cur) => (cur ?? []).map((x) => (x.id === o.id ? o : x)));
  const carts = (data ?? []).filter((o) => o.items.length > 0);

  return (
    <>
      <PageHeader title="Carts">
        <button type="button" className="btn btn-small" onClick={reload} disabled={loading}>
          Refresh
        </button>
      </PageHeader>
      <WithMeta>
        {(meta) => (
          <>
            <p className="muted small no-print">
              Approved parts, grouped by store. Open the cart on the store's site (or use the CSV / copy list), check out there, then record the order here with{" "}
              <b className="ui-label">Mark ordered</b>.
            </p>
            {meta.vendors.some((v) => !v.available) && (
              <p className="alert alert-warn no-print">
                Not answering right now (saved prices and stock shown):{" "}
                {meta.vendors
                  .filter((v) => !v.available)
                  .map((v) => v.name)
                  .join(", ")}
                .
              </p>
            )}
            <ReminderButton meta={meta} flash={flash.show} />
            {flash.node}
            {error && <ErrorBox message={error} onRetry={reload} />}
            {loading && !data ? (
              <Loading />
            ) : carts.length === 0 && !error ? (
              <div className="empty">No carts. Approved items show up here, one cart per store.</div>
            ) : (
              <div className="pu-carts">
                {carts.map((o) => (
                  <CartCard
                    key={o.id}
                    o={o}
                    meta={meta}
                    onChange={replace}
                    onPlaced={() => {
                      setData((cur) => (cur ?? []).filter((x) => x.id !== o.id));
                      flash.show("good", `${o.vendorName} order recorded. It's on the Tracking tab now.`);
                    }}
                    flash={flash.show}
                    reload={reload}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </WithMeta>
    </>
  );
}

function CartCard({ o, meta, onChange, onPlaced, flash, reload }: { o: OrderDto; meta: PurchasesMeta; onChange: (o: OrderDto) => void; onPlaced: () => void; flash: Flash; reload: () => void }) {
  const uid = useId();
  const [busy, setBusy] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [printing, setPrinting] = useState(false);
  const admin = meta.canApprove;
  const flagged = o.items.filter((i) => i.flags.length > 0);
  const id = encodeURIComponent(o.id);

  useEffect(() => {
    if (!printing) return;
    document.body.classList.add("pu-print-one");
    const done = () => setPrinting(false);
    window.addEventListener("afterprint", done);
    const t = window.setTimeout(() => window.print(), 50);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("afterprint", done);
      document.body.classList.remove("pu-print-one");
    };
  }, [printing]);

  const recheck = async () => {
    setBusy(true);
    try {
      onChange(await api<OrderDto>(`${API}/orders/${id}/recheck`, { method: "POST", body: {} }));
      // The server asks the vendor about a few products per press (RECHECK_NOW_MAX in ops.ts) and
      // leaves the rest of a big cart to the cron re-check, a few minutes later.
      flash("good", o.items.length > 3 ? `Re-checked the first ${o.vendorName} items. The rest update on their own in a few minutes.` : `Re-checked ${o.vendorName} prices and stock.`);
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const unapprove = async (itemId: string, name: string) => {
    if (!confirm(`Take ${name} out of the cart? It goes back to Approvals as pending.`)) return;
    setBusy(true);
    try {
      await api<RequestDto>(`${API}/items/${encodeURIComponent(itemId)}/unapprove`, { method: "POST", body: {} });
      flash("good", `${name} moved back to Approvals.`);
      reload();
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(o.copyList);
      flash("good", "Copied. Paste it into the store's quick-order box.");
    } catch {
      flash("warn", "Couldn't copy automatically. Select the list below and copy it.");
    }
  };

  return (
    <article className={`card pu-cart${printing ? " pu-print-target" : ""}`} aria-labelledby={`${uid}-h`}>
      <div className="pu-cart-head">
        <div>
          <h2 id={`${uid}-h`}>{o.vendorName}</h2>
          <p className="muted small">
            {plural(o.items.length, "item")} · estimate <span className="pu-money">{money(o.estimatedCents)}</span> · updated {relative(o.updatedAt)}
          </p>
        </div>
        <div className="btn-row no-print">
          {o.cartUrl && (
            <a className="btn btn-small btn-primary" href={o.cartUrl} target="_blank" rel="noreferrer noopener">
              Open cart at {o.vendorName}
              <span aria-hidden="true"> ↗</span>
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          )}
          <a className="btn btn-small" href={`${API}/orders/${id}/export.csv`} download>
            Export CSV
          </a>
          <button type="button" className="btn btn-small" onClick={copy}>
            Copy list
          </button>
          <button type="button" className="btn btn-small" onClick={() => setPrinting(true)}>
            Print
          </button>
          {admin && (
            <button type="button" className="btn btn-small" onClick={recheck} disabled={busy}>
              {busy ? "Working…" : "Re-check stock"}
            </button>
          )}
        </div>
      </div>

      {flagged.length > 0 && (
        <div className="alert alert-warn pu-flags" role="note">
          <span>
            <strong>Check before ordering:</strong>
            <ul>
              {flagged.map((i) => (
                <li key={i.id}>
                  {i.name}
                  {i.sku ? ` (${i.sku})` : ""}:{" "}
                  {[
                    i.flags.includes("out_of_stock") ? "out of stock" : null,
                    i.flags.includes("price_changed") ? `price now ${money(i.priceNowCents)} (was ${money(i.unitPriceCents)})` : null,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </li>
              ))}
            </ul>
          </span>
        </div>
      )}

      <div className="table-wrap">
        <table className="table pu-table pu-cart-table">
          {/* Fixed widths so every vendor's cart lines up the same way. */}
          <colgroup>
            <col />
            <col className="pu-cart-for" />
            <col className="pu-cart-stock" />
            <col className="pu-cart-qty" />
            <col className="pu-cart-each" />
            <col className="pu-cart-total" />
            {admin && <col className="pu-cart-act no-print" />}
          </colgroup>
          <thead>
            <tr>
              <th scope="col">Part</th>
              <th scope="col">For</th>
              <th scope="col">Stock</th>
              <th scope="col" className="num">
                Qty
              </th>
              <th scope="col" className="num">
                Each
              </th>
              <th scope="col" className="num">
                Total
              </th>
              {admin && (
                <th scope="col" className="no-print">
                  <span className="sr-only">Actions</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {[...flagged, ...o.items.filter((i) => !i.flags.length)].map((i) => (
              <tr key={i.id} className={i.flags.length ? "pu-row-flag" : undefined}>
                <td data-label="Part">
                  <ItemName i={i} showVendor={false} />
                </td>
                <td data-label="For">
                  <span className="pu-for">
                    <span>{i.requesterName ?? "—"}</span>
                    <TagList tags={i.tags} />
                  </span>
                </td>
                <td data-label="Stock">
                  <span className="badges">
                    <StockBadge inStock={i.inStockNow ?? i.inStockAtRequest} />
                    <FlagBadges flags={i.flags} />
                  </span>
                </td>
                <td data-label="Qty" className="num">
                  {i.qty}
                  <AskedFor i={i} />
                </td>
                <td data-label="Each" className="num">
                  {money(i.unitPriceCents)}
                </td>
                <td data-label="Total" className="num">
                  {money(i.lineCents)}
                </td>
                {admin && (
                  <td className="no-print">
                    <button type="button" className="btn btn-xs btn-ghost danger" disabled={busy} onClick={() => unapprove(i.id, i.name)}>
                      Remove
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={5} className="num">
                Estimated subtotal
              </th>
              <td className="num pu-money">{money(o.estimatedCents)}</td>
              {admin && <td className="no-print" />}
            </tr>
          </tfoot>
        </table>
      </div>

      <details className="pu-copylist no-print">
        <summary>Copy list (SKU qty)</summary>
        <textarea readOnly rows={Math.min(10, o.items.length + 1)} className="mono" value={o.copyList} aria-label="SKU and quantity, one per line" onFocus={(e) => e.target.select()} />
      </details>

      {admin && (
        <div className="btn-row no-print">
          <button type="button" className="btn btn-primary" aria-haspopup="dialog" onClick={() => setPlacing(true)}>
            Mark ordered…
          </button>
        </div>
      )}
      {admin && placing && <PlaceOrderForm o={o} accounts={meta.accounts} onCancel={() => setPlacing(false)} onPlaced={onPlaced} />}
    </article>
  );
}

/** The "Mark ordered" popup: which account pays, then the order number, quantities and real amounts. */
function PlaceOrderForm({ o, accounts, onCancel, onPlaced }: { o: OrderDto; accounts: string[]; onCancel: () => void; onPlaced: () => void }) {
  const uid = useId();
  const [account, setAccount] = useState("");
  const [orderNo, setOrderNo] = useState("");
  const [date, setDate] = useState(todayIso());
  const [qtys, setQtys] = useState<Record<string, string>>({});
  // The subtotal follows the estimate (with changed quantities) until it is typed in.
  const [typedSubtotal, setTypedSubtotal] = useState<string | null>(null);
  const [shipping, setShipping] = useState("");
  const [tax, setTax] = useState("");
  const [total, setTotal] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // The in-cart items shown when this popup opened. The server marks the cart ordered only if it
  // still holds exactly these (another admin may approve or remove a part meanwhile).
  const [itemIds] = useState(() => o.items.filter((i) => i.status === "in_cart").map((i) => i.id));

  const q = qtyChanges(o.items, qtys);
  const estimate = o.items.reduce((n, i) => n + i.unitPriceCents * (q.qtyOf.get(i.id) ?? i.qty), 0);
  const subtotal = typedSubtotal ?? centsToInput(estimate);
  const sub = parseDollars(subtotal);
  const ship = parseDollars(shipping);
  const tx = parseDollars(tax);
  const computed = (sub ?? 0) + (ship ?? 0) + (tx ?? 0);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (accounts.length && !account) return setProblem("Pick the account this order is paid from.");
    if (q.problem) return setProblem(q.problem);
    for (const [label, raw, v] of [
      ["Subtotal", subtotal, sub],
      ["Shipping", shipping, ship],
      ["Tax", tax, tx],
      ["Total", total, parseDollars(total)],
    ] as const) {
      if (raw.trim() && v === null) return setProblem(`${label} isn't a dollar amount.`);
    }
    const tot = parseDollars(total) ?? (sub !== null ? computed : null);
    const body: PlaceOrder = {
      vendorOrderNo: orderNo.trim() || null,
      placedAt: date === todayIso() ? Date.now() : dayStart(date) + 12 * 3_600_000,
      subtotalCents: sub,
      shippingCents: ship,
      taxCents: tx,
      totalCents: tot,
      notes: notes.trim() || null,
      account: account || null,
      itemIds,
      items: q.changes.length ? q.changes : undefined,
    };
    setBusy(true);
    setProblem(null);
    try {
      await api<OrderDto>(`${API}/orders/${encodeURIComponent(o.id)}/place`, { method: "POST", body });
      onPlaced();
    } catch (err) {
      setProblem(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Modal labelledBy={`${uid}-h`} onClose={() => !busy && onCancel()}>
      <form className="no-print" onSubmit={submit}>
        <h2 id={`${uid}-h`}>Mark the {o.vendorName} order as ordered</h2>
        <div className="field">
          <label htmlFor={`${uid}-acct`}>Spending account</label>
          <AccountSelect id={`${uid}-acct`} accounts={accounts} value={account} onChange={setAccount} required={accounts.length > 0} disabled={!accounts.length} autoFocus />
          <p className="hint">
            {accounts.length
              ? "Which account pays for this order. It's counted under By account on the Spending page."
              : "No accounts are set up yet. An admin can add them in Settings → Windup Purchases → Spending accounts."}
          </p>
        </div>
        <p className="muted small">Use the real quantities and amounts from the store's receipt. Shipping and tax are spread over the items for the spending report.</p>
        <QtyInputs
          items={o.items}
          values={qtys}
          onChange={setQtys}
          legend="Quantities ordered"
          hint="Change a number if the order doesn't match the cart (sold in packs, not enough in stock…). To leave a part out, close this and Remove it from the cart."
        />
        <div className="grid-2">
          <div className="field">
            <label htmlFor={`${uid}-no`}>Order number</label>
            <input id={`${uid}-no`} type="text" value={orderNo} onChange={(e) => setOrderNo(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor={`${uid}-date`}>Order date</label>
            <input id={`${uid}-date`} type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
          </div>
        </div>
        <div className="pu-money-grid">
          <MoneyField label="Subtotal ($)" value={subtotal} onChange={setTypedSubtotal} hint={`Estimate ${money(estimate)}`} />
          <MoneyField label="Shipping ($)" value={shipping} onChange={setShipping} />
          <MoneyField label="Tax ($)" value={tax} onChange={setTax} />
          <MoneyField label="Total ($)" value={total} onChange={setTotal} placeholder={centsToInput(computed)} hint="Blank = subtotal + shipping + tax" />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-notes`}>Notes (optional)</label>
          <input id={`${uid}-notes`} type="text" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        {problem && <ErrorBox message={problem} />}
        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={busy || !date}>
            {busy ? "Saving…" : "Mark ordered"}
          </button>
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}
