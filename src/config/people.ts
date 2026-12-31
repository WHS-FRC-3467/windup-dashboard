/**
 * People lists: dashboard access (admins, viewers, and the Google Groups that grant those
 * roles) and transport coordinators, Booster signers and purchase reminder recipients, plus single private values such as the account the bot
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
  purchase_reminders: ["purchases", "reminders", "people"],
  /** A single value (not a list) in the YAML; kept here as a list of zero or one. */
  groups_act_as: ["access", "groups_act_as"],
} as const;
export type PeopleList = keyof typeof PEOPLE_PATHS;
export type People = Record<PeopleList, string[]>;
const LISTS = Object.keys(PEOPLE_PATHS) as PeopleList[];
/** Paths that hold one string in the YAML rather than a list. */
const SCALARS = new Set<PeopleList>(["groups_act_as"]);

export function emptyPeople(): People {
  return { admins: [], viewers: [], admin_groups: [], mentor_groups: [], coordinators: [], booster_presidents: [], booster_treasurers: [], purchase_reminders: [], groups_act_as: [] };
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
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch {
    return emptyPeople();
  }
  return peopleInRaw(raw);
}

/** The people lists in an already-parsed YAML value (missing or invalid → empty). */
export function peopleInRaw(raw: unknown): People {
  const out = emptyPeople();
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

/**
 * withPeople for an already-parsed YAML value: writes the lists into `raw` in place, with the
 * same rules (an empty list only where the key exists; an empty single value removes its key).
 * Used to build the active config without parsing and printing the YAML text again.
 */
export function setPeopleInRaw(raw: unknown, people: People): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  for (const k of LISTS) {
    const path = PEOPLE_PATHS[k];
    const v = people[k] ?? [];
    const parentPath = path.slice(0, -1);
    const leaf = path[path.length - 1];
    const parent = getIn(raw, parentPath);
    const has = !!parent && typeof parent === "object" && Object.prototype.hasOwnProperty.call(parent, leaf);
    if (!v.length) {
      if (!has) continue;
      if (SCALARS.has(k)) {
        delete (parent as Record<string, unknown>)[leaf];
        continue;
      }
    }
    let cur = raw as Record<string, unknown>;
    for (const p of parentPath) {
      const next = cur[p];
      if (!next || typeof next !== "object" || Array.isArray(next)) cur[p] = {};
      cur = cur[p] as Record<string, unknown>;
    }
    cur[leaf] = SCALARS.has(k) ? v[0] : [...v];
  }
}

/** The YAML with every people list emptied: what gets stored and committed. */
export function withoutPeople(text: string): string {
  return withPeople(text, emptyPeople());
}
