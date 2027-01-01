// remote_login.js — the fallback for accounts without a password (Google sign-in) on the hosted server.
//
// HouseSigma offers no "sign in with HouseSigma", and a page on our domain can't read what housesigma.com stores.
// So: the connect page links to /hs/connect, which authorizes ONE hand-off for that pending connection (cookie);
// the person signs in on housesigma.com and taps the "Send to MCP" bookmark, which opens /hs/receive#t=<token>.
// The token stays in the #fragment (never in server logs); the page posts it back with the cookie, and the
// pending connection is completed.
'use strict';
const crypto = require('crypto');
const express = require('express');

const LINK_TTL_MS = 10 * 60 * 1000;
const COOKIE = 'hs_connect';

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function readCookie(req, name) {
  const m = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}

function bookmarkletFor(publicUrl) {
  const js = `(()=>{var t=(localStorage.getItem('access_token')||'').replace(/^"|"$/g,'');` +
    `if(!/housesigma\\.com$/.test(location.hostname)||!t){alert('Open housesigma.com, sign in, then tap this bookmark again.');return}` +
    `location.href='${publicUrl}/hs/receive#t='+encodeURIComponent(t)})()`;
  return 'javascript:' + js;
}

/** Mount /hs/connect and /hs/receive on an express app. */
function mountRemoteLogin(app, { publicUrl, isPending, finishWithToken }) {
  const secure = publicUrl.startsWith('https://');
  const grants = new Map();   // cookie value -> { id: pending connection, exp }

  setInterval(() => { for (const [k, g] of grants) if (g.exp < Date.now()) grants.delete(k); }, 60 * 1000).unref();

  const grantOf = req => {
    const k = readCookie(req, COOKIE), g = k && grants.get(k);
    return g && g.exp > Date.now() ? { ...g, key: k } : null;
  };

  app.get('/hs/connect', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.query.p || '');
    if (id) {
      if (!isPending(id)) return res.status(400).type('html').send(page('Link expired', '<p>Go back to your app and connect again.</p>'));
      const key = crypto.randomBytes(24).toString('base64url');
      grants.set(key, { id, exp: Date.now() + LINK_TTL_MS });
      res.setHeader('Set-Cookie', `${COOKIE}=${key}; Path=/hs; Max-Age=${LINK_TTL_MS / 1000}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
      return res.redirect(302, '/hs/connect'); // drop the id from the address bar
    }
    if (!grantOf(req)) return res.status(400).type('html').send(page('Link expired', '<p>Go back to your app and connect again.</p>'));
    res.type('html').send(connectPage(bookmarkletFor(publicUrl)));
  });

  app.get('/hs/receive', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(receivePage());
  });

  app.post('/hs/receive', express.json({ limit: '4kb' }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const grant = grantOf(req);
    if (!grant) return res.status(403).json({ ok: false, error: 'This connection expired. Go back to your app, connect again, then tap the bookmark.' });
    const token = String(req.body?.token || '').trim();
    if (!/^[A-Za-z0-9._-]{10,200}$/.test(token)) return res.status(400).json({ ok: false, error: 'No HouseSigma session found. Sign in on housesigma.com, then tap the bookmark again.' });
    try {
      const ua = String(req.body?.ua || req.headers['user-agent'] || '').slice(0, 400);
      const redirect = await finishWithToken(grant.id, token, ua || undefined); // same browser that signed in
      grants.delete(grant.key);
      res.setHeader('Set-Cookie', `${COOKIE}=; Path=/hs; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
      res.json({ ok: true, redirect });
    } catch (e) {
      const anon = /anonymous/i.test(e.message);
      res.status(400).json({ ok: false, error: anon ? 'HouseSigma says you\'re not signed in there yet. Sign in on housesigma.com, then tap the bookmark again.' : e.message });
    }
  });
}

// ---------- pages ----------

