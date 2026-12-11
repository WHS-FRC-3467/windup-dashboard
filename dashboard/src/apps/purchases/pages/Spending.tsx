import { Fragment, useState } from "react";
import { Link } from "react-router";
import type { AccountSpendingDto, OrderDto, PurchasesMeta, ReimbursementDto, SpendingDto, SpendingRow } from "../../../../../src/apps/purchases/types";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { fmtDate } from "../../../format";
import { money, partlyReceived, plural } from "../logic";
import { OrderFacts, OrderItemsTable, OrderMetaBar } from "../OrderDetails";
import { API, FileLinks, OrderStatusBadge, ReimbursementBadge, WithMeta } from "../shared";

/** Season budget and where the money went. Mentors only. */
export function PurchaseSpendingPage() {
  return (
    <WithMeta>
      {(meta) =>
        meta.canSeeSpending ? (
          <SpendingBody meta={meta} />
        ) : (
          <>
            <PageHeader title="Spending" />
            <ErrorBox message="Spending is only shown to mentors." />
          </>
        )
      }
    </WithMeta>
  );
}

function SpendingBody({ meta }: { meta: PurchasesMeta }) {
  const { data, error, loading, reload } = useApi<SpendingDto>(`${API}/spending`);
  const flash = useFlash();
  return (
    <>
      <PageHeader title="Spending">
        <a className="btn btn-small" href={`${API}/spending.csv`} download>
          Download CSV
        </a>
      </PageHeader>
      {flash.node}
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : data ? (
        <>
          <p className="muted small">
            Season {data.seasonLabel}: {fmtDate(data.seasonFrom)} – {fmtDate(data.seasonTo - 1)}.
          </p>
          <BudgetBar s={data} />
          <h2>By account</h2>
          <p className="muted small">
            Money spent from each financial account: placed orders (with shipping and tax) and paid reimbursements. Each one counts once, so these rows add up to Spent. The account is picked
            when an order is marked ordered; change it on the order under Tracking or History, or here. Click an account to see its orders and reimbursements.
          </p>
          <AccountTable rows={data.byAccount ?? []} spentCents={data.spentCents} meta={meta} flash={flash.show} onChanged={reload} />
          <h2>By tag</h2>
          <p className="muted small">A request with two tags counts toward both, so these rows can add up to more than the total. Shipping and tax are split across each order's items.</p>
          <RowsTable rows={data.byTag} first="Tag" />
          <h2>By store</h2>
          <RowsTable rows={data.byVendor} first="Store" />
          <h2>By month</h2>
          <MonthBars months={data.byMonth} />
        </>
      ) : null}
    </>
  );
}

function BudgetBar({ s }: { s: SpendingDto }) {
  const used = s.spentCents + s.committedCents + s.pendingCents;
  const scale = Math.max(s.budgetCents, used, 1);
  const pct = (c: number) => `${Math.max(0, (c / scale) * 100)}%`;
  const over = s.remainingCents < 0;
  return (
    <section className="card" aria-label="Season budget">
      <div className="stat-row">
        <Stat label="Budget" value={money(s.budgetCents)} />
        <Stat label="Spent" value={money(s.spentCents)} />
        <Stat label="Committed" value={money(s.committedCents)} />
        <Stat label="Waiting for approval" value={money(s.pendingCents)} />
        <Stat label={over ? "Over budget" : "Left"} value={money(Math.abs(s.remainingCents))} tone={over ? "bad" : undefined} />
      </div>
      <div
        className="pu-budget"
        role="img"
        aria-label={`Spent ${money(s.spentCents)}, committed ${money(s.committedCents)}, pending ${money(s.pendingCents)} of a ${money(s.budgetCents)} budget`}
      >
        <span className="pu-budget-spent" style={{ width: pct(s.spentCents) }} />
        <span className="pu-budget-committed" style={{ width: pct(s.committedCents) }} />
        <span className="pu-budget-pending" style={{ width: pct(s.pendingCents) }} />
        {used > s.budgetCents && s.budgetCents > 0 && <span className="pu-budget-line" style={{ left: pct(s.budgetCents) }} />}
      </div>
      <ul className="pu-legend small">
        <li>
          <span className="pu-swatch pu-budget-spent" aria-hidden="true" /> Spent: placed orders (with shipping and tax) and paid reimbursements
        </li>
        <li>
          <span className="pu-swatch pu-budget-committed" aria-hidden="true" /> Committed: items in carts and approved reimbursements
        </li>
        <li>
          <span className="pu-swatch pu-budget-pending" aria-hidden="true" /> Waiting for approval
        </li>
      </ul>
      {(s.awaitingReviewCents ?? 0) > 0 && (
        <p className="muted small">
          {money(s.awaitingReviewCents)} of Spent is {plural(s.awaitingReviewOrders, "order")} waiting under <Link to="/purchases/tracking">Needs review</Link> on the Tracking page.
        </p>
      )}
    </section>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "bad" }) {
  return (
    <div className="stat">
      <span className={`stat-value${tone ? " tr-flag-text" : ""}`}>{value}</span>
      <span className="stat-label">{label}</span>
    </div>
  );
}

