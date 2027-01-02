// test/hosted.js — the hosted server end to end, offline: OAuth connect with a HouseSigma login, two accounts
// kept apart, invites, bad passwords, ended sessions, the bookmark route. Run: npm test
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const test = require('node:test'), assert = require('node:assert');
const PORT = 20000 + Math.floor(Math.random() * 20000), BASE = `http://localhost:${PORT}`, CB = 'https://claude.ai/api/mcp/auth_callback';
const DIR = process.env.HS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hsh-'));
Object.assign(process.env, { PORT: String(PORT), PUBLIC_URL: BASE, HS_ALLOWED_ACCOUNTS: 'ann@x.ca,bob@x.ca', MCP_BEARER: 'static-token', MCP_BEARER_ACCOUNT: 'bob@x.ca', SESSION_KEY: 'test-session-key-'.repeat(3) });
// Left over from the single-account version: Ann's session and a tracked search.
fs.writeFileSync(path.join(DIR, 'session.json'), JSON.stringify({ token: 'old-session', userId: 1, user: { email: 'ann@x.ca' } }));
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
fs.writeFileSync(path.join(DIR, 'oauth.json'), JSON.stringify({ clients: {}, access: { [sha('old-connection')]: { clientId: 'c', scopes: [], expiresAt: Date.now() / 1000 + 999 } }, refresh: {} }));
fs.writeFileSync(path.join(DIR, 'searches.json'), JSON.stringify({ condos: { name: 'condos', query: {} } }));

const PEOPLE = { 'ann@x.ca': { id: 1, pass: 'pw-ann' }, 'bob@x.ca': { id: 2, pass: 'pw-bob' }, 'eve@x.ca': { id: 3, pass: 'pw-eve' } };
const bound = { 'old-session': 'ann@x.ca', 'browser-token-bob': 'bob@x.ca' };
const real = global.fetch, log = [];
let n = 0;
global.fetch = async (url, o = {}) => {
  if (String(url).startsWith(BASE)) return real(url, o);
  const p = String(url).split('/bkv2/api')[1];
  if (!p) return new Response('no', { status: 404 });
  const b = JSON.parse(o.body), tok = (o.headers.Authorization || '').slice(7);
  log.push({ p, tok });
  const ok = data => new Response(JSON.stringify({ status: true, data })), no = message => new Response(JSON.stringify({ status: false, error: { code: 0, message } }));
  const secret = { secret_key: 'k', is_encrypted: 0 };
  if (p === '/init/accesstoken/new') return ok({ access_token: `anon-token-${++n}`, secret });
  if (p === '/auth/user/signin') { if (PEOPLE[b.email]?.pass !== b.pass) return no('Incorrect password'); bound[b.token] = b.email; return ok({}); }
  if (p === '/init/accesstoken/check') { const e = bound[b.access_token]; return ok({ user: e ? { id: PEOPLE[e].id, email: e, name: e[0] } : null, secret }); }
  if (p === '/user/note/list') return ok({ list: [{ note: `note of ${bound[tok]}` }] });
  return ok({});
};
const { defaults } = require('../src/config');
defaults.spacingMs = 0;
require('../bin/http.js');

const form = o => ({ method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) });
async function begin() {
  const c = await (await fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude <b>', redirect_uris: [CB], token_endpoint_auth_method: 'none' }) })).json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const q = new URLSearchParams({ client_id: c.client_id, redirect_uri: CB, response_type: 'code', state: 's1', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  const html = await (await fetch(`${BASE}/authorize?${q}`)).text();
  return { html, id: html.match(/name="id" value="([^"]+)"/)[1], client_id: c.client_id, verifier };
}
async function redeem(f, location) {
  const u = new URL(location);
  assert.equal(u.origin + u.pathname, CB); assert.equal(u.searchParams.get('state'), 's1');
  return (await fetch(`${BASE}/token`, form({ grant_type: 'authorization_code', code: u.searchParams.get('code'), client_id: f.client_id, redirect_uri: CB, code_verifier: f.verifier }))).json();
}
const signIn = async (email, password) => { const f = await begin(); const r = await fetch(`${BASE}/login`, form({ id: f.id, login: email, password })); return { f, r }; };
const connect = async (email, pass) => { const { f, r } = await signIn(email, pass); assert.equal(r.status, 302); return { ...f, ...(await redeem(f, r.headers.get('location'))) }; };
async function tool(token, name, args = {}) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  if (r.status !== 200) return { http: r.status };
  const t = await r.text();
  return JSON.parse(JSON.parse(t.match(/^data: (.*)$/m)?.[1] || t).result.content[0].text);
}
let ann, bob;

