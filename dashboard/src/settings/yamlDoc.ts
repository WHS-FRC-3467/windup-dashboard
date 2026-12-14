/**
 * Comment-preserving edits of the config YAML. The form never re-serialises the whole
 * config from JS; it applies `setIn` / `deleteIn` on the parsed Document so comments,
 * key order and formatting elsewhere in the file survive.
 */
import YAML, { isCollection, isSeq, type Document } from "yaml";

export type Path = (string | number)[];

export function parseDoc(text: string): { doc: Document; error: string | null } {
  const doc = YAML.parseDocument(text, { keepSourceTokens: false });
  const err = doc.errors[0];
  return { doc, error: err ? err.message : null };
}

/** Plain JS view of the raw (un-defaulted) YAML, or null when it doesn't parse. */
export function readRaw(text: string): { raw: any; error: string | null } {
  const { doc, error } = parseDoc(text);
  if (error) return { raw: null, error };
  return { raw: doc.toJS() ?? {}, error: null };
}

const isEmpty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
const scalarArray = (v: unknown) => Array.isArray(v) && v.every((x) => x === null || typeof x !== "object");
const smallObjArray = (v: unknown) => Array.isArray(v) && v.every((x) => x && typeof x === "object" && Object.keys(x).length <= 2);

/**
 * Lists whose default in the config schema is not empty (src/config/schema.ts). Deleting the key
 * would bring the default back, so an emptied list is written as `[]`: clearing "Slip reminders"
 * must stop the reminders, not restore the two default ones.
 */
const KEEP_EMPTY: Path[] = [
  ["event_types", "*", "permission_slip", "reminders"],
  ["purchases", "accounts"],
  ["purchases", "tags"],
  ["purchases", "other_stores"],
];
const keepsEmpty = (path: Path) => KEEP_EMPTY.some((k) => k.length === path.length && k.every((seg, i) => seg === "*" || seg === path[i]));

/** Set (or, for empty values, delete) a value at path, keeping the existing collection style. */
export function setPath(doc: Document, path: Path, value: unknown): void {
  if (Array.isArray(value) && value.length === 0 && keepsEmpty(path)) {
    const node = doc.createNode([]) as any;
    node.flow = true;
    doc.setIn(path, node);
    return;
  }
  if (isEmpty(value)) {
    if (doc.hasIn(path)) doc.deleteIn(path);
    return;
  }
  if (value !== null && typeof value === "object") {
    const existing = doc.getIn(path, true);
    const node = doc.createNode(value) as any;
    if (isCollection(existing)) node.flow = (existing as any).flow;
    else if (isSeq(node)) node.flow = scalarArray(value) || smallObjArray(value);
    doc.setIn(path, node);
    return;
  }
  doc.setIn(path, value);
}

/** Apply edits to YAML text and return the new text. Throws if the text doesn't parse. */
export function editYaml(text: string, fn: (doc: Document) => void): string {
  const { doc, error } = parseDoc(text);
  if (error) throw new Error(error);
  fn(doc);
  return doc.toString({ lineWidth: 0 });
}

/** Move an item of a sequence (e.g. event_types) up/down, keeping its comments attached. */
export function moveItem(doc: Document, path: Path, from: number, to: number): void {
  const seq = doc.getIn(path, true);
  if (!isSeq(seq) || to < 0 || to >= seq.items.length) return;
  const [item] = seq.items.splice(from, 1);
  seq.items.splice(to, 0, item);
}

export function removeItem(doc: Document, path: Path, index: number): void {
  const seq = doc.getIn(path, true);
  if (isSeq(seq)) seq.items.splice(index, 1);
}

export function appendItem(doc: Document, path: Path, value: unknown): void {
  const seq = doc.getIn(path, true);
  if (isSeq(seq)) seq.items.push(doc.createNode(value) as any);
  else doc.setIn(path, doc.createNode([value]));
}
