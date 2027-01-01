// account.js — my_saved (read your account data), update_watchlist (write to your own account).
'use strict';
const { z } = require('zod');
const { withApi, normRow, maybeCsv, hiddenNote } = require('./util');

/** Turn every listing anywhere in the answer into a short row, and drop empty or markup-only noise around them. */
function normAny(v) {
  if (Array.isArray(v)) return v.map(normAny);
  if (v && typeof v === 'object') return v.id_listing && ('list_status' in v || 'address' in v) ? normRow(v) : Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'meta').map(([k, x]) => [k, normAny(x)]));
  return v;
}
const rowsIn = v => { const acc = []; (function walk(o) { if (Array.isArray(o)) { o.forEach(walk); return; } if (o && typeof o === 'object') { if ((o.id || o.id_listing) && o.url) { acc.push(o); return; } Object.values(o).forEach(walk); } })(v); return acc; };

function register(server) {
  server.registerTool('my_saved', {
    title: 'My saved',
    description: 'Your saved things on HouseSigma: watchlists, watched listings, watched areas (polygons), saved filters, recently viewed, notes.',
    inputSchema: {
      kind: z.enum(['watchlists', 'watched', 'polygons', 'filters', 'recent', 'notes', 'all']).optional().describe('Default all.'),
      list_type: z.enum(['rent', 'sale']).optional().describe('For watched/watchlist listings. Default both.'),
      page: z.number().int().min(1).optional().describe('Page (20 per page) for watched / watchlist listings / polygons. Default 1.'),
      all: z.boolean().optional().describe('Every page of watched listings, not just one.'),
      csv: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (p) => withApi(async api => {
    if (api.anonymous) throw new Error('my_saved needs a signed-in session. Run login.');
    const kind = p.kind || 'all';
    const want = k => kind === 'all' || kind === k;
    const lt = p.list_type === 'rent' ? [2] : p.list_type === 'sale' ? [1] : [1, 2];
    const out = {};
    const safe = async (k, fn) => { try { out[k] = normAny(await fn()); } catch (e) { out[k] = { error: e.message }; } };
    const listOf = d => d.houselist || d.houseList || d.list || [];
    /** One page, or with all:true every page (20 per page), without repeats. */
    const pages = async (path, body) => {
      if (!p.all) return listOf(await api.post(path, { ...body, page: p.page || 1 }));
      const seen = new Map();
      for (let from = 1; from < 50; from += 5) {
        const got = await Promise.all([0, 1, 2, 3, 4].map(i => api.post(path, { ...body, page: from + i }).then(listOf)));
        const before = seen.size;
        got.flat().forEach(r => seen.set(r.id_listing, r));
        if (seen.size === before || got.some(g => g.length < 20)) break;
      }
      return [...seen.values()];
    };
    const jobs = {
      watchlists: async () => {
        const lists = await api.post('/user/watchlist/list', {});
        const arr = Array.isArray(lists) ? lists : (lists.list || lists.watchlists || lists.data || lists);
        if (!Array.isArray(arr)) return arr;
        return Promise.all(arr.map(async w => {
          const id = w.id_user_watchlist || w.id;
          const head = { id, name: w.name, count: w.watched_count };
          if (!id) return head;
          try { return { ...head, listings: await pages('/user/watchlist/listings', { id_user_watchlist: id, ...(p.list_type ? { list_type: lt[0] } : {}) }) }; } catch (e) { return { ...head, error: e.message }; }
        }));
      },
      watched: async () => { // a list_type array returns nothing: ask for each and merge
        const got = (await Promise.all(lt.map(t => pages('/user/watch/list', { list_type: t })))).flat();
        return [...new Map(got.map(r => [r.id_listing, r])).values()];
      },
      polygons: () => api.post('/user/watch_polygon/list', { page: p.page || 1 }),
      filters: async () => Object.fromEntries(await Promise.all(['For-Lease', 'For-Sale', 'Precon'].map(async c => [c, await api.post('/user/mapfilter/list', { category: c }).catch(e => ({ error: e.message }))]))),
      recent: () => api.post('/user/recent/viewed', {}),
      notes: () => api.post('/user/note/list', {}),
    };
    await Promise.all(Object.entries(jobs).filter(([k]) => want(k)).map(([k, fn]) => safe(k, fn)));
    const rows = rowsIn(out);
    const note = hiddenNote(rows);
    if (note) out.note = note;
    return maybeCsv(out, rows, p, 'my_saved', kind);
  }));

  server.registerTool('update_watchlist', {
    title: 'Update watchlist',
    description: 'Watch or unwatch a listing, add or remove it from one of your watchlists, or add a private note. Your own account only.',
    inputSchema: {
      action: z.enum(['watch', 'unwatch', 'add_to_list', 'remove_from_list', 'note']),
      id: z.string().describe('id_listing.'),
      watchlist_id: z.union([z.string(), z.number()]).optional().describe('id_user_watchlist for add_to_list / remove_from_list (see my_saved kind:watchlists).'),
      note: z.string().optional().describe('For action note.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (p) => withApi(async api => {
    if (api.anonymous) throw new Error('update_watchlist needs a signed-in session. Run login.');
    const id = p.id.replace(/.*id_listing=/, '');
    let data;
    switch (p.action) {
      case 'watch': data = await api.post('/user/watch/add', { id_listing: id }); break;
      case 'unwatch': data = await api.post('/user/watch/remove', { id_listing: id }); break;
      case 'add_to_list':
        if (!p.watchlist_id) throw new Error('watchlist_id required');
        data = await api.post('/user/watchlist/update_listings', { id_listing: id, ids_user_watchlist: [p.watchlist_id] }); break;
      case 'remove_from_list':
        if (!p.watchlist_id) throw new Error('watchlist_id required');
        data = await api.post('/user/watchlist/remove_listing', { id_listing: id, id_user_watchlist: p.watchlist_id }); break;
      case 'note':
        if (p.note === undefined) throw new Error('note required');
        data = await api.post('/user/watch/addNote', { id_listing: id, note: p.note }); break;
    }
    return { done: p.action, id, message: data?.message || 'ok' };
  }));
}

module.exports = { register };
