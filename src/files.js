// files.js — download links for CSVs on the hosted server: /files/<account>/<name>?e=<expiry>&s=<signature>.
// The link itself is the permission (24 hours), so it opens in any browser. Locally, tools return the path.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { paths, userDir } = require('./config');
const { uid } = require('./context');
const vault = require('./vault');

const LINK_MS = 24 * 3600e3, KEEP_MS = 7 * 24 * 3600e3;
const KEY_FILE = path.join(paths.data, 'files.key');
let base = null;
let key = null;
// Hosted, the link-signing key is derived from the vault master, so there is no key file on the volume.
// Locally, fall back to a random key file as before.
const sign = s => {
  if (vault.isOn()) return crypto.createHmac('sha256', vault.mac('file-links', 'v1')).update(s).digest('base64url');
  if (!key) { try { key = fs.readFileSync(KEY_FILE); } catch { key = crypto.randomBytes(32); fs.writeFileSync(KEY_FILE, key, { mode: 0o600 }); } }
  return crypto.createHmac('sha256', key).update(s).digest('base64url');
};

/** What to hand back for an export: a link when hosted, else the path. */
function fileRef(file) {
  if (!base || !uid()) return file;
  const at = `${uid()}/${path.basename(file)}`, e = Date.now() + LINK_MS;
  return `${base}/files/${at}?e=${e}&s=${sign(`${at}|${e}`)}`;
}

/** Drop exports older than a week. */
function tidyExports() {
  for (const f of fs.readdirSync(paths.exports)) {
    const p = path.join(paths.exports, f);
    try { if (Date.now() - fs.statSync(p).mtimeMs > KEEP_MS) fs.unlinkSync(p); } catch { /* gone */ }
  }
}

function mountFiles(app, publicUrl) {
  base = publicUrl;
  app.get('/files/:id/:name', (req, res) => {
    const { id, name } = req.params, e = String(req.query.e || ''), got = Buffer.from(String(req.query.s || ''));
    const want = Buffer.from(sign(`${id}/${name}|${e}`));
    const okName = /^[a-f0-9]{24}$/.test(id) && /^[\w.-]+\.csv$/.test(name) && !name.includes('..');
    if (!okName || got.length !== want.length || !crypto.timingSafeEqual(got, want) || Number(e) < Date.now()) return res.status(404).send('This link has expired.');
    res.set('Cache-Control', 'private, no-store');
    res.download(path.join(userDir(id), 'exports', name), name, err => { if (err && !res.headersSent) res.status(404).send('This file is gone.'); });
  });
}

module.exports = { fileRef, mountFiles, tidyExports };
