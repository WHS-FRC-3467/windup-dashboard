import { useState } from "react";
import { Link } from "react-router-dom";
import type { PurchasesMeta, RequestDto } from "../../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../../api";
import { ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { requestToDraft } from "../logic";
import { RequestForm } from "../RequestForm";
import { API, ItemsTable, RequestHead, WithMeta } from "../shared";

const OPEN = new Set(["pending", "partly_approved", "approved", "ordered", "mixed"]);

/** The signed-in person's own requests. */
export function MyPurchaseRequestsPage() {
  const { data, error, loading, reload, setData } = useApi<RequestDto[]>(`${API}/my/requests`);
  const [showClosed, setShowClosed] = useState(false);
  const flash = useFlash();
  const list = data ?? [];
  const open = list.filter((r) => OPEN.has(r.status));
  const closed = list.filter((r) => !OPEN.has(r.status));
  const replace = (r: RequestDto) => setData((cur) => (cur ?? []).map((x) => (x.id === r.id ? r : x)));

  return (
    <>
      <PageHeader title="My requests">
        <Link to="/purchases/request" className="btn btn-small btn-primary">
          + New request
        </Link>
      </PageHeader>
      {flash.node}
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : list.length === 0 && !error ? (
        <div className="empty">
          You haven't asked for anything yet. <Link to="/purchases/request">Request parts</Link>.
        </div>
      ) : (
        <WithMeta>
          {(meta) => (
            <>
              {open.length === 0 && <p className="muted">Nothing open right now.</p>}
              {open.map((r) => (
                <MyRequestCard key={r.id} r={r} meta={meta} onChange={replace} flash={flash.show} />
              ))}
              {closed.length > 0 && (
                <>
                  <button type="button" className="btn btn-small btn-ghost" aria-expanded={showClosed} onClick={() => setShowClosed(!showClosed)}>
                    {showClosed ? "Hide" : "Show"} finished requests ({closed.length})
                  </button>
                  {showClosed && closed.map((r) => <MyRequestCard key={r.id} r={r} meta={meta} onChange={replace} flash={flash.show} />)}
                </>
              )}
            </>
          )}
        </WithMeta>
      )}
    </>
  );
}

function MyRequestCard({ r, meta, onChange, flash }: { r: RequestDto; meta: PurchasesMeta; onChange: (r: RequestDto) => void; flash: (tone: "good" | "bad" | "warn", text: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const withdraw = async () => {
    if (!confirm("Withdraw this request? Items still waiting for approval are dropped.")) return;
    setBusy(true);
    try {
      onChange(await api<RequestDto>(`${API}/requests/${encodeURIComponent(r.id)}/withdraw`, { method: "POST", body: {} }));
      flash("good", "Request withdrawn.");
    } catch (e) {
      flash("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (editing)
    return (
      <section className="pu-edit">
        <h2>Edit request</h2>
        <RequestForm
          meta={meta}
          initial={requestToDraft(r, meta.vendors)}
          persist={false}
          submitLabel="Save changes"
          onCancel={() => setEditing(false)}
          onSubmit={async (req) => {
            onChange(await api<RequestDto>(`${API}/requests/${encodeURIComponent(r.id)}`, { method: "PUT", body: req }));
            setEditing(false);
            flash("good", "Request updated.");
          }}
        />
      </section>
    );

  return (
    <article className="card pu-req">
      <RequestHead r={r} />
      <ItemsTable items={r.items} />
      {r.editable && (
        <div className="btn-row">
          <button type="button" className="btn btn-small" onClick={() => setEditing(true)} disabled={busy}>
            Edit
          </button>
          <button type="button" className="btn btn-small btn-danger-outline" onClick={withdraw} disabled={busy}>
            Withdraw
          </button>
        </div>
      )}
    </article>
  );
}
