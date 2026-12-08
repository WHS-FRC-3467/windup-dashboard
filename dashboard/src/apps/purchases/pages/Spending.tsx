import { Link } from "react-router-dom";
import type { SpendingDto, SpendingRow } from "../../../../../src/apps/purchases/types";
import { ErrorBox, Loading, PageHeader, useApi } from "../../../components";
import { fmtDate } from "../../../format";
import { money, plural } from "../logic";
import { API, WithMeta } from "../shared";

/** Season budget and where the money went. Mentors only. */
export function PurchaseSpendingPage() {
  return (
    <WithMeta>
      {(meta) =>
        meta.canSeeSpending ? (
          <SpendingBody />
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

function SpendingBody() {
  const { data, error, loading, reload } = useApi<SpendingDto>(`${API}/spending`);
  return (
    <>
      <PageHeader title="Spending">
        <a className="btn btn-small" href={`${API}/spending.csv`} download>
          Download CSV
        </a>
      </PageHeader>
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
            when an order is marked ordered; change it on the order under Tracking or History.
          </p>
          <AccountTable rows={data.byAccount ?? []} spentCents={data.spentCents} />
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

/** Spent per financial account, with each account's share of everything spent. */
function AccountTable({ rows, spentCents }: { rows: SpendingRow[]; spentCents: number }) {
  if (!rows.length) return <p className="muted">No accounts are set up. An admin can add them in Settings → Windup Purchases → Spending accounts.</p>;
  const max = Math.max(1, ...rows.map((r) => r.spentCents));
  return (
    <div className="table-wrap">
      <table className="table pu-table">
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
            <tr key={r.key} className={r.key === "none" ? "pu-row-flag" : undefined}>
              <td data-label="Account">
                {r.label}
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
