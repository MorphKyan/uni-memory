import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
import { migrate, readMigrations } from '../src/migrations.js';
import { Qdrant } from '../src/qdrant.js';
import { Search } from '../src/search.js';
import { Store } from '../src/store.js';

test('管理台强制 HTTPS、独立双因素会话、登录限流和审计', async t => {
  const connection = process.env.DATABASE_URL;
  assert(connection && new URL(connection).pathname === '/uni_memory_test', '仅使用专用测试数据库');
  const pool = createPool(connection);
  t.after(() => pool.end());
  await migrate(pool, await readMigrations());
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
  const store = new Store(pool);
  server.on('request', createApp({ cfg, qdrant, store, search: new Search(store, qdrant) }));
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
