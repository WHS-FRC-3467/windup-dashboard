import { useId, useState } from "react";
import type { ItemDto, PurchasesMeta, RequestDto } from "../../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { relative } from "../../../format";
import { money, parseQty, pendingQtyEdits, plural } from "../logic";
import { API, FlagBadges, ItemName, ItemStatusBadge, RequestHead, StockBadge, WithMeta } from "../shared";
import { ReminderButton } from "../ReminderButton";

/** Admins approve or deny pending items; mentors see the queue. */
export function PurchaseApprovalsPage() {
  const { data, error, loading, reload, setData } = useApi<RequestDto[]>(`${API}/requests?status=pending`);
  const flash = useFlash();
  const [vendor, setVendor] = useState("");
  const [text, setText] = useState("");
  const [urgentOnly, setUrgentOnly] = useState(false);
  const replace = (r: RequestDto) => setData((cur) => (cur ?? []).map((x) => (x.id === r.id ? r : x)));

  const all = data ?? [];
  const vendors = [...new Set(all.flatMap((r) => r.items.filter((i) => i.status === "pending").map((i) => i.vendorName)))].sort();
  const t = text.trim().toLowerCase();
  const shown = all.filter(
    (r) =>
      (!urgentOnly || r.priority === "urgent") &&
      (!vendor || r.items.some((i) => i.vendorName === vendor && i.status === "pending")) &&
      (!t ||
        [r.title, r.reason, r.requester.name, ...r.tags.map((x) => x.name), ...r.items.flatMap((i) => [i.name, i.sku])].some((s) => s && s.toLowerCase().includes(t))),
  );
  const pendingCount = all.reduce((n, r) => n + r.items.filter((i) => i.status === "pending").length, 0);

  return (
    <>
      <PageHeader title="Approvals">
        <button type="button" className="btn btn-small" onClick={reload} disabled={loading}>
          Refresh
        </button>
      </PageHeader>
      <WithMeta>
        {(meta) => (
          <>
            <p className="muted small">
              {plural(pendingCount, "item")} waiting.{" "}
              {meta.canApprove ? "Approved items go into their store's cart (Carts tab)." : "Only admins can approve or deny; you can see the queue."}
            </p>
            <ReminderButton meta={meta} flash={flash.show} />
            {flash.node}
            <div className="toolbar">
              <label className="inline-field">
                Store
                <select value={vendor} onChange={(e) => setVendor(e.target.value)}>
                  <option value="">All stores</option>
                  {vendors.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              <label className="inline-field">
                Search
                <input type="search" value={text} placeholder="Part, person, tag…" onChange={(e) => setText(e.target.value)} />
              </label>
              <label className="checkbox">
                <input type="checkbox" checked={urgentOnly} onChange={(e) => setUrgentOnly(e.target.checked)} /> Urgent only
              </label>
            </div>
            {error && <ErrorBox message={error} onRetry={reload} />}
            {loading && !data ? (
              <Loading />
            ) : shown.length === 0 && !error ? (
              <div className="empty">{all.length ? "Nothing matches the filters." : "Nothing to approve. 🎉"}</div>
            ) : (
              shown.map((r) => <ApprovalCard key={r.id} r={r} meta={meta} onChange={replace} flash={flash.show} />)
            )}
          </>
        )}
      </WithMeta>
    </>
  );
}

type Flash = (tone: "good" | "bad" | "warn", text: string) => void;

function ApprovalCard({ r, meta, onChange, flash }: { r: RequestDto; meta: PurchasesMeta; onChange: (r: RequestDto) => void; flash: Flash }) {
  const [busy, setBusy] = useState(false);
  const [denyAll, setDenyAll] = useState(false);
  /** Quantities typed in the rows (item id → text), so Approve all sends them too. */
  const [qtys, setQtys] = useState<Record<string, string>>({});
  const pending = r.items.filter((i) => i.status === "pending");
  const can = meta.canApprove;
  const edits = pendingQtyEdits(pending, qtys);

  const run = async (path: string, body: unknown, ok: string) => {
    setBusy(true);
    try {
      const next = await api<RequestDto>(path, { method: "POST", body });
      onChange(next);
      // Forget typed quantities of items that are no longer pending.
      setQtys((cur) => Object.fromEntries(Object.entries(cur).filter(([id]) => next.items.some((i) => i.id === id && i.status === "pending"))));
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
    <article className={`card pu-req${pending.length ? "" : " pu-done"}`}>
      <RequestHead r={r} showRequester editing={{ meta, onChange, flash }} />
      <div className="table-wrap">
        <table className="table pu-table">
          <thead>
            <tr>
              <th scope="col">Part</th>
              <th scope="col">Stock</th>
              <th scope="col" className="num">
                Each
              </th>
              <th scope="col" className="num">
                Qty
              </th>
              <th scope="col" className="num">
                Total
              </th>
              <th scope="col">{can ? "Decision" : "Status"}</th>
            </tr>
          </thead>
          <tbody>
            {r.items.map((i) => (
              <ApprovalRow
                key={i.id}
                i={i}
                can={can}
                disabled={busy}
                run={run}
                qty={qtys[i.id] ?? String(i.qty)}
                setQty={(v) => setQtys((cur) => ({ ...cur, [i.id]: v }))}
              />
            ))}
          </tbody>
        </table>
      </div>
      {can && pending.length > 1 && (
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-small btn-primary"
            disabled={busy || !edits.ok}
            title={edits.ok ? undefined : "Fix the quantities first (whole numbers, 1 or more)."}
            onClick={() =>
              run(
                `${API}/requests/${encodeURIComponent(r.id)}/decide`,
                { decision: "approve", seen: pending.map((i) => i.id), ...(edits.items.length ? { items: edits.items } : {}) },
                "Approved all items.",
              )
            }
          >
            Approve all ({pending.length})
          </button>
          {denyAll ? (
            <DenyForm
              label="Deny all"
              disabled={busy}
              onCancel={() => setDenyAll(false)}
              onDeny={async (note) => {
                if (await run(`${API}/requests/${encodeURIComponent(r.id)}/decide`, { decision: "deny", note }, "Denied all items.")) setDenyAll(false);
              }}
            />
          ) : (
            <button type="button" className="btn btn-small btn-danger-outline" disabled={busy} onClick={() => setDenyAll(true)}>
              Deny all…
            </button>
          )}
        </div>
      )}
    </article>
  );
}

function ApprovalRow({
  i,
  can,
  disabled,
  run,
  qty,
  setQty,
}: {
  i: ItemDto;
  can: boolean;
  disabled: boolean;
  run: (path: string, body: unknown, ok: string) => Promise<boolean>;
  qty: string;
  setQty: (v: string) => void;
}) {
  const [denying, setDenying] = useState(false);
  const pending = i.status === "pending";
  const parsed = parseQty(qty, 1, 10_000);
  const qtyOk = parsed !== null;
  const n = parsed ?? i.qty;
  const base = `${API}/items/${encodeURIComponent(i.id)}`;
  const priceChanged = i.priceNowCents !== null && i.priceNowCents !== i.unitPriceCents;

  return (
    <tr className={i.flags.length && pending ? "pu-row-flag" : !pending ? "row-muted" : undefined}>
      <td data-label="Part">
        <ItemName i={i} />
      </td>
      <td data-label="Stock">
        <span className="badges">
          <StockBadge inStock={i.inStockNow ?? i.inStockAtRequest} />
          <FlagBadges flags={i.flags} />
        </span>
        {i.checkedAt && <span className="muted small block">checked {relative(i.checkedAt)}</span>}
        {can && pending && i.source !== "manual" && (
          <button type="button" className="btn-link small" disabled={disabled} onClick={() => run(`${base}/recheck`, {}, "Price and stock re-checked.")}>
            Re-check
          </button>
        )}
      </td>
      <td data-label="Each" className="num">
        {money(i.unitPriceCents)}
        {priceChanged && <span className="small block tr-warn-text">now {money(i.priceNowCents)}</span>}
      </td>
      <td data-label="Qty" className="num">
        {can && pending ? <input type="number" className="pu-qty" min={1} step={1} value={qty} aria-label={`Quantity of ${i.name}`} onChange={(e) => setQty(e.target.value)} /> : i.qty}
      </td>
      <td data-label="Total" className="num">
        {money(i.unitPriceCents * (pending && qtyOk ? n : i.qty))}
      </td>
      <td data-label={can ? "Decision" : "Status"}>
        {can && pending ? (
          denying ? (
            <DenyForm
              label="Deny"
              disabled={disabled}
              onCancel={() => setDenying(false)}
              onDeny={async (note) => {
                if (await run(`${base}/decide`, { decision: "deny", note }, `Denied ${i.name}.`)) setDenying(false);
              }}
            />
          ) : (
            <span className="btn-row">
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={disabled || !qtyOk}
                onClick={() => run(`${base}/decide`, n !== i.qty ? { decision: "approve", qty: n } : { decision: "approve" }, `Approved ${i.name}.`)}
              >
                Approve
              </button>
              <button type="button" className="btn btn-xs btn-danger-outline" disabled={disabled} onClick={() => setDenying(true)}>
                Deny…
              </button>
            </span>
          )
        ) : (
          <>
            <ItemStatusBadge status={i.status} />
            {i.decisionNote && <span className="small block">“{i.decisionNote}”</span>}
          </>
        )}
        {i.inStockAtRequest === false && pending && <Badge tone="warn">Out of stock when requested</Badge>}
      </td>
    </tr>
  );
}

function DenyForm({ label, disabled, onDeny, onCancel }: { label: string; disabled: boolean; onDeny: (note: string | undefined) => void; onCancel: () => void }) {
  const id = useId();
  const [note, setNote] = useState("");
  return (
    <form
      className="pu-deny"
      onSubmit={(e) => {
        e.preventDefault();
        onDeny(note.trim() || undefined);
      }}
    >
      <label htmlFor={id} className="sr-only">
        Reason (shown to the requester)
      </label>
      <input id={id} type="text" autoFocus maxLength={300} placeholder="Reason (optional, they'll see it)" value={note} onChange={(e) => setNote(e.target.value)} />
      <button type="submit" className="btn btn-xs btn-danger" disabled={disabled}>
        {label}
      </button>
      <button type="button" className="btn btn-xs btn-ghost" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}
