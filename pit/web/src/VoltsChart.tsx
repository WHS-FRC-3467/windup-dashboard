import { useState } from "react";
import { matchClock, type LogReportData } from "../../shared/logReport.ts";

const W = 1000;
const H = 210;
const LEFT = 52;
const BOTTOM = 26;
const TOP = 14;
const MIN = 5;
const MAX = 13;

/** Battery voltage through the match, with the brownouts marked underneath the line. */
export function VoltsChart({ report: r }: { report: LogReportData }) {
  const [hover, setHover] = useState<number | null>(null);
  const points = r.voltsChart;
  if (points.length < 2) return <p className="muted">No battery voltage in this log</p>;
  const from = points[0][0];
  const to = points.at(-1)![0];
  const x = (t: number) => LEFT + ((t - from) / (to - from)) * (W - LEFT - 8);
  const y = (v: number) => TOP + ((MAX - Math.max(MIN, Math.min(MAX, v))) / (MAX - MIN)) * (H - TOP - BOTTOM);
  const minutes = Array.from({ length: Math.floor(to / 30) + 1 }, (_, i) => i * 30);
  const at = hover === null ? null : points[hover];
  const nearest = (clientX: number, box: DOMRect) => {
    const t = from + (((clientX - box.left) / box.width) * W - LEFT) * ((to - from) / (W - LEFT - 8));
    return Math.max(0, Math.min(points.length - 1, Math.round((t - from) / (points[1][0] - points[0][0]))));
  };
  return (
    <figure className="volts">
      <figcaption>
        <b>Battery voltage</b> <span className="muted">lowest in each half second</span>
        {r.brownouts.length > 0 && (
          <span>
            <i className="brown-key" aria-hidden="true" /> Browned out
          </span>
        )}
        <output>{at ? `${matchClock(at[0])} · ${at[1].toFixed(1)} V` : ""}</output>
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Battery voltage, lowest ${r.battery.min?.toFixed(1) ?? "unknown"} volts`}
        onMouseMove={(e) => setHover(nearest(e.clientX, e.currentTarget.getBoundingClientRect()))}
        onMouseLeave={() => setHover(null)}
      >
        {r.enabled.map(([t, s]) => (
          <rect key={t} className="on" x={x(t)} y={TOP} width={Math.max(1, x(t + s) - x(t))} height={H - TOP - BOTTOM} />
        ))}
        {[6, 8, 10, 12].map((v) => (
          <g key={v}>
            <line className="grid" x1={LEFT} x2={W - 8} y1={y(v)} y2={y(v)} />
            <text x={LEFT - 8} y={y(v) + 6} textAnchor="end">
              {v} V
            </text>
          </g>
        ))}
        {minutes.map((t) => (
          <text key={t} x={x(t)} y={H - 4} textAnchor="middle">
            {matchClock(t)}
          </text>
        ))}
        {r.brownouts.map(([t, s]) => (
          <rect key={t} className="brown" x={x(t)} y={H - BOTTOM - 10} width={Math.max(2, x(t + s) - x(t))} height={10} />
        ))}
        <polyline points={points.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(" ")} />
        {at && (
          <>
            <line className="cross" x1={x(at[0])} x2={x(at[0])} y1={TOP} y2={H - BOTTOM} />
            <circle cx={x(at[0])} cy={y(at[1])} r={5} />
          </>
        )}
      </svg>
    </figure>
  );
}
