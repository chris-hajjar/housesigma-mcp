// test/offline.js — no network: a fake HouseSigma behind global fetch. Run: npm test
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
process.env.HS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-'));
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { defaults, paths } = require('../src/config');
defaults.minSpacingMs = 0; defaults.spacingMs = [0, 0];

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const secs = d => Math.floor(Date.now() / 1000) + d;
const srv = { secret: 'new-secret', down: false, calls: [], refreshes: 0 };
const HOUSE = { id_listing: 'AAA', address: 'Unit 1 - 1 Test St', house_type_name: 'Condo', price: '3,000', bedroom_string: '1+1', washroom: 1, parking: { total: 1, text: 'Underground 1 garage' }, house_area: { area: '700-799' }, list_days: 4, list_status: { text: 'For Lease' }, text: { list_date_short: 'List 2026-12-28' }, map: { lat: 43.6, lon: -79.4 } };
const reply = o => new Response(JSON.stringify(o), { status: 200 });
const ok = data => reply({ status: true, data });
const fail = () => reply({ status: false, error: { code: 503, message: 'Server error, please try again' } });

global.fetch = async (url, opts = {}) => {
  const p = String(url).split('/bkv2/api')[1];
  if (!p) return new Response('no', { status: 404 }); // homepage / bundle
  srv.calls.push(p);
  const b = JSON.parse(opts.body);
  const secret = () => ({ secret_key: srv.secret, is_encrypted: 1, expired_at: secs(86400) });
  if (p === '/init/accesstoken/refresh') { srv.refreshes++; return ok({ secret: secret() }); }
  if (p === '/init/accesstoken/check') return ok({ user: { id: 1, name: 'T' }, secret: srv.issued || secret() });
  if (p === '/listing/nearby/rent') return ok({ nearby: [], house: { ...HOUSE, id_listing: b.id_listing } });
  if (p === '/listing/info/photos') return ok({ picture: { photo_list: ['a', 'b'] }, brokerage: 'B' });
  if (p === '/search/mapsearchv3/listing') return ok({ list: [{ count: 2, ids: ['AAA', 'BBB'] }] });
  if (b.et_payload) { // encrypted endpoint: only the current secret decrypts
    if (srv.down) return fail();
    const key = Buffer.from(srv.secret.padEnd(16, '*').slice(0, 16));
    const ctr = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, Buffer.from(b.ctr, 'base64'));
    const de = crypto.createDecipheriv('aes-128-ctr', key, ctr);
    let body; try { body = JSON.parse(Buffer.concat([de.update(Buffer.from(b.et_payload, 'base64')), de.final()]).toString()); } catch { return fail(); }
    const data = p.includes('detail') ? { house: { ...HOUSE, id_listing: body.id_listing }, key_facts_v2: { description1: { value: 'Big terrace' } } } : { houseList: [HOUSE], total: 1 };
    const en = crypto.createCipheriv('aes-128-ctr', key, ctr);
    return ok(Buffer.concat([en.update(JSON.stringify(data)), en.final()]).toString('base64'));
  }
  return ok({});
};

/** Fresh module state with a saved session whose secret is `key`, expiring in `ttl` seconds. */
function boot(key, ttl) {
  for (const k of Object.keys(require.cache)) if (/housesigma-mcp\/src|\/src\/(hs|tools|store|csv|pull)/.test(k) && !/config\.js$/.test(k)) delete require.cache[k];
  Object.assign(srv, { down: false, calls: [], refreshes: 0, issued: { secret_key: key, is_encrypted: 1, expired_at: secs(ttl) } });
  defaults.rsaPublicKeyPem = publicKey;
  for (const f of fs.readdirSync(paths.listings)) fs.unlinkSync(path.join(paths.listings, f));
  fs.writeFileSync(paths.session, JSON.stringify({ token: 't', userId: 1, secret: srv.issued }));
  const tools = {};
  const server = { registerTool: (n, _d, fn) => { tools[n] = async a => { const r = await fn(a); return { ...JSON.parse(r.content[0].text), isError: r.isError }; }; } };
  require('../src/tools/listing').register(server, 'ON');
  require('../src/tools/find').register(server, 'ON');
  return tools;
}
const BOX = { bounds: { lat1: 43.63, lon1: -79.42, lat2: 43.65, lon2: -79.38 } };

test('expired secret is renewed before use', async () => {
  const t = boot('old-secret', -60);
  const r = await t.get_listing({ id: 'AAA' });
  assert.equal(r.listing.description, 'Big terrace');
  assert.equal(srv.refreshes, 1);
  assert.equal(srv.calls.filter(c => c.includes('detail')).length, 1);
});

test('"Server error" from a stale secret renews it and retries once', async () => {
  const t = boot('old-secret', 86400);
  const r = await t.get_listing({ id: 'AAA' });
  assert.equal(r.listing.description, 'Big terrace');
  assert.equal(srv.calls.filter(c => c.includes('detail')).length, 2);
});

test('real outage: every listing tool falls back, and renewal is not repeated', async () => {
  const t = boot('new-secret', 86400);
  srv.down = true;
  const one = await t.get_listing({ id: 'AAA' });
  assert.equal(one.partial, true);
  assert.equal(one.listing.price, 3000);
  assert.equal(one.listing.listed, '2026-12-28');
  assert.equal(one.listing.photos, 2);
  const many = await t.get_listings({ ids: ['AAA', 'BBB'] });
  assert.deepEqual(many.listings.map(r => r.id), ['AAA', 'BBB']);
  const s = await t.search_listings({ ...BOX, mode: 'rent', limit: 5 });
  assert.equal(s.listings.length, 2);
  assert.match(s.note, /reduced result/);
  assert.equal(srv.refreshes, 1);
});

test('healthy path is unchanged', async () => {
  const t = boot('new-secret', 86400);
  const s = await t.search_listings({ ...BOX, mode: 'rent', limit: 5 });
  assert.equal(s.listings[0].address, 'Unit 1 - 1 Test St');
  assert.equal(s.note, undefined);
  assert.equal(srv.refreshes, 0);
});

test('a masked listing is flagged, not returned as asterisks', async () => {
  boot('new-secret', 86400);
  const { fetchBasic } = require('../src/tools/util');
  const r = await fetchBasic({ post: async () => ({ house: { id_listing: 'X', address: '(Address display requires sign-in)', price: '(Sign-in required)' } }) }, 'X');
  assert.equal(r.hidden, true);
  assert.equal(r.address, undefined);
});
