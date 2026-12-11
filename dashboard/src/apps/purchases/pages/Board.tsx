import { useState } from "react";
import { Link } from "react-router";
import type { BoardItem, TagDto } from "../../../../../src/apps/purchases/types";
import { Badge, ErrorBox, Loading, PageHeader, useApi } from "../../../components";
import { fmtDate } from "../../../format";
import { money, plural } from "../logic";
import { API, FlagBadges, ShipmentBadge, TagList, TrackingSwitch } from "../shared";

type Column = BoardItem["column"];

const COLUMNS: Array<{ id: Column; label: string }> = [
  { id: "requested", label: "Requested" },
  { id: "in_cart", label: "Approved · in cart" },
  { id: "ordered", label: "Ordered" },
  { id: "shipped", label: "Shipped" },
  { id: "received", label: "Received" },
];
const RANK: Record<Column, number> = { requested: 0, in_cart: 1, ordered: 2, shipped: 3, received: 4 };

/** One Board card: a placed order, a vendor's cart, or one request still awaiting approval. */
export interface BoardCard {
  key: string;
  kind: "request" | "cart" | "order";
  column: Column;
  items: BoardItem[];
}

/**
 * Groups the Board's items into cards: requests awaiting approval by request, approved parts
 * by their vendor's cart, and placed orders by order. An order sits in the column of its
 * least-advanced item, so a partly received order stays under Ordered or Shipped.
 */
export function boardCards(items: BoardItem[]): BoardCard[] {
  const cards = new Map<string, BoardCard>();
  for (const i of items) {
    const kind = !i.orderId ? "request" : i.column === "in_cart" ? "cart" : "order";
    const key = kind === "request" ? `r:${i.requestId}` : `o:${i.orderId}`;
    const c = cards.get(key) ?? { key, kind, column: i.column, items: [] };
    c.items.push(i);
    if (RANK[i.column] < RANK[c.column]) c.column = i.column;
    cards.set(key, c);
  }
  return [...cards.values()];
}

const distinct = <T,>(xs: Array<T | null | undefined>) => [...new Set(xs.filter((x): x is T => x !== null && x !== undefined))];

function cardTags(items: BoardItem[]): TagDto[] {
  const seen = new Map<number, TagDto>();
  for (const i of items) for (const t of i.tags) seen.set(t.id, t);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** "Jordan Lee", "Jordan Lee, Sam Patel" or "Jordan Lee +2". */
function names(xs: string[]) {
  if (xs.length <= 2) return xs.join(", ");
  return `${xs[0]} +${xs.length - 1}`;
}

/** Kanban of live orders, carts and requests, from request to received. */
export function PurchaseBoardPage() {
  const { data, error, loading, reload } = useApi<BoardItem[]>(`${API}/board`);
  const [q, setQ] = useState("");
  const t = q.trim().toLowerCase();
  const matches = (i: BoardItem) =>
    [i.name, i.sku, i.vendorName, i.requesterName, i.requestTitle, i.order?.vendorOrderNo, ...i.tags.map((x) => x.name)].some((s) => s && s.toLowerCase().includes(t));
  // A card shows when any of its items matches, and then shows all of them.
  const cards = boardCards(data ?? []).filter((c) => !t || c.items.some(matches));

  return (
    <>
      <PageHeader title="Board">
        <TrackingSwitch current="board" />
        <button type="button" className="btn btn-small" onClick={reload} disabled={loading}>
          Refresh
        </button>
      </PageHeader>
      <div className="toolbar">
        <label className="inline-field">
          Filter
          <input type="search" value={q} placeholder="Store, order #, part, person, tag…" onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : (
        <div className="pu-board">
          {COLUMNS.map((c) => {
            const col = cards.filter((x) => x.column === c.id);
            return (
              <section key={c.id} className="pu-col" aria-label={`${c.label}: ${plural(col.length, c.id === "requested" ? "request" : c.id === "in_cart" ? "cart" : "order")}`}>
                <h2 className="pu-col-h">
                  {c.label} <span className="pu-col-count">{col.length}</span>
                </h2>
                {col.length === 0 ? (
                  <p className="muted small">Nothing here.</p>
                ) : (
                  <ul className="pu-col-list">
                    {col.map((card) => (
                      <li key={card.key}>
                        <BoardCardView card={card} />
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

function BoardCardView({ card }: { card: BoardCard }) {
  const [open, setOpen] = useState(false);
  const first = card.items[0];
  const o = first.order;
  const est = card.items.reduce((s, i) => s + i.lineCents, 0);
  const total = o?.totalCents ?? est;
  const people = distinct(card.items.map((i) => i.requesterName));
  const tags = cardTags(card.items);
  const qty = card.items.reduce((s, i) => s + i.qty, 0);
  const got = card.items.reduce((s, i) => s + Math.min(i.receivedQty, i.qty), 0);
  const shipping = distinct(card.items.map((i) => i.shipping))[0];
  const flags = distinct(card.items.flatMap((i) => i.flags));
  const vendors = distinct(card.items.map((i) => i.vendorName));

  const title =
    card.kind === "request" ? (first.requestTitle ?? first.name) : card.kind === "cart" ? `${first.vendorName} cart` : first.vendorName;
  const sub =
    card.kind === "order"
      ? [o?.vendorOrderNo ? `#${o.vendorOrderNo}` : "No order # yet", o?.placedAt ? fmtDate(o.placedAt) : null].filter(Boolean).join(" · ")
      : card.kind === "request"
        ? vendors.join(", ")
        : null;
  const to =
    card.kind === "request" ? "/purchases/approvals" : card.kind === "cart" ? "/purchases/carts" : card.column === "received" ? "/purchases/history" : "/purchases/tracking";

  return (
    <article className={`pu-board-card pu-board-${card.kind}`}>
      <header className="pu-bc-head">
        <Link to={to} className="pu-bc-title">
          {title}
        </Link>
        <span className="pu-bc-total">{money(total)}</span>
      </header>
      {sub && <p className="pu-bc-sub">{sub}</p>}
      <p className="pu-bc-line">
        {plural(card.items.length, "item")}
        {people.length > 0 && (
          <>
            <span className="muted"> · for </span>
            {names(people)}
          </>
        )}
      </p>
      {open ? (
        <ul className="pu-bc-items">
          {card.items.map((i) => (
            <li key={i.id}>
              <span className="pu-bc-qty">{i.qty}×</span>
              <span>{i.name}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="pu-bc-preview">{card.items.map((i) => (card.items.length === 1 ? `${i.qty} × ${i.name}` : i.name)).join(" · ")}</p>
      )}
      {card.items.length > 1 && (
        <button type="button" className="btn-link small pu-bc-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide items" : `Show all ${card.items.length}`}
        </button>
      )}
      {(card.column === "shipped" || (got > 0 && got < qty) || o?.needsReview || o?.origin === "past_order" || flags.length > 0) && (
        <span className="badges">
          {card.column === "shipped" && shipping && <ShipmentBadge status={shipping} />}
          {got > 0 && got < qty && (
            <Badge tone="warn">
              {got}/{qty} received
            </Badge>
          )}
          {o?.needsReview && <Badge tone="warn">Needs review</Badge>}
          {o?.origin === "past_order" && <Badge tone="info">Recorded</Badge>}
          <FlagBadges flags={flags} />
        </span>
      )}
      <TagList tags={tags} />
    </article>
  );
}
