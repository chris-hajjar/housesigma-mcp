// store.js — tiny JSON-file persistence inside data/: listing detail cache, tracked searches, snapshots.
// When the vault is on (hosted), every file written here is sealed at rest; reads open a sealed file, and
// fall back to plain JSON so files written before encryption was turned on keep working (and re-seal on the
// next write). Writes are atomic (temp file + rename) and owner-only (0600).
'use strict';
const fs = require('fs');
const path = require('path');
const { paths, defaults } = require('./config');
const vault = require('./vault');

function readJson(file, fallback) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return fallback; }
  if (vault.isOn() && vault.looksSealed(raw)) {
    try { return JSON.parse(vault.open(path.basename(file), raw)); } catch { return fallback; }
  }
  try { return JSON.parse(raw); } catch { return fallback; } // legacy plaintext (migrates on next write)
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(obj, null, 2);
  const out = vault.isOn() ? vault.seal(path.basename(file), text) : text;
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, out, { mode: 0o600 });
  fs.renameSync(tmp, file); // atomic: a reader never sees a half-written file
}
function safeName(s) { return String(s).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80); }

// ---- listing detail cache ----
const listings = {
  file: id => path.join(paths.listings, `${safeName(id)}.json`),
  get(id, { maxAgeMs = defaults.listingCacheMs } = {}) {
    const rec = readJson(this.file(id), null);
    if (!rec?.fetched_at) return null;
    if (Date.now() - Date.parse(rec.fetched_at) > maxAgeMs) return null;
    return rec;
  },
  put(id, detail) {
    const rec = { id_listing: id, fetched_at: new Date().toISOString(), detail };
    writeJson(this.file(id), rec);
    return rec;
  },
  ids() {
    try { return fs.readdirSync(paths.listings).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)); } catch { return []; }
  },
};

// ---- tracked searches ----
const searches = {
  all() { return readJson(paths.searches, {}); },
  get(name) { return this.all()[name] || null; },
  save(name, query) {
    const all = this.all();
    all[name] = { name, query, created_at: all[name]?.created_at || new Date().toISOString(), updated_at: new Date().toISOString() };
    writeJson(paths.searches, all);
    return all[name];
  },
  remove(name) {
    const all = this.all();
    const existed = !!all[name];
    delete all[name];
    writeJson(paths.searches, all);
    try { fs.unlinkSync(snapshots.file(name)); } catch { /* none */ }
    return existed;
  },
};

// ---- snapshots (last result set per tracked search, keyed by id_listing) ----
const snapshots = {
  file: name => path.join(paths.snapshots, `${safeName(name)}.json`),
  get(name) { return readJson(this.file(name), null); },
  put(name, rows) {
    const byId = {};
    for (const r of rows) byId[r.id || r.id_listing] = r;
    const rec = { name, at: new Date().toISOString(), count: rows.length, rows: byId };
    writeJson(this.file(name), rec);
    return rec;
  },
};

/** Rewrite a plaintext file as a sealed one (no-op if already sealed or vault off). */
function resealFile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!vault.isOn() || vault.looksSealed(raw)) return;
    writeJson(file, JSON.parse(raw)); // atomic reseal
  } catch { /* gone or not json */ }
}

/** One-time-ish cleanup at startup (hosted): retire legacy plaintext and seal anything left in the clear. */
function migrateAtRest() {
  if (!vault.isOn()) return;
  // The single-account era left files at the data root; their data now lives under the owner's user dir.
  for (const f of ['session.json', 'searches.json', 'pulls.json', 'files.key']) {
    try { fs.rmSync(path.join(paths.data, f)); } catch { /* none */ }
  }
  try { fs.rmSync(path.join(paths.data, 'snapshots'), { recursive: true, force: true }); } catch { /* none */ }
  resealFile(path.join(paths.data, 'oauth.json'));
  let ids = []; try { ids = fs.readdirSync(path.join(paths.data, 'users')); } catch { /* none */ }
  for (const id of ids) {
    const u = path.join(paths.data, 'users', id);
    for (const f of ['session.json', 'searches.json', 'pulls.json']) resealFile(path.join(u, f));
    for (const sub of ['snapshots', 'listings']) {
      let fl = []; try { fl = fs.readdirSync(path.join(u, sub)); } catch { /* none */ }
      for (const x of fl) if (x.endsWith('.json')) resealFile(path.join(u, sub, x));
    }
  }
}

module.exports = { listings, searches, snapshots, readJson, writeJson, resealFile, migrateAtRest };