function RowsTable({ rows, first }: { rows: SpendingRow[]; first: string }) {
  if (!rows.length) return <p className="muted">Nothing yet this season.</p>;
  const max = Math.max(1, ...rows.map((r) => r.spentCents + r.committedCents + r.pendingCents));
  return (
    <div className="table-wrap">
      <table className="table pu-table">
        <thead>
          <tr>
            <th scope="col">{first}</th>
            <th scope="col" className="num">
              Spent
            </th>
            <th scope="col" className="num">
              Committed
            </th>
            <th scope="col" className="num">
              Pending
            </th>
            <th scope="col" className="pu-barcol">
              <span className="sr-only">Bar</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td data-label={first}>{r.label}</td>
              <td data-label="Spent" className="num">
                {money(r.spentCents)}
              </td>
              <td data-label="Committed" className="num">
                {money(r.committedCents)}
              </td>
              <td data-label="Pending" className="num">
                {money(r.pendingCents)}
              </td>
              <td className="pu-barcol" aria-hidden="true">
                <span className="pu-minibar">
                  <span className="pu-budget-spent" style={{ width: `${(r.spentCents / max) * 100}%` }} />
                  <span className="pu-budget-committed" style={{ width: `${(r.committedCents / max) * 100}%` }} />
                  <span className="pu-budget-pending" style={{ width: `${(r.pendingCents / max) * 100}%` }} />
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type Flash = (tone: "good" | "bad" | "warn", text: string) => void;

/** Spent per financial account, with each account's share of everything spent. Click a row to see what makes it up. */
function AccountTable({ rows, spentCents, meta, flash, onChanged }: { rows: SpendingRow[]; spentCents: number; meta: PurchasesMeta; flash: Flash; onChanged: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!rows.length) return <p className="muted">No accounts are set up. An admin can add them in Settings → Windup Purchases → Spending accounts.</p>;
  const max = Math.max(1, ...rows.map((r) => r.spentCents));
  const toggle = (key: string) => setOpen(open === key ? null : key);
  return (
    <div className="table-wrap">
      <table className="table pu-table pu-accounts">
        <thead>
          <tr>
            <th scope="col">Account</th>
            <th scope="col" className="num">
              Spent
            </th>
            <th scope="col" className="num">
              Share
            </th>
            <th scope="col" className="pu-barcol">
              <span className="sr-only">Bar</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <Fragment key={r.key}>
              <tr className={`pu-click${r.key === "none" ? " pu-row-flag" : ""}${open === r.key ? " pu-open" : ""}`} onClick={() => toggle(r.key)}>
                <td data-label="Account">
                  <button type="button" className="btn-link pu-disclose" aria-expanded={open === r.key} onClick={(e) => (e.stopPropagation(), toggle(r.key))}>
                    <span>{r.label}</span>
                  </button>
                  {r.key === "none" && <span className="muted small block">Orders and reimbursements with no account picked yet</span>}
                </td>
                <td data-label="Spent" className="num">
                  {money(r.spentCents)}
                  {(r.awaitingReviewCents ?? 0) > 0 && <span className="muted small block">incl. {money(r.awaitingReviewCents!)} awaiting review</span>}
                </td>
                <td data-label="Share" className="num">
                  {spentCents > 0 ? `${Math.round((r.spentCents / spentCents) * 100)}%` : "—"}
                </td>
                <td className="pu-barcol" aria-hidden="true">
                  <span className="pu-minibar">
                    <span className="pu-budget-spent" style={{ width: `${(r.spentCents / max) * 100}%` }} />
                  </span>
                </td>
              </tr>
              {open === r.key && (
                <tr className="pu-detail-row">
                  <td colSpan={4}>
                    <AccountDetail accountKey={r.key} label={r.label} meta={meta} flash={flash} onChanged={onChanged} />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Total spent</th>
            <td className="num pu-money">{money(spentCents)}</td>
            <td />
            <td className="pu-barcol" />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** One account's orders and paid reimbursements this season, newest first; each order opens like on History. */
function AccountDetail({ accountKey, label, meta, flash, onChanged }: { accountKey: string; label: string; meta: PurchasesMeta; flash: Flash; onChanged: () => void }) {
  const { data, error, loading, reload } = useApi<AccountSpendingDto>(`${API}/spending/accounts/${encodeURIComponent(accountKey)}`);
  // An edit can move an order to another account or change its amounts: reload this list and the totals.
  const changed = () => {
    reload();
    onChanged();
  };
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  if (loading && !data) return <Loading />;
  if (!data) return null;
  const n = data.orders.length + data.reimbursements.length;
  if (!n) return <p className="muted pu-acct-empty">Nothing was spent from {label} this season.</p>;
  return (
    <div className="pu-acct-detail">
      <p className="muted small">
        {[data.orders.length && plural(data.orders.length, "order"), data.reimbursements.length && plural(data.reimbursements.length, "paid reimbursement")].filter(Boolean).join(" and ")} this season,{" "}
        adding up to {money(data.spentCents)}.
      </p>
      <table className="table pu-table pu-acct-orders">
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Store</th>
            <th scope="col">Items</th>
            <th scope="col" className="num">
              Amount
            </th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {data.orders.map((o) => (
            <AccountOrderRow key={o.id} o={o} meta={meta} flash={flash} onChanged={changed} />
          ))}
          {data.reimbursements.map((r) => (
            <ReimbursementRow key={r.id} r={r} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AccountOrderRow({ o, meta, flash, onChanged }: { o: OrderDto & { spentCents: number }; meta: PurchasesMeta; flash: Flash; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const live = o.items.filter((i) => i.status === "ordered" || i.status === "received");
  return (
    <>
      <tr className="pu-click" onClick={() => setOpen(!open)}>
        <td data-label="Date" className="nowrap">
          {fmtDate(o.placedAt ?? o.createdAt)}
        </td>
        <td data-label="Store">
          <button type="button" className="btn-link" aria-expanded={open} onClick={(e) => (e.stopPropagation(), setOpen(!open))}>
            {o.vendorName}
          </button>
          {o.vendorOrderNo && <span className="muted small block">#{o.vendorOrderNo}</span>}
        </td>
        <td data-label="Items">
          {plural(live.length, "item")}
          <span className="muted small block">
            {live
              .slice(0, 3)
              .map((i) => i.name)
              .join(", ")}
            {live.length > 3 ? "…" : ""}
          </span>
        </td>
        <td data-label="Amount" className="num">
          {money(o.spentCents)}
        </td>
        <td data-label="Status">
          <span className="badges">
            {partlyReceived(o) ? <Badge tone="warn">Partly received</Badge> : <OrderStatusBadge status={o.status} />}
            {o.needsReview && <Badge tone="warn">Needs review</Badge>}
            {o.origin === "past_order" && <Badge tone="info">Recorded</Badge>}
          </span>
        </td>
      </tr>
      {open && (
        <tr className="pu-detail-row">
          <td colSpan={5}>
            <div className="pu-hist-detail">
              <OrderFacts o={o} />
              {o.notes && (
                <div className="pu-notes">
                  <h3 className="pu-sub-h">Notes</h3>
                  <p>{o.notes}</p>
                </div>
              )}
              <OrderMetaBar o={o} meta={meta} onChange={onChanged} onRemoved={onChanged} flash={flash} />
              <details className="pu-collapse">
                <summary>
                  <span className="pu-sub-h">Items</span> <span className="muted small">{plural(o.items.length, "item")}</span>
                </summary>
                <OrderItemsTable o={o} meta={meta} onChange={onChanged} flash={flash} />
              </details>
              <FileLinks files={o.files} />
              <p className="small muted">
                {o.status === "ordered" ? (
                  <>
                    Still on the way: track it on <Link to="/purchases/tracking">Tracking</Link>.
                  </>
                ) : (
                  <>
                    Also on <Link to="/purchases/history">History</Link>.
                  </>
                )}
              </p>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function ReimbursementRow({ r }: { r: ReimbursementDto & { spentCents: number } }) {
  return (
    <tr>
      <td data-label="Date" className="nowrap">
        {fmtDate(Date.parse(`${r.paidOn ?? r.purchasedOn}T12:00:00Z`))}
      </td>
      <td data-label="Store">
        {r.store}
        <span className="muted small block">Reimbursement to {r.submitter.name ?? "—"}</span>
      </td>
      <td data-label="Items">
        {r.description}
        {r.paidRef && <span className="muted small block">Ref {r.paidRef}</span>}
      </td>
      <td data-label="Amount" className="num">
        {money(r.spentCents)}
      </td>
      <td data-label="Status">
        <ReimbursementBadge status={r.status} />
      </td>
    </tr>
  );
}

function MonthBars({ months }: { months: SpendingDto["byMonth"] }) {
  if (!months.length) return <p className="muted">Nothing spent yet this season.</p>;
  const max = Math.max(1, ...months.map((m) => m.spentCents));
  const label = (m: string) => {
    const [y, mo] = m.split("-").map(Number);
    return new Date(Date.UTC(y, mo - 1, 15)).toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
  };
  return (
    <div className="table-wrap">
      <table className="table pu-table">
        <thead>
          <tr>
            <th scope="col">Month</th>
            <th scope="col" className="num">
              Spent
            </th>
            <th scope="col" className="pu-barcol">
              <span className="sr-only">Bar</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {months.map((m) => (
            <tr key={m.month}>
              <td data-label="Month">{label(m.month)}</td>
              <td data-label="Spent" className="num">
                {money(m.spentCents)}
              </td>
              <td className="pu-barcol" aria-hidden="true">
                <span className="pu-minibar">
                  <span className="pu-budget-spent" style={{ width: `${(m.spentCents / max) * 100}%` }} />
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
