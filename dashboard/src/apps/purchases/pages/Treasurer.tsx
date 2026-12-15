import { useId, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router";
import {
  UNCATEGORIZED,
  SCHOOL_PO_STATUSES,
  type BoosterGap,
  type BoosterOffice,
  type BoosterRequestDto,
  type BoosterStatus,
  type BoostersDto,
  type CategoriesDto,
  type MonthEndDto,
  type MonthEndLine,
  type OrderDto,
  type PurchasesMeta,
  type SchoolPoDto,
  type SchoolPoStatus,
} from "../../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash, type Tone } from "../../../components";
import { fmtDate } from "../../../format";
import { centsToInput, money, parseDollars, plural, todayIso } from "../logic";
import { AccountSelect, API, WithMeta } from "../shared";

type Flash = (tone: "good" | "bad" | "warn", text: string) => void;
type View = "month" | "boosters" | "pos" | "categories";
const VIEWS: Array<{ id: View; label: string }> = [
  { id: "month", label: "Month-end report" },
  { id: "boosters", label: "Booster approvals" },
  { id: "pos", label: "WHS purchase orders" },
  { id: "categories", label: "Budget categories" },
];

/** The Treasurer's tab: month-end report by account and budget category, Booster approvals, WHS POs. Staff only. */
export function PurchaseTreasurerPage() {
  const flash = useFlash();
  const [params, setParams] = useSearchParams();
  const view = (VIEWS.find((v) => v.id === params.get("view"))?.id ?? "month") as View;
  const go = (v: View) => {
    const next = new URLSearchParams(params);
    if (v === "month") next.delete("view");
    else next.set("view", v);
    setParams(next, { replace: true });
  };
  return (
    <WithMeta>
      {(meta) =>
        !meta.canSeeSpending ? (
          <>
            <PageHeader title="Treasurer" />
            <ErrorBox message="The Treasurer tab is only shown to mentors." />
          </>
        ) : (
          <>
            <PageHeader title="Treasurer" />
            <nav className="segmented pu-seg" aria-label="Treasurer view">
              {VIEWS.map((v) => (
                <a
                  key={v.id}
                  href={`?view=${v.id}`}
                  aria-current={view === v.id ? "page" : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    go(v.id);
                  }}
                >
                  {v.label}
                </a>
              ))}
            </nav>
            {flash.node}
            {view === "month" && <MonthEnd meta={meta} flash={flash.show} />}
            {view === "boosters" && <Boosters meta={meta} flash={flash.show} />}
            {view === "pos" && <SchoolPos meta={meta} flash={flash.show} />}
            {view === "categories" && <Categories meta={meta} flash={flash.show} />}
          </>
        )
      }
    </WithMeta>
  );
}

// ---------------------------------------------------------------------------
// Month-end report
// ---------------------------------------------------------------------------

