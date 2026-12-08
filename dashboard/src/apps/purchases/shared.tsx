/** Small pieces shared by the Windup Purchases pages. */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type {
  ItemDto,
  ItemStatus,
  OrderStatus,
  PurchasesMeta,
  ReimbursementStatus,
  RequestDto,
  RequestStatus,
  ShipmentStatus,
  TagDto,
} from "../../../../src/apps/purchases/types";
import { api, ApiError, AUTH_EVENT, driveUrl, errorMessage, type AuthProblem } from "../../api";
import { Badge, ErrorBox, Loading, useApi, type Tone } from "../../components";
import { fmtDate, fmtDateTime } from "../../format";
import { money, sameTag } from "./logic";

export const API = "/api/purchases";

/** /meta, loaded once per page. */
export function usePurchasesMeta() {
  return useApi<PurchasesMeta>(`${API}/meta`);
}

/** Render children once meta has loaded (or a spinner / error). */
export function WithMeta({ children }: { children: (meta: PurchasesMeta, reloadMeta: () => void) => ReactNode }) {
  const { data, error, loading, reload } = usePurchasesMeta();
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return null;
  return <>{children(data, reload)}</>;
}

/** POST a file as multipart "file" (the JSON `api()` helper can't send files). */
export async function uploadFile<T>(path: string, file: File): Promise<T> {
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch(path, { method: "POST", body: fd, credentials: "same-origin", headers: { accept: "application/json" } });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new CustomEvent<AuthProblem>(AUTH_EVENT, { detail: "unauthenticated" }));
    throw new ApiError(res.status, body?.error ?? `http_${res.status}`, body?.message ?? `Upload failed (${res.status}).`, body ?? {});
  }
  return body as T;
}

// ---------- status badges ----------

const ITEM: Record<ItemStatus, { tone: Tone; label: string }> = {
  pending: { tone: "warn", label: "Waiting for approval" },
  in_cart: { tone: "info", label: "Approved · in cart" },
  ordered: { tone: "info", label: "Ordered" },
  received: { tone: "good", label: "Received" },
  denied: { tone: "bad", label: "Denied" },
  withdrawn: { tone: "neutral", label: "Withdrawn" },
  cancelled: { tone: "neutral", label: "Cancelled" },
};
export const ItemStatusBadge = ({ status }: { status: ItemStatus }) => <Badge tone={ITEM[status]?.tone ?? "neutral"}>{ITEM[status]?.label ?? status}</Badge>;

const REQ: Record<RequestStatus, { tone: Tone; label: string }> = {
  pending: { tone: "warn", label: "Waiting for approval" },
  partly_approved: { tone: "info", label: "Partly approved" },
  approved: { tone: "info", label: "Approved" },
  denied: { tone: "bad", label: "Denied" },
  ordered: { tone: "info", label: "Ordered" },
  received: { tone: "good", label: "Received" },
  withdrawn: { tone: "neutral", label: "Withdrawn" },
  mixed: { tone: "neutral", label: "Mixed" },
};
export const RequestStatusBadge = ({ status }: { status: RequestStatus }) => <Badge tone={REQ[status]?.tone ?? "neutral"}>{REQ[status]?.label ?? status}</Badge>;

export const SHIP_LABEL: Record<ShipmentStatus, string> = {
  unknown: "No tracking info yet",
  info_received: "Label created",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  exception: "Problem with delivery",
  expired: "Tracking expired",
};
const SHIP_TONE: Record<ShipmentStatus, Tone> = {
  unknown: "neutral",
  info_received: "neutral",
  in_transit: "info",
  out_for_delivery: "info",
  delivered: "good",
  exception: "bad",
  expired: "warn",
};
export const ShipmentBadge = ({ status }: { status: ShipmentStatus }) => <Badge tone={SHIP_TONE[status] ?? "neutral"}>{SHIP_LABEL[status] ?? status}</Badge>;

