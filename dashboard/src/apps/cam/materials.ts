/**
 * Matching an Onshape material name ("6061 Alloy", "Birch Plywood") to one of the wizard's
 * Material choices, and writing Onshape's thickness and material into the wizard's Setup form.
 * Pure helpers first, then the one function that touches the wizard's page.
 */

export interface MaterialOption {
  value: string;
  text: string;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Words that mean the same material, in Onshape's names and in the team's. */
const FAMILIES: RegExp[] = [/alumin|alloy|\b[2-7]0\d\d\b/, /polycarb|lexan/, /plywood|birch|baltic|\bply\b|\bmdf\b|\bwood\b/];

/** The wizard option for an Onshape material name, or null when none clearly fits. */
export function matchMaterial(onshapeName: string | null | undefined, options: MaterialOption[]): string | null {
  const name = norm(onshapeName ?? "");
  if (!name) return null;
  const exact = options.find((o) => norm(o.text) === name || norm(o.value) === name);
  if (exact) return exact.value;
  const family = FAMILIES.find((re) => re.test(name));
  if (!family) return null;
  const hits = options.filter((o) => family.test(norm(o.text)) || family.test(norm(o.value)));
  return hits.length === 1 ? hits[0].value : null;
}

/** A thickness in inches as text the wizard reads: whole or half millimetres when it is one, else inches. */
export function thicknessText(inches: number): string {
  const mm = inches * 25.4;
  const nearest = Math.round(mm * 2) / 2;
  if (Math.abs(mm - nearest) < 0.01) return `${nearest}mm`;
  return `${+inches.toFixed(4)}"`;
}

export interface SetupValues {
  thicknessInches: number | null;
  material: string | null;
}

export interface FilledSetup {
  thickness: string | null;
  material: string | null;
}

/**
 * Put the values into the wizard's Setup form, if it has finished loading (null until it
 * has). It is the same page as the dashboard's, so its fields are reachable; the events make
 * the wizard take the values as if they were typed.
 */
export function fillWizardSetup(win: Window, values: SetupValues): FilledSetup | null {
  const doc = win.document;
  const thickness = doc.getElementById("f-thickness") as HTMLInputElement | null;
  const material = doc.getElementById("f-material") as HTMLSelectElement | null;
  if (doc.readyState !== "complete" || !thickness || !material) return null;
  const EventCtor = (win as unknown as { Event: typeof Event }).Event;
  const done: FilledSetup = { thickness: null, material: null };
  if (values.thicknessInches && values.thicknessInches > 0) {
    thickness.value = thicknessText(values.thicknessInches);
    thickness.dispatchEvent(new EventCtor("input", { bubbles: true }));
    thickness.dispatchEvent(new EventCtor("change", { bubbles: true }));
    done.thickness = thickness.value;
  }
  const options = Array.from(material.options).map((o) => ({ value: o.value, text: o.text }));
  const pick = matchMaterial(values.material, options);
  if (pick) {
    material.value = pick;
    material.dispatchEvent(new EventCtor("change", { bubbles: true }));
    done.material = options.find((o) => o.value === pick)?.text ?? pick;
  }
  return done;
}