test('the sign-in page names the app, escapes it, and says it is independent', async () => {
  const { html } = await begin();
  assert.match(html, /Claude &lt;b&gt;/); assert.match(html, /claude\.ai/); assert.match(html, /not made by HouseSigma/);
});
test('a connection from the single-account version keeps working, as its owner', async () => {
  assert.match(JSON.stringify(await tool('old-connection', 'my_saved', { kind: 'notes' })), /note of ann/);
  assert.equal((await tool('old-connection', 'track_search', { action: 'list' })).tracked[0].name, 'condos');
});
test('two accounts connect and only see their own data', async () => {
  [ann, bob] = [await connect('ann@x.ca', 'pw-ann'), await connect('bob@x.ca', 'pw-bob')];
  const [a, b] = await Promise.all([tool(ann.access_token, 'my_saved', { kind: 'notes' }), tool(bob.access_token, 'my_saved', { kind: 'notes' })]);
  assert.match(JSON.stringify(a), /note of ann/); assert.doesNotMatch(JSON.stringify(a), /bob/);
  assert.match(JSON.stringify(b), /note of bob/); assert.doesNotMatch(JSON.stringify(b), /ann/);
});
test('the old owner keeps tracked searches; nobody else gets them', async () => {
  assert.equal((await tool(ann.access_token, 'track_search', { action: 'list' })).tracked[0].name, 'condos');
  assert.equal((await tool(bob.access_token, 'track_search', { action: 'list' })).tracked.length, 0);
});
test('a token from another account cannot be planted', async () => {
  const before = (await tool(ann.access_token, 'login')).as;
  await tool(ann.access_token, 'login', { access_token: 'browser-token-bob' });
  assert.equal((await tool(ann.access_token, 'login')).as, before);
});
test('wrong password and uninvited accounts are refused', async () => {
  const bad = await signIn('ann@x.ca', 'nope');
  assert.equal(bad.r.status, 401); assert.match(await bad.r.text(), /Incorrect password/);
  const eve = await signIn('eve@x.ca', 'pw-eve');
  assert.equal(eve.r.status, 400); assert.match(await eve.r.text(), /invited accounts/);
});
test('sessions are sealed on disk, and an unapproved return address is refused', async () => {
  // Every stored session is ciphertext — no readable HouseSigma token sits on the volume.
  const files = fs.readdirSync(path.join(DIR, 'users'), { recursive: true }).filter(f => String(f).endsWith('session.json'));
  assert.ok(files.length);
  for (const f of files) {
    const raw = fs.readFileSync(path.join(DIR, 'users', f), 'utf8');
    assert.match(raw, /^v1\./); assert.doesNotMatch(raw, /old-session|browser-token|pw-/);
  }
  // A client that tries to hand the code back to a site we don't allow is blocked at sign-in.
  const evil = 'https://evil.example/cb';
  const c = await (await fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'x', redirect_uris: [evil], token_endpoint_auth_method: 'none' }) })).json();
  const q = new URLSearchParams({ client_id: c.client_id, redirect_uri: evil, response_type: 'code', state: 's', code_challenge: crypto.createHash('sha256').update('v').digest('base64url'), code_challenge_method: 'S256' });
  const body = await (await fetch(`${BASE}/authorize?${q}`, { redirect: 'manual' })).text();
  assert.match(body, /isn.t allowed|Can.t connect/);
});
test('sign-in works whatever Origin the browser sends; a stale link is refused', async () => {
  const post = (id, origin) => fetch(`${BASE}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin }, body: new URLSearchParams({ id, login: 'ann@x.ca', password: 'pw-ann' }) });
  assert.equal((await post((await begin()).id, 'null')).status, 302);              // opaque/in-app origin
  assert.equal((await post((await begin()).id, 'https://elsewhere.example')).status, 302); // any origin is fine now
  assert.equal((await post('not-a-real-id', 'null')).status, 400);                 // the one-time id is the guard
});
test('the fixed token acts as its account only', async () => {
  assert.match(JSON.stringify(await tool('static-token', 'my_saved', { kind: 'notes' })), /note of bob/);
  assert.equal((await tool('wrong', 'login')).http, 401);
});
test('refresh works, and signing out makes the client reconnect', async () => {
  const r = t => fetch(`${BASE}/token`, form({ grant_type: 'refresh_token', refresh_token: t, client_id: ann.client_id }));
  const next = await (await r(ann.refresh_token)).json();
  assert.ok(next.access_token);
  await tool(next.access_token, 'login', { force: true });
  assert.equal((await tool(next.access_token, 'login')).http, 401);
  assert.equal((await r(next.refresh_token)).status, 400);
  assert.match(JSON.stringify(await tool(bob.access_token, 'my_saved', { kind: 'notes' })), /note of bob/);
});
test('no password or access token is written to disk in oauth.json', () => {
  const all = fs.readdirSync(DIR, { recursive: true }).filter(f => f.endsWith('.json')).map(f => fs.readFileSync(path.join(DIR, f), 'utf8')).join();
  assert.doesNotMatch(all, /pw-ann|pw-bob|pw-eve/);
  assert.ok(!fs.readFileSync(path.join(DIR, 'oauth.json'), 'utf8').includes(bob.access_token));
});
test.after(() => setTimeout(() => process.exit(), 50).unref?.());
