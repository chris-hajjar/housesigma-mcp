// market.js — market_stats: trend (summary + monthly chart), rent ratio, price growth, demographics.
'use strict';
const { z } = require('zod');
const { withApi, maybeCsv } = require('./util');
const { resolvePlace, resolveBounds, filtersVocab, buildBody, fetchPins, describeArea, searchInput } = require('./find');
const { parseId } = require('./listing');

const STATS_MS = 3600e3; // HouseSigma updates these about once a day

async function placeIds(api, place, province) {
  if (!place) return {};
  if (/^\d+$/.test(String(place))) return { id_municipality: Number(place) };
  let { best } = await resolvePlace(api, String(place), province);
  if (!best) throw new Error(`No place matched "${place}"`);
  if (best.stats) { // a neighbourhood HouseSigma files under one of its own communities
    const name = best.name.split(',')[0], own = (await resolvePlace(api, best.stats, province)).best;
    if (own?.id_municipality) return { id_municipality: own.id_municipality, id_community: own.id_community, name, kind: 'community', note: `HouseSigma counts ${name} as part of ${best.stats}, which covers a larger area.` };
  }
  if (best.id_municipality) return { id_municipality: best.id_municipality, id_community: best.id_community, name: best.name, kind: best.kind };
  // Geocoded neighbourhood (e.g. "Liberty Village, Spadina—Fort York, Toronto, ..."): walk up its parents until HouseSigma knows one.
  for (const part of String(best.name).split(',').map(x => x.trim()).slice(1, 5)) {
    if (!part || /ontario|british columbia|alberta|canada|golden horseshoe/i.test(part)) continue;
    const r = await resolvePlace(api, part, province).catch(() => null);
    const hit = r?.candidates?.find(c => c.kind === 'city' && c.id_municipality && String(c.name).toLowerCase() === part.toLowerCase())
      || r?.candidates?.find(c => c.id_municipality && String(c.name).toLowerCase().includes(part.toLowerCase()));
    if (hit) return { id_municipality: hit.id_municipality, name: `${best.name.split(',')[0]} (stats for ${hit.name.split(',').pop().trim()})`, kind: 'geocoded->municipality' };
  }
  throw new Error(`"${place}" resolved to ${best.name} but no HouseSigma municipality matched; pass a city name or numeric id_municipality.`);
}