const ORDER: Record<OrderStatus, { tone: Tone; label: string }> = {
  cart: { tone: "warn", label: "In cart" },
  ordered: { tone: "info", label: "Ordered" },
  received: { tone: "good", label: "Received" },
  cancelled: { tone: "neutral", label: "Cancelled" },
};
export const OrderStatusBadge = ({ status }: { status: OrderStatus }) => <Badge tone={ORDER[status]?.tone ?? "neutral"}>{ORDER[status]?.label ?? status}</Badge>;

const REIMB: Record<ReimbursementStatus, { tone: Tone; label: string }> = {
  submitted: { tone: "warn", label: "Submitted" },
  approved: { tone: "info", label: "Approved, not paid yet" },
  denied: { tone: "bad", label: "Denied" },
  paid: { tone: "good", label: "Paid" },
};
export const ReimbursementBadge = ({ status }: { status: ReimbursementStatus }) => <Badge tone={REIMB[status]?.tone ?? "neutral"}>{REIMB[status]?.label ?? status}</Badge>;

export function StockBadge({ inStock, label }: { inStock: boolean | null | undefined; label?: string }) {
  if (inStock === true) return <Badge tone="good">{label ?? "In stock"}</Badge>;
  if (inStock === false) return <Badge tone="bad">{label ?? "Out of stock"}</Badge>;
  return <Badge>Stock unknown</Badge>;
}

export function FlagBadges({ flags }: { flags: ItemDto["flags"] }) {
  if (!flags?.length) return null;
  return (
    <>
      {flags.includes("out_of_stock") && <Badge tone="bad">⚠ Out of stock now</Badge>}
      {flags.includes("price_changed") && <Badge tone="warn">⚠ Price changed</Badge>}
    </>
  );
}

// ---------- links, images ----------

