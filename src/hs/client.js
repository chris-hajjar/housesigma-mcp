// client.js — the one door to housesigma.com/bkv2/api. post(path, body, auth) merges {lang, province}, signs,
// encrypts, sends with the browser-shaped headers, decrypts, checks the envelope. Paced per account,
// one retry on a stale secret (940) after refreshing it.
'use strict';
const { defaults } = require('../config');
const { getBundle } = require('./bundle');
const { ts10, sign, encryptBody, decryptData } = require('./crypto');

const CODES = { HTTP_ERROR: -100, COMMON: 0, SERVER_ERROR: 503, ACCESS_TOKEN_INVALID: 900, LOGIN_REQUIRED: 910, AUTH_TOKEN_INVALID: 920, SECRET_KEY_INVALID: 940 };

class HsError extends Error {
  constructor(message, { code, path, data } = {}) { super(message); this.code = code; this.path = path; this.data = data; }
}

// Guard rails: pacing and a daily cap per account, and a pause for everyone when HouseSigma pushes back
// (403, 429 or a captcha page). The pause ends by itself: 30 minutes, doubling up to a day if it happens again.
const fs = require('fs');
const path = require('path');
const { paths } = require('../config');
const { uid, perUser } = require('../context');
const GUARD = path.join(paths.data, 'guard.json');
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
const guard = (() => { try { return JSON.parse(fs.readFileSync(GUARD, 'utf8')); } catch { return {}; } })();
if (guard.tripped && !guard.pausedUntil) delete guard.tripped; // old format: stayed shut until deleted by hand
let guardTimer = null;
function saveGuard() {
  if (guardTimer) return;
  guardTimer = setTimeout(() => { guardTimer = null; fs.writeFile(GUARD, JSON.stringify(guard, null, 2), () => {}); }, 1000);
  guardTimer.unref();
}
function trip(reason) {
  const again = guard.pausedUntil && Date.now() - guard.pausedUntil < 24 * 3600e3;
  guard.pauseMin = again ? Math.min(1440, (guard.pauseMin || 30) * 2) : 30;
  guard.pausedUntil = Date.now() + guard.pauseMin * 60e3;
  guard.tripped = reason;
  saveGuard();
}
function checkGuard() {
  if (guard.pausedUntil > Date.now()) throw new HsError(`HouseSigma asked us to slow down (${guard.tripped}). Trying again in ${Math.ceil((guard.pausedUntil - Date.now()) / 60e3)} minutes.`, { code: CODES.HTTP_ERROR });
  const cap = Number(process.env.HS_DAILY_CAP) || defaults.dailyCap;
  const who = uid() || 'local';
  if (guard.day !== today() || !guard.counts) { guard.day = today(); guard.counts = {}; }
  if ((guard.counts[who] || 0) >= cap) throw new HsError(`Daily limit of ${cap} HouseSigma requests reached. It resets tomorrow.`, { code: CODES.HTTP_ERROR });
  guard.counts[who] = (guard.counts[who] || 0) + 1;
  saveGuard();
}

// HouseSigma answers full listing details once a second per login and makes the rest wait. They get a lane of
// their own, one at a time, so a batch of them never holds up searches.
const SLOW = ['/listing/info/detail_v2'];
const pace = perUser(() => ({ queue: [], slow: [], slowBusy: false, active: 0, tokens: defaults.burst, at: Date.now(), timer: null, renewing: null, renewedAt: 0 }));
/** Run fn when this account has room: at most `parallel` at once, `burst` in a row, then one per spacingMs. */
function schedule(fn, path) {
  const q = pace();
  if (SLOW.includes(path)) return new Promise((resolve, reject) => { q.slow.push({ fn, resolve, reject }); pumpSlow(q); });
  return new Promise((resolve, reject) => { q.queue.push({ fn, resolve, reject }); pump(q); });
}
async function pumpSlow(q) {
  if (q.slowBusy) return;
  q.slowBusy = true;
  while (q.slow.length) {
    const { fn, resolve, reject } = q.slow.shift();
    try { checkGuard(); resolve(await fn()); } catch (e) { reject(e); }
  }
  q.slowBusy = false;
}
function pump(q) {
  while (q.queue.length && q.active < defaults.parallel) {
    const now = Date.now();
    q.tokens = defaults.spacingMs ? Math.min(defaults.burst, q.tokens + (now - q.at) / defaults.spacingMs) : defaults.burst;
    q.at = now;
    if (q.tokens < 1) {
      q.timer ??= setTimeout(() => { q.timer = null; pump(q); }, Math.ceil((1 - q.tokens) * defaults.spacingMs) + 1);
      return;
    }
    q.tokens -= 1; q.active += 1;
    const { fn, resolve, reject } = q.queue.shift();
    Promise.resolve().then(() => { checkGuard(); return fn(); }).then(resolve, reject).finally(() => { q.active -= 1; pump(q); });
  }
}

function headers(auth, bundle, extra = {}) {
  const h = {
    'Content-Type': 'application/json;charset=UTF-8',
    Accept: 'application/json, text/plain, */*',
    'HS-Client-Type': defaults.clientType,
    'HS-Client-Version': bundle.clientVersion,
    'User-Agent': auth?.ua || defaults.userAgent,
    Origin: 'https://housesigma.com',
    Referer: 'https://housesigma.com/',
    ...extra,
  };
  if (auth?.token) h.Authorization = `Bearer ${auth.token}`;
  if (auth?.userId) h['HS-User-Id'] = String(auth.userId);
  return h;
}

/**
 * Raw POST. auth = { token, userId, secret:{secret_key,is_encrypted}, province }.
 * Returns the parsed envelope { status, data, error, debug } with data already decrypted when applicable.
 */
