import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Secret, TOTP } from 'otpauth';
import { generateAdminSecret } from '../src/admin-credentials.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createPool } from '../src/db.js';
import { migrate } from '../src/migrations.js';
import { createOAuth } from '../src/oauth.js';
import { Qdrant } from '../src/qdrant.js';

test('管理台强制 HTTPS、独立双因素会话、登录限流和审计', async t => {
  const connection = process.env.DATABASE_URL;
  assert(connection && new URL(connection).pathname === '/uni_memory_test', '仅使用专用测试数据库');
  const pool = createPool(connection);
  t.after(() => pool.end());
  await migrate(pool);
  await pool.query('TRUNCATE admin_sessions,admin_login_limits,admin_login_backoff,admin_totp_state');
  const directory = await mkdtemp(join(tmpdir(), 'uni-memory-admin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const password = '合成口令 web-test-' + randomUUID();
  const input = { username: 'synthetic-admin', password, code: '' };
  const secret = await generateAdminSecret(password);
  const path = join(directory, 'admin.json');
  await writeFile(path, JSON.stringify(secret), { mode: 0o600 });
  const totp = new TOTP({ secret: Secret.fromBase32(secret.totp_secret) });
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const origin = base.replace('http:', 'https:');
  const cfg = config({ PUBLIC_URL: origin, TRUST_PROXY: 'loopback', ADMIN_ENABLED: 'true',
    ADMIN_USERNAME: input.username, ADMIN_SECRET_FILE: path, QDRANT_URL: process.env.QDRANT_URL });
  const qdrant = new Qdrant(cfg);
  server.on('request', createApp({ cfg, qdrant, pool }));
  function request(route: string, body?: unknown, headers: Record<string, string> = {}) {
    return fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-forwarded-proto': 'https', 'x-uni-memory-admin': '1', 'x-forwarded-for': '192.0.2.55',
        ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  const login = '/admin/api/login';
  const entry = await request('/admin/');
  assert.equal(entry.status, 200);
  const asset = /src="(\/admin\/assets\/[^"]+)"/.exec(await entry.text())?.[1];
  assert(asset);
  const staticAsset = await request(asset);
  assert.equal(staticAsset.status, 200);
  assert.equal(staticAsset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal((await request('/admin/', undefined, { 'x-forwarded-proto': 'http' })).status, 403);
  assert.equal((await request('/admin/api/bearers')).status, 401);
  input.code = totp.generate();
  assert.equal((await request(login, input, { Origin: 'https://external.example' })).status, 403);
  const nearby = new Set([-60_000, -30_000, 0, 30_000, 60_000].map(offset => totp.generate({ timestamp: Date.now() + offset })));
  let badCode = '000000';
  while (nearby.has(badCode)) badCode = (Number(badCode) + 1).toString().padStart(6, '0');
  assert.equal((await request(login, { ...input, code: badCode })).status, 401);
  assert.equal((await request(login, { ...input, password: 'incorrect' })).status, 401);
  const [one, two] = await Promise.all([request(login, input), request(login, input)]);
  assert.deepEqual([one.status, two.status].sort((a, b) => a - b), [200, 401]);
  const accepted = one.ok ? one : two;
  const cookie = accepted.headers.get('set-cookie');
  assert(cookie && cookie.includes('HttpOnly') && cookie.includes('Secure') && cookie.includes('SameSite=Strict') && cookie.includes('Path=/admin'));
  assert.equal(accepted.headers.get('cache-control'), 'no-store');
  const { csrf } = await accepted.json() as { csrf: string };
  const headers = { Cookie: cookie.split(';')[0]!, 'x-csrf-token': csrf };
  assert.equal((await request('/v1/namespaces', undefined, headers)).status, 401);
  assert.equal((await request('/admin/api/bearers', {}, { Cookie: headers.Cookie })).status, 403);
  assert.equal((await request('/admin/api/bearers', undefined, headers)).status, 200);
  assert.equal((await request(login, input)).status, 401);
  const blocked = await request(login, input);
  assert.equal(blocked.status, 429);
  assert(Number(blocked.headers.get('retry-after')) >= 1);

  const fact = { namespace: 'global', key: 'web-test-' + randomUUID(), type: 'fact', content: '合成管理台验收记忆。',
    source: { reference: 'synthetic:admin-test' }, idempotency_key: randomUUID() };
  const created = await request('/admin/api/memories', fact, headers);
  assert.equal(created.status, 201);
  const { memory } = await created.json() as { memory: { id: string; version: number } };
  const update = await request('/admin/api/memories', {
    ...fact, content: '合成记忆的新版本。', expected_version: memory.version, idempotency_key: randomUUID(),
  }, headers);
  assert.equal(update.status, 200);
  assert.equal((await request('/admin/api/memories/delete',
    { id: memory.id, expected_version: memory.version, idempotency_key: randomUUID() }, headers)).status, 409);
  assert.equal((await request('/admin/api/memories/delete',
    { id: memory.id, expected_version: memory.version + 1, idempotency_key: randomUUID() }, headers)).status, 200);
  assert.equal((await request(`/admin/api/memories/history?id=${memory.id}`, undefined, headers)).status, 404);

  const clientId = 'admin-test-' + randomUUID();
  const issued = await request('/admin/api/bearers', { client_id: clientId, scopes: ['memory:read'], days: 2 }, headers);
  assert.equal(issued.status, 201);
  const original = await issued.json() as { bearer: { id: string; version: number }; token: string };
  const list = await (await request('/admin/api/bearers', undefined, headers)).text();
  assert(list.includes(clientId) && !list.includes(original.token) && !list.includes('token_hash'));
  const rotation = await request(`/admin/api/bearers/${original.bearer.id}/rotate`, { expected_version: original.bearer.version }, headers);
  assert.equal(rotation.status, 200);
  const rotated = await rotation.json() as typeof original;
  assert.equal((await request('/v1/namespaces', undefined, { Authorization: `Bearer ${original.token}` })).status, 401);
  assert.equal((await request('/v1/namespaces', undefined, { Authorization: `Bearer ${rotated.token}` })).status, 200);
  assert.equal((await request(`/admin/api/bearers/${original.bearer.id}/revoke`, { expected_version: rotated.bearer.version }, headers)).status, 200);

  const grant = randomUUID();
  await pool.query("INSERT INTO oauth_state(model,id,payload,expires_at) VALUES('Grant',$1,$2,now()+interval '1 hour')",
    [grant, { clientId }]);
  assert((await (await request('/admin/api/oauth-grants', undefined, headers)).text()).includes(grant));
  assert.equal((await request(`/admin/api/oauth-grants/${grant}/revoke`, {}, headers)).status, 204);
  assert.equal((await request('/admin/api/logout', {}, headers)).status, 204);
  assert.equal((await request('/admin/api/bearers', undefined, headers)).status, 401);

  let audit: string = '';
  for (let n = 0; n < 30; n++) {
    audit = JSON.stringify((await pool.query("SELECT route,status,details FROM request_audit WHERE channel='admin'")).rows);
    if (audit.includes('/admin/api/bearers/:id/revoke') && audit.includes('/admin/api/oauth-grants/:id/revoke')) break;
    await delay(20);
  }
  assert(audit.includes('/admin/api/bearers/:id/revoke') && audit.includes('/admin/api/oauth-grants/:id/revoke'));
  assert(audit.includes(clientId));
  for (const value of [password, secret.totp_secret, original.token, rotated.token, csrf]) assert(!audit.includes(value));
});

test('OAuth 复用管理台登录，且已授权的客户端也须确认', async t => {
  const connection = process.env.DATABASE_URL;
  assert(connection && new URL(connection).pathname === '/uni_memory_test', '仅使用专用测试数据库');
  const pool = createPool(connection);
  t.after(() => pool.end());
  await migrate(pool);
  const directory = await mkdtemp(join(tmpdir(), 'uni-memory-oauth-admin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const password = randomUUID();
  const secret = await generateAdminSecret(password);
  const adminSecret = join(directory, 'admin.json');
  await writeFile(adminSecret, JSON.stringify(secret), { mode: 0o600 });
  const jwks = join(directory, 'jwks.json');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(jwks, JSON.stringify({ keys: [{ ...privateKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' }] }));

  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const origin = base.replace('http:', 'https:');
  const callback = 'https://oauth-client.example/callback';
  const clientId = 'synthetic-admin-' + randomUUID();
  const cfg = config({ PUBLIC_URL: origin, TRUST_PROXY: 'loopback', ADMIN_ENABLED: 'true', OAUTH_ENABLED: 'true',
    ADMIN_USERNAME: 'synthetic', ADMIN_SECRET_FILE: adminSecret, OAUTH_JWKS_PATH: jwks,
    OAUTH_COOKIE_KEY: randomBytes(32).toString('hex'),
    OAUTH_CLIENTS_JSON: JSON.stringify([{ client_id: clientId, redirect_uris: [callback] }]) });
  const provider = await createOAuth(pool, cfg);
  server.on('request', createApp({ cfg, pool, provider, qdrant: new Qdrant(cfg) }));

  const jar = new Map<string, { name: string; value: string; path: string }>();
  let csrf = '';
  async function http(route: string, body?: object | URLSearchParams, headers: Record<string, string> = {}) {
    const target = new URL(route, origin);
    assert.equal(target.origin, origin, '不在测试中访问客户端回调');
    const cookies = [...jar.values()].filter(({ path }) => target.pathname === path
      || target.pathname.startsWith(path.endsWith('/') ? path : path + '/'));
    const form = body instanceof URLSearchParams;
    const response = await fetch(base + target.pathname + target.search, { redirect: 'manual', method: body ? 'POST' : 'GET',
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.57', 'x-uni-memory-admin': '1',
        Cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; '),
        ...(body && { Origin: origin, 'x-csrf-token': csrf, 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' }),
        ...headers,
      }, body: body === undefined ? undefined : form ? body : JSON.stringify(body) });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';', 1)[0]!;
      const eq = pair.indexOf('=');
      const path = /;\s*path=([^;]+)/i.exec(cookie)?.[1] ?? '/';
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (value) jar.set(path + ':' + name, { name, value, path });
      else jar.delete(path + ':' + name);
    }
    return response;
  }
  const codeVerifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: callback, response_type: 'code',
    scope: 'openid memory:read', state: 'synthetic-admin-state', resource: cfg.resource,
    code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'), code_challenge_method: 'S256' });
  async function location(response: Response) {
    assert.equal(response.status, 303, await response.text());
    const next = response.headers.get('location');
    assert(next);
    return next;
  }
  const route = await location(await http('/oauth/auth?' + query));
  assert.match(route, /^\/admin\/oauth\/[\w-]+$/);
  assert.equal((await http('/admin/oauth/unbound')).status, 400);
  const html = await (await http(route)).text();
  assert.match(html, /\/admin\/assets\//);
  assert.equal((await http('/interaction/unbound')).status, 404);
  assert.deepEqual(await (await http('/admin/api/session')).json(), { username: null });
  assert.equal((await http(route + '/decision')).status, 401);
  assert.equal((await http(route + '/decision', { decision: 'continue' })).status, 401);

  const code = new TOTP({ secret: Secret.fromBase32(secret.totp_secret) }).generate();
  const login = await http('/admin/api/login', { username: 'synthetic', password, code });
  assert.equal(login.status, 200);
  ({ csrf } = await login.json() as { csrf: string });
  const decisionPath = route + '/decision';
  assert.deepEqual(await (await http(decisionPath)).json(), { phase: 'login', clientId, scopes: ['openid', 'memory:read'] });
  assert.equal((await http(decisionPath, { decision: 'allow' })).status, 400);
  assert.equal((await http(decisionPath, { decision: 'continue' }, { 'x-csrf-token': 'wrong' })).status, 403);
  assert.equal((await http(decisionPath, { decision: 'continue' }, { Origin: 'https://external.example' })).status, 403);
  const resume = await http(decisionPath, { decision: 'continue' });
  assert.equal(resume.status, 200, await resume.clone().text());
  const consent = await location(await http((await resume.json()).next));
  assert.equal((await http(decisionPath)).status, 400);
  assert.deepEqual(await (await http(consent + '/decision')).json(), { phase: 'consent', clientId, scopes: ['openid', 'memory:read'] });
  const decision = await http(consent + '/decision', { decision: 'allow' });
  assert.equal(decision.status, 200, await decision.clone().text());
  assert.equal((await http(consent + '/decision', { decision: 'allow' })).status, 400);
  const authorized = new URL(await location(await http((await decision.json()).next)));
  assert.equal(authorized.origin + authorized.pathname, callback);
  assert.equal(authorized.searchParams.get('state'), 'synthetic-admin-state');
  const authorizationCode = authorized.searchParams.get('code');
  assert(authorizationCode);
  const token = await http('/oauth/token', new URLSearchParams({ grant_type: 'authorization_code', code: authorizationCode,
    code_verifier: codeVerifier, client_id: clientId, redirect_uri: callback, resource: cfg.resource }));
  assert.equal(token.status, 200, await token.clone().text());
  assert((await token.json()).access_token);

  const again = await location(await http('/oauth/auth?' + query));
  assert.equal((await (await http(again + '/decision')).json()).phase, 'consent');
  const denied = await http(again + '/decision', { decision: 'deny' });
  assert.equal(denied.status, 200, await denied.clone().text());
  const rejected = new URL(await location(await http((await denied.json()).next)));
  assert.equal(rejected.searchParams.get('error'), 'access_denied');
  assert.equal(rejected.searchParams.get('code'), null);

  assert.equal((await http('/admin/api/logout', {})).status, 204);
  const loggedOut = await location(await http('/oauth/auth?' + query));
  assert.equal((await http(loggedOut + '/decision')).status, 401);
  assert.equal((await http(loggedOut + '/decision', { decision: 'allow' })).status, 401);
});
