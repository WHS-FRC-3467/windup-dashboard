/**
 * An order's financial account, who it is for and its tags, editable by admins.
 * The account (PATCH /orders/:id {account}) is one per order and is not a tag.
 * Recorded and imported orders (e.g. from vendor emails) edit "For" and tags together
 * (PATCH /orders/:id/details). Orders built from approved carts list each request with its
 * requester and tags; admins can override each request's tags (PATCH /requests/:id/tags).
 */
import { useId, useState } from "react";
import type { OrderDto, PurchasesMeta, TagDto } from "../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../api";
import { Badge } from "../../components";
import { fmtDate } from "../../format";
import { money } from "./logic";
import { CancelLineButton, canCancelLine, OrderAdminActions } from "./OrderAdmin";
import { AccountSelect, API, ItemName, RequestTags, TagList, TagPicker, type TagValue } from "./shared";

type Flash = (tone: "good" | "bad" | "warn", text: string) => void;

/** Distinct tags across an order's items (they come from the items' requests). */
export function orderTags(o: OrderDto): TagDto[] {
  const seen = new Map<number, TagDto>();
  for (const i of o.items) for (const t of i.tags) seen.set(t.id, t);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Distinct "For" names across an order's items. */
export function orderFor(o: OrderDto): string[] {
  return [...new Set(o.items.map((i) => i.requesterName).filter((x): x is string => !!x))];
}

export function OrderDetails(props: { o: OrderDto; meta: PurchasesMeta; onChange: (o: OrderDto) => void; flash: Flash }) {
  return (
    <>
      {props.o.status !== "cart" && <OrderAccount {...props} />}
      {props.o.origin === "past_order" ? <RecordedOrderDetails {...props} /> : <CartOrderRequests {...props} />}
    </>
  );
}

/** Which financial account paid for a placed order. Admins change it here; it saves on change. */
export function OrderAccount({ o, meta, onChange, flash }: { o: OrderDto; meta: PurchasesMeta; onChange: (o: OrderDto) => void; flash: Flash }) {
  const uid = useId();
  const [busy, setBusy] = useState(false);
  const save = async (account: string) => {
    setBusy(true);
    try {
      onChange(await api<OrderDto>(`${API}/orders/${encodeURIComponent(o.id)}`, { method: "PATCH", body: { account: account || null } }));
      flash("good", account ? `Account set to ${account}.` : "Account cleared.");
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pu-order-details">
      {meta.canApprove ? (
        <label className="inline-field" htmlFor={`${uid}-acct`}>
          Spending account
          <AccountSelect id={`${uid}-acct`} accounts={meta.accounts} value={o.account ?? ""} current={o.account} disabled={busy} onChange={(v) => void save(v)} />
        </label>
      ) : (
        <span className="small">
          <span className="muted">Spending account:</span> {o.account ?? <span className="muted">not set</span>}
        </span>
      )}
      {!o.account && <Badge tone="warn">No account</Badge>}
    </div>
  );
}

/** One line per request in a cart order: who it's for, its tags, and (admins) "Edit tags". */
function CartOrderRequests({ o, meta, onChange, flash }: { o: OrderDto; meta: PurchasesMeta; onChange: (o: OrderDto) => void; flash: Flash }) {
  const byRequest = new Map<string, { name: string | null; tags: TagDto[]; items: number }>();
  for (const i of o.items) {
    const r = byRequest.get(i.requestId) ?? { name: i.requesterName, tags: i.tags, items: 0 };
    r.items++;
    byRequest.set(i.requestId, r);
  }
  // After a tag change, reload the order so every item shows the new tags.
  const refresh = async () => {
    try {
      onChange(await api<OrderDto>(`${API}/orders/${encodeURIComponent(o.id)}`));
    } catch (e) {
      flash("bad", errorMessage(e));
    }
  };
  return (
    <ul className="pu-order-requests">
      {[...byRequest].map(([rid, r]) => (
        <li key={rid} className="pu-order-details">
          <span className="small">
            <span className="muted">For:</span> {r.name ?? <span className="muted">unknown</span>}
            <span className="muted"> · {r.items === 1 ? "1 item" : `${r.items} items`}</span>
          </span>
          <RequestTags requestId={rid} tags={r.tags} editing={{ meta, onChange: () => void refresh(), flash }} />
        </li>
      ))}
    </ul>
  );
}

function RecordedOrderDetails({ o, meta, onChange, flash }: { o: OrderDto; meta: PurchasesMeta; onChange: (o: OrderDto) => void; flash: Flash }) {
  const uid = useId();
  const tags = orderTags(o);
  const names = orderFor(o);
  const [editing, setEditing] = useState(false);
  const [forName, setForName] = useState("");
  const [value, setValue] = useState<TagValue>({ tagIds: [], newTags: [] });
  const [busy, setBusy] = useState(false);

  const start = () => {
    setForName(names.length === 1 ? names[0] : "");
    setValue({ tagIds: tags.map((t) => t.id), newTags: [] });
    setEditing(true);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const body = { requesterName: forName.trim() || null, ...value };
      onChange(await api<OrderDto>(`${API}/orders/${encodeURIComponent(o.id)}/details`, { method: "PATCH", body }));
      flash("good", "Order updated.");
      setEditing(false);
    } catch (err) {
      flash("bad", errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <form className="pu-order-details pu-order-details-edit" onSubmit={save} aria-labelledby={`${uid}-h`}>
        <h3 id={`${uid}-h`} className="sr-only">
          Edit who this order is for and its tags
        </h3>
        <div className="field">
          <label htmlFor={`${uid}-for`}>For</label>
          <input id={`${uid}-for`} type="text" maxLength={80} value={forName} placeholder="e.g. Build team, Outreach, a student's name" onChange={(e) => setForName(e.target.value)} />
        </div>
        <TagPicker tags={meta.tags} value={value} onChange={setValue} />
        <div className="btn-row">
          <button type="submit" className="btn btn-small btn-primary" disabled={busy}>
            Save
          </button>
          <button type="button" className="btn btn-small btn-ghost" disabled={busy} onClick={() => setEditing(false)}>
            Cancel
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="pu-order-details">
      <span className="small">
        <span className="muted">For:</span> {names.length ? names.join(", ") : <span className="muted">not set</span>}
      </span>
      <span className="small">
        <span className="muted">Tags:</span> {tags.length ? <TagList tags={tags} /> : <span className="muted">none</span>}
      </span>
      {meta.canApprove && (
        <button type="button" className="btn btn-small btn-ghost" onClick={start}>
          Edit for &amp; tags
        </button>
      )}
    </div>
  );
}

/**
 * The bar above an order's items: spending account, who it's for, tags, and the admin
 * actions (Edit order…, Undo Mark ordered), on one wrapping row instead of a stack.
 */
export function OrderMetaBar(props: { o: OrderDto; meta: PurchasesMeta; onChange: (o: OrderDto) => void; onRemoved: () => void; flash: Flash }) {
  return (
    <div className="pu-order-meta">
      <OrderDetails o={props.o} meta={props.meta} onChange={props.onChange} flash={props.flash} />
      <OrderAdminActions {...props} />
    </div>
  );
}

const sameTags = (a: TagDto[], b: TagDto[]) => a.length === b.length && a.every((t) => b.some((x) => x.id === t.id));

/**
 * An order's lines as a table. "For" and "Tags" get a column only when they differ between
 * lines; when every line has the same ones they are already in the bar above (OrderMetaBar).
 */
export function OrderItemsTable({ o, meta, onChange, flash, ofQty }: { o: OrderDto; meta: PurchasesMeta; onChange: (o: OrderDto) => void; flash: Flash; /** Item id → quantity ordered, for lines shown with only part of it (History, partial receipt). */ ofQty?: Record<string, number> }) {
  const showFor = orderFor(o).length > 1;
  const showTags = o.items.some((i) => !sameTags(i.tags, o.items[0].tags));
  const canCancel = meta.canApprove && o.items.some((i) => canCancelLine(o, i));
  return (
    <div className="table-wrap">
      <table className="table pu-table pu-lines-ro">
        <thead>
          <tr>
            <th scope="col">Part</th>
            {showFor && <th scope="col">For</th>}
            <th scope="col" className="num">
              Qty
            </th>
            <th scope="col" className="num">
              Each
            </th>
            <th scope="col" className="num">
              Total
            </th>
            {showTags && <th scope="col">Tags</th>}
            {canCancel && (
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {o.items.map((i) => (
            <tr key={i.id} className={i.status === "cancelled" ? "row-muted" : undefined}>
              <td data-label="Part">
                <ItemName i={i} showVendor={false} />
                {i.status === "cancelled" && <Badge tone="bad">Cancelled</Badge>}
              </td>
              {showFor && <td data-label="For">{i.requesterName ?? "—"}</td>}
              <td data-label="Qty" className="num nowrap">
                {i.qty}
                {ofQty?.[i.id] !== undefined && ofQty[i.id] !== i.qty && <span className="muted small"> of {ofQty[i.id]}</span>}
              </td>
              <td data-label="Each" className="num nowrap">
                {money(i.unitPriceCents)}
              </td>
              <td data-label="Total" className="num nowrap">
                {money(i.lineCents)}
              </td>
              {showTags && (
                <td data-label="Tags">
                  <TagList tags={i.tags} />
                </td>
              )}
              {canCancel && <td>{canCancelLine(o, i) && <CancelLineButton o={o} i={i} onChange={onChange} flash={flash} />}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A placed order's amounts, who ordered it and when it arrived (History and Spending → By account). */
export function OrderFacts({ o, receivedAt = o.receivedAt }: { o: OrderDto; receivedAt?: number | null }) {
  return (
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
        <dd>{receivedAt ? fmtDate(receivedAt) : "—"}</dd>
      </div>
    </dl>
  );
}
