import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  STALE_MS,
  ageText,
  behindText,
  buildBracket,
  clockText,
  countdown,
  fieldNow,
  matchName,
  minutesBehind,
  nextMatch,
  ourMatches,
  sideOf,
  type BracketCard,
  type BracketTeam,
  type EventData,
  type Match,
  type Side,
} from "../../shared/event.ts";
import type { FeedsState, PitState } from "../../shared/state.ts";
import { Stream } from "./Stream.tsx";

export type MatchView = "video" | "bracket" | "rankings" | "schedule" | "map";
export const MATCH_VIEWS: { key: string; name: string; view: MatchView }[] = [
  { key: "b", name: "Bracket", view: "bracket" },
  { key: "r", name: "Rankings", view: "rankings" },
  { key: "s", name: "Schedule", view: "schedule" },
  { key: "m", name: "Pit map", view: "map" },
];

/** "2:15 PM", or "Sat 9:45 AM" on another day. */
const time = (ms: number | null) => {
  if (ms === null) return "–";
  const d = new Date(ms);
  const day = d.toDateString() === new Date().toDateString() ? "" : `${d.toLocaleDateString([], { weekday: "short" })} `;
  return day + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
};

interface Props {
  state: PitState;
  event: EventData | null;
  view: MatchView;
  streamOn: boolean;
}

export function MatchScreen({ state, event, view, streamOn }: Props) {
  const team = String(state.team);
  // Six columns of three-team alliances need the whole screen; the top bar shows our next match instead.
  const wide = view === "bracket";
  return (
    <div className={`match ${wide ? "match-wide" : ""}`}>
      <section className="match-left">
        <div className="match-view">
          {view === "video" ? (
            <Stream url={state.streamUrl} on={streamOn} />
          ) : !event ? (
            <Empty>Needs event data</Empty>
          ) : view === "bracket" ? (
            <BracketView event={event} team={team} />
          ) : view === "rankings" ? (
            <RankingsView event={event} team={team} />
          ) : view === "schedule" ? (
            <ScheduleView event={event} team={team} />
          ) : (
            <MapView event={event} team={team} />
          )}
        </div>
        {event && <FieldStrip event={event} team={team} />}
        {event && <Messages event={event} now={state.eventNow} />}
      </section>
      <section className="match-right" hidden={wide}>
        {event ? (
          <>
            <NextMatch event={event} team={team} now={state.eventNow} />
            <OurMatches event={event} team={team} />
          </>
        ) : (
          <div className="next next-none">
            <h2>No event data</h2>
            <NoEvent feeds={state.feeds} />
          </div>
        )}
      </section>
    </div>
  );
}

/** Why there is nothing to show, and what to do about it. */
function NoEvent({ feeds }: { feeds: FeedsState }) {
  const { nexus, tba, event } = feeds;
  if (!nexus.hasKey && !tba.hasKey) return <p>Press 0 and add the Nexus and Blue Alliance keys to see the next match, rankings and pit map.</p>;
  const problem = nexus.problem ?? tba.problem;
  if (problem) return <p>{problem}.</p>;
  if (!event) return <p>{tba.hasKey ? "The Blue Alliance has no event coming up for us." : "Press 0 and type the event's code."}</p>;
  const start = event.start && event.start > localDay() ? new Date(`${event.start}T12:00`).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }) : null;
  return (
    <p>
      {event.name ?? event.key}
      {start ? ` starts ${start}.` : " has nothing posted yet."}
    </p>
  );
}
const localDay = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const Empty = ({ children }: { children: ReactNode }) => <div className="view-empty">{children}</div>;

