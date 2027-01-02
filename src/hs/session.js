// session.js — your HouseSigma session, Gmail login included.
// Credential is a Bearer access_token (read from localStorage / storeAsyc_desk cookie), not a cookie.
// Chrome runs with a PERSISTENT profile in data/chrome-profile so Google's sign-in accepts it and
// you only log in once.
//
// Resolution order:
//   1. HS_ACCESS_TOKEN env (remote / override) — validated
//   2. data/session.json — validated with POST /init/accesstoken/check (user must be bound)
//   3. Browser login (installed Chrome via playwright-core, persistent profile), token captured, saved
//   4. login({access_token}) — pasted token, validated, saved
//
// All human-facing output goes to stderr; stdout is the MCP channel.
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const { paths, defaults } = require('../config');
const { rawPost } = require('./client');
const { readJson, writeJson } = require('../store');

const { uid, perUser } = require('../context');
const cur = perUser(() => ({ mem: null, triedAt: 0 })); // mem: { token, userId, user, secret, province, saved_at, source, ua }
let capturedUa = null;
function setUserAgent(ua) { capturedUa = ua; defaults.userAgent = ua; }
// HouseSigma serves sold/leased details only when requests carry the same browser identity the session
// signed in with. Hosted, there is no login browser, so take it from HS_USER_AGENT (or from the hand-off page).
if (process.env.HS_USER_AGENT) setUserAgent(process.env.HS_USER_AGENT);

function load() {
  return readJson(paths.session, null); // sealed at rest when hosted; store.js handles it
}
function save(s) {
  writeJson(paths.session, s);
}
function clear() {
  const s = cur().mem;
  cur().mem = null;
  // If we created this session from a password, tell HouseSigma to drop it too, so signing out here really
  // ends it. Best-effort: never block or throw on the way out.
  if (s?.source === 'password' && s.token) {
    rawPost('/auth/user/signout', {}, { token: s.token, userId: s.userId, ua: s.ua }).catch(() => {});
  }
  try { fs.unlinkSync(paths.session); } catch { /* gone */ }
}

/** Ask the server about a token. Returns { valid, bound, user, secret, province, agent, vow_agent } */
async function check(token, ua) {
  const env = await rawPost('/init/accesstoken/check', { access_token: token }, { token, ua });
  if (!env.status) return { valid: false, bound: false, error: env.error, server: env.debug?.server };
  const d = env.data;
  return { valid: true, bound: !!d.user, user: d.user, secret: d.secret, province: d.province, agent: d.agent, vow_agent: d.vow_agent, is_hs_employee: d.is_hs_employee, server: env.debug?.server };
}

/** check() with retries: right after sign-in the user binding can lag across HouseSigma's API servers. */
async function checkBound(token, { tries = 5, delayMs = 1500, ua } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    last = await check(token, ua);
    if (last.valid && last.bound) return last;
    if (!last.valid && last.error?.code && last.error.code !== 0) break; // hard reject, no point retrying
    await new Promise(r => setTimeout(r, delayMs));
  }
  return last;
}

function toSession(token, chk, source, ua) {
  return {
    token,
    userId: chk.user?.user_id || chk.user?.id || null,
    // Keep only what the tools show (name, email). Phone is never stored.
    user: chk.user ? { name: chk.user.name || chk.user.nickname || null, email: chk.user.email || null, phone: null, province: chk.user.province || null, lang: chk.user.lang || null } : null,
    secret: chk.secret,
    province: chk.province || chk.user?.province || defaults.province,
    vow_agent: chk.vow_agent || null,
    saved_at: new Date().toISOString(),
    source,
    ua: ua || capturedUa || undefined,
  };
}