async function rawPost(path, body = {}, auth = null) {
  const bundle = await getBundle();
  const province = auth?.province || defaults.province;
  let data = { lang: defaults.lang, province, ...body };
  const extra = {};
  let crypt = null;

  const needSign = bundle.signFragments.some(f => path.includes(f.replace(/^\//, '')));
  if (needSign) {
    const ts = ts10();
    data.signature = sign(data, ts, bundle.apiSalt);
    data.ts = ts;
  }
  const needEncrypt = auth?.secret?.is_encrypted === 1 && bundle.encryptPaths.includes(path);
  if (needEncrypt) {
    const ts = ts10();
    crypt = encryptBody({ ...data, hs_request_timestamp: ts }, auth.secret.secret_key, bundle.rsaPublicKeyPem);
    data = crypt.payload;
    extra['Hs-Request-Timestamp'] = ts;
  }

  const res = await fetch(`${defaults.api}${path}`, {
    method: 'POST', headers: headers(auth, bundle, extra), body: JSON.stringify(data),
    signal: AbortSignal.timeout(defaults.timeoutMs),
  });
  const text = await res.text();
  let env = null;
  try { env = JSON.parse(text); } catch { /* an HTML page */ }
  if (res.status === 403 || res.status === 429 || (!env && /captcha|cf-chl|access denied|too many requests/i.test(text.slice(0, 2000)))) {
    trip(`HTTP ${res.status}`);
    throw new HsError(`HouseSigma refused the request (HTTP ${res.status}). Pausing for ${guard.pauseMin} minutes.`, { code: CODES.HTTP_ERROR, path });
  }
  if (res.status >= 500) throw new HsError(`Server error, please try again (HTTP ${res.status}, ${path})`, { code: CODES.SERVER_ERROR, path });
  if (!env) throw new HsError(`HTTP ${res.status} non-JSON from ${path}: ${text.slice(0, 200)}`, { code: CODES.HTTP_ERROR, path });
  if (crypt && env.status && typeof env.data === 'string') {
    env.data = decryptData(env.data, crypt.key, crypt.counter);
  }
  return env;
}

// Encrypted endpoints answer a bare "Server error" (not 940) when our key or app version is out of date.
// Renew both and retry once, at most every 10 minutes so a real outage is not hammered.
const RENEW_COOLDOWN_MS = 10 * 60 * 1000;
const isServerError = env => env.error?.code === CODES.SERVER_ERROR || /server error/i.test(env.error?.message || '');
async function usesEncryption(path, auth) {
  return auth?.secret?.is_encrypted === 1 && (await getBundle()).encryptPaths.includes(path);
}

/** Renew key and app version once for everyone waiting on it. False when it was just tried and did not help. */
async function renew(authProvider, sentAt, force) {
  const q = pace();
  if (!q.renewing) {
    if (q.renewedAt > sentAt) return true; // renewed while this request was out
    if (!force && Date.now() - q.renewedAt < RENEW_COOLDOWN_MS) return false;
    q.renewedAt = Date.now();
    q.renewing = Promise.all([force ? null : getBundle({ force: true }), authProvider.refreshSecret()]).finally(() => { q.renewing = null; });
  }
  await q.renewing;
  return true;
}

/**
 * post() with envelope checking. Throws HsError with the server's own error.message and code.
 * `authProvider` = { get(): auth, refreshSecret(): Promise<auth>, invalidate(): void }
 */
function post(path, body, authProvider, { retry = true } = {}) {
  return schedule(async () => {
    const auth = authProvider ? await authProvider.get() : null;
    const sentAt = Date.now();
    let env = await rawPost(path, body, auth);
    if (!env.status) {
      const code = env.error?.code;
      const badKey = code === CODES.SECRET_KEY_INVALID;
      if (retry && authProvider?.refreshSecret && (badKey || (isServerError(env) && await usesEncryption(path, auth)))) {
        if (await renew(authProvider, sentAt, badKey)) env = await rawPost(path, body, await authProvider.get());
      } else if ([CODES.ACCESS_TOKEN_INVALID, CODES.LOGIN_REQUIRED, CODES.AUTH_TOKEN_INVALID].includes(code)) {
        authProvider?.invalidate?.();
        throw new HsError(uid() ? 'Your HouseSigma sign-in has ended. Reconnect the HouseSigma connector to sign in again.' : `${env.error?.message || 'session invalid'} (code ${code}). Run the login tool.`, { code, path, data: env.data });
      }
    }
    if (!env.status) {
      throw new HsError(`${env.error?.message || 'request failed'} (code ${env.error?.code ?? '?'}, ${path})`, { code: env.error?.code, path, data: env.data });
    }
    return env.data;
  }, path);
}

// Answers kept in memory per account. The same question asked twice at once is sent once.
const memo = perUser(() => new Map());
const MEMO_MAX = 300;
function cached(key, ttlMs, load) {
  const m = memo(), hit = m.get(key);
  if (hit && hit.until > Date.now()) { m.delete(key); m.set(key, hit); return hit.value; }
  const value = Promise.resolve().then(load);
  m.set(key, { value, until: Date.now() + ttlMs });
  value.catch(() => { if (m.get(key)?.value === value) m.delete(key); });
  if (m.size > MEMO_MAX) m.delete(m.keys().next().value);
  return value;
}

/** True when HouseSigma itself failed the call (as opposed to sign-in, guard or bad input): a fallback is worth trying. */
const isOutage = e => e instanceof HsError && /server error/i.test(e.message);

module.exports = { cached, post, rawPost, HsError, CODES, isOutage };
