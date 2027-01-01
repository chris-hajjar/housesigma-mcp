// auth.js — OAuth for the hosted server: paste the URL in any MCP client, click Connect, sign in with your
// HouseSigma account. Every token belongs to one HouseSigma account, and each account only ever sees its own data.
//
// The MCP SDK does the OAuth plumbing (discovery, client registration, PKCE, token endpoint). HouseSigma has no
// OAuth of its own, so our sign-in page passes the email and password to HouseSigma once and keeps only the session
// token that comes back. Passwords are never stored or logged.
//
//   HS_ALLOWED_ACCOUNTS  who may connect: "*" for any HouseSigma account, or emails separated by commas.
//                        Unset: only the account this server was already signed in to.
//   MCP_BEARER           optional fixed token for headless clients, acting as MCP_BEARER_ACCOUNT (an email that has
//                        connected once; default: the account this server was already signed in to).
//
// State lives in data/oauth.json (clients, account emails, SHA-256 hashes of tokens). Codes and pending sign-ins
// are memory-only. If an account's HouseSigma session ends, its tokens stop working and the client asks to reconnect.
'use strict';
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { paths, userDir, ensureDirs } = require('./config');
const { withUser } = require('./context');
const { passwordSignIn, checkBound, adopt, accountId } = require('./hs/session');
const { page, esc } = require('./hs/remote_login');
const { readJson, writeJson } = require('./store');
const { InvalidTokenError, InvalidGrantError } = require('@modelcontextprotocol/sdk/server/auth/errors.js');

const STATE_FILE = path.join(paths.data, 'oauth.json');
const ACCESS_TTL_S = 24 * 60 * 60;          // 1 day; clients refresh silently
const REFRESH_TTL_S = 90 * 24 * 60 * 60;    // 90 days of not using it before you have to sign in again
const CODE_TTL_MS = 5 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 8;                       // wrong passwords per IP per window
const FAIL_WINDOW_MS = 15 * 60 * 1000;

const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const now = () => Math.floor(Date.now() / 1000);

