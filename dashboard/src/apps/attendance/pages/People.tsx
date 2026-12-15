import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { PersonStats } from "../../../../../src/api/types";
import { Avatar, ErrorBox, Loading, PageHeader, useApi } from "../../../components";
import { dayStart, hrs, pct } from "../../../format";

type SortKey = "name" | "hours" | "coreHours" | "bonusHours" | "volunteerHours" | "attendanceRate" | "responses" | "checkins" | "notProductive";
const DAY = 86_400_000;

export function PeoplePage() {
  const navigate = useNavigate();
  const { data, error, loading, reload } = useApi<{ people: PersonStats[] }>("/api/people");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "name", desc: false });
  const [filter, setFilter] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const people = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const list = (data?.people ?? []).filter((p) => !f || p.name.toLowerCase().includes(f) || p.usergroups.some((g) => g.toLowerCase().includes(f)));
    const dir = sort.desc ? -1 : 1;
    return [...list].sort((a, b) => {
      if (sort.key === "name") return dir * a.name.localeCompare(b.name);
      const av = a[sort.key] ?? -1;
      const bv = b[sort.key] ?? -1;
      return dir * ((av as number) - (bv as number)) || a.name.localeCompare(b.name);
    });
  }, [data, sort, filter]);

  const hoursQuery = new URLSearchParams();
  if (from) hoursQuery.set("from", String(dayStart(from)));
  if (to) hoursQuery.set("to", String(dayStart(to) + DAY));

  const header = (key: SortKey, label: string, num = true) => (
    <th scope="col" className={num ? "num" : undefined} aria-sort={sort.key === key ? (sort.desc ? "descending" : "ascending") : "none"}>
      <button type="button" className="sort-btn" onClick={() => setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== "name" }))}>
        {label}
        <span aria-hidden="true">{sort.key === key ? (sort.desc ? " ▾" : " ▴") : ""}</span>
      </button>
    </th>
  );

  return (
    <>
      <PageHeader title="People" />
      <div className="toolbar">
        <label className="inline-field">
          <span>Search</span>
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Name or group" />
        </label>
        <fieldset className="inline-fieldset">
          <legend className="sr-only">Hours CSV date range</legend>
          <label className="inline-field">
            <span>Hours from</span>
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="inline-field">
            <span>to</span>
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <a className="btn btn-small" href={`/api/export/hours.csv?${hoursQuery}`} download>
            Download hours CSV
          </a>
        </fieldset>
      </div>
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : people.length === 0 && !error ? (
        <div className="empty">No people yet. Members of the roster user groups appear here once Slack is synced.</div>
      ) : (
        <div className="table-wrap">
          <table className="table table-click">
            <thead>
              <tr>
                {header("name", "Name", false)}
                <th scope="col">Groups</th>
                {header("hours", "Hours")}
                {header("coreHours", "Core")}
                {header("bonusHours", "Bonus")}
                {header("volunteerHours", "Volunteer")}
                {header("attendanceRate", "Attendance")}
                {header("checkins", "Check-ins")}
                {header("notProductive", "Not productive")}
                {header("responses", "Responses")}
              </tr>
            </thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.userId} onClick={() => navigate(`/attendance/people/${encodeURIComponent(p.userId)}`)}>
                  <td>
                    <span className="person">
                      <Avatar src={p.avatar} name={p.name} />
                      <Link to={`/attendance/people/${encodeURIComponent(p.userId)}`} onClick={(e) => e.stopPropagation()}>
                        {p.name}
                      </Link>
                    </span>
                  </td>
                  <td className="muted small">{p.usergroups.map((g) => `@${g}`).join(" ")}</td>
                  <td className="num">{hrs(p.hours)}</td>
                  <td className="num">{hrs(p.coreHours)}</td>
                  <td className="num">{p.bonusHours ? hrs(p.bonusHours) : <span className="muted">0</span>}</td>
                  <td className="num">{p.volunteerHours ? hrs(p.volunteerHours) : <span className="muted">0</span>}</td>
                  <td className="num" title={`${p.attendedEligible} of ${p.eligibleEvents} eligible events`}>
                    {pct(p.attendanceRate)}
                  </td>
                  <td className="num">{p.checkins}</td>
                  <td className="num">{p.notProductive || <span className="muted">0</span>}</td>
                  <td className="num">{p.responses}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        Hours: scheduled length of each event someone checked in to (all-day events count a set number of hours per day), except check-ins an admin marked Not productive, which give no hours. Hours is the total of Core (regular meetings and competitions), Bonus (optional extra meetings, extra credit) and Volunteer (outreach, for lettering). Attendance: check-ins ÷ past posted
        core events they were expected at, since they first used the bot; bonus and volunteer events never count against it.
      </p>
    </>
  );
}
