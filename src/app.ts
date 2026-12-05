import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { fileURLToPath } from 'node:url';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, validateHostHeader } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Pool } from 'pg';
import type Provider from 'oidc-provider';
import type { Config } from './config.js';
import { authentication, bearerChallenge, InsufficientScope } from './auth.js';
import { mountOAuth } from './oauth.js';
import { createMcpServer } from './mcp.js';
import { AppError } from './validation.js';
import { Store } from './store.js';
import { Search } from './search.js';
import type { Qdrant } from './qdrant.js';
import type { Embedder } from './embedding.js';
import { MemoryStatus } from './status.js';
import { auditRequests } from './audit.js';
import { createMemoryRouter } from './memory-router.js';
import { adminRouter } from './admin.js';
import { Journal } from './journal.js';

interface Services { pool: Pool; qdrant: Qdrant; cfg: Config; provider?: Provider; embedder?: Embedder }
export function rateLimit(limit: number): RequestHandler {
  const clients = new Map<string, { count: number; until: number }>();
  return (req, res, next) => {
    const now = performance.now();
    const key = req.ip ?? 'unknown';
    // 固定窗口按创建顺序到期，到第一个有效窗口即可停止清理。
    for (const [ip, window] of clients) {
      if (window.until > now) break;
      clients.delete(ip);
    }
    let record = clients.get(key);
    if (!record && clients.size < 10_000) {
      record = { count: 0, until: now + 60_000 };
      clients.set(key, record);
    }
    if (!record || ++record.count > limit) {
      res.locals.auditError = 'rate_limited';
      const until = record?.until ?? clients.values().next().value!.until;
      res.setHeader('Retry-After', Math.ceil((until - now) / 1000));
      res.status(429).json({ error: 'rate_limited' });
      return;
    }
    next();
  };
}
export function createApp({ cfg, pool, qdrant, provider, embedder }: Services) {
  const app = express();
  const metadataPath = '/.well-known/oauth-protected-resource/mcp';
  const metadataUrl = provider && new URL(metadataPath, cfg.publicUrl).href;
  const store = new Store(pool);
  const search = new Search(pool, qdrant, embedder);
  const status = new MemoryStatus(pool, qdrant, embedder);
  const journal = new Journal(pool);
  app.disable('x-powered-by');
  if (cfg.trustProxy.length) app.set('trust proxy', cfg.trustProxy);
  app.use(auditRequests(pool));
  app.use((req, res, next) => {
    const host = validateHostHeader(req.headers.host, cfg.allowedHosts);
    if (!host.ok) {
      res.status(403).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: host.message } });
      return;
    }
    // 本服务不使用转发 Host；Koa OAuth 也只能看到 Express 已核实来源的协议。
    const protocol = req.protocol;
    delete req.headers['x-forwarded-host'];
    req.headers['x-forwarded-proto'] = protocol;
    if (cfg.publicUrl.startsWith('https:') && req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.origin && !cfg.allowedOrigins.includes(req.headers.origin)) throw new AppError(403, 'invalid_origin');
    next();
  });
  app.use(rateLimit(120));
  app.post('/admin/oauth/:uid/decision', rateLimit(10));
  app.use(['/oauth/auth', '/oauth/token'], rateLimit(30));
  app.get('/healthz', (_req, res) => { res.json({ status: 'ok' }); });
  app.get('/readyz', async (_req, res) => {
    const [database, vectors] = await Promise.allSettled([pool.query('SELECT 1'), qdrant.collectionNames()]);
    const ready = { database: database.status === 'fulfilled', qdrant: vectors.status === 'fulfilled' };
    res.status(ready.database && ready.qdrant ? 200 : 503).json({ ...ready, embedding_configured: !!cfg.model });
  });
  if (provider) {
    app.get(['/.well-known/oauth-protected-resource', metadataPath], (_req, res) => {
      res.json({ resource: cfg.resource, authorization_servers: [`${cfg.publicUrl}/oauth`], scopes_supported: ['memory:read', 'memory:write'], bearer_methods_supported: ['header'] });
    });
    mountOAuth(app, provider);
  }
  app.use(['/v1', '/mcp'], authentication(pool, cfg.resource, provider, metadataUrl), express.json({ limit: '32kb' }));
  const memoryRoutes = createMemoryRouter(pool, store, search, status, journal);
  app.use('/v1', memoryRoutes);
  if (cfg.adminEnabled) app.use('/admin', adminRouter(cfg, pool, memoryRoutes, provider));
  const journalWeb = express.Router();
  journalWeb.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    next();
  });
  journalWeb.use('/assets', express.static(fileURLToPath(new URL('../web/journal/assets/', import.meta.url)), { index: false, redirect: false }));
  journalWeb.get('/', (_req, res) => { res.sendFile(fileURLToPath(new URL('../web/journal/index.html', import.meta.url))); });
  app.use('/journal', journalWeb);
  app.post('/mcp', async (req, res) => {
    if (Array.isArray(req.body)) {
      res.locals.auditError = 'invalid_input';
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'JSON-RPC batches are not supported' } });
      return;
    }
    const handler = createMcpHandler(() => createMcpServer(store, search, status, journal, res.locals.identity,
      result => { res.locals.auditToolResult = result; }));
    try {
      const work = toNodeHandler(handler)(req, res, req.body);
      res.locals.auditWork = work;
      await work;
    }
    finally { await handler.close(); }
  });
  app.all('/mcp', (_req, res) => { res.setHeader('Allow', 'POST'); res.status(405).end(); });
  app.use((_req, res) => { res.status(404).json({ error: 'not_found' }); });
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (res.headersSent) { res.end(); return; }
    const parseError = (error as { type?: string } | null)?.type;
    const { status, code } = error instanceof AppError ? error
      : error instanceof z.ZodError || parseError === 'entity.parse.failed' ? { status: 400, code: 'invalid_input' }
        : parseError === 'entity.too.large' ? { status: 413, code: 'request_too_large' }
          : { status: 500, code: 'internal_error' };
    res.locals.auditError = code;
    if (error instanceof InsufficientScope) {
      res.setHeader('WWW-Authenticate', bearerChallenge(metadataUrl, 'insufficient_scope', error.scope));
    }
    res.status(status).json({ error: code });
  };
  app.use(errors);
  return app;
}
