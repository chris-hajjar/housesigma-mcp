// session_tool.js — login, call_api.
'use strict';
const { z } = require('zod');
const { getSession, clear } = require('../hs/session');
const { uid } = require('../context');
const { getBundle } = require('../hs/bundle');
const { json, jsonError, withApi } = require('./util');

const BLOCKED = ['/auth/', '/user/profile', '/user/signup', '/user/join', '/user/forget', '/user/sell', '/user/buy', '/user/contact', '/user/questionnaire', '/user/tour', '/user/agent', '/user/myagent', '/init/'];

function register(server) {
  server.registerTool('login', {
    title: 'Login',
    description: 'Sign in to HouseSigma. On your own computer this opens Chrome, or takes access_token. When hosted, you sign in by connecting the connector; here it shows who is signed in, and force:true signs out.',
    inputSchema: {
      access_token: z.string().optional().describe('Token copied from the browser, to skip the login window.'),
      force: z.boolean().optional().describe('Sign in again even if a session is saved.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async (p) => {
    // Hosted: signing in happens when the connector is connected, so this only reports, or signs out.
    if (uid()) {
      if (p.force) { clear(); return json({ signed_in: false, tell_user: 'Signed out. Reconnect the HouseSigma connector to sign in again, with this or another account.' }); }
      try { const s = await getSession(); return json({ signed_in: true, as: [s.user?.name, s.user?.email].filter(Boolean).join(' · '), province: s.province }); }
      catch { return json({ signed_in: false, tell_user: 'Reconnect the HouseSigma connector and sign in again.' }); }
    }
    try {
      const s = await getSession({ force: !!p.force, access_token: p.access_token, interactive: true });
      const b = await getBundle();
      return json({
        signed_in: true,
        as: s.user ? [s.user.name, s.user.email].filter(Boolean).join(' <').concat(s.user.email ? '>' : '') : 'unknown',
        province: s.province,
        session: s.source === 'login' ? 'new' : 'saved',
        renews_by: s.secret?.expired_at ? new Date(s.secret.expired_at * 1000).toISOString().slice(0, 10) : undefined,
        app_version: b.clientVersion,
      });
    } catch (e) { return jsonError({ signed_in: false, error: e.message }); }
  });

  server.registerTool('call_api', {
    title: 'Call API (advanced)',
    description: 'Advanced: call any HouseSigma API path directly. Signing and encryption are handled. Account and sign-in endpoints are refused.',
    inputSchema: {
      path: z.string().regex(/^\/[a-z0-9_\/\-]+$/i).describe('Path after /bkv2/api, e.g. /listing/nearby/sold'),
      body: z.record(z.any()).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (p) => {
    if (BLOCKED.some(b => p.path.startsWith(b))) return jsonError({ error: `${p.path} is an account or sign-in endpoint and is not allowed here.` });
    return withApi(async api => ({ path: p.path, data: await api.post(p.path, p.body || {}) }));
  });
}

module.exports = { register };
