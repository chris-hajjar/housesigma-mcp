// config.js — paths and defaults. Everything lives inside the project folder (data/), nothing in hidden home dirs.
'use strict';
const path = require('path');
const fs = require('fs');
const { uid } = require('./context');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.HS_DATA_DIR ? path.resolve(process.env.HS_DATA_DIR) : path.join(ROOT, 'data');

const userDir = id => (id ? path.join(DATA_DIR, 'users', id) : DATA_DIR);
const mine = (...p) => path.join(userDir(uid()), ...p);

// The getters are private to the signed-in user when hosted; the rest is shared by the whole server.
const paths = {
  root: ROOT,
  data: DATA_DIR,
  bundle: path.join(DATA_DIR, 'bundle.json'),
  filters: path.join(DATA_DIR, 'filters.json'),
  chromeProfile: path.join(DATA_DIR, 'chrome-profile'),
  get session() { return mine('session.json'); },
  get searches() { return mine('searches.json'); },
  get pulls() { return mine('pulls.json'); },
  get listings() { return mine('listings'); },
  get snapshots() { return mine('snapshots'); },
  get photos() { return mine('photos'); },
  get exports() { return !uid() && process.env.HS_EXPORT_DIR ? path.resolve(process.env.HS_EXPORT_DIR) : mine('exports'); },
};

/** Create the folders for a user ('' = local). */
function ensureDirs(id = '') {
  for (const d of ['', 'listings', 'snapshots', 'exports', 'photos']) fs.mkdirSync(path.join(userDir(id), d), { recursive: true, mode: 0o700 });
  if (!id) fs.mkdirSync(paths.exports, { recursive: true });
}
ensureDirs();

const defaults = {
  province: (process.env.HS_PROVINCE || 'ON').toUpperCase(),
  lang: 'en_US',
  base: 'https://housesigma.com/bkv2',
  api: 'https://housesigma.com/bkv2/api',
  // Captured from the public web bundle 2026-09-23 (index.2aec82b5.js). bundle.js refreshes these live.
  clientType: 'desktop_v7',
  clientVersion: '7.22.40',
  apiSalt: 'ZckdTeV3kGyZd80q',
  rsaPublicKeyPem:
    '-----BEGIN PUBLIC KEY-----\n' +
    'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDQlOcjEbqprurl2xjoEP0QdjGI\n' +
    'rZhLVn5vzwCorG4+2AtSi4AAHjghSXM//ljqE5rA13gfTc58JvM6I75Dmqr5r5Vv\n' +
    'o57CAbxBXHsXu5ojtgvb5rOd2lrZeckwJL0Z7euvRsA/FjbFdGMcGeSJ8JoePq+H\n' +
    '0RFOt285bSb8hVq0LQIDAQAB\n' +
    '-----END PUBLIC KEY-----',
  // Endpoints the web client signs (md5) and encrypts (AES-CTR). Read from the bundle: needSignApi / ou[].
  signPaths: ['/listing/info/detail_v2', '/search/mapsearchv3/list', '/search/mapsearchv3/listing'],
  encryptPaths: [
    '/listing/info/detail_v2', '/listing/info/popularity', '/listing/preview/many',
    '/search/mapsearchv3/list', '/stats/trend/trendHouseList', '/search/homepage/recommendlist_v2',
  ],
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  // Pacing per account: a short burst goes straight out, a few at a time, like a page load on the site.
  // Past the burst it settles to one request per spacingMs. Background pulls take one slot at a time.
  burst: 40,
  parallel: 6,
  spacingMs: 600,
  dailyCap: 3000,             // requests per local day; raise with HS_DAILY_CAP
  timeoutMs: 15000,
  listingCacheMs: 60 * 60 * 1000,
  searchCacheMs: 5 * 60 * 1000,
  bundleCacheMs: 24 * 60 * 60 * 1000,
  loginTimeoutMs: 5 * 60 * 1000,
};

module.exports = { paths, defaults, userDir, ensureDirs };
