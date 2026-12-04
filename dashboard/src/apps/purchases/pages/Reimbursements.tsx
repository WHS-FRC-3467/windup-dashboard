import { useId, useState } from "react";
import type { NewReimbursement, PurchasesMeta, ReimbursementDto } from "../../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { fmtDate } from "../../../format";
import { money, parseDollars, todayIso } from "../logic";
import { AccountSelect, API, FileLinks, ReimbursementBadge, TagList, TagPicker, type TagValue, UploadButton, uploadFile, WithMeta } from "../shared";

type Flash = (tone: "good" | "bad" | "warn", text: string) => void;

/** Paid for something yourself? Ask to be paid back. Admins approve and mark paid. */
export function PurchaseReimbursementsPage() {
  const flash = useFlash();
  return (
    <WithMeta>
      {(meta) => (
        <>
          <PageHeader title="Reimbursements" />
          <p className="muted small">Bought something for the team with your own money? Submit it here with a photo of the receipt. We never ask for bank details.</p>
          {flash.node}
          <Body meta={meta} flash={flash.show} />
        </>
      )}
    </WithMeta>
  );
}

function Body({ meta, flash }: { meta: PurchasesMeta; flash: Flash }) {
  const mine = useApi<ReimbursementDto[]>(`${API}/my/reimbursements`);
  const staff = meta.me.kind === "staff";
  const all = useApi<ReimbursementDto[]>(staff ? `${API}/reimbursements` : null);
  const [showForm, setShowForm] = useState(false);
  const replace = (r: ReimbursementDto) => {
    mine.setData((cur) => (cur ? cur.map((x) => (x.id === r.id ? r : x)) : cur));
    all.setData((cur) => (cur ? cur.map((x) => (x.id === r.id ? r : x)) : cur));
  };

  return (
    <>
      {showForm ? (
        <NewReimbursementForm
          meta={meta}
          onCancel={() => setShowForm(false)}
          onSaved={(r, warning) => {
            setShowForm(false);
            mine.setData((cur) => [r, ...(cur ?? [])]);
            all.setData((cur) => (cur ? [r, ...cur] : cur));
            if (warning) flash("warn", warning);
            else flash("good", meta.receiptsEnabled ? "Submitted. Add the receipt photo below if you haven't." : "Submitted. It's marked “receipt needed” until uploads are switched on.");
          }}
        />
      ) : (
        <button type="button" className="btn btn-primary" onClick={() => setShowForm(true)}>
          + Ask to be paid back
        </button>
      )}

      <h2>Mine</h2>
      {mine.error && <ErrorBox message={mine.error} onRetry={mine.reload} />}
      {mine.loading && !mine.data ? (
        <Loading />
      ) : (mine.data ?? []).length === 0 ? (
        <p className="muted">Nothing submitted yet.</p>
      ) : (
        <ReimbList list={mine.data ?? []} meta={meta} own onChange={replace} flash={flash} />
      )}

      {staff && (
        <>
          <h2>Everyone's</h2>
          {all.error && <ErrorBox message={all.error} onRetry={all.reload} />}
          {all.loading && !all.data ? (
            <Loading />
          ) : (all.data ?? []).length === 0 ? (
            <p className="muted">No reimbursements this season.</p>
          ) : (
            <ReimbList list={all.data ?? []} meta={meta} own={false} onChange={replace} flash={flash} />
          )}
        </>
      )}
    </>
  );
}

function ReimbList({ list, meta, own, onChange, flash }: { list: ReimbursementDto[]; meta: PurchasesMeta; own: boolean; onChange: (r: ReimbursementDto) => void; flash: Flash }) {
  return (
    <ul className="pu-reimb-list">
      {list.map((r) => (
        <ReimbCard key={r.id} r={r} meta={meta} own={own} onChange={onChange} flash={flash} />
      ))}
    </ul>
  );
}