function NextMatch({ event, team, now }: { event: EventData; team: string; now: number }) {
  const m = nextMatch(event, team);
  const age = now - event.asOf;
  const stale = age > STALE_MS && (
    <p className="next-stale" role="alert">
      Updated {ageText(age)}. Check with the field.
    </p>
  );
  if (!event.matches.length)
    return (
      <div className="next next-none">
        {stale}
        <h2>{event.name}</h2>
        <p>The schedule isn't posted yet.</p>
      </div>
    );
  if (!m) {
    const { onBreak } = fieldNow(event);
    return (
      <div className="next next-none">
        {stale}
        <h2>No match scheduled</h2>
        <p>{event.alliances.length ? "Nothing left for us in the bracket right now." : (onBreak ?? "Waiting for the schedule.")}</p>
      </div>
    );
  }
  const side = sideOf(m, team)!;
  const c = countdown(m, now);
  const other: Side = side === "red" ? "blue" : "red";
  const row = (label: string, teams: string[], s: Side) => (
    <div className={`next-teams side-${s}`}>
      <span>{label}</span>
      {teams.map((t) => (
        <span key={t} className="next-team">
          <strong>{t}</strong>
          <small>{event.pits[t] ?? ""}</small>
        </span>
      ))}
    </div>
  );
  return (
    <div className={`next side-${side} ${c.urgent ? "next-urgent" : ""}`}>
      {stale}
      <div className="next-head">
        <h2>{matchName(m)}</h2>
        <strong className="next-bumper">{side === "red" ? "RED" : "BLUE"} bumpers</strong>
      </div>
      <div className="next-count">
        <span>{c.label}</span>
        {c.left !== null && <strong>{clockText(c.left)}</strong>}
      </div>
      <p className="next-times">
        Queue {time(m.queueAt)} · Start {time(m.startAt ?? m.scheduledAt)}
      </p>
      {row("With", m[side].filter((t) => t !== team), side)}
      {m[other].length > 0 && row("Against", m[other], other)}
    </div>
  );
}

