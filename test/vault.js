// test/vault.js — the at-rest encryption itself: key checks, round-trip, tamper and wrong-key detection.
'use strict';
const test = require('node:test'), assert = require('node:assert');
const vault = require('../src/vault');

test('refuses a missing, short, or unresolved key', () => {
  assert.throws(() => vault.initVault(''), /missing|unresolved/i);
  assert.throws(() => vault.initVault('tooshort'), /too short/i);
  assert.throws(() => vault.initVault('a'.repeat(30) + '${{secret(64)}}'), /unresolved/i); // a literal Railway placeholder
});

test('seals, opens, hides the plaintext, and catches tampering', () => {
  vault.initVault('k'.repeat(40));
  const secret = JSON.stringify({ token: 'hs-token-ABC123', email: 'x@y.ca' });
  const blob = vault.seal('session.json', secret);
  assert.ok(vault.looksSealed(blob));
  assert.doesNotMatch(blob, /hs-token-ABC123|x@y\.ca/); // ciphertext reveals nothing
  assert.equal(vault.open('session.json', blob), secret);        // round-trips
  assert.throws(() => vault.open('other.json', blob));           // a different file's key can't open it
  const p = blob.split('.'); const ct = Buffer.from(p[3], 'base64'); ct[0] ^= 1; p[3] = ct.toString('base64');
  assert.throws(() => vault.open('session.json', p.join('.')));  // a flipped byte fails the auth tag
});
