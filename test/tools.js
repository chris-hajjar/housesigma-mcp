// test/tools.js — every tool against a fake HouseSigma that takes 350 ms per call, as the real one does.
// Checks answers and speed. Run: npm test
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const DIR = process.env.HS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hst-'));
const test = require('node:test'), assert = require('node:assert');
const LAG = 350, N = 356, B = { lat1: 43.64, lon1: -79.41, lat2: 43.65, lon2: -79.39 };
const listing = i => ({ id_listing: `L${i}`, address: `${i} - 1 Test St`, price_int: 2500 + (i * 37) % 700, price: '1', bedroom_string: i % 2 ? '1+1' : '2', washroom: 1, parking: { total: 0, text: i % 3 ? '-' : 'Underground 1 garage' }, house_area: { area: '700-799' }, house_type_name: 'Condo', list_days: i, date_start: '2026-12-01', date_end_days: 1000 - i, list_status: { text: 'For Lease' }, map: { lat: 43.645, lon: -79.4 }, community_name: 'C', municipality_name: 'Toronto' });
const ALL = Array.from({ length: N }, (_, i) => listing(i));
test('the app version is found behind a loader file', async () => {
  const real = global.fetch;
  global.fetch = async u => new Response(/\/on\/$/.test(u) ? '<script src="/assets/index.1a.js"></script>' : /index/.test(u) ? 'x(()=>import("./main.ca44.js"))' : 'a={apiSalt:b_,c:1};var d,b_="saltsalt1";h={"HS-Client-Version":"9.9.9"}');
  try { const b = await require('../src/hs/bundle').getBundle({ force: true }); assert.equal(b.clientVersion, '9.9.9'); assert.equal(b.apiSalt, 'saltsalt1'); } finally { global.fetch = real; }
});
const srv = { calls: [], now: 0, peak: 0, status: 200 };
const perDay = 2; // leases per day, for listing_trend
global.fetch = async (url, o = {}) => {
  const p = String(url).split('/bkv2/api')[1];
  if (!p) return new Response('no', { status: 404 });
  const b = JSON.parse(o.body); srv.calls.push(p);
  srv.peak = Math.max(srv.peak, ++srv.now); await new Promise(r => setTimeout(r, LAG)); srv.now--;
  if (p === '/listing/info/detail_v2') { srv.detail = (srv.detail || 0) + 1; srv.detailPeak = Math.max(srv.detailPeak || 0, srv.detail); await new Promise(r => setTimeout(r, 100)); srv.detail--; }
  if (srv.status !== 200) return new Response('<html>bad</html>', { status: srv.status });
  const ok = data => new Response(JSON.stringify({ status: true, data }));
  if (p === '/search/mapsearchv3/list') return ok({ total: N, houseList: ALL.slice((b.page - 1) * 20, b.page * 20) });
  if (p === '/search/mapsearchv3/listing') {
    if (b.price?.[0] === 1) { const d = b.listing_days; return ok({ list: [{ count: d ? d * 20 : 5000, ids: d ? ALL.filter(x => x.list_days < d * 20).map(x => x.id_listing) : ['L1'], location: { lat: 43.645, lon: -79.4 } }] }); }
    if (b.list_type[0] === 4 && b.price?.[0] === 2) return ok({ list: [{ count: 9, ids: ALL.slice(0, 9).map(x => x.id_listing), location: { lat: 43.645, lon: -79.4 } }] });
    if (b.list_type[0] === 4) return ok({ list: [{ count: perDay * b.sold_days, ids: [], location: { lat: 43.645, lon: -79.4 } }, { count: 999, ids: [], location: { lat: 43.7, lon: -79.4 } }] });
    const some = b.description ? ALL.slice(0, 5) : ALL;
    return ok({ list: [{ count: some.length, ids: some.map(x => x.id_listing), location: { lat: 43.645, lon: -79.4 } }, { count: 1, ids: ['OUTSIDE'], location: { lat: 43.7, lon: -79.4 } }] });
  }
  if (p === '/listing/preview/many') { assert.ok(b.id_listing.length <= 30); return ok({ houseList: b.id_listing.map(id => ({ ...ALL[Number(id.slice(1))], ...(srv.gone ? { date_end: '2026-12-20', list_status: { text: 'Leased' } } : {}) })) }); }
  if (p === '/listing/info/detail_v2') return ok({ house: ALL[Number(b.id_listing.slice(1))], key_facts_v2: { description1: { value: 'Gas range' } } });
  if (p === '/listing/nearby/rent') return ok({ nearby: [], house: ALL[Number(b.id_listing.slice(1))] });
  if (p === '/stats/pricegrowth/city') return ok({ report_data: { title: 'Toronto', data: [{ i: 1 }] } });
  if (p === '/stats/rentratio') return ok({ report_data: [{ title: 'Other', data: Array.from({ length: 943 }, (_, i) => ({ i })) }] });
  if (p === '/search/address_v2/suggest') return ok({ community_list: [{ community_name: 'Central City West', municipality_name: 'Kingston', id_community: 9, id_municipality: 8, coordinate: { lat: 44, lon: -76 } }, { community_name: 'Niagara', municipality_name: 'Toronto', id_community: 7, id_municipality: 10343, coordinate: { lat: 43.6, lon: -79.4 } }] });
  if (p === '/stats/trend/summary') return ok({ filter_active: { community_name: 'Niagara' }, current: {} });
  if (p === '/stats/trend/chart') return ok({ chart: [{ period: '2026-12', list_count: '43', rent_listing_count: '141' }] });
  if (p === '/user/watch/list') return ok({ houselist: b.list_type === 2 ? ALL.slice((b.page - 1) * 20, b.page * 20).slice(0, Math.max(0, 110 - (b.page - 1) * 20)) : [] });
  if (p === '/user/watchlist/list') return ok([{ id: 1, name: 'Default', meta: { junk: 1 }, watched_count: 1 }]);
  if (p === '/user/watchlist/listings') return ok({ houseList: [{ ...ALL[0], data_source_text: '<style>' }] });
  return ok({});
};
fs.writeFileSync(path.join(DIR, 'session.json'), JSON.stringify({ token: 't', userId: 1, user: { name: 'T' }, secret: { secret_key: 'k', is_encrypted: 0 } }));
fs.writeFileSync(path.join(DIR, 'bundle.json'), JSON.stringify({ clientVersion: '1', apiSalt: 'abcdefgh', fetched_at: new Date().toISOString() }));
const tools = {};
for (const f of ['session_tool', 'find', 'listing', 'market', 'account', 'tracking']) require(`../src/tools/${f}`).register({ registerTool: (n, _d, fn) => { tools[n] = fn; } }, 'ON');
const { defaults } = require('../src/config');
async function run(name, args = {}) {
  srv.calls.length = 0; srv.peak = 0;
  const t = Date.now(), r = await tools[name](args);
  return { ...JSON.parse(r.content[0].text), ms: Date.now() - t, sent: srv.calls.length };
}
const settle = () => new Promise(r => setTimeout(r, 0)).then(() => { defaults.spacingMs = 0; }); // most tests skip pacing
const Q = { bounds: B, price_min: 2500, price_max: 3200, beds_min: 1, beds_max: 2 };