function OurMatches({ event, team }: { event: EventData; team: string }) {
  const rank = event.rankings.find((r) => r.team === team);
  const seed = event.alliances.findIndex((a) => a.includes(team)) + 1;
  const next = nextMatch(event, team);
  const quals = event.matches.some((m) => m.level !== "practice" && sideOf(m, team));
  // Practice matches stop mattering once there are real ones.
  const mine = ourMatches(event, team).filter((m) => !quals || m.level !== "practice" || m.status !== "done");
  return (
    <div className="ours">
      <h3>
        Our matches
        <span>
          {seed ? `Alliance ${seed}` : rank ? `Rank ${rank.rank} of ${event.rankings.length}` : ""}
          {rank ? ` · ${rank.record}` : ""}
        </span>
      </h3>
      <div className="ours-rows">
        <table>
          <tbody>
            {mine.slice(-10).map((m) => (
              <tr key={m.id} className={m === next ? "row-next" : m.status === "done" ? "row-done" : ""}>
                <td>
                  <i className={`dot side-${sideOf(m, team)}`} /> {matchName(m)}
                </td>
                <td>{m.status === "done" ? <Score m={m} team={team} /> : time(m.startAt ?? m.scheduledAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Our score first when we played in it, red first otherwise. */
function Score({ m, team }: { m: Match; team?: string }) {
  if (m.redScore === null || m.blueScore === null) return <span className="muted">{m.level === "practice" ? "Played" : "No score yet"}</span>;
  const side = team ? sideOf(m, team) : null;
  if (!side)
    return (
      <>
        <b className="text-red">{m.redScore}</b> – <b className="text-blue">{m.blueScore}</b>
      </>
    );
  const [us, them] = side === "red" ? [m.redScore, m.blueScore] : [m.blueScore, m.redScore];
  const result = m.winner ? (m.winner === side ? "W" : "L") : "T";
  return (
    <span className={`result-${result}`}>
      <b>{result}</b> {us} – {them}
    </span>
  );
}

function FieldStrip({ event, team }: { event: EventData; team: string }) {
  const { field, deck, queuing, onBreak } = fieldNow(event);
  const behind = behindText(minutesBehind(event));
  const cell = (label: string, m: Match | null, empty = "–") => (
    <li className={m && sideOf(m, team) ? "strip-ours" : ""}>
      <span>{label}</span>
      <strong>{m ? matchName(m) : empty}</strong>
    </li>
  );
  return (
    <ul className="strip">
      {cell("On the field", field, onBreak ?? undefined)}
      {cell("On deck", deck)}
      {cell("Queuing", queuing)}
      {behind && (
        <li>
          <span>Field is</span>
          <strong>{behind}</strong>
        </li>
      )}
    </ul>
  );
}

function Messages({ event, now }: { event: EventData; now: number }) {
  const latest = [...event.messages].sort((a, b) => b.at - a.at).slice(0, 2);
  if (!latest.length) return <p className="messages muted">No announcements or parts requests</p>;
  return (
    <ul className="messages">
      {latest.map((m) => (
        <li key={m.id}>
          <b>{m.kind === "parts" ? `Parts: ${m.team ?? "a team"}${m.team && event.pits[m.team] ? ` (pit ${event.pits[m.team]})` : ""}` : "Announcement"}</b>{" "}
          {m.text} <span className="muted">{ageText(Math.max(0, now - m.at))}</span>
        </li>
      ))}
    </ul>
  );
}

function RankingsView({ event, team }: { event: EventData; team: string }) {
  if (!event.rankings.length) return <Empty>Rankings appear after the first qualification match</Empty>;
  return (
    <ol className="ranks" style={{ ["--rows" as string]: Math.ceil(event.rankings.length / 3) }}>
      {event.rankings.map((r) => (
        <li key={r.team} className={r.team === team ? "row-next" : ""}>
          <span>{r.rank}</span>
          <strong>{r.team}</strong>
          <span>{r.record}</span>
          <span>{r.rp === null ? "" : r.rp.toFixed(2)}</span>
        </li>
      ))}
    </ol>
  );
}

function ScheduleView({ event, team }: { event: EventData; team: string }) {
  const current = event.matches.find((m) => m.status !== "done")?.id ?? event.matches.at(-1)?.id;
  const row = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    // Braces matter: Chrome returns a promise here, and React would call it as a cleanup function.
    row.current?.scrollIntoView({ block: "center" });
  }, [current]);
  if (!event.matches.length) return <Empty>The schedule isn't posted yet</Empty>;
  const teams = (list: string[]) =>
    list.length ? list.map((t) => <span key={t} className={t === team ? "us" : ""}>{t}</span>) : <span className="muted">Not decided</span>;
  return (
    <div className="sched" tabIndex={0}>
      <table>
        <thead>
          <tr>
            <th>Match</th>
            <th>Start</th>
            <th>Red</th>
            <th>Blue</th>
            <th>Score</th>
          </tr>
        </thead>
        <tbody>
          {event.matches.map((m) => (
            <tr
              key={m.id}
              ref={m.id === current ? row : undefined}
              className={`${m.id === current ? "row-now" : ""} ${m.status === "done" ? "row-done" : ""} ${sideOf(m, team) ? "row-ours" : ""}`}
            >
              <td>{matchName(m)}</td>
              <td>{time(m.startAt ?? m.scheduledAt)}</td>
              <td className="teams text-red">{teams(m.red)}</td>
              <td className="teams text-blue">{teams(m.blue)}</td>
              <td>{m.status === "done" ? <Score m={m} /> : m.status === "field" ? "On the field" : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BracketView({ event, team }: { event: EventData; team: string }) {
  const b = buildBracket(event, team);
  if (!b)
    return (
      <Empty>
        {event.alliances.length ? "This event uses a bracket we can't draw. Press S for the schedule." : "The bracket appears after alliance selection"}
      </Empty>
    );
  const rounds = [...new Set(b.cards.map((c) => c.round))];
  const cell = (round: string, half: BracketCard["bracket"]) => (
    <div key={round + half} className="br-cell">
      {b.cards
        .filter((c) => c.round === round && c.bracket === half)
        .map((c) => (
          <div key={c.number} className={`br-card ${c.match?.status === "field" ? "br-live" : ""}`}>
            <small>Match {c.number}</small>
            <BracketRow t={c.redTeam} side="red" score={c.match?.redScore ?? null} won={c.match?.winner ?? null} />
            <BracketRow t={c.blueTeam} side="blue" score={c.match?.blueScore ?? null} won={c.match?.winner ?? null} />
          </div>
        ))}
    </div>
  );
  const f = b.finals;
  const champion = f.redWins >= 2 ? "red" : f.blueWins >= 2 ? "blue" : null;
  return (
    <div className="br" style={{ ["--rounds" as string]: rounds.length }}>
      {rounds.map((r) => (
        <b key={r} className="br-head">
          {r}
        </b>
      ))}
      <b className="br-head">Finals</b>
      {rounds.map((r) => cell(r, "upper"))}
      <div className="br-cell br-finals">
        <div className="br-card">
          <small>Best of 3</small>
          <BracketRow t={f.redTeam} side="red" score={f.matches.length ? f.redWins : null} won={champion} />
          <BracketRow t={f.blueTeam} side="blue" score={f.matches.length ? f.blueWins : null} won={champion} />
        </div>
      </div>
      {rounds.map((r) => cell(r, "lower"))}
    </div>
  );
}

function BracketRow({ t, side, score, won }: { t: BracketTeam; side: Side; score: number | null; won: Side | null }) {
  return (
    <div className={`br-row side-${side} ${won ? (won === side ? "br-won" : "br-lost") : ""} ${t.ours ? "br-ours" : ""}`}>
      <b>{t.alliance ?? ""}</b>
      <span>{t.text}</span>
      <b>{score ?? ""}</b>
    </div>
  );
}

function MapView({ event, team }: { event: EventData; team: string }) {
  const [find, setFind] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  const byPit = new Map(Object.entries(event.pits).map(([t, address]) => [address, t]));
  const found = event.pits[find];
  const ours = event.pits[team];
  if (!byPit.size) return <Empty>This event hasn't posted pit locations</Empty>;
  return (
    <div className="map">
      <p className="map-find">
        <label htmlFor="map-team">Find team</label>
        <input
          id="map-team"
          ref={input}
          inputMode="numeric"
          autoComplete="off"
          value={find}
          onChange={(e) => setFind(e.target.value.replace(/[^0-9A-Za-z]/g, "").slice(0, 6))}
          // Enter or Escape gives the keys back to the screens.
          onKeyDown={(e) => (e.key === "Enter" || e.key === "Escape") && e.currentTarget.blur()}
        />
        <span role="status">
          {find ? (found ? <><b className="text-found">{find}</b> is in pit <b>{found}</b></> : `${find} isn't in the pit list`) : ours ? <>We are in pit <b>{ours}</b></> : ""}
        </span>
      </p>
      {event.map ? (
        <svg viewBox={`0 0 ${event.map.width} ${event.map.height}`} role="img" aria-label="Pit map" fontSize={Math.max(event.map.width, event.map.height) / 50}>
          {event.map.walls.map((w, i) => (
            <rect key={i} className="map-wall" x={w.x} y={w.y} width={w.w} height={w.h} />
          ))}
          {event.map.areas.map((a, i) => (
            <g key={i} className="map-area">
              <rect x={a.x} y={a.y} width={a.w} height={a.h} rx="6" />
              <text x={a.x + a.w / 2} y={a.y + a.h / 2}>
                {a.label}
              </text>
            </g>
          ))}
          {event.map.labels.map((a, i) => (
            <text key={i} className="map-label" x={a.x + a.w / 2} y={a.y + a.h / 2}>
              {a.label}
            </text>
          ))}
          {event.map.pits.map((p) => {
            const t = byPit.get(p.address);
            const kind = t && t === find ? "map-found" : t === team ? "map-ours" : "";
            return (
              <g key={p.address} className={`map-pit ${kind}`}>
                <rect x={p.x} y={p.y} width={p.w} height={p.h} rx="4" />
                <text x={p.x + p.w / 2} y={p.y + p.h * 0.42} fontSize={Math.min(p.w, p.h) * 0.32}>
                  {t ?? ""}
                </text>
                <text x={p.x + p.w / 2} y={p.y + p.h * 0.78} fontSize={Math.min(p.w, p.h) * 0.22}>
                  {p.address}
                </text>
              </g>
            );
          })}
        </svg>
      ) : (
        <Empty>This event has pit numbers but no map</Empty>
      )}
    </div>
  );
}