function ReimbCard({ r, meta, own, onChange, flash }: { r: ReimbursementDto; meta: PurchasesMeta; own: boolean; onChange: (r: ReimbursementDto) => void; flash: Flash }) {
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"deny" | "paid" | null>(null);
  const admin = meta.canApprove && !own;
  const id = encodeURIComponent(r.id);

  const post = async (path: string, body: unknown, ok: string) => {
    setBusy(true);
    try {
      onChange(await api<ReimbursementDto>(path, { method: "POST", body }));
      flash("good", ok);
      setMode(null);
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const setAccount = async (account: string) => {
    setBusy(true);
    try {
      onChange(await api<ReimbursementDto>(`${API}/reimbursements/${id}/account`, { method: "PATCH", body: { account: account || null } }));
      flash("good", account ? `Account set to ${account}.` : "Account cleared.");
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const upload = async (f: File) => {
    setBusy(true);
    try {
      onChange(await uploadFile<ReimbursementDto>(`${API}/reimbursements/${id}/receipt`, f));
      flash("good", "Receipt uploaded.");
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="card pu-reimb">
      <div className="pu-req-head">
        <div>
          <h3 className="pu-req-title">
            {money(r.amountCents)} · {r.store}
          </h3>
          <p className="muted small pu-req-sub">
            {!own && <>{r.submitter.name ?? r.submitter.id} · </>}
            bought {r.purchasedOn} · submitted {fmtDate(r.createdAt)}
          </p>
        </div>
        <span className="badges">
          <ReimbursementBadge status={r.status} />
          {r.receiptNeeded && <Badge tone="warn">Receipt needed</Badge>}
        </span>
        <p className="pu-reason">{r.description}</p>
        <TagList tags={r.tags} />
      </div>
      {r.decisionNote && <p className="small">“{r.decisionNote}”{r.decidedBy ? ` (${r.decidedBy})` : ""}</p>}
      {r.status === "paid" && (
        <p className="small">
          Paid {r.paidOn}
          {r.paidRef ? ` · ref ${r.paidRef}` : ""}
          {!admin && r.account ? ` · from ${r.account}` : ""}
        </p>
      )}
      {r.status === "paid" && admin && (
        <div className="pu-order-details">
          <label className="inline-field">
            Spending account
            <AccountSelect
              accounts={meta.accounts}
              value={r.account ?? ""}
              current={r.account}
              disabled={busy}
              onChange={(v) => void setAccount(v)}
            />
          </label>
          {!r.account && <Badge tone="warn">No account</Badge>}
        </div>
      )}
      <FileLinks files={r.files} />
      <div className="btn-row">
        {(own || meta.canApprove) &&
          r.status !== "denied" &&
          (meta.receiptsEnabled ? (
            <UploadButton label={r.receiptNeeded ? "Upload receipt" : "Add another photo"} onFile={upload} disabled={busy} />
          ) : r.receiptNeeded ? (
            <span className="muted small">Receipt needed: uploads open once an admin sets the receipts folder in Settings.</span>
          ) : null)}
        {admin && r.status === "submitted" && mode === null && (
          <>
            <button type="button" className="btn btn-small btn-primary" disabled={busy} onClick={() => post(`${API}/reimbursements/${id}/decide`, { decision: "approve" }, "Approved.")}>
              Approve
            </button>
            <button type="button" className="btn btn-small btn-danger-outline" disabled={busy} onClick={() => setMode("deny")}>
              Deny…
            </button>
          </>
        )}
        {admin && r.status === "approved" && mode === null && (
          <button type="button" className="btn btn-small btn-primary" disabled={busy} onClick={() => setMode("paid")}>
            Mark paid…
          </button>
        )}
      </div>
      {mode === "deny" && (
        <InlineForm
          fields={[{ key: "note", label: "Reason (they'll see it)", type: "text", required: false }]}
          submit="Deny"
          danger
          busy={busy}
          onCancel={() => setMode(null)}
          onSubmit={(v) => post(`${API}/reimbursements/${id}/decide`, { decision: "deny", note: v.note || undefined }, "Denied.")}
        />
      )}
      {mode === "paid" && (
        <InlineForm
          fields={[
            ...(meta.accounts.length ? [{ key: "account", label: "Spending account", type: "select" as const, required: true, options: meta.accounts }] : []),
            { key: "paid_on", label: "Paid on", type: "date", required: true, initial: todayIso() },
            { key: "paid_ref", label: "Check # or reference (optional)", type: "text", required: false },
          ]}
          submit="Mark paid"
          busy={busy}
          onCancel={() => setMode(null)}
          onSubmit={(v) => post(`${API}/reimbursements/${id}/paid`, { paid_on: v.paid_on, paid_ref: v.paid_ref || undefined, account: v.account || undefined }, "Marked paid.")}
        />
      )}
    </li>
  );
}

function InlineForm({
  fields,
  submit,
  danger,
  busy,
  onSubmit,
  onCancel,
}: {
  fields: Array<{ key: string; label: string; type: "text" | "date" | "select"; required: boolean; initial?: string; options?: string[] }>;
  submit: string;
  danger?: boolean;
  busy: boolean;
  onSubmit: (v: Record<string, string>) => void;
  onCancel: () => void;
}) {
  const uid = useId();
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(fields.map((f) => [f.key, f.initial ?? ""])));
  return (
    <form
      className="pu-inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x.trim()])));
      }}
    >
      {fields.map((f) => (
        <label key={f.key} className="inline-field" htmlFor={`${uid}-${f.key}`}>
          {f.label}
          {f.type === "select" ? (
            <AccountSelect id={`${uid}-${f.key}`} accounts={f.options ?? []} required={f.required} value={v[f.key]} onChange={(x) => setV({ ...v, [f.key]: x })} />
          ) : (
            <input id={`${uid}-${f.key}`} type={f.type} required={f.required} value={v[f.key]} onChange={(e) => setV({ ...v, [f.key]: e.target.value })} />
          )}
        </label>
      ))}
      <button type="submit" className={`btn btn-small ${danger ? "btn-danger" : "btn-primary"}`} disabled={busy}>
        {submit}
      </button>
      <button type="button" className="btn btn-small btn-ghost" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

function NewReimbursementForm({ meta, onSaved, onCancel }: { meta: PurchasesMeta; onSaved: (r: ReimbursementDto, warning?: string) => void; onCancel: () => void }) {
  const uid = useId();
  const [store, setStore] = useState("");
  const [date, setDate] = useState(todayIso());
  const [amount, setAmount] = useState("");
  const [desc, setDesc] = useState("");
  const [tags, setTags] = useState<TagValue>({ tagIds: [], newTags: [] });
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cents = parseDollars(amount);
    if (!store.trim()) return setProblem("Which store?");
    if (cents === null || cents <= 0) return setProblem("Enter the amount in dollars, e.g. 23.47.");
    if (!desc.trim()) return setProblem("Say what it was for.");
    const body: NewReimbursement = { store: store.trim(), purchasedOn: date, amountCents: cents, description: desc.trim(), tagIds: tags.tagIds, newTags: tags.newTags };
    setBusy(true);
    setProblem(null);
    try {
      let r = await api<ReimbursementDto>(`${API}/reimbursements`, { method: "POST", body });
      let warning: string | undefined;
      if (file && meta.receiptsEnabled) {
        try {
          r = await uploadFile<ReimbursementDto>(`${API}/reimbursements/${encodeURIComponent(r.id)}/receipt`, file);
        } catch (err) {
          warning = `Submitted, but the receipt didn't upload: ${errorMessage(err)} Try again with Upload receipt below.`;
        }
      }
      onSaved(r, warning);
    } catch (err) {
      setProblem(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <form className="card pu-reimb-form" onSubmit={submit} aria-labelledby={`${uid}-h`}>
      <h2 id={`${uid}-h`}>Ask to be paid back</h2>
      <div className="grid-3">
        <div className="field">
          <label htmlFor={`${uid}-s`}>Store</label>
          <input id={`${uid}-s`} type="text" list={`${uid}-stores`} value={store} onChange={(e) => setStore(e.target.value)} />
          <datalist id={`${uid}-stores`}>
            {meta.otherStores.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </div>
        <div className="field">
          <label htmlFor={`${uid}-d`}>Date bought</label>
          <input id={`${uid}-d`} type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-a`}>Amount ($)</label>
          <input id={`${uid}-a`} type="text" inputMode="decimal" className="pu-price" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${uid}-desc`}>What was it for?</label>
        <textarea id={`${uid}-desc`} rows={2} maxLength={1000} value={desc} onChange={(e) => setDesc(e.target.value)} />
      </div>
      <TagPicker tags={meta.tags} value={tags} onChange={setTags} />
      {meta.receiptsEnabled ? (
        <div className="field">
          <label htmlFor={`${uid}-f`}>Receipt photo</label>
          <input id={`${uid}-f`} type="file" accept="image/*,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </div>
      ) : (
        <p className="muted small">Receipt needed: uploads open once an admin sets the receipts folder. Keep your receipt until then.</p>
      )}
      {problem && <ErrorBox message={problem} />}
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Sending…" : "Submit"}
        </button>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}
