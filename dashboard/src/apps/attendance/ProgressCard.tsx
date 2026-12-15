import type { ProgressChecklist, ProgressRequirement, SeasonProgress } from "../../../../src/api/types";
import { hrs } from "../../format";

const CATEGORY_WORD = { core: "core", bonus: "bonus", volunteer: "volunteer" } as const;

function Line({ r }: { r: ProgressRequirement }) {
  const amount = r.unit === "hours" ? `${hrs(r.have)} / ${hrs(r.need)}` : r.manual ? null : `${Math.min(r.have, 99)} / ${r.need}`;
  return (
    <li className={r.done ? "prog-done" : undefined}>
      <span className="prog-mark" aria-hidden="true">
        {r.done ? "✓" : "○"}
      </span>
      <span className="prog-label">
        {r.label}
        <span className="sr-only">{r.done ? " (done)" : " (not yet)"}</span>
        {r.hint && <span className="muted small block">{r.hint}</span>}
        {r.manual && !r.done && <span className="muted small block">Marked by a mentor</span>}
        {r.unit === "hours" && (
          <span className="prog-bar" role="img" aria-label={`${Math.round(Math.min(1, r.have / Math.max(1, r.need)) * 100)}% of the hours`}>
            <span style={{ width: `${Math.min(100, (r.have / Math.max(1, r.need)) * 100)}%` }} />
          </span>
        )}
      </span>
      {amount && <span className="prog-amount">{amount}</span>}
    </li>
  );
}

function Checklist({ title, list, sub }: { title: string; list: ProgressChecklist; sub?: string }) {
  return (
    <div className="prog-block">
      <h4>
        {title}{" "}
        <span className={list.met === list.total ? "ok-text small" : "muted small"}>
          {list.met} of {list.total}
        </span>
      </h4>
      {sub && <p className="muted small">{sub}</p>}
      <ul className="prog-list">
        {list.requirements.map((r) => (
          <Line key={r.id} r={r} />
        ))}
      </ul>
    </div>
  );
}

/** Varsity letter and membership progress for one season (Person page, student home). */
export function ProgressCard({ progress: p, student = false }: { progress: SeasonProgress; student?: boolean }) {
  const cats = p.varsity?.hoursCategories.map((c) => CATEGORY_WORD[c]).join(" and ");
  return (
    <div className="prog">
      <Checklist
        title={`Membership, ${p.label}`}
        list={p.membership}
        sub={student ? "To stay on the team, every season, along with coming to meetings." : "Every season, along with the attendance requirement."}
      />
      {p.varsity && (
        <Checklist
          title={`Varsity letter, ${p.label}`}
          list={p.varsity}
          sub={`Hours are ${cats} meeting hours, ${p.varsity.hoursWindow}. WHS Advisors also check academic and behavioral standing${student ? "." : " and disciplinary record."}`}
        />
      )}
    </div>
  );
}
