/** Tiny server-rendered pages for the student check-in flow. No external assets. */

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
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#f4f5f7;color:#1d1f23;
  min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;line-height:1.45}
.card{background:#fff;border-radius:16px;box-shadow:0 2px 12px rgba(0,0,0,.08);padding:28px 22px;max-width:420px;width:100%;text-align:center}
.icon{font-size:64px;line-height:1;margin-bottom:12px}
h1{font-size:1.4rem;margin:0 0 8px}
p{margin:8px 0;font-size:1.05rem}
.muted{color:#5f6570;font-size:.95rem}
.late{background:#fff4e5;color:#8a4b00;border-radius:10px;padding:10px 12px;margin-top:14px}
.btn{display:inline-block;margin-top:18px;padding:12px 20px;border-radius:10px;border:0;background:#4a154b;color:#fff;
  font-size:1rem;text-decoration:none;cursor:pointer}
.link{background:none;border:0;color:#3b5bdb;text-decoration:underline;font-size:.95rem;cursor:pointer;padding:0;margin-top:18px}
form{margin:0}
.team{margin-top:22px;color:#9097a1;font-size:.8rem}
@media (prefers-color-scheme:dark){
  body{background:#16181c;color:#e8eaed}
  .card{background:#202329;box-shadow:none}
  .muted{color:#a3a9b3}
  .late{background:#3a2a10;color:#ffcf8a}
  .link{color:#8ea8ff}
}
`;

/** `body` must already be escaped HTML. */
export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head>
<body><main class="card">${body}<div class="team">Windham Watcher · Team 3467</div></main></body></html>`;
}

export function messagePage(icon: string, title: string, lines: string[], extra = ""): string {
  return page(title, `<div class="icon">${icon}</div><h1>${esc(title)}</h1>${lines.map((l) => `<p class="muted">${esc(l)}</p>`).join("")}${extra}`);
}

export const LOGOUT_FORM = `<form method="post" action="/checkin/auth/logout"><button class="link" type="submit">Not you? Sign out</button></form>`;
