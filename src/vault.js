// vault.js — encryption at rest for the hosted server.
//
// One master key comes from the SESSION_KEY environment variable, which lives on the service (Railway),
// NOT on the data volume. Everything written to the volume that holds a secret or personal detail — your
// HouseSigma session token, your name and email, the OAuth state — is sealed with a key derived from it.
// So a stolen copy of the disk (a leaked backup, a volume snapshot) is useless on its own: no key, no data.
//
// AES-256-GCM, so tampering is detected, not just hidden. Sub-keys are derived per file with HKDF, and the
// file name is mixed in as associated data, so a sealed file can't be decrypted under a different name.
//
// The vault is OFF unless initVault() is called (only the hosted entrypoint does). Locally and in tests
// nothing is sealed, so plain JSON on disk keeps working.
'use strict';
const crypto = require('crypto');

const MAGIC = 'v1';
let master = null;       // Buffer(32) when hosted, else null
let enabled = false;

/** Turn the vault on from SESSION_KEY. Refuses to run without a real key, so we never "encrypt" with nothing. */
function initVault(raw) {
  raw = raw ?? process.env.SESSION_KEY ?? '';
  if (!raw || raw.includes('${{')) throw new Error('SESSION_KEY is missing or unresolved — set a 32+ character secret on the service before deploying.');
  if (String(raw).length < 32) throw new Error('SESSION_KEY is too short — use at least 32 characters.');
  master = crypto.createHash('sha256').update('hs-mcp-master:' + raw).digest(); // 32 bytes
  enabled = true;
  return { enabled };
}

const isOn = () => enabled;

/** A 32-byte sub-key for a named purpose, via HKDF. Deterministic, so the same purpose always unlocks its data. */
function subkey(purpose) {
  return Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), Buffer.from('hs-mcp:' + purpose), 32));
}

function sealWith(key, plaintext, aad = '') {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(Buffer.from(String(plaintext), 'utf8')), c.final()]);
  return [MAGIC, iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}

function openWith(key, blob, aad = '') {
  const [m, ivb, tagb, ctb] = String(blob).split('.');
  if (m !== MAGIC || !ivb || !tagb || ctb === undefined) throw new Error('not a sealed blob');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivb, 'base64'));
  if (aad) d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(tagb, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ctb, 'base64')), d.final()]).toString('utf8');
}

/** Seal/open data at rest. purpose doubles as the associated-data tag (pass the file name). */
const seal = (purpose, plaintext, aad = purpose) => sealWith(subkey('data:' + purpose), plaintext, aad);
const open = (purpose, blob, aad = purpose) => openWith(subkey('data:' + purpose), blob, aad);

/** Looks sealed? (so readers can tell a migrated plaintext file from a sealed one). */
const looksSealed = s => typeof s === 'string' && s.startsWith(MAGIC + '.');

/** Stable keyed fingerprint, e.g. for signing download links without a separate key file on disk. */
const mac = (purpose, value) => crypto.createHmac('sha256', subkey('mac:' + purpose)).update(String(value)).digest();

module.exports = { initVault, isOn, seal, open, looksSealed, mac, subkey };
