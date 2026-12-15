/**
 * People lists: dashboard access (admins, viewers, and the Google Groups that grant those
 * roles) and transport coordinators, plus single private values such as the account the bot
 * reads groups as.
 *
 * These are email addresses, so they are kept out of config/config.yaml, which is
 * committed to a public GitHub repo. The Worker keeps them in the private D1 table
 * `private_people` (see src/config/load.ts) and merges them into the YAML that the
 * Settings page edits. Saving strips them back out before the YAML is stored or committed.
 *
 * Lists written directly in config/config.yaml still work (they are merged in), which is
 * how a fresh install gets its first admin; the first Settings save moves them out.
 * Keep this file free of Worker-only imports.
 */
import YAML from "yaml";

export const PEOPLE_PATHS = {
  admins: ["access", "admins"],
  viewers: ["access", "viewers"],
  admin_groups: ["access", "admin_groups"],
  mentor_groups: ["access", "mentor_groups"],
  coordinators: ["transport", "coordinators"],
  booster_presidents: ["purchases", "boosters", "presidents"],
  booster_treasurers: ["purchases", "boosters", "treasurers"],
  /** A single value (not a list) in the YAML; kept here as a list of zero or one. */
  groups_act_as: ["access", "groups_act_as"],
} as const;
export type PeopleList = keyof typeof PEOPLE_PATHS;
export type People = Record<PeopleList, string[]>;
const LISTS = Object.keys(PEOPLE_PATHS) as PeopleList[];
/** Paths that hold one string in the YAML rather than a list. */
const SCALARS = new Set<PeopleList>(["groups_act_as"]);

export function emptyPeople(): People {
  return { admins: [], viewers: [], admin_groups: [], mentor_groups: [], coordinators: [], booster_presidents: [], booster_treasurers: [], groups_act_as: [] };
}

function getIn(obj: unknown, path: readonly string[]): unknown {
  let cur = obj;
  for (const k of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** The people lists written in a YAML text (missing or invalid → empty). Never throws. */
export function peopleInYaml(text: string): People {
  const out = emptyPeople();
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch {
    return out;
  }
  for (const k of LISTS) {
    const v = getIn(raw, PEOPLE_PATHS[k]);
    if (SCALARS.has(k)) {
      if (typeof v === "string" && v.trim()) out[k] = [v.trim()];
    } else if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string");
  }
  return out;
}

/**
 * Union of two sets of lists (case-insensitive, keeps the first spelling and order).
 * For a single value, the first set's value wins.
 */
export function mergePeople(a: People, b: People): People {
  const out = emptyPeople();
  for (const k of LISTS) {
    const seen = new Set<string>();
    for (const e of [...(a[k] ?? []), ...(b[k] ?? [])]) {
      const key = e.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out[k].push(e.trim());
    }
    if (SCALARS.has(k)) out[k] = out[k].slice(0, 1);
  }
  return out;
}

/**
 * Write the lists into YAML text, keeping comments. An empty list is only written where the key
 * already exists; an empty single value removes its key.
 */
export function withPeople(text: string, people: People): string {
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) return text;
  for (const k of LISTS) {
    const path = PEOPLE_PATHS[k];
    const v = people[k] ?? [];
    if (SCALARS.has(k)) {
      if (v.length) doc.setIn(path, v[0]);
      else if (doc.hasIn(path)) doc.deleteIn(path);
    } else if (v.length || doc.hasIn(path)) doc.setIn(path, doc.createNode(v));
  }
  return doc.toString();
}

/** The YAML with every people list emptied: what gets stored and committed. */
export function withoutPeople(text: string): string {
  return withPeople(text, emptyPeople());
}
