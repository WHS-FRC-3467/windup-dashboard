import { useEffect, useRef, useState } from "react";
import type { PurchasesMeta, TagDto } from "../../../src/apps/purchases/types";
import { api, errorMessage } from "../api";
import { Badge, ErrorBox, Loading, useApi } from "../components";
import { Checkbox, ListInput, NumberInput, TextInput } from "./fields";
import type { Path } from "./yamlDoc";
import type { NavNode } from "./SettingsNav";

export interface PurchasesSettingsProps {
  p: any;
  /** The purchases app's hub switch is off (settings still save, nothing runs). */
  appOff: boolean;
  set: (path: Path, value: unknown) => void;
}

export function purchasesNavNodes(): NavNode[] {
  return [
    { id: "s-pu-messages", label: "Slack messages" },
    { id: "s-pu-reminders", label: "Approval reminders" },
    { id: "s-pu-budget", label: "Budget" },
    { id: "s-pu-accounts", label: "Spending accounts" },
    { id: "s-pu-categories", label: "Budget categories" },
    { id: "s-pu-boosters", label: "Booster approvals" },
    { id: "s-pu-lists", label: "Tags and stores" },
    { id: "s-pu-receipts", label: "Receipts folder" },
    { id: "s-pu-vendors", label: "Vendor sites" },
    { id: "s-pu-tags", label: "Manage tags" },
  ];
}

