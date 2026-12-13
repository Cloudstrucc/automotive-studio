/**
 * The sign-in form. Rendered from a function rather than a template engine so the app
 * keeps to five dependencies and the Velocity palette stays in one place.
 */

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

export function loginPage({ error = '', next = '/', empty = false } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Autoline Workspace</title>
<meta name="robots" content="noindex, nofollow">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@700;800&family=Inter:wght@400;500;600;700&display=swap">
<style>
:root{
  --bg:#0a0e14; --panel:#11161f; --panel2:#0d1219; --ink:#eef2f6; --soft:#9fb0c2;
  --dim:#6f8295; --line:#1e2731; --acc:#19e36a; --acc-ink:#04140a; --warn:#f5a623;
  --cond:"Archivo","Arial Narrow",sans-serif;
}
*{box-sizing:border-box}
body{
  margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
  background:radial-gradient(120% 70% at 85% -10%,#16202e 0%,rgba(10,14,20,0) 55%),var(--bg);
  color:var(--ink);font-family:"Inter",-apple-system,BlinkMacSystemFont,sans-serif;
  font-size:14.5px;line-height:1.55;-webkit-font-smoothing:antialiased;
}
.box{width:100%;max-width:380px}
.brand{display:flex;align-items:center;gap:9px;font-family:var(--cond);font-weight:800;
  text-transform:uppercase;font-size:17px;margin-bottom:26px}
.brand i{width:13px;height:13px;background:var(--acc);clip-path:polygon(0 0,100% 0,65% 100%,0 100%)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:22px}
.eyebrow{font-family:var(--cond);font-weight:700;letter-spacing:.3em;text-transform:uppercase;
  color:var(--acc);font-size:11.5px;margin:0 0 10px}
h1{font-family:var(--cond);font-weight:800;font-size:23px;margin:0 0 6px;text-transform:uppercase}
.lede{color:var(--soft);font-size:13px;margin:0 0 20px}
label{display:block;font-size:12px;font-weight:600;color:var(--soft);
  text-transform:uppercase;letter-spacing:.06em;margin:0 0 6px}
input{width:100%;background:var(--panel2);border:1px solid var(--line);border-radius:9px;
  padding:11px 12px;color:var(--ink);font:inherit;margin-bottom:15px}
input:focus{outline:none;border-color:var(--acc)}
button{width:100%;background:var(--acc);color:var(--acc-ink);border:0;border-radius:9px;
  padding:12px;font:inherit;font-weight:700;text-transform:uppercase;letter-spacing:.06em;
  cursor:pointer;font-family:var(--cond)}
button:hover{filter:brightness(1.07)}
.msg{border-radius:9px;padding:11px 13px;font-size:13px;margin:0 0 17px}
.msg.bad{background:rgba(245,166,35,.1);border:1px solid rgba(245,166,35,.34);color:var(--warn)}
.foot{color:var(--dim);font-size:12px;text-align:center;margin-top:17px}
</style>
</head>
<body>
<div class="box">
  <div class="brand"><i></i> Autoline</div>
  <form class="card" method="post" action="/login">
    <p class="eyebrow">Admin</p>
    <h1>Sign in</h1>
    <p class="lede">This workspace is by invitation. Accounts are issued by the owner.</p>
    ${error ? `<div class="msg bad">${esc(error)}</div>` : ''}
    ${empty ? `<div class="msg bad">No accounts are configured yet, so nobody can sign in.
      Set <b>APP_USERS</b> in the environment.</div>` : ''}
    <input type="hidden" name="next" value="${esc(next)}">
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="username" required autofocus>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
    <button type="submit">Sign in</button>
  </form>
  <p class="foot">Need access? Ask the owner to add you.</p>
</div>
</body>
</html>`;
}
