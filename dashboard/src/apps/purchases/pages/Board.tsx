import { useState } from "react";
import type { BoardItem } from "../../../../../src/apps/purchases/types";
import { Badge, ErrorBox, Loading, PageHeader, useApi } from "../../../components";
import { money } from "../logic";
import { API, ExtLink, FlagBadges, ShipmentBadge, TagList, Thumb, TrackingSwitch } from "../shared";

const COLUMNS: Array<{ id: BoardItem["column"]; label: string }> = [
  { id: "requested", label: "Requested" },
  { id: "in_cart", label: "Approved · in cart" },
  { id: "ordered", label: "Ordered" },
  { id: "shipped", label: "Shipped" },
  { id: "received", label: "Received" },
];

/** Kanban of every live item, from request to received. */
export function PurchaseBoardPage() {
  const { data, error, loading, reload } = useApi<BoardItem[]>(`${API}/board`);
  const [q, setQ] = useState("");
  const t = q.trim().toLowerCase();
  const items = (data ?? []).filter(
    (i) => !t || [i.name, i.sku, i.vendorName, i.requesterName, i.requestTitle, ...i.tags.map((x) => x.name)].some((s) => s && s.toLowerCase().includes(t)),
  );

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
          <input type="search" value={q} placeholder="Part, store, person, tag…" onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : (
        <div className="pu-board">
          {COLUMNS.map((c) => {
            const col = items.filter((i) => i.column === c.id);
            return (
              <section key={c.id} className="pu-col" aria-label={`${c.label}: ${col.length}`}>
                <h2 className="pu-col-h">
                  {c.label} <span className="muted small">{col.length}</span>
                </h2>
                {col.length === 0 ? (
                  <p className="muted small">Nothing here.</p>
                ) : (
                  <ul className="pu-col-list">
                    {col.map((i) => (
                      <li key={i.id} className="pu-board-card">
                        <div className="pu-item-name">
                          <Thumb src={i.imageUrl} size={36} />
                          <span>
                            <ExtLink href={i.url}>{i.name}</ExtLink>
                            <span className="muted small block">
                              {i.qty} × {money(i.unitPriceCents)} · {i.vendorName}
                            </span>
                          </span>
                        </div>
                        <span className="small block">
                          {i.requesterName ?? "—"}
                          {i.requestTitle ? ` · ${i.requestTitle}` : ""}
                        </span>
                        <span className="badges">
                          {c.id === "shipped" && i.shipping && <ShipmentBadge status={i.shipping} />}
                          {i.receivedQty > 0 && i.receivedQty < i.qty && (
                            <Badge tone="warn">
                              {i.receivedQty}/{i.qty} in
                            </Badge>
                          )}
                          <FlagBadges flags={c.id === "requested" || c.id === "in_cart" ? i.flags : []} />
                        </span>
                        <TagList tags={i.tags} />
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