function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function MonthEnd({ meta, flash }: { meta: PurchasesMeta; flash: Flash }) {
  const [params, setParams] = useSearchParams();
  const asked = params.get("month");
  const { data, error, loading, reload } = useApi<MonthEndDto>(`${API}/treasurer/month-end${asked ? `?month=${encodeURIComponent(asked)}` : ""}`);
  const cats = useApi<CategoriesDto>(meta.canApprove ? `${API}/treasurer/categories` : null);
  const month = data?.month ?? asked ?? "";
  const setMonth = (m: string) => {
    if (!/^\d{4}-\d{2}$/.test(m)) return;
    const next = new URLSearchParams(params);
    next.set("month", m);
    setParams(next, { replace: true });
  };
  const uid = useId();
  return (
    <>
      <div className="toolbar">
        <button type="button" className="btn btn-small" disabled={!month} onClick={() => setMonth(shiftMonth(month, -1))} aria-label="Previous month">
          ‹
        </button>
        <label className="inline-field" htmlFor={`${uid}-m`}>
          Month
          <input id={`${uid}-m`} type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
        </label>
        <button type="button" className="btn btn-small" disabled={!month} onClick={() => setMonth(shiftMonth(month, 1))} aria-label="Next month">
          ›
        </button>
        {month && (
          <>
            <a className="btn btn-small" href={`${API}/treasurer/month-end.csv?month=${month}`} download>
              Download lines (CSV)
            </a>
            <a className="btn btn-small" href={`${API}/treasurer/month-end.csv?month=${month}&layout=summary`} download>
              Download summary (CSV)
            </a>
          </>
        )}
      </div>
      <p className="muted small">
        Orders placed and reimbursements paid in the month, with shipping and tax split over each order's items, the same amounts as the Spending page. A line's category comes from the order's own
        category if one is set, else from its tags (see Budget categories). The lines CSV has the report's columns: date, source account, category and subcategory, payee, amount.
      </p>
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : data ? (
        <>
          <section className="card" aria-label={`${data.label} totals`}>
            <div className="stat-row">
              <Stat label={`Spent in ${data.label}`} value={money(data.totalCents)} />
              <Stat label="Uncategorized" value={money(data.uncategorizedCents)} warn={data.uncategorizedCents > 0} />
              <Stat label="No account" value={money(data.noAccountCents)} warn={data.noAccountCents > 0} />
              <Stat label="Owed to people" value={money(data.owed.reduce((n, o) => n + o.amountCents, 0))} />
            </div>
            {(data.uncategorizedCents > 0 || data.noAccountCents > 0) && (
              <p className="muted small">Give every line an account and a category before closing the month: pick them on the lines below{meta.canApprove ? "" : " (admins)"}.</p>
            )}
          </section>

          <h2>By category and account</h2>
          <SummaryTable d={data} />

          <h2>Lines</h2>
          <LinesTable d={data} categories={cats.data?.categories ?? null} flash={flash} onChanged={reload} />

          <h2>Owed to people</h2>
          {data.owed.length ? (
            <div className="table-wrap">
              <table className="table pu-table table-stack">
                <thead>
                  <tr>
                    <th scope="col">Bought</th>
                    <th scope="col">Who</th>
                    <th scope="col">Store</th>
                    <th scope="col">For</th>
                    <th scope="col" className="num">
                      Amount
                    </th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {data.owed.map((o) => (
                    <tr key={o.id}>
                      <td data-label="Bought" className="nowrap">
                        {o.purchasedOn}
                      </td>
                      <td data-label="Who" className="stack-title">
                        {o.name ?? "—"}
                      </td>
                      <td data-label="Store">{o.store}</td>
                      <td data-label="For">{o.description}</td>
                      <td data-label="Amount" className="num">
                        {money(o.amountCents)}
                      </td>
                      <td data-label="Status">
                        <Badge tone={o.status === "approved" ? "info" : "warn"}>{o.status === "approved" ? "Approved, not paid" : "Waiting for approval"}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted">Nobody is waiting to be paid back.</p>
          )}

          <h2>WHS purchase orders</h2>
          <p className="muted small">Requested in {data.label}, or still open at its end.</p>
          <PoTable pos={data.schoolPos} />

          <h2>Booster requests</h2>
          <p className="muted small">Made or decided in {data.label}, or still waiting.</p>
          {data.boosterRequests.length ? (
            <ul className="pu-booster-mini">
              {data.boosterRequests.map((r) => (
                <li key={r.id}>
                  <BoosterBadge status={r.status} /> {r.title}, {money(r.amountCents)}
                  {r.missing.length > 0 && <span className="muted small"> (needs {r.missing.join(", ")})</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">None.</p>
          )}
        </>
      ) : null}
    </>
  );
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="stat">
      <span className={`stat-value${warn ? " tr-flag-text" : ""}`}>{value}</span>
      <span className="stat-label">{label}</span>
    </div>
  );
}

function SummaryTable({ d }: { d: MonthEndDto }) {
  if (!d.lines.length) return <p className="muted">Nothing was spent in {d.label}.</p>;
  const accounts = d.byAccount.map((a) => a.account);
  return (
    <div className="table-wrap">
      <table className="table pu-table table-stack pu-treasurer-summary">
        <thead>
          <tr>
            <th scope="col">Category</th>
            {accounts.map((a) => (
              <th key={a} scope="col" className="num">
                {a}
              </th>
            ))}
            <th scope="col" className="num">
              Total
            </th>
          </tr>
        </thead>
        <tbody>
          {d.byCategory.map((c) => (
            <tr key={c.category} className={c.category === UNCATEGORIZED ? "pu-row-flag" : undefined}>
              <td className="pu-cat stack-title">{c.category}</td>
              {accounts.map((a) => (
                <td key={a} className="num" data-label={a}>
                  {c.byAccount[a] ? money(c.byAccount[a]) : ""}
                </td>
              ))}
              <td className="num pu-money" data-label="Total">
                {money(c.totalCents)}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td className="pu-cat pu-money stack-title">Total</td>
            {d.byAccount.map((a) => (
              <td key={a.account} className="num pu-money" data-label={a.account}>
                {money(a.totalCents)}
              </td>
            ))}
            <td className="num pu-money" data-label="Total">
              {money(d.totalCents)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function LinesTable({ d, categories, flash, onChanged }: { d: MonthEndDto; categories: string[] | null; flash: Flash; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  if (!d.lines.length) return <p className="muted">No orders or paid reimbursements in {d.label}.</p>;
  const setCategory = async (l: MonthEndLine, category: string | null) => {
    setBusy(true);
    try {
      await api(`${API}/treasurer/${l.kind === "order" ? "orders" : "reimbursements"}/${l.ref}/category`, { method: "PATCH", body: { category } });
      flash("good", category ? `Moved to ${category}.` : "Category now comes from its tags.");
      onChanged();
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="table-wrap">
      <table className="table pu-table table-stack pu-treasurer-lines">
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Account</th>
            <th scope="col">Category</th>
            <th scope="col">Payee</th>
            <th scope="col">Description</th>
            <th scope="col" className="num">
              Amount
            </th>
            <th scope="col">Check</th>
          </tr>
        </thead>
        <tbody>
          {d.lines.map((l, k) => (
            <tr key={`${l.ref}-${l.category}-${k}`}>
              <td data-label="Date" className="nowrap">
                {l.date}
              </td>
              <td data-label="Account">{l.account ?? <Badge tone="warn">No account</Badge>}</td>
              <td data-label="Category">
                {categories ? (
                  <CategorySelect line={l} categories={categories} disabled={busy} onPick={(c) => setCategory(l, c)} />
                ) : l.category === UNCATEGORIZED ? (
                  <Badge tone="warn">Uncategorized</Badge>
                ) : (
                  l.category
                )}
              </td>
              <td data-label="Payee" className="stack-title">
                {l.payee}
                {l.reference && <span className="muted small block">#{l.reference}</span>}
              </td>
              <td data-label="Description">{l.description}</td>
              <td data-label="Amount" className="num">
                {money(l.cents)}
              </td>
              <td data-label="Check">
                <span className="chips">
                  {l.needsReview && <Badge tone="warn">Needs review</Badge>}
                  {l.boosterUnapproved && <Badge tone="bad">No Booster approval</Badge>}
                  {!l.receipts && <Badge tone="neutral">No receipt</Badge>}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A line's category. "From tags" clears the order's own category. Changing it sets the category on
 * the whole order (or reimbursement), so every line of a split order moves.
 */
function CategorySelect({ line, categories, disabled, onPick }: { line: MonthEndLine; categories: string[]; disabled: boolean; onPick: (c: string | null) => void }) {
  const own = line.categoryFrom === "order";
  const list = line.category !== UNCATEGORIZED && !categories.includes(line.category) ? [...categories, line.category] : categories;
  return (
    <span className="block">
      <select
        aria-label={`Category of ${line.payee} ${line.date}`}
        value={own ? line.category : ""}
        disabled={disabled}
        onChange={(e) => onPick(e.target.value || null)}
      >
        <option value="">{line.categoryFrom === "tags" ? `From tags: ${line.category}` : "From tags: Uncategorized"}</option>
        {list.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Booster approvals
// ---------------------------------------------------------------------------

const BOOSTER: Record<BoosterStatus, { tone: Tone; label: string }> = {
  waiting: { tone: "warn", label: "Waiting for approval" },
  needs_board: { tone: "warn", label: "Needs Board vote" },
  approved: { tone: "good", label: "Approved" },
  denied: { tone: "bad", label: "Denied" },
};
const BoosterBadge = ({ status }: { status: BoosterStatus }) => <Badge tone={BOOSTER[status].tone}>{BOOSTER[status].label}</Badge>;

function Boosters({ meta, flash }: { meta: PurchasesMeta; flash: Flash }) {
  const { data, error, loading, reload, setData } = useApi<BoostersDto>(`${API}/treasurer/boosters`);
  const carts = useApi<OrderDto[]>(meta.canApprove ? `${API}/orders?view=carts` : null);
  const [form, setForm] = useState<null | { gap?: BoosterGap }>(null);
  const replace = (r: BoosterRequestDto) => setData((cur) => (cur ? { ...cur, requests: cur.requests.map((x) => (x.id === r.id ? r : x)) } : cur));
  return (
    <>
      <p className="muted small">
        Spending Windham Windup Boosters money needs a written request that the President and the Treasurer both approve, and a Board majority vote when it is outside the budget (bylaws). Record
        each request here and link it to the cart, order or reimbursement it pays for. Approve a cart's request before marking it ordered.
      </p>
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : data ? (
        <>
          <p className="muted small">
            Boosters accounts: {data.accounts.join(", ") || "none set"}.{" "}
            {data.openOffices.president || data.openOffices.treasurer
              ? `No ${[data.openOffices.president && "President", data.openOffices.treasurer && "Treasurer"].filter(Boolean).join(" or ")} is named in Settings, so an admin records that approval.`
              : "Only the named President and Treasurer can approve."}{" "}
            {data.canSign.president || data.canSign.treasurer
              ? `You can approve as ${[data.canSign.president && "President", data.canSign.treasurer && "Treasurer"].filter(Boolean).join(" or ")}.`
              : ""}
          </p>
          {meta.canApprove &&
            (form ? (
              <BoosterForm
                gap={form.gap}
                onCancel={() => setForm(null)}
                onSaved={() => {
                  setForm(null);
                  flash("good", "Booster request saved. It needs the President's and the Treasurer's approval.");
                  reload();
                }}
                flash={flash}
              />
            ) : (
              <button type="button" className="btn btn-primary" onClick={() => setForm({})}>
                + New Booster request
              </button>
            ))}

          {data.gaps.length > 0 && (
            <>
              <h2>Boosters spending without an approved request</h2>
              <p className="muted small">This season's orders and paid reimbursements on a Boosters account that no approved request covers.</p>
              <div className="table-wrap">
                <table className="table pu-table table-stack">
                  <thead>
                    <tr>
                      <th scope="col">Date</th>
                      <th scope="col">Payee</th>
                      <th scope="col">Account</th>
                      <th scope="col" className="num">
                        Amount
                      </th>
                      <th scope="col">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.gaps.map((g) => (
                      <tr key={`${g.kind}-${g.id}`} className="pu-row-flag">
                        <td data-label="Date" className="nowrap">
                          {g.date}
                        </td>
                        <td data-label="Payee" className="stack-title">
                          {g.payee}
                          {g.kind === "reimbursement" && <span className="muted small block">Reimbursement</span>}
                        </td>
                        <td data-label="Account">{g.account}</td>
                        <td data-label="Amount" className="num">
                          {money(g.cents)}
                        </td>
                        <td>
                          {g.requestId ? (
                            <span className="muted small">Its request isn't approved yet</span>
                          ) : (
                            meta.canApprove && (
                              <button type="button" className="btn btn-small" onClick={() => setForm({ gap: g })}>
                                Record its request
                              </button>
                            )
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          <h2>Requests</h2>
          {data.requests.length ? (
            data.requests.map((r) => <BoosterCard key={r.id} r={r} meta={meta} boosters={data} carts={carts.data ?? []} gaps={data.gaps} flash={flash} onChange={replace} onGone={reload} />)
          ) : (
            <p className="muted">No Booster requests yet.</p>
          )}
        </>
      ) : null}
    </>
  );
}

function BoosterForm({ gap, onCancel, onSaved, flash }: { gap?: BoosterGap; onCancel: () => void; onSaved: () => void; flash: Flash }) {
  const uid = useId();
  const cats = useApi<CategoriesDto>(`${API}/treasurer/categories`);
  const [title, setTitle] = useState(gap ? `${gap.payee}, ${gap.date}` : "");
  const [amount, setAmount] = useState(gap ? centsToInput(gap.cents) : "");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("");
  const [outside, setOutside] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cents = parseDollars(amount);
    if (!cents) return flash("bad", "Enter the amount in dollars.");
    setBusy(true);
    try {
      const r = await api<BoosterRequestDto>(`${API}/treasurer/boosters`, { method: "POST", body: { title, description: description || null, amountCents: cents, category: category || null, outsideBudget: outside } });
      if (gap) await api(`${API}/treasurer/boosters/${r.id}/link`, { method: "PATCH", body: gap.kind === "order" ? { orderId: gap.id } : { reimbursementId: gap.id } });
      onSaved();
    } catch (err) {
      flash("bad", errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <form className="card" onSubmit={submit} aria-labelledby={`${uid}-h`}>
      <h2 id={`${uid}-h`}>{gap ? `Booster request for ${gap.payee}` : "New Booster request"}</h2>
      <div className="grid-2">
        <div className="field">
          <label htmlFor={`${uid}-t`}>What it's for</label>
          <input id={`${uid}-t`} type="text" required maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. DCMP hotel deposit" />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-a`}>Amount ($)</label>
          <input id={`${uid}-a`} type="text" inputMode="decimal" className="pu-price" required value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${uid}-d`}>Details</label>
        <textarea id={`${uid}-d`} rows={2} maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="grid-2">
        <div className="field">
          <label htmlFor={`${uid}-c`}>Budget category</label>
          <select id={`${uid}-c`} value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">—</option>
            {(cats.data?.categories ?? []).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
        <label className="checkbox">
          <input type="checkbox" checked={outside} onChange={(e) => setOutside(e.target.checked)} /> Outside the Boosters budget: needs a Board vote
        </label>
      </div>
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Saving…" : "Save request"}
        </button>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function BoosterCard({
  r,
  meta,
  boosters,
  carts,
  gaps,
  flash,
  onChange,
  onGone,
}: {
  r: BoosterRequestDto;
  meta: PurchasesMeta;
  boosters: BoostersDto;
  carts: OrderDto[];
  gaps: BoosterGap[];
  flash: Flash;
  onChange: (r: BoosterRequestDto) => void;
  onGone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [vote, setVote] = useState<"approved" | "denied">("approved");
  const [voteOn, setVoteOn] = useState(todayIso());
  const uid = useId();
  const call = async (path: string, method: string, body?: unknown, ok?: string) => {
    setBusy(true);
    try {
      const res = await api<BoosterRequestDto | { ok: boolean }>(`${API}/treasurer/boosters/${r.id}${path}`, { method, body });
      if ("id" in res) onChange(res);
      else onGone();
      if (ok) flash("good", ok);
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const sign = (office: BoosterOffice, undo = false) => call("/sign", "POST", { office, undo }, undo ? "Approval taken back." : "Approved.");
  const office = (o: BoosterOffice, label: string) => {
    const s = r[o];
    if (s)
      return (
        <li>
          ✓ {label}: {s.by}, {fmtDate(s.at)}{" "}
          {(meta.canApprove || boosters.canSign[o]) && (
            <button type="button" className="btn-link small" disabled={busy} onClick={() => sign(o, true)}>
              Take back
            </button>
          )}
        </li>
      );
    return (
      <li>
        ○ {label}: not yet{" "}
        {boosters.canSign[o] && r.status !== "denied" && (
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => sign(o)}>
            Approve as {label}
          </button>
        )}
      </li>
    );
  };
  const linkOptions = [
    ...carts.map((c) => ({ value: `order:${c.id}`, label: `Cart: ${c.vendorName}, ${money(c.estimatedCents)}` })),
    ...gaps.filter((g) => !g.requestId).map((g) => ({ value: `${g.kind}:${g.id}`, label: `${g.kind === "order" ? "Order" : "Reimbursement"}: ${g.payee}, ${g.date}, ${money(g.cents)}` })),
  ];
  return (
    <section className="card pu-booster" aria-labelledby={`${uid}-h`}>
      <div className="pu-booster-head">
        <h3 id={`${uid}-h`}>{r.title}</h3>
        <span className="pu-money">{money(r.amountCents)}</span>
        <BoosterBadge status={r.status} />
        {r.outsideBudget && <Badge tone="info">Outside budget</Badge>}
        {r.overApproved && <Badge tone="bad">Spent more than approved</Badge>}
      </div>
      {r.description && <p className="small">{r.description}</p>}
      <p className="muted small">
        {r.category ?? "No category"} · requested by {r.createdBy ?? "—"} on {fmtDate(r.createdAt)}
      </p>
      <ul className="pu-booster-steps">
        {office("president", "President")}
        {office("treasurer", "Treasurer")}
        {r.outsideBudget && (
          <li>
            {r.board ? (
              <>
                {r.board.vote === "approved" ? "✓" : "✗"} Board vote: {r.board.vote}
                {r.board.on && `, ${r.board.on}`}
                {r.board.note && <span className="muted"> ({r.board.note})</span>}{" "}
                {meta.canApprove && (
                  <button type="button" className="btn-link small" disabled={busy} onClick={() => call("/board", "POST", { vote: null }, "Board vote cleared.")}>
                    Clear
                  </button>
                )}
              </>
            ) : (
              <>
                ○ Board vote: not yet{" "}
                {meta.canApprove && (
                  <span className="pu-vote">
                    <select aria-label="Board vote result" value={vote} onChange={(e) => setVote(e.target.value as "approved" | "denied")}>
                      <option value="approved">Approved</option>
                      <option value="denied">Denied</option>
                    </select>
                    <input type="date" aria-label="Board vote date" value={voteOn} onChange={(e) => setVoteOn(e.target.value)} />
                    <button type="button" className="btn btn-small" disabled={busy} onClick={() => call("/board", "POST", { vote, on: voteOn || null }, "Board vote recorded.")}>
                      Record vote
                    </button>
                  </span>
                )}
              </>
            )}
          </li>
        )}
      </ul>
      {r.denied && (
        <p className="small">
          Denied by {r.denied.by} on {fmtDate(r.denied.at)}
          {r.denied.note && `: ${r.denied.note}`}
        </p>
      )}
      <p className="small">
        Pays for:{" "}
        {r.order ? (
          <>
            {r.order.status === "cart" ? "cart" : "order"} at {r.order.vendorName}
            {r.order.vendorOrderNo && ` #${r.order.vendorOrderNo}`}, {money(r.order.totalCents)}
          </>
        ) : r.reimbursement ? (
          <>
            reimbursement to {r.reimbursement.submitterName ?? "—"} ({r.reimbursement.store}), {money(r.reimbursement.amountCents)}
          </>
        ) : (
          <span className="muted">not linked yet</span>
        )}
        {meta.canApprove && (r.order || r.reimbursement) && (
          <>
            {" "}
            <button type="button" className="btn-link small" disabled={busy} onClick={() => call("/link", "PATCH", { orderId: null, reimbursementId: null }, "Unlinked.")}>
              Unlink
            </button>
          </>
        )}
      </p>
      {meta.canApprove && (
        <div className="row-actions">
          {!r.order && !r.reimbursement && linkOptions.length > 0 && (
            <select
              aria-label="Link to a cart, order or reimbursement"
              value=""
              disabled={busy}
              onChange={(e) => {
                const [kind, id] = e.target.value.split(":");
                if (id) call("/link", "PATCH", kind === "order" ? { orderId: id } : { reimbursementId: id }, "Linked.");
              }}
            >
              <option value="">Link to…</option>
              {linkOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
          {r.denied ? (
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => call("/deny", "POST", { denied: false }, "Reopened.")}>
              Reopen
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-small btn-danger-outline"
              disabled={busy}
              onClick={() => {
                const note = prompt("Why is it denied? (optional)");
                if (note !== null) call("/deny", "POST", { denied: true, note: note || null }, "Denied.");
              }}
            >
              Deny
            </button>
          )}
          <button
            type="button"
            className="btn-link small"
            disabled={busy}
            onClick={() => {
              const v = prompt("New amount in dollars (changing it clears the approvals)", centsToInput(r.amountCents));
              const cents = v === null ? null : parseDollars(v);
              if (cents) call("", "PATCH", { amountCents: cents }, "Amount changed.");
            }}
          >
            Change amount
          </button>
          <button
            type="button"
            className="btn-link small"
            disabled={busy}
            onClick={() => call("", "PATCH", { outsideBudget: !r.outsideBudget }, r.outsideBudget ? "Marked within budget." : "Marked outside budget: needs a Board vote.")}
          >
            {r.outsideBudget ? "Mark within budget" : "Mark outside budget"}
          </button>
          <button type="button" className="btn-link small" disabled={busy} onClick={() => confirm(`Delete the request “${r.title}”?`) && call("", "DELETE", undefined, "Deleted.")}>
            Delete
          </button>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// WHS purchase orders
// ---------------------------------------------------------------------------

const PO_LABEL: Record<SchoolPoStatus, { tone: Tone; label: string }> = {
  requested: { tone: "warn", label: "Requested" },
  approved: { tone: "info", label: "Approved" },
  ordered: { tone: "info", label: "Ordered" },
  received: { tone: "good", label: "Received" },
  paid: { tone: "good", label: "Paid" },
  denied: { tone: "bad", label: "Denied" },
  cancelled: { tone: "neutral", label: "Cancelled" },
};

function PoTable({ pos, onEdit }: { pos: SchoolPoDto[]; onEdit?: (p: SchoolPoDto) => void }) {
  if (!pos.length) return <p className="muted">No WHS purchase orders.</p>;
  return (
    <div className="table-wrap">
      <table className="table pu-table table-stack">
        <thead>
          <tr>
            <th scope="col">Requested</th>
            <th scope="col">PO #</th>
            <th scope="col">Vendor</th>
            <th scope="col">For</th>
            <th scope="col" className="num">
              Amount
            </th>
            <th scope="col">Status</th>
            {onEdit && (
              <th scope="col">
                <span className="sr-only">Edit</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {pos.map((p) => (
            <tr key={p.id}>
              <td data-label="Requested" className="nowrap">
                {p.requestedOn}
              </td>
              <td data-label="PO #">{p.poNumber ?? <span className="muted">—</span>}</td>
              <td data-label="Vendor" className="stack-title">
                {p.vendor}
              </td>
              <td data-label="For">
                {p.description}
                {(p.account || p.category) && <span className="muted small block">{[p.account, p.category].filter(Boolean).join(" · ")}</span>}
                {p.order && <span className="muted small block">Windup order: {p.order.vendorName}{p.order.vendorOrderNo ? ` #${p.order.vendorOrderNo}` : ""}</span>}
                {p.notes && <span className="muted small block">{p.notes}</span>}
              </td>
              <td data-label="Amount" className="num">
                {money(p.amountCents)}
              </td>
              <td data-label="Status">
                <Badge tone={PO_LABEL[p.status].tone}>{PO_LABEL[p.status].label}</Badge>
                {p.statusOn && <span className="muted small block">{p.statusOn}</span>}
              </td>
              {onEdit && (
                <td>
                  <button type="button" className="btn btn-small" onClick={() => onEdit(p)}>
                    Edit
                  </button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SchoolPos({ meta, flash }: { meta: PurchasesMeta; flash: Flash }) {
  const { data, error, loading, reload } = useApi<SchoolPoDto[]>(`${API}/treasurer/pos`);
  const [editing, setEditing] = useState<SchoolPoDto | "new" | null>(null);
  return (
    <>
      <p className="muted small">
        Purchases paid with school funds (school budget, DOE grant) go through a Windham High School purchase order. Track each request and its status here; the month-end report lists them.
      </p>
      {meta.canApprove &&
        (editing ? (
          <PoForm
            key={editing === "new" ? "new" : editing.id}
            po={editing === "new" ? null : editing}
            meta={meta}
            flash={flash}
            onDone={(msg) => {
              setEditing(null);
              if (msg) flash("good", msg);
              reload();
            }}
          />
        ) : (
          <button type="button" className="btn btn-primary" onClick={() => setEditing("new")}>
            + New WHS purchase order
          </button>
        ))}
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? <Loading /> : data ? <PoTable pos={data} onEdit={meta.canApprove ? (p) => setEditing(p) : undefined} /> : null}
    </>
  );
}

function PoForm({ po, meta, flash, onDone }: { po: SchoolPoDto | null; meta: PurchasesMeta; flash: Flash; onDone: (msg?: string) => void }) {
  const uid = useId();
  const cats = useApi<CategoriesDto>(`${API}/treasurer/categories`);
  const whs = meta.accounts.find((a) => a.toUpperCase().startsWith("WHS")) ?? "";
  const [f, setF] = useState({
    poNumber: po?.poNumber ?? "",
    vendor: po?.vendor ?? "",
    description: po?.description ?? "",
    amount: po ? centsToInput(po.amountCents) : "",
    account: po ? (po.account ?? "") : whs,
    category: po?.category ?? "",
    status: (po?.status ?? "requested") as SchoolPoStatus,
    requestedOn: po?.requestedOn ?? todayIso(),
    notes: po?.notes ?? "",
  });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (v: string) => setF((cur) => ({ ...cur, [k]: v }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cents = parseDollars(f.amount);
    if (cents === null) return flash("bad", "Enter the amount in dollars.");
    setBusy(true);
    try {
      const body = {
        poNumber: f.poNumber || null,
        vendor: f.vendor,
        description: f.description,
        amountCents: cents,
        account: f.account || null,
        category: f.category || null,
        status: f.status,
        requestedOn: f.requestedOn,
        notes: f.notes || null,
      };
      await api(po ? `${API}/treasurer/pos/${po.id}` : `${API}/treasurer/pos`, { method: po ? "PATCH" : "POST", body });
      onDone(po ? "Purchase order saved." : "Purchase order added.");
    } catch (err) {
      flash("bad", errorMessage(err));
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!po || !confirm(`Delete the purchase order for ${po.vendor}?`)) return;
    setBusy(true);
    try {
      await api(`${API}/treasurer/pos/${po.id}`, { method: "DELETE" });
      onDone("Purchase order deleted.");
    } catch (err) {
      flash("bad", errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <form className="card" onSubmit={submit} aria-labelledby={`${uid}-h`}>
      <h2 id={`${uid}-h`}>{po ? "Edit WHS purchase order" : "New WHS purchase order"}</h2>
      <div className="grid-3">
        <div className="field">
          <label htmlFor={`${uid}-v`}>Vendor</label>
          <input id={`${uid}-v`} type="text" required maxLength={120} value={f.vendor} onChange={(e) => set("vendor")(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-a`}>Amount ($)</label>
          <input id={`${uid}-a`} type="text" inputMode="decimal" className="pu-price" required value={f.amount} onChange={(e) => set("amount")(e.target.value)} placeholder="0.00" />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-n`}>PO number</label>
          <input id={`${uid}-n`} type="text" maxLength={60} value={f.poNumber} onChange={(e) => set("poNumber")(e.target.value)} placeholder="When the school gives one" />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${uid}-d`}>What it's for</label>
        <input id={`${uid}-d`} type="text" required maxLength={500} value={f.description} onChange={(e) => set("description")(e.target.value)} />
      </div>
      <div className="grid-3">
        <div className="field">
          <label htmlFor={`${uid}-r`}>Requested on</label>
          <input id={`${uid}-r`} type="date" required value={f.requestedOn} onChange={(e) => set("requestedOn")(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-s`}>Status</label>
          <select id={`${uid}-s`} value={f.status} onChange={(e) => set("status")(e.target.value)}>
            {SCHOOL_PO_STATUSES.map((s) => (
              <option key={s} value={s}>
                {PO_LABEL[s].label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${uid}-acct`}>Account</label>
          <AccountSelect id={`${uid}-acct`} accounts={meta.accounts} value={f.account} current={po?.account} onChange={set("account")} />
        </div>
      </div>
      <div className="grid-2">
        <div className="field">
          <label htmlFor={`${uid}-c`}>Budget category</label>
          <select id={`${uid}-c`} value={f.category} onChange={(e) => set("category")(e.target.value)}>
            <option value="">—</option>
            {[...(cats.data?.categories ?? []), ...(po?.category && !(cats.data?.categories ?? []).includes(po.category) ? [po.category] : [])].map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${uid}-notes`}>Notes</label>
          <input id={`${uid}-notes`} type="text" maxLength={1000} value={f.notes} onChange={(e) => set("notes")(e.target.value)} />
        </div>
      </div>
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" className="btn" onClick={() => onDone()} disabled={busy}>
          Cancel
        </button>
        {po && (
          <button type="button" className="btn btn-danger-outline" onClick={remove} disabled={busy}>
            Delete
          </button>
        )}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Budget categories
// ---------------------------------------------------------------------------

function Categories({ meta, flash }: { meta: PurchasesMeta; flash: Flash }) {
  const { data, error, loading, reload, setData } = useApi<CategoriesDto>(`${API}/treasurer/categories`);
  const [busy, setBusy] = useState(false);
  const pick = async (tagId: number, category: string | null) => {
    setBusy(true);
    try {
      setData(await api<CategoriesDto>(`${API}/treasurer/tags/${tagId}/category`, { method: "PATCH", body: { category } }));
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const unmapped = data?.tags.filter((t) => !t.hidden && !t.category).length ?? 0;
  return (
    <>
      <p className="muted small">
        Each tag's spending goes under one budget category of the Treasurer's report. An item whose tags fall under different categories goes under the one listed first. The list of categories
        is in Settings → Windup Purchases → Budget categories{meta.canApprove ? "" : " (admins)"}.
      </p>
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : data ? (
        <>
          {unmapped > 0 && <p className="alert alert-warn">{plural(unmapped, "tag")} in use {unmapped === 1 ? "has" : "have"} no category, so their spending shows as Uncategorized.</p>}
          <div className="table-wrap">
            <table className="table pu-table table-stack">
              <thead>
                <tr>
                  <th scope="col">Tag</th>
                  <th scope="col">Budget category</th>
                </tr>
              </thead>
              <tbody>
                {data.tags.map((t) => (
                  <tr key={t.id} className={t.hidden ? "row-muted" : undefined}>
                    <td data-label="Tag" className="stack-title">
                      {t.name}
                      {t.hidden && <span className="muted small"> (hidden)</span>}
                    </td>
                    <td data-label="Budget category">
                      {meta.canApprove ? (
                        <span className="input-row">
                          <select
                            aria-label={`Budget category of tag ${t.name}`}
                            value={t.category ?? UNCATEGORIZED}
                            disabled={busy}
                            onChange={(e) => pick(t.id, e.target.value)}
                          >
                            <option value={UNCATEGORIZED}>Uncategorized</option>
                            {[...data.categories, ...(t.category && !data.categories.includes(t.category) ? [t.category] : [])].map((c) => (
                              <option key={c} value={c}>
                                {c}
                              </option>
                            ))}
                          </select>
                          {t.isDefault && <Badge>default</Badge>}
                          {t.custom && (
                            <button type="button" className="btn-link small" disabled={busy} onClick={() => pick(t.id, null)}>
                              Reset
                            </button>
                          )}
                        </span>
                      ) : (
                        (t.category ?? <Badge tone="warn">Uncategorized</Badge>)
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </>
  );
}