export function ExtLink({ href, children }: { href: string | null | undefined; children: ReactNode }) {
  if (!href || !/^https?:\/\//i.test(href)) return <>{children}</>;
  return (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
      <span aria-hidden="true"> ↗</span>
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

export function HistoryLink({ url }: { url: string | null | undefined }) {
  if (!url) return null;
  return (
    <a className="small pu-history" href={url} target="_blank" rel="noreferrer noopener">
      Price &amp; stock history<span aria-hidden="true"> ↗</span>
      <span className="sr-only"> (VendorDiff, opens in a new tab)</span>
    </a>
  );
}

/** A product photo. Nothing at all (no empty box) when there's no photo or it fails to load. */
export function Thumb({ src, size = 44 }: { src: string | null | undefined; size?: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (!src || !/^https?:\/\//i.test(src) || failed) return null;
  return <img className="pu-thumb" src={src} alt="" width={size} height={size} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

export function FileLinks({ files }: { files: Array<{ id: string; driveFileId: string; name: string; at: number }> }) {
  if (!files.length) return null;
  return (
    <ul className="pu-files">
      {files.map((f) => (
        <li key={f.id}>
          <a href={driveUrl(f.driveFileId)} target="_blank" rel="noreferrer noopener">
            📎 {f.name}
            <span className="sr-only"> (opens in Google Drive)</span>
          </a>{" "}
          <span className="muted small">{fmtDate(f.at)}</span>
        </li>
      ))}
    </ul>
  );
}

// ---------- tags ----------

export function TagChip({ tag }: { tag: TagDto }) {
  return (
    <span className="pu-tag">
      <span className="pu-tag-dot" style={tag.color ? { background: tag.color } : undefined} aria-hidden="true" />
      {tag.name}
    </span>
  );
}

export function TagList({ tags }: { tags: TagDto[] }) {
  if (!tags.length) return null;
  return (
    <span className="pu-tags">
      {tags.map((t) => (
        <TagChip key={t.id} tag={t} />
      ))}
    </span>
  );
}

export interface TagValue {
  tagIds: number[];
  newTags: string[];
}

/** Pick existing tags (type to filter) or add a new one. */
export function TagPicker({ tags, value, onChange, label = "Tags", hint }: { tags: TagDto[]; value: TagValue; onChange: (v: TagValue) => void; label?: string; hint?: ReactNode }) {
  const id = useId();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const byId = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags]);
  const visible = tags.filter((t) => !t.hidden);
  const query = q.trim();
  const matches = visible.filter((t) => !value.tagIds.includes(t.id) && (!query || t.name.toLowerCase().includes(query.toLowerCase()))).slice(0, 12);
  const exact = visible.find((t) => sameTag(t.name, query)) ?? null;
  const alreadyNew = value.newTags.some((n) => sameTag(n, query));
  const canAdd = !!query && !exact && !alreadyNew && query.length <= 40;

  // After a pick the list closes (so it doesn't cover the buttons below); typing or clicking the box reopens it.
  const pick = (t: TagDto) => {
    if (!value.tagIds.includes(t.id)) onChange({ ...value, tagIds: [...value.tagIds, t.id] });
    setQ("");
    setOpen(false);
    inputRef.current?.focus();
  };
  const addNew = () => {
    if (!canAdd) return;
    onChange({ ...value, newTags: [...value.newTags, query] });
    setQ("");
    setOpen(false);
    inputRef.current?.focus();
  };
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (exact && !value.tagIds.includes(exact.id)) pick(exact);
      else if (matches.length === 1 && query) pick(matches[0]);
      else if (canAdd) addNew();
    } else if (e.key === "Escape") setOpen(false);
    else if (e.key === "Backspace" && !q) {
      if (value.newTags.length) onChange({ ...value, newTags: value.newTags.slice(0, -1) });
      else if (value.tagIds.length) onChange({ ...value, tagIds: value.tagIds.slice(0, -1) });
    }
  };

  return (
    <div className="field pu-tagpicker">
      <label htmlFor={id}>{label}</label>
      {(value.tagIds.length > 0 || value.newTags.length > 0) && (
        <div className="chips" aria-label="Chosen tags">
          {value.tagIds.map((tid) => {
            const t = byId.get(tid);
            return (
              <span key={tid} className="chip">
                {t?.color && <span className="pu-tag-dot" style={{ background: t.color }} aria-hidden="true" />}
                {t?.name ?? `Tag ${tid}`}
                <button type="button" aria-label={`Remove tag ${t?.name ?? tid}`} onClick={() => onChange({ ...value, tagIds: value.tagIds.filter((x) => x !== tid) })}>
                  ×
                </button>
              </span>
            );
          })}
          {value.newTags.map((n) => (
            <span key={`new-${n}`} className="chip">
              {n} <span className="small">(new)</span>
              <button type="button" aria-label={`Remove new tag ${n}`} onClick={() => onChange({ ...value, newTags: value.newTags.filter((x) => x !== n) })}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <input
        ref={inputRef}
        id={id}
        type="text"
        value={q}
        autoComplete="off"
        placeholder="Type to find or add a tag"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 150)}
        onKeyDown={onKey}
      />
      {open && (matches.length > 0 || canAdd) && (
        <ul className="pu-suggest" id={`${id}-list`} aria-label="Tag suggestions">
          {matches.map((t) => (
            <li key={t.id}>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => pick(t)}>
                <TagChip tag={t} />
              </button>
            </li>
          ))}
          {canAdd && (
            <li>
              <button type="button" className="pu-suggest-add" onMouseDown={(e) => e.preventDefault()} onClick={addNew}>
                ➕ Add “{query}”
              </button>
            </li>
          )}
        </ul>
      )}
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}

// ---------- requests ----------

export const requesterName = (r: { requester: { name: string | null; id: string } }) => r.requester.name ?? r.requester.id;

/** Where an admin can change a request's tags (Approvals, order pages). */
export interface TagEditing {
  meta: PurchasesMeta;
  onChange: (r: RequestDto) => void;
  flash: (tone: "good" | "bad" | "warn", text: string) => void;
}

/**
 * A request's tags; admins get "Edit tags" to override them (requesters sometimes tag things
 * wrong). Saves with PATCH /requests/:id/tags.
 */
export function RequestTags({ requestId, tags, editing }: { requestId: string; tags: TagDto[]; editing?: TagEditing }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<TagValue>({ tagIds: [], newTags: [] });
  const [busy, setBusy] = useState(false);
  const canEdit = !!editing?.meta.canApprove;

  if (open && editing) {
    const save = async (e: React.FormEvent) => {
      e.preventDefault();
      setBusy(true);
      try {
        editing.onChange(await api<RequestDto>(`${API}/requests/${encodeURIComponent(requestId)}/tags`, { method: "PATCH", body: value }));
        editing.flash("good", "Tags updated.");
        setOpen(false);
      } catch (err) {
        editing.flash("bad", errorMessage(err));
      } finally {
        setBusy(false);
      }
    };
    return (
      <form className="pu-tags-edit" onSubmit={save}>
        <TagPicker tags={editing.meta.tags} value={value} onChange={setValue} />
        <div className="btn-row">
          <button type="submit" className="btn btn-small btn-primary" disabled={busy}>
            Save tags
          </button>
          <button type="button" className="btn btn-small btn-ghost" disabled={busy} onClick={() => setOpen(false)}>
            Cancel
          </button>
        </div>
      </form>
    );
  }
  return (
    <span className="pu-tags-line">
      {tags.length ? <TagList tags={tags} /> : canEdit ? <span className="muted small">No tags</span> : null}
      {canEdit && (
        <button
          type="button"
          className="btn-link small"
          onClick={() => {
            setValue({ tagIds: tags.map((t) => t.id), newTags: [] });
            setOpen(true);
          }}
        >
          Edit tags
        </button>
      )}
    </span>
  );
}

/** Header lines for a request card. Pass `editing` to let admins change its tags. */
export function RequestHead({ r, showRequester = false, editing }: { r: RequestDto; showRequester?: boolean; editing?: TagEditing }) {
  return (
    <div className="pu-req-head">
      <div>
        <h3 className="pu-req-title">{r.title || (r.items.length === 1 ? r.items[0].name : `${r.items.length} items`)}</h3>
        <p className="muted small pu-req-sub">
          {showRequester && <>{requesterName(r)} · </>}
          {fmtDateTime(r.createdAt)}
          {r.neededBy && <> · needed by {r.neededBy}</>}
          {r.source === "slack" && " · from Slack"}
        </p>
      </div>
      <span className="badges">
        {r.priority === "urgent" && <Badge tone="bad">Urgent</Badge>}
        <RequestStatusBadge status={r.status} />
        <span className="pu-money">{money(r.estimatedCents)}</span>
      </span>
      {r.reason && <p className="pu-reason">{r.reason}</p>}
      <RequestTags requestId={r.id} tags={r.tags} editing={editing} />
    </div>
  );
}

/** One item's name, variant, SKU, store and links. */
export function ItemName({ i, showVendor = true }: { i: ItemDto; showVendor?: boolean }) {
  return (
    <span className="pu-item-name">
      <Thumb src={i.imageUrl} size={40} />
      <span>
        <ExtLink href={i.url}>{i.name}</ExtLink>
        <span className="muted small block">
          {[i.variantLabel, i.sku ? `SKU ${i.sku}` : null, showVendor ? i.vendorName : null].filter(Boolean).join(" · ")}
        </span>
        {i.notes && <span className="small block">Note: {i.notes}</span>}
        <HistoryLink url={i.historyUrl} />
      </span>
    </span>
  );
}

/** "asked for 3" under a quantity an admin changed since the request (approval or the real order). */
export function AskedFor({ i }: { i: Pick<ItemDto, "requestedQty" | "qty"> }) {
  if (i.requestedQty === null || i.requestedQty === i.qty) return null;
  return <span className="muted small block pu-asked">asked for {i.requestedQty}</span>;
}

/** Read-only items table for My requests. */
export function ItemsTable({ items }: { items: ItemDto[] }) {
  return (
    <div className="table-wrap">
      <table className="table pu-table">
        <thead>
          <tr>
            <th scope="col">Part</th>
            <th scope="col" className="num">
              Qty
            </th>
            <th scope="col" className="num">
              Each
            </th>
            <th scope="col" className="num">
              Total
            </th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id} className={i.status === "withdrawn" || i.status === "cancelled" ? "row-muted" : undefined}>
              <td data-label="Part">
                <ItemName i={i} />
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
              <td data-label="Status">
                <span className="badges">
                  <ItemStatusBadge status={i.status} />
                  {i.shipping && i.status === "ordered" && <ShipmentBadge status={i.shipping} />}
                  {(i.receivedQty > 0 || i.status === "received") && (
                    <Badge tone={i.receivedQty >= i.qty ? "good" : "warn"}>
                      Received {i.receivedQty}/{i.qty}
                    </Badge>
                  )}
                  <FlagBadges flags={i.status === "pending" || i.status === "in_cart" ? i.flags : []} />
                </span>
                {i.decisionNote && <span className="small block">“{i.decisionNote}”</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Switch between the Tracking list and the Board. */
export function TrackingSwitch({ current }: { current: "list" | "board" }) {
  return (
    <nav className="segmented pu-seg" aria-label="Tracking view">
      <Link to="/purchases/tracking" aria-current={current === "list" ? "page" : undefined}>
        Orders
      </Link>
      <Link to="/purchases/board" aria-current={current === "board" ? "page" : undefined}>
        Board
      </Link>
    </nav>
  );
}

/** A dollar amount text box (parse with parseDollars). */
export function MoneyField({ label, value, onChange, hint, placeholder }: { label: string; value: string; onChange: (v: string) => void; hint?: string; placeholder?: string }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="text" inputMode="decimal" className="pu-price" value={value} placeholder={placeholder ?? "0.00"} onChange={(e) => onChange(e.target.value)} />
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}

/** A button that picks one image or PDF. */
export function UploadButton({ label, onFile, disabled }: { label: string; onFile: (f: File) => void; disabled?: boolean }) {
  const id = useId();
  return (
    <span className="pu-upload">
      <input
        id={id}
        type="file"
        className="sr-only"
        accept="image/*,application/pdf"
        disabled={disabled}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) onFile(f);
        }}
      />
      <label htmlFor={id} className={`btn btn-small${disabled ? " pu-disabled" : ""}`}>
        📎 {label}
      </label>
    </span>
  );
}

/**
 * Dropdown of the team's financial accounts (Settings → Windup Purchases → Spending accounts).
 * `current` keeps an account selectable after it was removed from Settings.
 */
export function AccountSelect({
  id,
  accounts,
  value,
  onChange,
  current,
  required,
  disabled,
  autoFocus,
  ariaLabel,
}: {
  id?: string;
  accounts: string[];
  value: string;
  onChange: (v: string) => void;
  current?: string | null;
  required?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  ariaLabel?: string;
}) {
  const list = current && !accounts.some((a) => a.toLowerCase() === current.toLowerCase()) ? [...accounts, current] : accounts;
  return (
    <select id={id} value={value} required={required} disabled={disabled} autoFocus={autoFocus} aria-label={ariaLabel} onChange={(e) => onChange(e.target.value)}>
      <option value="">{required ? "Choose an account…" : "No account"}</option>
      {list.map((a) => (
        <option key={a} value={a}>
          {a}
        </option>
      ))}
    </select>
  );
}

/** A popup over the page (native <dialog>: focus stays inside, Esc asks to close). */
export function Modal({ labelledBy, onClose, children }: { labelledBy: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => d?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="modal"
      aria-labelledby={labelledBy}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}
