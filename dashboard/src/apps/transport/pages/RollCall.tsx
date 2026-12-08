import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import type { BoardingInput, BoardingLeg, RollCall } from "../../../../../src/apps/transport/types";
import { api, errorMessage } from "../../../api";
import { Avatar, ErrorBox, Loading, useFlash, useMe } from "../../../components";
import { fmtTime, relative } from "../../../format";
import { FreshGate, applyBoarding, fmtServiceDate, kindLabel, legPlace, restoreRider, rollCallLeg, rollCallOrder, rollCallSummary } from "../logic";
import { LEG_LABELS, Place, StickyFlash, fmtDeparture } from "../shared";

const REFRESH_MS = 20_000;
const LEG_NAMES: Record<BoardingLeg, string> = { ...LEG_LABELS, day: "Today's shuttle" };

/**
 * Departure roll call for one vehicle (staff, phone-first). Big On board / Not yet toggles,
 * missing riders first, refreshed every 20 s so two chaperones can share one list.
 */
export function TransportRollCallPage() {
  const { id = "", vid = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const me = useMe();
  const wanted = params.get("leg");
  const leg: BoardingLeg = wanted === "from" || wanted === "day" ? wanted : "to";
  const url = `/api/transport/vehicles/${encodeURIComponent(vid)}/rollcall?leg=${leg}`;
  const flash = useFlash();
  const [rc, setRc] = useState<RollCall | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [, tick] = useState(0);
  // Drops poll answers older than the latest toggle (a poll that started before a toggle was
  // saved but came back after it would otherwise undo the toggle on screen).
  const gate = useRef(new FreshGate());
  const urlNow = useRef(url);
  urlNow.current = url;

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const ticket = gate.current.poll();
      try {
        const r = await api<RollCall>(url, { signal });
        if (url === urlNow.current && gate.current.acceptPoll(ticket)) {
          setRc(r);
          setLoadedAt(Date.now());
        }
        setError(null);
      } catch (e) {
        if (!signal?.aborted) setError(errorMessage(e));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [url],
  );

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    setRc(null);
    void load(ctl.signal);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
      tick((n) => n + 1); // keeps "updated … ago" fresh
    }, REFRESH_MS);
    const onVisible = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      ctl.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  // A shuttle only has a "day" roll call; buses and cars only "to"/"from".
  useEffect(() => {
    if (!rc) return;
    const fixed = rollCallLeg(rc.vehicle, leg === "day" ? null : leg);
    if (fixed !== leg) setParams({ leg: fixed }, { replace: true });
  }, [rc, leg, setParams]);

  const toggle = async (userId: string, name: string, onBoard: boolean) => {
    if (!rc) return;
    const before = rc;
    const forUrl = url;
    setRc((cur) => applyBoarding(cur ?? rc, userId, onBoard, me.email ?? me.name));
    setPending((s) => new Set(s).add(userId));
    const ticket = gate.current.change();
    try {
      const body: BoardingInput = { userId, leg, onBoard };
      const r = await api<RollCall>(`/api/transport/vehicles/${encodeURIComponent(vid)}/boarding`, { method: "POST", body });
      gate.current.settle();
      if (forUrl === urlNow.current && gate.current.acceptChange(ticket)) {
        setRc(r);
        setLoadedAt(Date.now());
      }
    } catch (e) {
      gate.current.settle();
      // Undo only this rider, so another toggle made meanwhile stays.
      if (forUrl === urlNow.current) setRc((cur) => (cur ? restoreRider(cur, before, userId) : cur));
      flash.show("bad", `Couldn't mark ${name}: ${errorMessage(e)}`);
    } finally {
      setPending((s) => {
        const n = new Set(s);
        n.delete(userId);
        return n;
      });
    }
  };

  const back = `/transport/events/${encodeURIComponent(id)}`;
  const crumb = (
    <p className="breadcrumb">
      <Link to={back}>← Back to the board</Link>
    </p>
  );
  if (!rc) {
    return (
      <>
        {crumb}
        {loading ? <Loading label="Loading roll call…" /> : error ? <ErrorBox message={error} onRetry={() => void load()} /> : null}
      </>
    );
  }

  const v = rc.vehicle;
  const riders = rollCallOrder(rc.riders);
  const missing = riders.filter((r) => !r.onBoard);
  const onBoard = riders.filter((r) => r.onBoard);
  const legs: BoardingLeg[] = v.kind === "shuttle" ? ["day"] : v.leg === "both" ? ["to", "from"] : [v.leg];
  const time = leg === "from" ? v.returnAt : v.departAt;
  // On the way home every bus and car leaves from the venue.
  const { name: place, mapUrl } = legPlace(v, leg, rc.event);
  const allAboard = rc.riders.length > 0 && rc.missing === 0;

  return (
    <div className="tr-rollcall">
      {crumb}
      <h1 className="tr-rc-title">
        Roll call: {v.label}
        {v.serviceDate && <span className="tr-rc-sub"> · {fmtServiceDate(v.serviceDate)}</span>}
      </h1>
      <p className="muted small">
        {rc.event.title} · {kindLabel(v)} · {leg === "day" ? (time ? `leaves ${fmtTime(time)}` : "time not set") : fmtDeparture(time)}
        {place && (
          <>
            {" "}
            · <Place name={place} mapUrl={mapUrl} />
          </>
        )}
      </p>

      {legs.length > 1 && (
        <div className="segmented tr-rc-legs" role="group" aria-label="Which leg">
          {legs.map((l) => (
            <button key={l} type="button" aria-pressed={leg === l} onClick={() => setParams({ leg: l }, { replace: true })}>
              {LEG_NAMES[l]}
            </button>
          ))}
        </div>
      )}

      <div className={`tr-rc-count${allAboard ? " tr-rc-all" : rc.missing > 0 ? " tr-rc-missing" : ""}`} role="status" aria-live="polite">
        {rollCallSummary(rc)}
      </div>
      <StickyFlash>{flash.node}</StickyFlash>
      {error && <ErrorBox message={`Couldn't refresh: ${error}`} onRetry={() => void load()} />}

      {rc.riders.length === 0 ? (
        <div className="empty">Nobody is signed up for this {leg === "day" ? "shuttle" : "leg"}.</div>
      ) : (
        <>
          {missing.length > 0 && (
            <section aria-labelledby="tr-rc-missing-h">
              <h2 id="tr-rc-missing-h" className="tr-rc-h">
                Not on board yet <span className="muted small">{missing.length}</span>
              </h2>
              <ul className="tr-rc-list">
                {missing.map((r) => (
                  <RiderRow key={r.userId} r={r} saving={pending.has(r.userId)} onToggle={toggle} />
                ))}
              </ul>
            </section>
          )}
          {onBoard.length > 0 && (
            <section aria-labelledby="tr-rc-on-h">
              <h2 id="tr-rc-on-h" className="tr-rc-h">
                On board <span className="muted small">{onBoard.length}</span>
              </h2>
              <ul className="tr-rc-list">
                {onBoard.map((r) => (
                  <RiderRow key={r.userId} r={r} saving={pending.has(r.userId)} onToggle={toggle} />
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      <p className="muted small tr-rc-foot">
        Updates every 20 seconds, so other chaperones see the same list.{loadedAt ? ` Updated ${relative(loadedAt)}.` : ""}{" "}
        <button type="button" className="btn-link small" onClick={() => void load()}>
          Refresh now
        </button>
      </p>
    </div>
  );
}

function RiderRow({ r, saving, onToggle }: { r: RollCall["riders"][number]; saving: boolean; onToggle: (userId: string, name: string, onBoard: boolean) => void }) {
  return (
    <li className={`tr-rc-row${r.onBoard ? " tr-rc-on" : " tr-rc-off"}`}>
      <span className="person">
        <Avatar src={r.avatarUrl} name={r.name} />
        <span>
          <span className="tr-rc-name">{r.name}</span>
          {r.onBoard && r.boardedAt && (
            <span className="muted small block">
              {fmtTime(r.boardedAt)}
              {r.boardedBy ? ` · ${r.boardedBy}` : ""}
            </span>
          )}
        </span>
      </span>
      <button
        type="button"
        className={`btn tr-rc-toggle${r.onBoard ? " tr-rc-toggle-on" : ""}`}
        aria-pressed={r.onBoard}
        aria-label={`${r.name}: ${r.onBoard ? "on board. Tap to mark not yet" : "not on board yet. Tap to mark on board"}`}
        disabled={saving}
        onClick={() => onToggle(r.userId, r.name, !r.onBoard)}
      >
        {r.onBoard ? "✓ On board" : "Not yet"}
      </button>
    </li>
  );
}
