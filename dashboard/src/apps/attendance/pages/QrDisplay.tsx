import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import QRCode from "qrcode";
import type { QrTokenResponse } from "../../../../../src/api/types";
import { api, ApiError, errorMessage } from "../../../api";
import { fmtTime, fmtWhen } from "../../../format";

const POLL_MS = 10_000;

/** Full-screen rotating check-in QR. Scans only count while this page is open (heartbeat via polling). */
export function QrDisplayPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const base = `/api/qr/${encodeURIComponent(id)}`;
  const [data, setData] = useState<QrTokenResponse | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  const [netError, setNetError] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const stopped = useRef(false);
  const slotTimer = useRef<number>();

  const handle = useCallback((d: QrTokenResponse) => {
    setData(d);
    setNetError(null);
    setClosed(null);
  }, []);

  const fail = useCallback((e: unknown) => {
    if (e instanceof ApiError && (e.status === 400 || e.status === 404 || e.status === 409)) setClosed(e.message);
    else setNetError(errorMessage(e));
  }, []);

  const refresh = useCallback(() => {
    if (stopped.current) return;
    api<QrTokenResponse>(`${base}/token`).then(handle, fail);
  }, [base, handle, fail]);

  // Start on mount, poll, stop on unmount.
  useEffect(() => {
    stopped.current = false;
    api<QrTokenResponse>(`${base}/start`, { method: "POST" }).then(handle, fail);
    const iv = window.setInterval(refresh, POLL_MS);
    const stop = () => {
      void fetch(`${base}/stop`, { method: "POST", credentials: "same-origin", keepalive: true });
    };
    window.addEventListener("pagehide", stop);
    return () => {
      stopped.current = true;
      window.clearInterval(iv);
      window.clearTimeout(slotTimer.current);
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [base, handle, fail, refresh]);

  // Fetch a fresh token right when the current slot ends.
  useEffect(() => {
    window.clearTimeout(slotTimer.current);
    if (!data?.slotEndsAt) return;
    const wait = Math.max(250, data.slotEndsAt - Date.now() + 250);
    slotTimer.current = window.setTimeout(refresh, wait);
  }, [data?.slotEndsAt, data?.token, refresh]);

  // Draw the QR whenever the URL changes.
  useEffect(() => {
    if (!data?.url) return;
    let alive = true;
    QRCode.toDataURL(data.url, { errorCorrectionLevel: "M", margin: 2, width: 1024, color: { dark: "#000000", light: "#ffffff" } })
      .then((u) => alive && setQr(u))
      .catch((e) => alive && setNetError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [data?.url]);

  const fullscreen = () => {
    const el = document.documentElement;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.();
  };

  const stop = () => {
    stopped.current = true;
    navigate(`/attendance/events/${encodeURIComponent(id)}`);
  };

  return (
    <div className="qr-page">
      <header className="qr-top">
        <div>
          <h1>{data?.event.title ?? "Check-in"}</h1>
          {data && (
            <p>
              {data.event.all_day
                ? <>{fmtWhen(data.event.start_at, data.event.end_at, true)} · Check-in open all day</>
                : <>{fmtWhen(data.event.start_at, data.event.end_at)} · Check-in open {fmtTime(data.window.opensAt)} – {fmtTime(data.window.closesAt)}, late after {fmtTime(data.window.lateAfter)}</>}
            </p>
          )}
        </div>
        <div className="qr-actions">
          <button type="button" className="btn" onClick={fullscreen}>
            Full screen
          </button>
          <button type="button" className="btn btn-danger" onClick={stop}>
            Stop
          </button>
        </div>
      </header>

      <div className="qr-body">
        {closed ? (
          <div className="qr-message" role="alert">
            <h2>Check-in isn't available</h2>
            <p>{closed}</p>
            <Link className="btn" to={`/attendance/events/${encodeURIComponent(id)}`}>
              Back to event
            </Link>
          </div>
        ) : qr ? (
          <>
            <img className="qr-img" src={qr} alt="Check-in QR code. Scan it with your phone camera." />
            <p className="qr-hint">Scan with your phone camera to check in. The code changes every few seconds.</p>
          </>
        ) : (
          <p className="qr-hint" role="status">
            Starting…
          </p>
        )}
      </div>

      <footer className="qr-bottom" aria-live="polite">
        {data && !closed && (
          <span className="qr-count">
            <strong>{data.checkedInCount}</strong> checked in
          </span>
        )}
        {netError && <span className="qr-warn">Connection problem: {netError} — retrying…</span>}
      </footer>
    </div>
  );
}
