/**
 * Calendar event -> event type matching. Pure (no I/O).
 *
 * For each type in config order (first match wins):
 *   1. If the rule restricts to a calendar, the event must come from that calendar.
 *   2. If the title contains any `title_excludes` entry (case-insensitive), the type is skipped.
 *   3. The type matches if ANY of title_contains / description_contains / title_regex hits.
 */
import type { AppConfig, EventType, MatchRuleT } from "../config/schema";

export interface MatchableEvent {
  calendarId: string;
  title: string;
  description?: string | null;
}

const regexCache = new Map<string, RegExp | null>();
function compile(src: string): RegExp | null {
  if (!regexCache.has(src)) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(src, "i");
    } catch {
      re = null; // invalid regex never matches (config validation should have caught it)
    }
    regexCache.set(src, re);
  }
  return regexCache.get(src)!;
}

/** True if `type`'s match rule matches the event. */
export function typeMatches(type: EventType, ev: MatchableEvent): boolean {
  return ruleMatches(type.match, ev);
}

/** True if a match rule (event type or transport rule) matches the event. */
export function ruleMatches(m: MatchRuleT, ev: MatchableEvent): boolean {
  if (m.calendar && m.calendar !== ev.calendarId) return false;
  const title = (ev.title ?? "").toLowerCase();
  const desc = (ev.description ?? "").toLowerCase();
  if ((m.title_excludes ?? []).some((x) => title.includes(x.toLowerCase()))) return false;
  if ((m.title_contains ?? []).some((x) => title.includes(x.toLowerCase()))) return true;
  if ((m.description_contains ?? []).some((x) => desc.includes(x.toLowerCase()))) return true;
  if (m.title_regex) {
    const re = compile(m.title_regex);
    if (re && re.test(ev.title ?? "")) return true;
  }
  return false;
}

/** First event type whose rule matches, or null. */
export function matchEventType(cfg: AppConfig, ev: MatchableEvent): EventType | null {
  for (const t of cfg.event_types) if (typeMatches(t, ev)) return t;
  return null;
}
