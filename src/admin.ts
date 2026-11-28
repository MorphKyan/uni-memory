import express, { type Router } from 'express';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import type { Config } from './config.js';
import { loadAdminCredentials } from './admin-credentials.js';
import { adminSessions } from './admin-session.js';
import { readAudit } from './audit.js';
import { changeBearer, createBearer, listBearers } from './tokens.js';
import { listOAuthGrants, revokeOAuthGrant } from './oauth-grants.js';
import { AppError } from './validation.js';

export function adminRouter(cfg: Config, pool: Pool, memories: Router) {
  if (!cfg.publicUrl.startsWith('https://')) throw new Error('管理台需要 HTTPS PUBLIC_URL');
  const credentials = loadAdminCredentials(cfg.adminUsername, cfg.adminSecretPath);
  const sessions = adminSessions(pool, credentials, cfg.publicUrl);
  const router = express.Router();
  const api = express.Router();
  const entry = fileURLToPath(new URL('../web/index.html', import.meta.url));
  const assets = fileURLToPath(new URL('../web/assets/', import.meta.url));

  router.use((req, res, next) => {
    if (!req.secure) throw new AppError(403, 'https_required');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    next();
  });
  api.use(sessions.browser, express.json({ limit: '32kb', strict: true }));
  api.get('/session', sessions.inspect);
  api.post('/login', sessions.login);
  api.use(sessions.authorize);
  api.post('/logout', sessions.logout);
  api.get('/audit', async (req, res) => { res.json(await readAudit(pool, req.query)); });
  api.get('/bearers', async (_req, res) => { res.json(await listBearers(pool)); });
  api.post('/bearers', async (req, res) => {
    const work = createBearer(pool, req.body).then(result => {
      res.locals.auditCredential = { target_client_id: result.bearer.client_id, target_token_id: result.bearer.id };
      return result;
    });
    res.locals.auditWork = work;
    res.status(201).json(await work);
  });
  api.post('/bearers/:id/:action', async (req, res) => {
    const work = changeBearer(pool, req.params.id, req.params.action, req.body).then(result => {
      res.locals.auditCredential = { target_client_id: result.bearer.client_id, target_token_id: result.bearer.id };
      return result;
    });
    res.locals.auditWork = work;
    res.json(await work);
  });
  api.get('/oauth-grants', async (_req, res) => { res.json(await listOAuthGrants(pool)); });
  api.post('/oauth-grants/:id/revoke', async (req, res) => {
    const work = revokeOAuthGrant(pool, req.params.id).then(clientId => {
      if (clientId) res.locals.auditCredential = { target_grant_id: req.params.id, target_client_id: clientId };
    });
    res.locals.auditWork = work;
    await work;
    res.status(204).end();
  });
  api.use(memories);
  router.use('/api', api);

  router.use('/assets', express.static(assets, { index: false, redirect: false, immutable: true, maxAge: '1y',
    setHeaders: (res) => { res.removeHeader('Cache-Control'); res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); } }));
  router.get(['/', '/memories', '/clients', '/status', '/audit'], (_req, res) => { res.sendFile(entry); });
  return router;
}