const STYLE = `
:root{--bg:#f6f7f9;--card:#fff;--fg:#111827;--mute:#6b7280;--line:#e5e7eb;--accent:#1d4ed8;--ok:#047857;--err:#b91c1c;--code:#f3f4f6}
@media (prefers-color-scheme:dark){:root{--bg:#0b0f17;--card:#121826;--fg:#e5e7eb;--mute:#9ca3af;--line:#1f2937;--accent:#3b82f6;--ok:#34d399;--err:#f87171;--code:#0b1220}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;padding:24px 16px;display:flex;justify-content:center}
.card{width:100%;max-width:440px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px}
h1{font-size:20px;margin:0 0 6px}h2{font-size:15px;margin:22px 0 8px}p,li{color:var(--mute);font-size:15px}p{margin:0 0 12px}
ol{padding-left:20px;margin:0 0 12px}li{margin:4px 0}b{color:var(--fg)}
.btn{display:block;width:100%;text-align:center;padding:12px;border-radius:10px;background:var(--accent);color:#fff;font-weight:600;text-decoration:none;border:0;font-size:16px;cursor:pointer}
.btn.alt{background:transparent;color:var(--accent);border:1px solid var(--line);margin-top:8px}
.bm{display:inline-block;padding:8px 12px;border:1px dashed var(--accent);border-radius:8px;color:var(--accent);text-decoration:none;font-weight:600}
details{border-top:1px solid var(--line);margin-top:20px;padding-top:12px}summary{cursor:pointer;font-weight:600}
label{display:block;margin:0 0 12px;font-size:14px;color:var(--mute)}input{display:block;width:100%;margin-top:4px;padding:11px 12px;border:1px solid var(--line);border-radius:9px;background:transparent;color:var(--fg);font-size:16px}a{color:var(--accent)}a.btn{color:#fff}.note{font-size:13px;margin-top:14px}
.ok{color:var(--ok)}.err{color:var(--err)}`;

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>HouseSigma MCP · ${esc(title)}</title><style>${STYLE}</style></head>
<body><main class="card"><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

function connectPage(bookmarklet) {
  return page('Connect HouseSigma', `
<p>For accounts that use Google and have no HouseSigma password. You have 10 minutes.</p>
<ol>
<li>Open HouseSigma and sign in the way you normally do.</li>
<li>While you're on housesigma.com, tap your <b>Send to MCP</b> bookmark.</li>
</ol>
<a class="btn" href="https://housesigma.com/on/">Open HouseSigma</a>
<details>
<summary>First time? Save the bookmark</summary>
<h2>On a computer</h2>
<p>Drag this to your bookmarks bar: <a class="bm" href="${esc(bookmarklet)}">Send to MCP</a></p>
<h2>On a phone</h2>
<ol>
<li>Tap <b>Copy bookmark code</b> below.</li>
<li>Bookmark this page, and name it <b>Send to MCP</b>.</li>
<li>Edit that bookmark and replace its address with the copied code.</li>
</ol>
<p>To use it: Safari, open it from your bookmarks. Chrome, type <b>Send to MCP</b> in the address bar and tap the bookmark suggestion.</p>
<button class="btn alt" id="copy" type="button">Copy bookmark code</button>
</details>
<script>
const code = ${JSON.stringify(bookmarklet)};
document.getElementById('copy').onclick = async e => {
  try { await navigator.clipboard.writeText(code); e.target.textContent = 'Copied'; }
  catch { prompt('Copy this:', code); }
};
</script>`);
}

function receivePage() {
  return page('Connecting…', `
<p id="msg">Checking your HouseSigma session…</p>
<script>
(async () => {
  const msg = document.getElementById('msg');
  const h1 = document.querySelector('h1');
  const t = new URLSearchParams(location.hash.slice(1)).get('t') || '';
  history.replaceState(null, '', location.pathname); // wipe the token from the address bar
  try {
    const r = await fetch('/hs/receive', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: t, ua: navigator.userAgent }) });
    const j = await r.json();
    if (j.ok) { h1.textContent = 'Connected'; msg.className = 'ok'; msg.textContent = 'Taking you back…'; location.replace(j.redirect); }
    else { h1.textContent = 'Not connected'; msg.className = 'err'; msg.textContent = j.error; }
  } catch (e) { h1.textContent = 'Not connected'; msg.className = 'err'; msg.textContent = 'Could not reach the server: ' + e.message; }
})();
</script>`);
}

module.exports = { mountRemoteLogin, bookmarkletFor, page, esc };
