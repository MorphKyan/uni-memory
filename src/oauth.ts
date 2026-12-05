import { readFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';
import Provider, { errors, interactionPolicy } from 'oidc-provider';
import type { Pool } from 'pg';
import express, { type Express } from 'express';
import { z } from 'zod';
import type { Config } from './config.js';
import { AppError } from './validation.js';

const grantWindow = 14 * 86400;

function oauthAdapter(pool: Pool, rollingClients: ReadonlySet<string>) {
  return class Adapter {
    constructor(private model: string) {}
    async upsert(id: string, payload: Record<string, unknown>, expiresIn: number) {
      const insert = `INSERT INTO oauth_state(model,id,payload,expires_at,grant_id,uid,user_code)
        VALUES($1,$2,$3,CASE WHEN $4::integer IS NULL THEN NULL ELSE now()+$4*interval '1 second' END,$5,$6,$7)
        ON CONFLICT(model,id) DO UPDATE SET payload=EXCLUDED.payload,expires_at=EXCLUDED.expires_at,
        grant_id=EXCLUDED.grant_id,uid=EXCLUDED.uid,user_code=EXCLUDED.user_code`;
      const values = [this.model, id, payload, expiresIn || null, payload.grantId, payload.uid, payload.userCode];
      if (this.model !== 'RefreshToken' || typeof payload.rotations !== 'number' || payload.rotations < 1
        || typeof payload.clientId !== 'string' || !rollingClients.has(payload.clientId)) {
        await pool.query(insert, values);
        return;
      }

      // oidc-provider has validated the grant and consumed the previous refresh token.
      // Extend only a live grant for this client, atomically with saving the replacement.
      // Neither a missing (revoked) grant nor an expired grant can be recreated here.
      const renewed = await pool.query(`WITH renewed_grant AS (
          UPDATE oauth_state
          SET expires_at=now()+$9::integer*interval '1 second',
            payload=jsonb_set(payload,'{exp}',to_jsonb(floor(extract(epoch FROM now()))::bigint+$9::integer))
          WHERE model='Grant' AND id=$5 AND payload->>'clientId'=$8 AND expires_at>now()
          RETURNING id
        )
        INSERT INTO oauth_state(model,id,payload,expires_at,grant_id,uid,user_code)
        SELECT $1,$2,$3::jsonb,now()+$4::integer*interval '1 second',$5,$6,$7 FROM renewed_grant`,
      [...values, payload.clientId, grantWindow]);
      if (!renewed.rowCount) throw new errors.InvalidGrant();
    }
    async find(id: string) { return this.lookup('id', id); }
    async findByUid(uid: string) { return this.lookup('uid', uid); }
    async findByUserCode(code: string) { return this.lookup('user_code', code); }
    private async lookup(column: string, value: string) {
      return (await pool.query(`SELECT payload FROM oauth_state WHERE model=$1 AND ${column}=$2 AND (expires_at IS NULL OR expires_at>now())`, [this.model, value])).rows[0]?.payload;
    }
    async destroy(id: string) { await pool.query('DELETE FROM oauth_state WHERE model=$1 AND id=$2', [this.model, id]); }
    async consume(id: string) {
      const result = await pool.query(`UPDATE oauth_state SET payload=jsonb_set(payload,'{consumed}',to_jsonb(extract(epoch FROM now())::bigint))
        WHERE model=$1 AND id=$2 AND NOT payload ? 'consumed'`, [this.model, id]);
      if (result.rowCount !== 1) throw new Error('OAuth token already consumed');
    }
    async revokeByGrantId(id: string) { await pool.query('DELETE FROM oauth_state WHERE grant_id=$1', [id]); }
  };
}
export async function createOAuth(pool: Pool, cfg: Config) {
  if (!cfg.adminEnabled || !cfg.publicUrl.startsWith('https:')) {
    throw new Error('OAuth 需要启用 Web 管理台（ADMIN_ENABLED=true），并配置 HTTPS PUBLIC_URL');
  }
  if (!cfg.cookieKey || cfg.cookieKey.length < 32) throw new Error('OAuth 缺少有效的 OAUTH_COOKIE_KEY');
  const clients = z.array(z.object({
    client_id: z.string().min(1), client_secret: z.string().min(32).optional(),
    redirect_uris: z.array(z.url()).min(1),
    application_type: z.enum(['web', 'native']).default('web'),
    token_endpoint_auth_method: z.enum(['none', 'client_secret_post', 'client_secret_basic']).default('none'),
  }).strict()).parse(JSON.parse(cfg.oauthClients));
  for (const client of clients) {
    if (client.token_endpoint_auth_method !== 'none' && !client.client_secret) throw new Error('OAuth confidential client 缺少 secret');
    for (const redirect of client.redirect_uris) {
      const url = new URL(redirect);
      if (url.hash || url.username || url.password || (url.protocol !== 'https:'
        && (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
        throw new Error('OAuth 回调地址必须使用 HTTPS 或本机 HTTP');
      }
    }
  }
  const rollingClients = new Set(cfg.oauthRollingGrantClients);
  if ([...rollingClients].some(id => !clients.some(client => client.client_id === id))) {
    throw new Error('OAUTH_ROLLING_GRANT_CLIENTS 必须是已登记的 OAuth 客户端');
  }
  const policy = interactionPolicy.base();
  // Existing grants must not bypass the current admin session and explicit consent.
  policy.get('consent')!.checks.add(new interactionPolicy.Check(
    'explicit_admin_consent', 'The administrator must approve this request', 'consent_required',
    ctx => !ctx.oidc.result?.consent,
  ));
  const provider = new Provider(`${cfg.publicUrl}/oauth`, {
    adapter: oauthAdapter(pool, rollingClients),
    jwks: JSON.parse(await readFile(cfg.jwksPath, 'utf8')),
    // Use a separate cookie signing key in admin mode; existing client tokens remain independent.
    cookies: { keys: [createHmac('sha256', cfg.cookieKey).update('uni-memory-admin-oauth-v1').digest('hex')], long: { sameSite: 'lax' }, short: { sameSite: 'lax' } },
    clients: clients.map(client => ({ ...client, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] })),
    scopes: ['openid', 'offline_access', 'memory:read', 'memory:write'],
    claims: { openid: ['sub'] },
    clientBasedCORS: (_ctx, origin) => cfg.allowedOrigins.includes(origin),
    renderError: async (ctx) => { ctx.type = 'text/html'; ctx.body = '<!doctype html><meta charset="utf-8"><title>授权失败</title><p>授权请求无效，请检查客户端、回调、权限及 PKCE 配置。</p>'; },
    pkce: { required: () => true },
    features: {
      devInteractions: { enabled: false },
      revocation: {
        enabled: true,
        allowedPolicy: (_ctx, client, token) => token.clientId === client.clientId,
      },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => cfg.resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, resource) => {
          if (resource !== cfg.resource) throw new errors.InvalidTarget();
          return { scope: 'memory:read memory:write', audience: cfg.resource, accessTokenTTL: 3600, accessTokenFormat: 'opaque' };
        },
      },
    },
    interactions: { policy, url: (_ctx, interaction) => `/admin/oauth/${interaction.uid}` },
    ttl: { AccessToken: 3600, IdToken: 3600, AuthorizationCode: 120, RefreshToken: grantWindow, Session: 86400, Interaction: 600, Grant: grantWindow },
    rotateRefreshToken: true,
    findAccount: async (_ctx, id) => id === 'owner' ? { accountId: 'owner', claims: async () => ({ sub: 'owner' }) } : undefined,
  });
  provider.proxy = cfg.trustProxy.length > 0;
  return provider;
}
type Interaction = Awaited<ReturnType<Provider['interactionDetails']>>;
async function interactionDetails(provider: Provider, req: express.Request, res: express.Response) {
  try {
    const details = await provider.interactionDetails(req, res);
    if (details.uid !== req.params.uid) throw new AppError(400, 'interaction_expired');
    return details;
  } catch (error) {
    if (error instanceof errors.SessionNotFound) throw new AppError(400, 'interaction_expired');
    throw error;
  }
}

