/** CSV building with spreadsheet formula-injection protection. */

export type Cell = string | number | boolean | null | undefined;

const INJECTION_START = /^[=+\-@\t\r]/;

export function csvCell(v: Cell): string {
  if (v === null || v === undefined) return "";
  let s: string;
  if (typeof v === "number") s = Number.isFinite(v) ? String(v) : "";
  else if (typeof v === "boolean") s = v ? "yes" : "no";
  else {
    s = v;
    // Text that a spreadsheet would treat as a formula gets a leading quote.
    if (INJECTION_START.test(s)) s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: Cell[][]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** A CSV download response. A UTF-8 BOM makes Excel read names with accents correctly. */
export function csvResponse(filename: string, header: string[], rows: Cell[][]): Response {
  const safe = filename.replace(/[^A-Za-z0-9._-]+/g, "_");
  return new Response("﻿" + toCsv(header, rows), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${safe}"`,
      "cache-control": "no-store",
    },
  });
}
