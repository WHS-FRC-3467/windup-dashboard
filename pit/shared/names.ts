/** Small pieces shared by the readiness and pit test rules. */
export type TileTone = "good" | "warn" | "bad" | "off";

/** "Drive/ModuleFrontLeft/Steer" to "Front Left Steer", "Intake Linear" stays as it is. */
export function deviceName(path: string): string {
  return path
    .replace(/^Drive\/Module/, "")
    .replace(/^Drive\/(?=Gyro)/, "")
    // 2026 logs number the modules and join some words.
    .replace(/^(\d)\//, (_, n: string) => `${["Front Left", "Front Right", "Back Left", "Back Right"][Number(n)] ?? `Module ${n}`} `)
    .replaceAll("_", " ")
    .replaceAll("/", " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/^./, (c) => c.toUpperCase())
    // W8-Library names its cameras only by side.
    .replace(/^((front|back) )?(left|right)$/i, (c) => `${c.replace(/\b[a-z]/g, (x) => x.toUpperCase())} Camera`);
}

/** "A, B and 2 more" */
export const list = (names: string[], shown = 3) => names.slice(0, shown).join(", ") + (names.length > shown ? ` and ${names.length - shown} more` : "");