function sameSecret(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function createAuth({ allowed = '', bearer, bearerAccount }) {
  const owner = readJson(path.join(paths.data, 'session.json'), null); // from the single-account version
  const ownerEmail = owner?.user?.email?.toLowerCase();
  const list = allowed.toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
  const mayConnect = email => list.includes('*') || (email && (list.includes(email) || (!list.length && email === ownerEmail)));
  const hasSession = id => !!id && fs.existsSync(path.join(userDir(id), 'session.json'));

  const state = readJson(STATE_FILE, { clients: {}, access: {}, refresh: {}, users: {} });
  for (const k of ['clients', 'access', 'refresh', 'users']) state[k] = state[k] || {};
  const save = () => {
    const t = now();
    for (const [h, r] of Object.entries(state.access)) if (r.expiresAt < t) delete state.access[h];
    for (const [h, r] of Object.entries(state.refresh)) if (r.expiresAt < t) delete state.refresh[h];
    writeJson(STATE_FILE, state);
  };

  // Upgrade from the single-account version, once: its account becomes the first user, keeps its session and tracked
  // searches, and the connections it already approved keep working.
  const ownerId = owner?.token && accountId({ id: owner.userId });
  if (ownerId && !state.users[ownerId]) {
    ensureDirs(ownerId);
    for (const f of ['session.json', 'searches.json', 'snapshots', 'pulls.json']) {
      const from = path.join(paths.data, f);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(userDir(ownerId), f), { recursive: true });
    }
    for (const r of [...Object.values(state.access), ...Object.values(state.refresh)]) r.uid = r.uid || ownerId;
    state.users[ownerId] = { email: ownerEmail || '' };
    save();
  }

  const codes = new Map();    // code -> { clientId, challenge, redirectUri, scopes, resource, exp }
  const pending = new Map();  // request id -> { clientId, params, exp }
  const fails = new Map();    // ip -> { n, until }

  function issue(uid, clientId, scopes, resource) {
    const access = rand(), refresh = rand();
    const t = now();
    state.access[hash(access)] = { uid, clientId, scopes, resource, expiresAt: t + ACCESS_TTL_S };
    state.refresh[hash(refresh)] = { uid, clientId, scopes, resource, expiresAt: t + REFRESH_TTL_S };
    save();
    return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(' ') };
  }

  const provider = {
    clientsStore: {
      getClient: id => state.clients[id],
      registerClient: client => { state.clients[client.client_id] = client; save(); return client; },
    },

    // Show the sign-in page. The OAuth details stay server-side under a one-time id, so the form can't be tampered with.
    async authorize(client, params, res) {
      const id = rand(16);
      pending.set(id, { clientId: client.client_id, params, exp: Date.now() + PENDING_TTL_MS });
      res.status(200).type('html').send(loginPage({ id, client: who(client, params) }));
    },

    async challengeForAuthorizationCode(client, code) {
      const c = codes.get(code);
      if (!c || c.clientId !== client.client_id || c.exp < Date.now()) throw new InvalidGrantError('Invalid or expired authorization code');
      return c.challenge;
    },

    async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
      const c = codes.get(code);
      codes.delete(code); // single use
      if (!c || c.clientId !== client.client_id || c.exp < Date.now()) throw new InvalidGrantError('Invalid or expired authorization code');
      if (redirectUri && redirectUri !== c.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
      return issue(c.uid, client.client_id, c.scopes, c.resource);
    },

    async exchangeRefreshToken(client, refreshToken) {
      const h = hash(refreshToken);
      const r = state.refresh[h];
      if (!r || r.clientId !== client.client_id || r.expiresAt < now() || !hasSession(r.uid)) throw new InvalidGrantError('Invalid or expired refresh token');
      delete state.refresh[h]; // rotate
      return issue(r.uid, client.client_id, r.scopes, r.resource);
    },

    async verifyAccessToken(token) {
      if (bearer && sameSecret(token, bearer)) {
        const email = (bearerAccount || ownerEmail || '').toLowerCase();
        const id = Object.keys(state.users).find(u => state.users[u].email === email);
        if (!hasSession(id)) throw new InvalidTokenError('The MCP_BEARER account has not connected yet');
        return { token, clientId: 'static-bearer', scopes: [], expiresAt: now() + 3600, extra: { uid: id } };
      }
      const r = state.access[hash(token)];
      if (!r || r.expiresAt < now() || !hasSession(r.uid)) throw new InvalidTokenError('Invalid or expired access token');
      return { token, clientId: r.clientId, scopes: r.scopes || [], expiresAt: r.expiresAt, resource: r.resource ? new URL(r.resource) : undefined, extra: { uid: r.uid } };
    },

    async revokeToken(client, { token }) {
      const h = hash(token);
      if (state.access[h]?.clientId === client.client_id) delete state.access[h];
      if (state.refresh[h]?.clientId === client.client_id) delete state.refresh[h];
      save();
    },
  };

  const livePending = id => { const p = pending.get(id); return p && p.exp > Date.now() ? p : null; };
  const who = (client, params) => ({ name: client.client_name, host: new URL(params.redirectUri).host });

  /** HouseSigma said yes: set up the account's folder, and return where to send the browser (with the code). */
  function finish(id, { token, chk, ua, source }) {
    const p = livePending(id);
    if (!p) throw new Error('This sign-in expired. Go back to your app and connect again.');
    const uid = accountId(chk.user);
    if (!uid) throw new Error('HouseSigma did not say which account this is. Try again.');
    const email = String(chk.user.email || '').toLowerCase();
    if (!mayConnect(email)) throw new Error('This server is limited to invited accounts, and yours is not on the list.');
    ensureDirs(uid);
    withUser(uid, () => adopt(token, chk, source, ua));
    state.users[uid] = { email }; save();
    pending.delete(id);
    const code = rand();
    codes.set(code, {
      uid, clientId: p.clientId, challenge: p.params.codeChallenge, redirectUri: p.params.redirectUri,
      scopes: p.params.scopes || [], resource: p.params.resource?.href, exp: Date.now() + CODE_TTL_MS,
    });
    const target = new URL(p.params.redirectUri);
    target.searchParams.set('code', code);
    if (p.params.state !== undefined) target.searchParams.set('state', p.params.state);
    return target.href;
  }

  // POST /login — the sign-in form submits here.
  async function loginHandler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const ip = req.ip || 'unknown';
    const f = fails.get(ip);
    if (f && f.n >= FAIL_LIMIT && f.until > Date.now()) {
      return res.status(429).type('html').send(loginPage({ error: 'Too many wrong attempts. Try again in 15 minutes.' }));
    }
    const id = String(req.body?.id || ''), p = livePending(id);
    if (!p) return res.status(400).type('html').send(loginPage({ error: 'This sign-in expired. Go back to your app and connect again.' }));
    const client = who(state.clients[p.clientId] || {}, p.params);
    const login = String(req.body?.login || '').trim(), pass = String(req.body?.password || '');
    try {
      if (!login || !pass) throw new Error('Enter your HouseSigma email and password.');
      const { token, chk } = await passwordSignIn({ login, pass });
      const to = finish(id, { token, chk, source: 'password' });
      fails.delete(ip);
      res.redirect(302, to);
    } catch (e) {
      if (e.rejected) {
        const c = f && f.until > Date.now() ? f : { n: 0, until: Date.now() + FAIL_WINDOW_MS };
        c.n += 1; fails.set(ip, c);
      }
      res.status(e.rejected ? 401 : 400).type('html').send(loginPage({ id, client, login, error: e.message }));
    }
  }

  /** The bookmark route (Google accounts): a token from the person's own browser. */
  async function finishWithToken(id, token, ua) {
    if (!livePending(id)) throw new Error('This sign-in expired. Go back to your app and connect again.');
    const chk = await checkBound(token, { tries: 3, ua });
    if (!chk?.valid || !chk.bound) throw new Error('anonymous session');
    return finish(id, { token, chk, ua, source: 'browser' });
  }

  // Housekeeping for the in-memory maps.
  setInterval(() => {
    const t = Date.now();
    for (const [k, v] of codes) if (v.exp < t) codes.delete(k);
    for (const [k, v] of pending) if (v.exp < t) pending.delete(k);
    for (const [k, v] of fails) if (v.until < t) fails.delete(k);
  }, 60 * 1000).unref();

  return { provider, loginHandler, finishWithToken, isPending: id => !!livePending(id) };
}

function loginPage({ id, client, login = '', error }) {
  return page('Sign in with your HouseSigma account', `
<p>${client ? `<b>${esc(client.name || 'An app')}</b> (${esc(client.host)}) wants to use HouseSigma as you.` : ''}</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
${id ? `<form method="post" action="/login">
<input type="hidden" name="id" value="${esc(id)}">
<label>Email or phone<input name="login" value="${esc(login)}" autocomplete="username" required></label>
<label>HouseSigma password<input type="password" name="password" autocomplete="current-password" required></label>
<button class="btn" type="submit">Sign in</button>
</form>
<p class="note">This is an independent tool, not made by HouseSigma. Your password is sent to HouseSigma to sign you in, and is not saved here.</p>
<details><summary>I sign in with Google</summary>
<p>Set a password with "Forgot password" on HouseSigma, then use it here with the same email. Or <a href="/hs/connect?p=${encodeURIComponent(id)}">connect from your browser</a> without one.</p></details>` : ''}`);
}

module.exports = { createAuth };