function register(server, province) {
  server.registerTool('market_stats', {
    title: 'Market stats',
    description: 'Market numbers for a city or neighbourhood: trend (median price, listings, days on market, monthly series), rent_ratio, price_growth, or demographic around a listing.',
    inputSchema: {
      kind: z.enum(['trend', 'rent_ratio', 'price_growth', 'demographic']).optional().describe('Default trend.'),
      place: z.string().optional().describe('City or community name (resolved via suggest), or a numeric id_municipality. Required for trend.'),
      house_type: z.string().optional().describe('Code like C. or D., or "all" (default).'),
      months: z.number().int().min(1).max(24).optional().describe('trend only: trailing months to return. Default 24, which is all HouseSigma keeps. For counts further back use listing_trend.'),
      top: z.number().int().min(1).max(1000).optional().describe('rent_ratio / price_growth: rows per table. Default 25; csv:true always has all of them.'),
      id: z.string().optional().describe('demographic only: id_listing or URL.'),
      csv: z.boolean().optional().describe('Write the series/table rows to CSV.'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (p) => withApi(async api => {
    const kind = p.kind || 'trend';
    const ht = p.house_type || 'all';
    if (kind === 'trend') {
      if (!p.place) throw new Error('trend needs place');
      const ids = await placeIds(api, p.place, province);
      if (!ids.id_municipality) throw new Error(`Could not resolve a municipality for "${p.place}"`);
      const body = { municipality: ids.id_municipality, house_type: ht };
      if (ids.id_community) body.community = ids.id_community;
      const [summary, chart] = await Promise.all([api.get('/stats/trend/summary', body, STATS_MS), api.get('/stats/trend/chart', body, STATS_MS)]);
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }).slice(0, 7);
      // A month that has only just begun says nothing yet.
      const series = (chart.chart || []).filter(m => !(m.period >= today && (m.rent_listing_count === '-' || Number(m.list_count) < 10))).slice(-(p.months || 24));
      const fa = summary.filter_active || {};
      const numify = o => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, typeof v === 'string' && /^-?[\d,]+(\.\d+)?$/.test(v) ? Number(v.replace(/,/g, '')) : v]));
      const out = { kind, place: [fa.community_name, fa.municipality_name].filter(Boolean).join(', '), property_type: fa.house_type_name, as_of: summary.last_update, now: numify(summary.current), monthly: series.map(numify) };
      if (ids.note) out.note = ids.note;
      if (ids.kind === 'geocoded->municipality') out.note = `${p.place} is not a HouseSigma community; showing ${fa.municipality_name || 'the city'}.`;
      return maybeCsv(out, series, p, 'market_stats', `trend-${summary.filter_active?.municipality_name || ids.id_municipality}`);
    }
    const top = p.top || 25;
    if (kind === 'rent_ratio' || kind === 'price_growth') {
      const base = kind === 'rent_ratio' ? '/stats/rentratio' : '/stats/pricegrowth';
      const ids = await placeIds(api, p.place, province);
      const d = ids.id_municipality ? await api.get(`${base}/city`, { house_type: ht, id_municipality: ids.id_municipality }, STATS_MS) : await api.get(base, { house_type: ht }, STATS_MS);
      const tables = [].concat(d.report_data || []).map(t => ({ title: t.title, public: t.public, rows: t.data }));
      const rows = tables.flatMap(t => (Array.isArray(t.rows) ? t.rows.map(r => ({ table: t.title, ...r })) : []));
      const out = { kind, scope: ids.id_municipality ? `communities of ${ids.name || ids.id_municipality}` : 'cities in province', period: d.report_period || null, house_type: d.filter_active?.house_type_name, tables: tables.map(t => (Array.isArray(t.rows) && t.rows.length > top ? { ...t, rows: t.rows.slice(0, top), rows_total: t.rows.length } : t)) };
      return maybeCsv(out, rows, p, 'market_stats', `${kind}-${ids.name || 'province'}`);
    }
    if (!p.id) throw new Error('demographic needs id (a listing)');
    const pid = parseId(p.id);
    const d = await api.post('/stats/demographic', { id_listing: typeof pid === 'string' ? pid : '' });
    return d.demographic ? { kind, dauid: d.dauid, demographic: d.demographic } : { kind, note: 'HouseSigma has no demographic data for this listing.' };
  }));

  server.registerTool('listing_trend', {
    title: 'Listing trend',
    description: 'How many homes matching your filters leased (or sold) each month, for seasonality and year-over-year questions: "how much slower is December for 2-beds at $2.5-3.2k in King West?". Takes the same place and filters as search_listings. Counts only, no prices.',
    inputSchema: {
      where: searchInput.where, bounds: searchInput.bounds, radius_km: searchInput.radius_km, polygon_id: searchInput.polygon_id,
      mode: z.enum(['leased', 'sold', 'delisted']).optional().describe('Default leased.'),
      months: z.number().int().min(1).max(60).optional().describe('Full months back from now. Default 13. Up to about 13 is quick; each month after that adds a second.'),
      house_types: searchInput.house_types, price_min: searchInput.price_min, price_max: searchInput.price_max,
      beds_min: searchInput.beds_min, beds_max: searchInput.beds_max, baths_min: searchInput.baths_min, parking_min: searchInput.parking_min,
      sqft_min: searchInput.sqft_min, sqft_max: searchInput.sqft_max, keywords: searchInput.keywords, csv: searchInput.csv,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (p) => withApi(async api => {
    const mode = p.mode || 'leased', months = p.months || 13;
    const [{ bounds, resolved }, vocab] = await Promise.all([resolveBounds(api, p, province), filtersVocab(api).catch(() => null)]);
    if (!bounds) throw new Error('Give an area, not a single listing.');
    const body = buildBody({ ...p, mode, period: '30d' }, bounds, vocab);
    const field = mode === 'delisted' ? 'de_list_days' : 'sold_days';
    // HouseSigma answers "in the last N days": ask from the first of each month to today, then take differences.
    const [y, m, d] = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }).split('-').map(Number);
    const today = Date.UTC(y, m - 1, d);
    const starts = Array.from({ length: months + 1 }, (_, i) => Date.UTC(y, m - 1 - i, 1)); // this month first
    const totals = await Promise.all(starts.map(async s => {
      const days = Math.round((today - s) / 86400e3);
      if (!days) return 0; // the 1st: nothing before today
      const q = { ...body, [field]: days };
      return api.cached(`trend:${JSON.stringify(q)}`, 6 * 3600e3, async () => (await fetchPins(api, q, bounds)).count);
    }));
    const monthly = starts.slice(1).map((s, i) => ({ month: new Date(s).toISOString().slice(0, 7), count: Math.max(0, totals[i + 1] - totals[i]) })).reverse();
    const avg = monthly.reduce((a, r) => a + r.count, 0) / monthly.length;
    for (const [i, r] of monthly.entries()) {
      r.vs_average_pct = avg ? Math.round((r.count / avg - 1) * 100) : undefined;
      const before = monthly[i - 12];
      if (before?.count) r.vs_year_before_pct = Math.round((r.count / before.count - 1) * 100);
    }
    const by = [...monthly].sort((a, b) => a.count - b.count);
    return maybeCsv({
      area: describeArea({ resolved }, p), mode, average_per_month: Math.round(avg), slowest: by[0], busiest: by.at(-1), this_month_so_far: totals[0], monthly,
      note: 'Counts from the HouseSigma map. The same home can be listed by two boards, so use these to compare months more than as exact totals.',
    }, monthly, p, 'listing_trend', p.where || 'area');
  }));
}

module.exports = { register };
