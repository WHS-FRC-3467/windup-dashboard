/**
 * Tiny server-rendered pages for the student check-in flow, styled to match team3467.org
 * (dark, gold, Roboto). Only external assets: Google Fonts and the team logo at /logo.png.
 */

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const CSS = `
*{box-sizing:border-box}
html,body{margin:0;padding:0}
:root{color-scheme:dark}
body{font-family:Roboto,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;background:#121212;color:#eaeaea;
  min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;line-height:1.45}
.card{background:#262626;border-radius:16px;border-top:4px solid #ffc000;box-shadow:0 2px 16px rgba(0,0,0,.6);
  padding:24px 22px 28px;max-width:420px;width:100%;text-align:center}
.logo{display:block;width:96px;height:96px;margin:0 auto 10px;object-fit:contain}
.icon{font-size:64px;line-height:1;margin-bottom:12px}
h1{font-size:1.6rem;font-weight:900;font-style:italic;color:#ffd700;margin:0 0 8px}
p{margin:8px 0;font-size:1.05rem}
strong{color:#fff}
.muted{color:#b3b3b3;font-size:.95rem}
.late{background:#3d2410;color:#ff9e57;border-radius:10px;padding:10px 12px;margin-top:14px;font-weight:500}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;margin-top:18px;padding:8px 22px;border-radius:6px;border:0;
  background:#ffc000;color:#000;font:700 1rem Roboto,system-ui,sans-serif;text-decoration:none;cursor:pointer}
.btn:hover{background:#d49a00}
.link{background:none;border:0;color:#ffc000;text-decoration:underline;font:inherit;font-size:.95rem;cursor:pointer;padding:0;margin-top:18px}
.link:hover{color:#ffd700}
a{color:#ffc000}
:focus-visible{outline:3px solid #ffd700;outline-offset:2px}
form{margin:0}
.team{margin-top:22px;color:#9e9e9e;font-size:.8rem}
`;

/** `body` must already be escaped HTML. */
export function page(title: string, body: string, footer = "Windup Attendance · Team 3467"): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta name="color-scheme" content="dark"><meta name="theme-color" content="#121212">
<title>${esc(title)}</title><link rel="icon" type="image/jpeg" href="/favicon.jpg"><link rel="apple-touch-icon" href="/favicon.jpg">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Roboto:ital,wght@0,400;0,500;0,700;0,900;1,900&display=swap">
<style>${CSS}</style></head>
<body><main class="card"><img class="logo" src="/logo.png" alt="Windham Windup, FRC Team 3467" width="96" height="96">${body}<div class="team">${esc(footer)}</div></main></body></html>`;
}

export function messagePage(icon: string, title: string, lines: string[], extra = ""): string {
  return page(title, `<div class="icon">${icon}</div><h1>${esc(title)}</h1>${lines.map((l) => `<p class="muted">${esc(l)}</p>`).join("")}${extra}`);
}

export const LOGOUT_FORM = `<form method="post" action="/checkin/auth/logout"><button class="link" type="submit">Not you? Sign out</button></form>`;
