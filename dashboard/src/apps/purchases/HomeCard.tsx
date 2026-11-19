import { Link } from "react-router-dom";
import type { OrderDto, RequestDto } from "../../../../src/apps/purchases/types";
import { Loading, useApi } from "../../components";
import { money, plural } from "./logic";
import { API } from "./shared";

const OPEN = new Set(["pending", "partly_approved", "approved", "ordered", "mixed"]);

/** Hub home tile (mentors): what needs doing. */
export function PurchasesHomeCard() {
  const pending = useApi<RequestDto[]>(`${API}/requests?status=pending`);
  const open = useApi<OrderDto[]>(`${API}/orders?view=open`);
  const carts = useApi<OrderDto[]>(`${API}/orders?view=carts`);
  if ((pending.loading && !pending.data) || (open.loading && !open.data) || (carts.loading && !carts.data)) return <Loading />;
  if (pending.error || open.error || carts.error) return <p className="muted small">Couldn't load purchases: {pending.error ?? open.error ?? carts.error}</p>;
  const items = (pending.data ?? []).reduce((n, r) => n + r.items.filter((i) => i.status === "pending").length, 0);
  const cartList = (carts.data ?? []).filter((o) => o.items.length > 0);
  const shipments = (open.data ?? []).flatMap((o) => o.shipments);
  const arriving = shipments.filter((s) => s.status === "out_for_delivery").length;
  const transit = (open.data ?? []).length;
  return (
    <ul className="home-list">
      <li>
        <Link to="/purchases/approvals">{plural(items, "item")} to approve</Link>
      </li>
      <li>
        <Link to="/purchases/carts">{plural(cartList.length, "cart")}</Link>
        {cartList.length > 0 && <span className="muted small"> · {money(cartList.reduce((s, o) => s + o.estimatedCents, 0))}</span>}
      </li>
      <li>
        <Link to="/purchases/tracking">{plural(transit, "order")} on the way</Link>
        {arriving > 0 && <span className="small"> · {arriving} out for delivery</span>}
      </li>
    </ul>
  );
}

/** Hub home tile (students): their open requests. */
export function PurchasesStudentHomeCard() {
  const { data, error, loading } = useApi<RequestDto[]>(`${API}/my/requests`);
  if (loading && !data) return <Loading />;
  if (error) return <p className="muted small">Couldn't load your requests: {error}</p>;
  const open = (data ?? []).filter((r) => OPEN.has(r.status));
  if (!open.length)
    return (
      <p className="muted small">
        No open requests. <Link to="/purchases/request">Request parts →</Link>
      </p>
    );
  return (
    <>
      <p className="small">
        <Link to="/purchases/my">{plural(open.length, "open request")}</Link>
      </p>
      <ul className="home-list">
        {open.slice(0, 3).map((r) => (
          <li key={r.id} className="small">
            {r.title || r.items[0]?.name || "Request"} <span className="muted">· {r.status.replace("_", " ")}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