async function grantConsent(provider: Provider, cfg: Config, details: Interaction) {
  if (details.prompt.name !== 'consent' || details.session?.accountId !== 'owner') {
    throw new AppError(400, 'unsupported_interaction');
  }
  const grant = details.grantId ? await provider.Grant.find(details.grantId) : new provider.Grant({ accountId: 'owner', clientId: String(details.params.client_id) });
  if (!grant) throw new AppError(400, 'invalid_grant');
  const info = details.prompt.details;
  if (info.missingOIDCScope) grant.addOIDCScope((info.missingOIDCScope as string[]).join(' '));
  if (info.missingOIDCClaims) grant.addOIDCClaims(info.missingOIDCClaims as string[]);
  if (info.missingResourceScopes) {
    for (const [resource, scopes] of Object.entries(info.missingResourceScopes as Record<string, string[]>)) {
      if (resource !== cfg.resource) throw new AppError(400, 'invalid_resource');
      grant.addResourceScope(resource, scopes.join(' '));
    }
  }
  return { consent: { grantId: await grant.save() } };
}

const decisionInput = z.object({ decision: z.enum(['continue', 'allow', 'deny']) }).strict();
export function mountAdminOAuth(router: express.Router, provider: Provider, cfg: Config, sessions: {
  browser: express.RequestHandler; authorize: express.RequestHandler;
}, serveAdmin: express.RequestHandler) {
  router.get('/oauth/:uid', async (req, res, next) => {
    await interactionDetails(provider, req, res);
    next();
  }, serveAdmin);
  const path = '/oauth/:uid/decision';
  router.get(path, sessions.browser, sessions.authorize, async (req, res) => {
    const details = await interactionDetails(provider, req, res);
    const phase = details.prompt.name;
    if (phase !== 'login' && phase !== 'consent') throw new AppError(400, 'unsupported_interaction');
    res.json({ phase, clientId: details.params.client_id, scopes: String(details.params.scope ?? '').split(/\s+/).filter(Boolean) });
  });
  router.post(path, sessions.browser, sessions.authorize, express.json({ limit: '1kb' }), async (req, res) => {
    const { decision } = decisionInput.parse(req.body);
    const details = await interactionDetails(provider, req, res);
    if (details.result) throw new AppError(400, 'interaction_expired');
    const returnTo = new URL(details.returnTo);
    if (returnTo.origin !== cfg.publicUrl || !returnTo.pathname.startsWith('/oauth/')) {
      throw new AppError(400, 'invalid_interaction');
    }
    const result = decision === 'deny' ? { error: 'access_denied' }
      : decision === 'allow' ? await grantConsent(provider, cfg, details)
        : details.prompt.name === 'login' ? { login: { accountId: 'owner' } }
          : undefined;
    if (!result) throw new AppError(400, 'unsupported_interaction');
    await provider.interactionResult(req, res, result, { mergeWithLastSubmission: decision === 'allow' });
    res.json({ next: returnTo.pathname + returnTo.search });
  });
}

export function mountOAuth(app: Express, provider: Provider) {
  app.use('/oauth', (req, _res, next) => {
    if (!req.secure) throw new AppError(403, 'https_required');
    next();
  });
  const callback = provider.callback();
  app.use('/oauth', callback);
  // RFC 8414 将 well-known 放在带路径 issuer 的路径之前。
  app.get('/.well-known/oauth-authorization-server/oauth', (req, res) => {
    req.url = '/.well-known/oauth-authorization-server';
    req.originalUrl = `/oauth${req.url}`;
    return callback(req, res);
  });
  app.get('/.well-known/oauth-authorization-server', (_req, res) => res.redirect(302, '/oauth/.well-known/oauth-authorization-server'));
}
