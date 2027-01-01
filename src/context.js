// context.js — whose request this is. Hosted, every request runs inside withUser(uid, fn); files, sessions,
// pacing and pulls all key off uid(). Locally (stdio) there is no user and everything stays in data/.
'use strict';
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();
const uid = () => als.getStore() || '';
const withUser = (id, fn) => als.run(id, fn);
/** One value per user, e.g. const s = perUser(() => ({ n: 0 })); s().n++ */
function perUser(init) {
  const m = new Map();
  return () => { const k = uid(); if (!m.has(k)) m.set(k, init()); return m.get(k); };
}
module.exports = { uid, withUser, perUser };