test('a full 356-match search is complete, exact and quick, with real pacing on', async () => {
  const r = await run('search_listings', { ...Q, limit: 600, sort: 'price_asc' });
  assert.equal(r.matches, N); assert.equal(r.listings.length, N);
  assert.deepEqual(r.listings.map(x => x.price), ALL.map(x => x.price_int).sort((a, b) => a - b));
  assert.ok(srv.peak <= 6, `at most 6 at once, saw ${srv.peak}`);
  assert.ok(r.ms < 2500, `${r.ms} ms`);
  console.log(`# full search ${r.ms} ms, ${r.sent} calls (was 27,900 ms on the live server)`);
});
test('asking again is instant', async () => {
  const r = await run('search_listings', { ...Q, limit: 600, sort: 'price_asc' });
  assert.equal(r.sent, 0); assert.ok(r.ms < 60, `${r.ms} ms`);
  console.log(`# same search again ${r.ms} ms`);
  await settle();
});
test('a short sorted search is sorted over everything, not one page', async () => {
  const r = await run('search_listings', { ...Q, limit: 5, sort: 'price_asc' });
  assert.equal(r.listings[0].price, Math.min(...ALL.map(x => x.price_int)));
});
test('changing a filter reuses what was just loaded', async () => {
  const r = await run('search_listings', { ...Q, limit: 600, den: 'no' });
  assert.equal(r.sent, 1); assert.equal(r.listings.length, N / 2);
});
test('a huge search still gives the newest first', async () => {
  const r = await run('search_listings', { ...Q, price_min: 1, limit: 50 });
  assert.equal(r.matches, 5000); assert.deepEqual(r.listings.map(x => x.days_on_market), Array.from({ length: 50 }, (_, i) => i));
});
test('the default search is two round trips at most', async () => {
  const r = await run('search_listings', { ...Q });
  assert.equal(r.listings.length, 50); assert.ok(r.ms < 2 * LAG + 150, `${r.ms} ms`);
  assert.deepEqual(r.listings.map(x => x.days_on_market), Array.from({ length: 50 }, (_, i) => i));
});
test('tags mark listings without dropping the rest; den and parking are right', async () => {
  const r = await run('search_listings', { ...Q, limit: 600, den: 'yes', tags: ['gas stove'] });
  assert.equal(r.listings.length, N / 2); assert.ok(r.listings.every(x => x.beds === '1+1'));
  assert.equal(r.listings.filter(x => x.tags.includes('gas stove')).length, 2);
  assert.equal(r.listings.find(x => x.id === 'L3').parking, 1);
});
test('full details go one at a time and never hold up a search', async () => {
  const slow = tools.get_listings({ ids: Array.from({ length: 12 }, (_, i) => `L${i}`), detail: true });
  const t = Date.now();
  await tools.search_listings({ ...Q, limit: 7, sqft_min: 1 });
  assert.ok(Date.now() - t < 2 * LAG + 200, `search took ${Date.now() - t} ms`);
  const r = JSON.parse((await slow).content[0].text);
  assert.equal(r.listings.length, 12); assert.equal(r.listings[0].description, 'Gas range'); assert.equal(srv.detailPeak, 1);
  assert.equal((await run('get_listings', { ids: ['L1', 'L2'], detail: true })).sent, 0);
});
test('listing_trend counts each month, inside the box only', async () => {
  const r = await run('listing_trend', { bounds: B, months: 13 });
  assert.equal(r.monthly.length, 13);
  for (const m of r.monthly) { const [y, mo] = m.month.split('-'); assert.equal(m.count, perDay * new Date(Date.UTC(y, mo, 0)).getUTCDate(), m.month); }
  assert.ok('vs_year_before_pct' in r.monthly[12]);
  console.log(`# 13-month trend ${r.ms} ms`);
});
test('leased homes come latest first, not quickest first', async () => {
  srv.gone = true;
  const r = await run('search_listings', { bounds: B, price_min: 2, mode: 'leased', limit: 5, fresh: true });
  srv.gone = false;
  assert.deepEqual(r.listings.map(x => x.ended_days_ago), [992, 993, 994, 995, 996]);
});
test('King West is in Toronto, for search and for stats', async () => {
  assert.match((await run('search_listings', { where: 'King West', limit: 2 })).area, /King West, Toronto/);
  const m = await run('market_stats', { place: 'King West' });
  assert.equal(m.place, 'Niagara'); assert.match(m.note, /part of Niagara/); assert.equal(m.monthly.length, 1);
});
test('comparables fall back to a nearby search', async () => {
  const r = await run('get_comparables', { id: 'L2' });
  assert.ok(r.comparables.length > 0 && r.comparables.every(x => x.id !== 'L2')); assert.match(r.note, /same bedrooms/);
});
test('price growth for one city is a single table', async () => {
  assert.equal((await run('market_stats', { kind: 'price_growth', place: 'Niagara' })).tables[0].rows.length, 1);
});
test('big stats tables are trimmed', async () => {
  const r = await run('market_stats', { kind: 'rent_ratio' });
  assert.equal(r.tables[0].rows.length, 25); assert.equal(r.tables[0].rows_total, 943);
});
test('my_saved returns every watched home and clean watchlists', async () => {
  const r = await run('my_saved', { kind: 'watched', all: true, list_type: 'rent' });
  assert.equal(r.watched.length, 110);
  const w = await run('my_saved', { kind: 'watchlists' });
  assert.equal(w.watchlists[0].listings[0].address, '0 - 1 Test St'); assert.doesNotMatch(JSON.stringify(w), /style|junk/);
});
test('one bad gateway does not stop the server; a refusal pauses, then lifts by itself', async () => {
  srv.status = 502;
  assert.match((await run('market_stats', { kind: 'price_growth' })).error, /Server error/);
  srv.status = 200;
  assert.ok((await run('market_stats', { kind: 'price_growth' })).kind);
  srv.status = 429;
  assert.match((await run('get_photos', { id: 'L9' })).error, /30 minutes/);
  srv.status = 200;
  const r = await run('get_photos', { id: 'L9' });
  assert.match(r.error, /Trying again in/); assert.equal(r.sent, 0);
  const real = Date.now; Date.now = () => real() + 31 * 60e3;
  try { assert.equal((await run('get_photos', { id: 'L9' })).error, undefined); } finally { Date.now = real; }
});