async function browserLogin() {
  let chromium;
  try { ({ chromium } = require('playwright-core')); }
  catch { throw new Error('playwright-core unavailable. Run `npm install` in the project folder, or pass access_token to login.'); }

  console.error('\n🔐 No valid HouseSigma session. Opening Chrome — click "Sign In" and continue with Google.');
  console.error('   Login is detected automatically (waiting up to 5 min)...\n');

  let ctx, lastErr;
  for (const channel of ['chrome', 'msedge']) {
    try {
      ctx = await chromium.launchPersistentContext(paths.chromeProfile, {
        channel, headless: false, viewport: null,
        args: ['--window-size=1200,900', '--disable-blink-features=AutomationControlled'],
        ignoreDefaultArgs: ['--enable-automation'],
      });
      break;
    } catch (e) { lastErr = e; }
  }
  if (!ctx) throw new Error(`Could not open Chrome/Edge for login (${lastErr?.message}). Pass access_token to login instead.`);

  const page = ctx.pages()[0] || await ctx.newPage();
  try {
    await page.goto(`https://housesigma.com/${defaults.province.toLowerCase()}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const ua = await page.evaluate(() => navigator.userAgent).catch(() => null);
    if (ua) setUserAgent(ua);
    // Keep the window open until NODE confirms the token is bound to a user (the page's own view can be misleading).
    const deadline = Date.now() + defaults.loginTimeoutMs;
    let lastTok = null, lastChk = null, ticks = 0;
    while (Date.now() < deadline) {
      await page.waitForTimeout(2000);
      if (page.isClosed()) throw new Error('Login window was closed before sign-in completed.');
      const tok = await page.evaluate(() => (localStorage.getItem('access_token') || '').replace(/^"|"$/g, '')).catch(() => '');
      if (tok && tok !== lastTok) { lastTok = tok; lastChk = null; }
      if (tok && ticks++ % 2 === 0) {
        lastChk = await check(tok).catch(() => null);
        if (lastChk?.valid && lastChk.bound) {
          console.error(`✓ Signed in as ${lastChk.user?.email || lastChk.user?.name || 'user'} — closing browser.\n`);
          await page.waitForTimeout(1000);
          return tok;
        }
      }
    }
    throw new Error(`Timed out waiting for sign-in (${Math.round(defaults.loginTimeoutMs / 60000)} min). Last check: ${lastChk ? `valid=${lastChk.valid} bound=${lastChk.bound}` : 'none'}.`);
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * Returns the session. opts: { force, access_token, interactive }
 * interactive defaults to FALSE: only the login tool passes interactive:true, so no other tool can ever open a browser.
 */
async function getSession(opts = {}) {
  if (opts.force || opts.access_token || opts.interactive) return loadSession(opts);
  const c = cur();
  return c.mem || (c.loading ??= loadSession(opts).finally(() => { c.loading = null; }));
}
async function loadSession(opts) {
  if (cur().mem && !opts.force && !opts.access_token) return cur().mem;

  if (opts.access_token) {
    if (opts.ua && !uid()) setUserAgent(opts.ua);
    const chk = await checkBound(opts.access_token, { tries: 3, ua: opts.ua });
    if (!chk.valid || !chk.bound) throw new Error(`That access_token is ${chk.valid ? 'not signed in (anonymous)' : `invalid (${chk.error?.message || 'rejected'})`}.`);
    if (uid() && uid() !== accountId(chk.user)) throw new Error('That token belongs to a different HouseSigma account.');
    cur().mem = toSession(opts.access_token, chk, 'pasted', opts.ua); save(cur().mem); return cur().mem;
  }

  const envTok = uid() ? null : process.env.HS_ACCESS_TOKEN; // the server owner's, never another user's
  if (envTok && !opts.force) {
    const chk = await check(envTok);
    if (chk.valid && chk.bound) { cur().mem = toSession(envTok, chk, 'env'); return cur().mem; }
    console.error('⚠ HS_ACCESS_TOKEN is invalid or anonymous — falling back.');
  }

  const cached = opts.force ? null : load();
  if (cached?.ua && !uid()) setUserAgent(cached.ua); // the identity saved with the session wins over HS_USER_AGENT
  // A saved session with a live key needs no check: a dead one shows on the first real request.
  if (cached?.token && cached.user && cached.userId && cached.secret && !secretExpired(cached)) { cur().mem = cached; return cached; }
  if (cached?.token) {
    const chk = await check(cached.token, cached.ua);
    if (chk.valid && chk.bound) { cur().mem = { ...toSession(cached.token, chk, 'cached', cached.ua), saved_at: cached.saved_at }; save(cur().mem); return cur().mem; }
    clear();
  }

  if (!opts.interactive) throw new Error('no cached session (run the login tool)');
  const fresh = await browserLogin();
  const chk = await checkBound(fresh);
  if (!chk.valid || !chk.bound) throw new Error(`Captured token failed validation (valid=${chk.valid}, bound=${chk.bound}, server=${chk.server || '?'}${chk.error?.message ? `, error=${chk.error.message}` : ''}). Try login again, or pass access_token from DevTools.`);
  cur().mem = toSession(fresh, chk, 'login'); save(cur().mem); return cur().mem;
}

const SECRET_MARGIN_MS = 5 * 60 * 1000, SECRET_RETRY_MS = 10 * 60 * 1000;
const secretExpired = s => Number(s.secret?.expired_at) > 0 && s.secret.expired_at * 1000 - Date.now() < SECRET_MARGIN_MS;

/** Get a new encryption secret for the current token. /refresh first; /check also returns the current one. */
function renewSecret(s) {
  const c = cur();
  return (c.renewing ??= doRenew(s).finally(() => { c.renewing = null; }));
}
async function doRenew(s) {
  cur().triedAt = Date.now();
  const env = await rawPost('/init/accesstoken/refresh', {}, { token: s.token, userId: s.userId, ua: s.ua });
  const secret = (env.status && env.data?.secret) || (await check(s.token, s.ua)).secret;
  if (secret) { s.secret = secret; cur().mem = s; save(s); }
}

/** Provider used by client.post(): current auth, secret refresh, invalidation. */
const authProvider = {
  async get() {
    const s = cur().mem || await getSession();
    // The secret expires while a hosted server keeps running; renew it before it is used.
    if (secretExpired(s) && (cur().renewing || Date.now() - cur().triedAt > SECRET_RETRY_MS)) {
      await renewSecret(s).catch(e => console.error(`⚠ secret renewal failed (${e.message})`));
    }
    return { token: s.token, userId: s.userId, secret: s.secret, province: s.province, ua: s.ua };
  },
  async refreshSecret() {
    const s = cur().mem || await getSession();
    await renewSecret(s);
    return this.get();
  },
  invalidate() { clear(); },
};

/** Our folder name for a HouseSigma account: stable, and says nothing about who it is. */
const accountId = user => {
  const id = user?.user_id || user?.id;
  return id ? crypto.createHash('sha256').update(`housesigma:${id}`).digest('hex').slice(0, 24) : null;
};

/**
 * Sign in with a HouseSigma email (or phone) and password, the way their own site does: mint a token, then
 * bind it to the account. The password goes to HouseSigma and nowhere else. Returns { token, chk }.
 */
async function passwordSignIn({ login, pass }) {
  const fresh = await rawPost('/init/accesstoken/new', {});
  const token = fresh.data?.access_token;
  if (!fresh.status || !token) throw new Error('HouseSigma is not answering. Try again in a few minutes.');
  const digits = login.replace(/[^\d]/g, '');
  const who = login.includes('@') ? { email: login.trim() }
    : { phonenumber: digits.length === 11 && digits[0] === '1' ? digits.slice(1) : digits, countrycode: '1' };
  const env = await rawPost('/auth/user/signin', { ...who, pass, login_type: 'normal', token }, { token });
  if (!env.status) throw Object.assign(new Error(env.error?.message || 'HouseSigma did not accept that sign-in.'), { rejected: true });
  // The password is right at this point; HouseSigma just needs a moment to attach the session across its API
  // servers. Poll patiently (~12s) so one Sign in tap is enough instead of making the user try again.
  const chk = await checkBound(token, { tries: 12, delayMs: 1000 });
  if (!chk?.valid || !chk.bound) {
    console.error(`signin bound-check gave up: valid=${chk?.valid} bound=${chk?.bound} server=${chk?.server || '?'}`);
    throw new Error('HouseSigma accepted your password but was slow to open the session. Tap Sign in once more.');
  }
  return { token, chk };
}

/** Store a validated session for the current user. */
function adopt(token, chk, source, ua) { cur().mem = toSession(token, chk, source, ua); save(cur().mem); return cur().mem; }

/** Anonymous auth for read probes / tests (no user bound). */
async function anonymousAuth() {
  const env = await rawPost('/init/accesstoken/new', {});
  if (!env.status) throw new Error(`accesstoken/new failed: ${env.error?.message}`);
  return { token: env.data.access_token, secret: env.data.secret, province: defaults.province };
}

module.exports = { passwordSignIn, adopt, accountId, getSession, check, checkBound, clear, authProvider, anonymousAuth, setUserAgent };
