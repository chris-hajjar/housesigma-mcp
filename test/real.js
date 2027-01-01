// test/real.js — the tools against the real HouseSigma with the saved session in HS_DATA_DIR. Read-only.
// Prints only timings and counts, never listings or account details. Run: node test/real.js
'use strict';
const fs = require('fs'), path = require('path');
const { paths } = require('../src/config');
const { withUser } = require('../src/context');
const { createAuth } = require('../src/auth');
createAuth({ allowed: '*' }); // runs the upgrade from the single-account version, as the server does
const ids = fs.existsSync(path.join(paths.data, 'users')) ? fs.readdirSync(path.join(paths.data, 'users')) : [];
const id = ids.find(x => fs.existsSync(path.join(paths.data, 'users', x, 'session.json')));
const tools = {};
for (const f of ['session_tool', 'find', 'listing', 'market', 'account', 'tracking']) require(`../src/tools/${f}`).register({ registerTool: (n, _d, fn) => { tools[n] = fn; } }, 'ON');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function step(label, name, args, show) {
  await wait(1500); // let the burst refill, as between questions
  const t = Date.now();
  let j; try { j = JSON.parse((await tools[name](args)).content[0].text); } catch (e) { j = { error: e.message }; }
  let s; try { s = j.error ? `ERROR ${j.error}` : show(j); } catch (e) { s = `BAD ANSWER ${e.message}`; }
  console.log(`REAL ${label}: ${Date.now() - t} ms | ${s}`);
  return j;
}
async function main() {
  console.log(`REAL running ${id ? 'with the saved session' : 'anonymously (no saved session here)'}`);
  const api = (p, b = {}) => tools.call_api({ path: p, body: b }).then(r => JSON.parse(r.content[0].text).data);
  const shape = (v, d = 0) => Array.isArray(v) ? `[${v.length}]${v.length && d < 4 ? shape(v[0], d + 1) : ''}` : v && typeof v === 'object' ? `{${Object.entries(v).slice(0, 14).map(([k, x]) => k + (d < 4 ? ':' + shape(x, d + 1) : '')).join(',')}}` : typeof v;
  const g = async u => { const r = await fetch('https://housesigma.com' + u, { headers: { 'User-Agent': require('../src/config').defaults.userAgent } }); return r.text(); };
  const html = await g('/on/');
  const main = (html.match(/src="(\/assets\/index\.[^"]+\.js)"/) || [])[1];
  const js = await g(main);
  const deps = [...new Set([...js.matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)].map(m => m[1]))];
  console.log(`REAL main ${main} size ${js.length} deps ${deps.slice(0, 30).join(' ')}`);
  for (const [n, t] of [[main, js], ...await Promise.all(deps.slice(0, 30).map(async d => [d, await g('/assets/' + d)]))]) for (const k of ['Client-Version', 'apiSalt', 'needSignApi', 'listing/info/detail_v2', 'PUBLIC KEY']) { let at = -1, c = 0; while ((at = t.indexOf(k, at + 1)) >= 0 && c++ < 2) console.log(`REAL found ${n} ${k} => ${t.slice(Math.max(0, at - 40), at + 90).replace(/\s/g, ' ')}`); }
  const growth = await api('/stats/pricegrowth/city', { house_type: 'all', id_municipality: 10343 }), prov = await api('/stats/pricegrowth', { house_type: 'all' });
  console.log('REAL growth keys ' + Object.keys(growth).join(',') + ' report ' + shape(growth.report_data).slice(0, 500));
  console.log('REAL province keys ' + Object.keys(prov).join(',') + ' report ' + shape(prov.report_data).slice(0, 500));
  const pool = (await tools.search_listings({ bounds: { lat1: 43.634, lon1: -79.432, lat2: 43.662, lon2: -79.385 }, price_min: 2500, price_max: 3200, beds_min: 1, beds_max: 2, limit: 600 }).then(r => JSON.parse(r.content[0].text))).listings.filter(x => !x.hidden).map(x => x.id);
  let at = 100;
  for (const c of [1, 2, 3, 4, 6]) {
    await wait(3000); const ids = pool.slice(at, at += 6), times = [], t = Date.now(); let k = 0;
    await Promise.all(Array.from({ length: c }, async () => { while (k < ids.length) { const id = ids[k++], t1 = Date.now(); await api('/listing/info/detail_v2', { id_listing: id, id_address: '', event_source: '' }); times.push(Date.now() - t1); } }));
    console.log(`REAL detail x${c} at once: 6 in ${Date.now() - t} ms, each ${times.join(' ')}`);
  }
  console.log('REAL diagnostics done'); return;
  const box = { bounds: { lat1: 43.634, lon1: -79.432, lat2: 43.662, lon2: -79.385 }, price_min: 2500, price_max: 3200, beds_min: 1, beds_max: 2 };
  const n = r => `${r.listings.length} of ${r.matches}, hidden ${r.listings.filter(x => x.hidden).length}`;
  await step('login', 'login', {}, r => `signed_in ${r.signed_in}`);
  await step('place', 'suggest_places', { query: 'King West' }, r => r.best.name);
  await step('place from HouseSigma', 'suggest_places', { query: 'Trinity-Bellwoods' }, r => r.best.name);
  await step('filters', 'lookup_filters', {}, r => Object.keys(r).length);
  await step('default search', 'search_listings', { where: 'King West', price_max: 3200 }, n);
  const full = await step('full search', 'search_listings', { ...box, limit: 600, sort: 'price_per_sqft' }, r => `${n(r)}, unique ${new Set(r.listings.map(x => x.id)).size}, out of range ${r.listings.filter(x => x.price < 2500 || x.price > 3200).length}`);
  await step('full search again', 'search_listings', { ...box, limit: 600, sort: 'price_per_sqft' }, n);
  await step('search with tags', 'search_listings', { ...box, limit: 600, den: 'yes', tags: ['gas stove', 'terrace', 'loft'] }, r => `${n(r)}, tagged ${r.listings.filter(x => x.tags.length).length}`);
  await step('newest order', 'search_listings', { ...box, limit: 20 }, r => r.listings.slice(0, 8).map(x => x.days_on_market).join(','));
  await step('leased search', 'search_listings', { where: 'Liberty Village', mode: 'leased', limit: 20 }, n);
  const some = (full.listings || []).filter(x => !x.hidden).map(x => x.id);
  const detail = r => `descriptions ${r.listings.filter(x => x.description).length}, errors ${r.listings.filter(x => x.error).length}`;
  await step('12 full listings', 'get_listings', { ids: some.slice(0, 12), detail: true }, detail);
  await step('30 short listings', 'get_listings', { ids: some.slice(12, 42) }, r => r.listings.length);
  await step('one listing', 'get_listing', { id: some[50], fresh: true }, r => `description ${!!r.listing.description}, history ${r.history.length}`);
  await step('photos', 'get_photos', { id: some[0] }, r => r.photos);
  for (const kind of ['rent', 'sale', 'sold']) await step(`comparables ${kind}`, 'get_comparables', { id: some[0], kind }, r => `${r.comparables.length}, hidden ${r.comparables.filter(x => x.hidden).length}`);
  await step('trend 13 months', 'listing_trend', { where: 'King West', price_min: 2500, price_max: 3200, beds_min: 2, beds_max: 2 }, r => r.monthly.map(m => m.count).join(','));
  await step('market stats', 'market_stats', { place: 'King West', house_type: 'C.', months: 3 }, r => `${r.place}, ${r.monthly.length} months`);
  await step('rent ratio', 'market_stats', { kind: 'rent_ratio' }, r => `${JSON.stringify(r).length} chars`);
  await step('price growth', 'market_stats', { kind: 'price_growth', place: 'Toronto' }, r => r.tables.length);
  console.log('REAL growth shape | ' + shape(await api('/stats/pricegrowth/city', { house_type: 'all', id_municipality: 10343 })));
  console.log('REAL growth province shape | ' + shape(await api('/stats/pricegrowth', { house_type: 'all' })));
  console.log('REAL demographic shape | ' + shape(await api('/stats/demographic', { id_listing: some[0] })));
  await step('demographic', 'market_stats', { kind: 'demographic', id: some[0] }, r => !!r.demographic);
  await step('all watched', 'my_saved', { kind: 'watched', all: true }, r => `${r.watched.length}, hidden ${r.watched.filter(x => x.hidden).length}`);
  await step('everything saved', 'my_saved', {}, r => Object.keys(r).join(','));
  await step('tracked', 'track_search', { action: 'list' }, r => r.tracked.length);
  await step('precon', 'search_listings', { where: 'King West', mode: 'precon', limit: 5 }, n);
  await step('api', 'call_api', { path: '/listing/info/popularity', body: { id_listing: some[0] } }, r => !!r.data);
  console.log('REAL done');
}
if (!id) process.env.HS_ALLOW_ANON = '1';
withUser(id || '', main).catch(e => console.log('REAL failed', e.message));