const MMDD = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** Editor for the `purchases:` block (Windup Purchases). */
export function PurchasesSettingsEditor({ p, appOff, set }: PurchasesSettingsProps) {
  const path = (...rest: Path): Path => ["purchases", ...rest];
  const start: string | undefined = p?.budget?.season_start;
  return (
    <>
      <h2 className="settings-group" id="s-purchases">
        Windup Purchases
      </h2>
      {appOff && <p className="muted small">Purchases is switched off in Hub apps (under General). You can set it up here first; nothing runs until it's switched on.</p>}

      <section className="card" id="s-pu-messages">
        <h3>Slack messages</h3>
        <Checkbox
          label="Send Slack messages from Purchases"
          checked={!!p?.send_messages}
          onChange={(v) => set(path("send_messages"), v)}
          hint="On: the person who asked for a part gets a DM when it is approved, denied, shipped or arrives. The people under Approval reminders get theirs too. Off: the dashboard and the Slack request form (/purchase) work, but the app messages no one, except when an admin presses “Send Slack reminder”."
        />
      </section>

      <section className="card" id="s-pu-reminders">
        <h3>Approval reminders</h3>
        <p className="muted small">DMs from the Slack bot to the people who approve and order parts. An admin can also send one any time with “Send Slack reminder” on the Approvals and Carts pages.</p>
        {!p?.send_messages && <p className="alert alert-warn">The automatic reminders below are not sent until “Send Slack messages from Purchases” above is on. The “Send Slack reminder” button works either way.</p>}
        <ListInput
          label="Who gets them (Google email)"
          lines
          value={p?.reminders?.people}
          onChange={(v) => set(path("reminders", "people"), v)}
          hint="One per line. Each person needs a Slack account linked under Dashboard access → Staff Slack accounts, and dashboard access to open the links. Empty: nobody. Kept private, like the access lists."
        />
        <Checkbox
          label="When a new part request comes in"
          checked={p?.reminders?.new_requests !== false}
          onChange={(v) => set(path("reminders", "new_requests"), v)}
          hint="Sent within about 5 minutes. Requests that come in together share one DM, and nobody is told about their own request."
        />
        <Checkbox
          label="When items sit in Approvals or a cart too long"
          checked={!!p?.reminders?.stale}
          onChange={(v) => set(path("reminders", "stale"), v)}
          hint="One DM listing everything that is waiting, after 9 AM and at most once a day. The same list is repeated only after that many days again."
        />
        {p?.reminders?.stale && (
          <NumberInput
            label="Days without an update"
            value={p?.reminders?.stale_days}
            onChange={(v) => set(path("reminders", "stale_days"), v)}
            placeholder="3"
            min={1}
            max={90}
            step={1}
            hint="Approving an item or changing its quantity starts its count again. Default 3."
          />
        )}
      </section>

      <section className="card" id="s-pu-budget">
        <h3>Budget</h3>
        <div className="grid-2">
          <NumberInput
            label="Season budget (dollars)"
            value={p?.budget?.season_total}
            onChange={(v) => set(path("budget", "season_total"), v)}
            placeholder="5000"
            min={0}
            step={100}
            hint="One total for the season. Tags are for reporting only."
          />
          <TextInput
            label="Season starts on (MM-DD)"
            mono
            value={start}
            onChange={(v) => set(path("budget", "season_start"), v || undefined)}
            placeholder="06-01"
            hint={start && !MMDD.test(start) ? <span className="error-text">Use month-day, e.g. 06-01 for June 1.</span> : "A season runs a year from this day. Default June 1."}
          />
        </div>
      </section>

      <section className="card" id="s-pu-accounts">
        <h3>Spending accounts</h3>
        <ListInput
          label="Financial accounts"
          lines
          value={p?.accounts}
          onChange={(v) => set(path("accounts"), v)}
          hint="One per line, e.g. WHS or Personal/Donation. An admin picks one when marking a cart ordered, recording a past order or paying a reimbursement, and the Spending page totals each one under By account. These are separate from tags. Renaming or removing one doesn't change orders already saved under the old name."
        />
      </section>

      <section className="card" id="s-pu-categories">
        <h3>Budget categories</h3>
        <ListInput
          label="Categories of the Treasurer's monthly report"
          lines
          value={p?.budget_categories}
          onChange={(v) => set(path("budget_categories"), v)}
          hint="One per line, as “Category” or “Category: Subcategory” (e.g. Tools: Safety Gear). Each tag maps to one under Purchases → Treasurer → Budget categories, and the month-end export groups spending by account and category. When an item's tags fall under different categories, the one listed first wins."
        />
      </section>

      <section className="card" id="s-pu-boosters">
        <h3>Booster approvals</h3>
        <p className="muted small">
          Spending Boosters money needs a written request that the Boosters President and Treasurer both approve, and a Board vote when it is outside the budget. Requests are recorded under
          Purchases → Treasurer → Booster approvals; Boosters spending without an approved request is flagged there and on the month-end report.
        </p>
        <ListInput
          label="Accounts paid with Booster money"
          lines
          value={p?.boosters?.accounts}
          onChange={(v) => set(path("boosters", "accounts"), v)}
          hint="Names from Spending accounts above, one per line (e.g. BOOSTERS)."
        />
        <div className="grid-2">
          <ListInput
            label="Boosters President (Google email)"
            lines
            value={p?.boosters?.presidents}
            onChange={(v) => set(path("boosters", "presidents"), v)}
            hint="Who may approve as President. Empty: any admin records the President's approval. Kept private, like the access lists."
          />
          <ListInput
            label="Boosters Treasurer (Google email)"
            lines
            value={p?.boosters?.treasurers}
            onChange={(v) => set(path("boosters", "treasurers"), v)}
            hint="Who may approve as Treasurer. They need dashboard access (admin or mentor). One person can't approve for both offices."
          />
        </div>
      </section>

      <section className="card" id="s-pu-lists">
        <h3>Tags and stores</h3>
        <div className="grid-2">
          <ListInput
            label="Starter tags"
            lines
            value={p?.tags}
            onChange={(v) => set(path("tags"), v)}
            hint="One per line. People can also type new tags when they request; those are kept in the database (see Manage tags below)."
          />
          <ListInput
            label="Other stores offered"
            lines
            value={p?.other_stores}
            onChange={(v) => set(path("other_stores"), v)}
            hint="Suggested for “Other store” items and reimbursements. Anyone can still type a store name."
          />
        </div>
      </section>

      <section className="card" id="s-pu-receipts">
        <h3>Receipts folder</h3>
        <TextInput
          label="Shared Drive folder id"
          mono
          value={p?.drive_folder_id}
          onChange={(v) => set(path("drive_folder_id"), v)}
          placeholder="1AbC…"
          hint="The id at the end of the folder's Drive link (…/folders/<id>). The bot's service account needs Content manager access to that Shared Drive. Empty = receipt uploads are off: reimbursements are marked “receipt needed” until it's set."
        />
        {!p?.drive_folder_id && <p className="alert alert-warn">Receipt uploads are off until a folder is set.</p>}
      </section>

      <section className="card" id="s-pu-vendors">
        <h3>Vendor sites</h3>
        <Checkbox
          label="Re-check price and stock of items in carts once a day"
          checked={p?.stock_recheck !== false}
          onChange={(v) => set(path("stock_recheck"), v)}
          hint="Out-of-stock and changed-price items are flagged in the cart."
        />
        <div className="grid-2">
          <NumberInput
            label="Most requests per minute, per vendor site"
            value={p?.vendor_limits?.per_minute}
            onChange={(v) => set(path("vendor_limits", "per_minute"), v)}
            placeholder="20"
            min={1}
            max={120}
            step={1}
          />
          <NumberInput
            label="Most requests per day, per vendor site"
            value={p?.vendor_limits?.per_day}
            onChange={(v) => set(path("vendor_limits", "per_day"), v)}
            placeholder="500"
            min={10}
            max={10000}
            step={10}
            hint="Over a limit, people see saved results instead. Keeps us a polite visitor to the stores."
          />
        </div>
      </section>

      <TagManager appOff={appOff} />
    </>
  );
}

/** Rename, recolor, hide or merge tags (stored in D1, applies immediately, not part of Save). */
function TagManager({ appOff }: { appOff: boolean }) {
  const meta = useApi<PurchasesMeta>(appOff ? null : "/api/purchases/meta");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const patch = async (t: TagDto, body: Partial<Pick<TagDto, "name" | "color" | "hidden">>) => {
    setBusy(true);
    setProblem(null);
    try {
      await api<TagDto>(`/api/purchases/tags/${t.id}`, { method: "PATCH", body });
      meta.reload();
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const merge = async (t: TagDto, into: number) => {
    const target = meta.data?.tags.find((x) => x.id === into);
    if (!target || !confirm(`Merge “${t.name}” into “${target.name}”? Past requests tagged “${t.name}” move to “${target.name}”.`)) return;
    setBusy(true);
    setProblem(null);
    try {
      await api<{ ok: boolean }>(`/api/purchases/tags/${t.id}/merge`, { method: "POST", body: { into } });
      meta.reload();
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" id="s-pu-tags">
      <h3>Manage tags</h3>
      <p className="muted small">Changes here apply right away (they don't need Save). Hidden tags stay on old requests but aren't offered anymore.</p>
      {appOff ? (
        <p className="muted small">Switch Purchases on to manage tags.</p>
      ) : meta.loading && !meta.data ? (
        <Loading />
      ) : meta.error ? (
        <ErrorBox message={meta.error} onRetry={meta.reload} />
      ) : !meta.data?.canApprove ? (
        <p className="muted small">Only admins can manage tags.</p>
      ) : (
        <>
          {problem && <ErrorBox message={problem} />}
          <div className="table-wrap">
            <table className="table pu-table">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Color</th>
                  <th scope="col">Shown</th>
                  <th scope="col">Merge into</th>
                </tr>
              </thead>
              <tbody>
                {(meta.data?.tags ?? []).map((t) => (
                  <TagRow key={`${t.id}-${t.name}-${t.color}-${t.hidden}`} t={t} all={meta.data?.tags ?? []} busy={busy} patch={patch} merge={merge} />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function TagRow({
  t,
  all,
  busy,
  patch,
  merge,
}: {
  t: TagDto;
  all: TagDto[];
  busy: boolean;
  patch: (t: TagDto, body: Partial<Pick<TagDto, "name" | "color" | "hidden">>) => void;
  merge: (t: TagDto, into: number) => void;
}) {
  const [name, setName] = useState(t.name);
  const shownColor = t.color && /^#[0-9a-f]{6}$/i.test(t.color) ? t.color : "#ffc000";
  // The picker's value while it is open. React's onChange fires on every drag step, so the color is
  // saved once, when the person finishes: the native "change" event (picker closed) or blur.
  const [color, setColor] = useState(shownColor);
  const colorRef = useRef<HTMLInputElement>(null);
  const sent = useRef(shownColor.toLowerCase());
  const commitColor = useRef<() => void>(() => {});
  commitColor.current = () => {
    const v = (colorRef.current?.value ?? color).toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(v) || v === sent.current) return;
    sent.current = v;
    patch(t, { color: v });
  };
  useEffect(() => {
    const el = colorRef.current;
    if (!el) return;
    const onCommit = () => commitColor.current();
    el.addEventListener("change", onCommit);
    return () => el.removeEventListener("change", onCommit);
  }, []);
  return (
    <tr className={t.hidden ? "row-muted" : undefined}>
      <td data-label="Name">
        <input
          type="text"
          aria-label={`Name of tag ${t.name}`}
          value={name}
          maxLength={40}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name.trim() && name.trim() !== t.name && patch(t, { name: name.trim() })}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      </td>
      <td data-label="Color">
        <span className="input-row">
          <input
            type="color"
            className="pu-color"
            aria-label={`Color of tag ${t.name}`}
            ref={colorRef}
            value={color}
            disabled={busy}
            onChange={(e) => setColor(e.target.value)}
            onBlur={() => commitColor.current()}
          />
          {t.color ? (
            <button type="button" className="btn-link small" disabled={busy} onClick={() => patch(t, { color: null })}>
              Reset
            </button>
          ) : (
            <Badge>default</Badge>
          )}
        </span>
      </td>
      <td data-label="Shown">
        <label className="checkbox">
          <input type="checkbox" checked={!t.hidden} disabled={busy} onChange={(e) => patch(t, { hidden: !e.target.checked })} /> {t.hidden ? "Hidden" : "Shown"}
        </label>
      </td>
      <td data-label="Merge into">
        <select
          value=""
          aria-label={`Merge tag ${t.name} into`}
          disabled={busy}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (v) merge(t, v);
          }}
        >
          <option value="">—</option>
          {all
            .filter((x) => x.id !== t.id)
            .map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
        </select>
      </td>
    </tr>
  );
}
