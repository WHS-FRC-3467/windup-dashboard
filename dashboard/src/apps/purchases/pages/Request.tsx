import { useState } from "react";
import { Link } from "react-router-dom";
import type { RequestDto } from "../../../../../src/apps/purchases/types";
import { api } from "../../../api";
import { PageHeader } from "../../../components";
import { emptyDraft, loadDraft, money, saveDraft } from "../logic";
import { RequestForm } from "../RequestForm";
import { API, WithMeta } from "../shared";

/** Build a request: find parts, list them, submit. */
export function PurchaseRequestPage() {
  const [done, setDone] = useState<RequestDto | null>(null);
  const [formKey, setFormKey] = useState(0);
  return (
    <>
      <PageHeader title="Request parts">
        <Link to="/purchases/my" className="btn btn-small">
          My requests
        </Link>
      </PageHeader>
      <p className="muted small">
        Pick a store and search it, or paste a product link. Add everything you need, then send the request. An admin approves it, and approved parts are
        ordered with everyone else's from the same store.
      </p>
      {done && (
        <div className="alert alert-good" role="status">
          <span>
            Sent: {done.items.length} item{done.items.length === 1 ? "" : "s"}, about {money(done.estimatedCents)}. Follow it on <Link to="/purchases/my">My requests</Link>.
          </span>
          <button type="button" className="btn-link" onClick={() => setDone(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}
      <WithMeta>
        {(meta) => (
          <RequestForm
            key={formKey}
            meta={meta}
            initial={loadDraft(meta.me) ?? emptyDraft()}
            persist
            submitLabel="Send request"
            onSubmit={async (req) => {
              const r = await api<RequestDto>(`${API}/requests`, { method: "POST", body: req });
              saveDraft(meta.me, null);
              setDone(r);
              setFormKey((k) => k + 1);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          />
        )}
      </WithMeta>
    </>
  );
}
