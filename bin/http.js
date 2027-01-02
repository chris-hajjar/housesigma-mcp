#!/usr/bin/env node
// http entry — Streamable HTTP for remote hosting (Railway or any always-on box). Stateless: one MCP server per request.
//
//   PORT            default 8787 (Railway sets this)
//   PUBLIC_URL      https://your-host (no trailing slash). On Railway, RAILWAY_PUBLIC_DOMAIN is used if unset.
//   HS_ALLOWED_ACCOUNTS  who may connect: "*" (any HouseSigma account) or emails, comma-separated. See src/auth.js.
//   MCP_BEARER      optional. Fixed token for headless clients: Authorization: Bearer <MCP_BEARER>
//   MCP_BEARER_ACCOUNT   the HouseSigma email that token acts as.
//   HS_DATA_DIR     where data/ lives. Point it at a persistent volume (e.g. /data).
//
// claude.ai / Claude Desktop: add a custom connector with URL  <PUBLIC_URL>/mcp  and click Connect.
// Claude Code:  claude mcp add --transport http housesigma <PUBLIC_URL>/mcp   (OAuth), or add
//               --header "Authorization: Bearer <MCP_BEARER>" to skip sign-in.
'use strict';
const express = require('express');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } = require('@modelcontextprotocol/sdk/server/auth/router.js');
const { requireBearerAuth } = require('@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js');
const { buildServer } = require('../src/server');
const { initVault } = require('../src/vault');
const { migrateAtRest } = require('../src/store');
const { createAuth } = require('../src/auth');
const { withUser } = require('../src/context');
const { mountFiles } = require('../src/files');
const { getBundle } = require('../src/hs/bundle');

const PORT = Number(process.env.PORT || 8787);
const BEARER = process.env.MCP_BEARER || undefined;
const PUBLIC_URL = (process.env.PUBLIC_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${PORT}`)).replace(/\/+$/, '');

const baseUrl = new URL(PUBLIC_URL);
const mcpUrl = new URL('/mcp', baseUrl);
initVault(); // seal data at rest with SESSION_KEY before anything touches the volume
const { provider, loginHandler } = createAuth({
  allowed: process.env.HS_ALLOWED_ACCOUNTS, bearer: BEARER, bearerAccount: process.env.MCP_BEARER_ACCOUNT,
});
migrateAtRest(); // retire any plaintext left from before encryption was on

const app = express();
app.set('trust proxy', 1); // Railway / any single reverse proxy: real client IP for rate limits
app.disable('x-powered-by');
app.use((_req, res, next) => { // sign-in pages must not be framed, cached, or leak their address
  res.set({
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    // No Content-Security-Policy here: a strict one can interfere with in-app webview OAuth handoff. The
    // sign-in page carries no scripts, so CSP added little. Revisit with a scoped policy if needed.
  });
  next();
});

app.get('/health', (_req, res) => res.json({ ok: true }));

// OAuth: /.well-known/oauth-authorization-server, /.well-known/oauth-protected-resource/mcp,
// /authorize (shows the HouseSigma sign-in page), /token, /register, /revoke.
app.use(mcpAuthRouter({ provider, issuerUrl: baseUrl, resourceServerUrl: mcpUrl, resourceName: 'HouseSigma MCP' }));
app.post('/login', express.urlencoded({ extended: false, limit: '4kb' }), loginHandler);

mountFiles(app, PUBLIC_URL); // CSV downloads

const auth = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

app.all('/mcp', auth, express.json({ limit: '1mb' }), async (req, res) => {
  try {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = buildServer();
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    await withUser(req.auth.extra.uid, async () => {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
  } catch (e) {
    console.error('request failed:', e);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

getBundle().catch(() => {}); // ready before the first request
app.listen(PORT, () => console.error(`housesigma-mcp listening on ${mcpUrl.href} (port ${PORT})${BEARER ? ' · static bearer enabled' : ''}`));
