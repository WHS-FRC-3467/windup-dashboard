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
import { AccountSelect, API, RequestTags, TagList, TagPicker, type TagValue } from "./shared";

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
