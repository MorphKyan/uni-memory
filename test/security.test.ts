import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { requireScope } from '../src/auth.js';
import { rejectSecrets, writeSchema } from '../src/validation.js';
import { config } from '../src/config.js';
import { fuse } from '../src/search.js';
import express from 'express';
import { createApp, rateLimit } from '../src/app.js';
import { once } from 'node:events';
import type { Pool } from 'pg';
import { createOAuth } from '../src/oauth.js';
import type Provider from 'oidc-provider';
import { organize } from '../src/organize.js';
import { Store } from '../src/store.js';

test('权限与公网 URL 校验', () => {
  assert.throws(() => requireScope({ clientId: 'r', scopes: ['memory:read'] }, 'memory:write'));
  assert.doesNotThrow(() => requireScope({ clientId: 'a', scopes: ['memory:admin'] }, 'memory:write'));
  assert.throws(() => config({ PUBLIC_URL: 'http://public.example' }));
  assert.throws(() => config({ PUBLIC_URL: 'https://public.example/path' }));
  const lanHost = [10, 0, 0, 1].join('.');
  const lanUrl = `http://${lanHost}:3100`;
  assert.throws(() => config({ PUBLIC_URL: lanUrl }));
  assert.doesNotThrow(() => config({ PUBLIC_URL: lanUrl, ALLOW_INSECURE_LAN_HTTP: 'true', OAUTH_ENABLED: 'false' }));
  assert.throws(() => config({ PUBLIC_URL: lanUrl, ALLOW_INSECURE_LAN_HTTP: 'true', OAUTH_ENABLED: 'true' }));
  assert.throws(() => config({ PUBLIC_URL: 'http://203.0.113.1:3100', ALLOW_INSECURE_LAN_HTTP: 'true' }));
  assert.throws(() => config({ PUBLIC_URL: 'http://lan-host:3100', ALLOW_INSECURE_LAN_HTTP: 'true' }));
  const https = config({ PUBLIC_URL: 'https://memory.example.com', OAUTH_ENABLED: 'true', ALLOWED_HOSTS: lanHost });
  assert(https.allowedHosts.includes('memory.example.com'));
  assert(https.allowedHosts.includes(lanHost));
  assert(!config({ PUBLIC_URL: 'https://memory.example.com' }).allowedHosts.includes(lanHost));
  const lists = config({ ALLOWED_HOSTS: ' one.test, two.test, ', ALLOWED_ORIGINS: ' https://one.test, ',
    TRUST_PROXY: 'loopback, 192.0.2.0/24' });
  assert.deepEqual(lists.allowedHosts.slice(-2), ['one.test', 'two.test']);
  assert.deepEqual(lists.allowedOrigins.slice(1), ['https://one.test']);
  assert.deepEqual(lists.trustProxy, ['loopback', '192.0.2.0/24']);
  for (const host of ['*', '*.example.com', 'example.com:3100', 'https://example.com', 'example.com/path']) {
    assert.throws(() => config({ ALLOWED_HOSTS: host }));
  }
});
test('请求频率超限返回 429 和 Retry-After', async () => {
  const app = express(); app.use(rateLimit(2)); app.get('/', (_req, res) => { res.end('ok'); });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const address = server.address(); assert(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/`;
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url)).status, 200);
    const rejected = await fetch(url); assert.equal(rejected.status, 429); assert(rejected.headers.get('Retry-After'));
  } finally { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); }
});

test('写入输入严格、凭据拒绝与 RRF 去重', () => {
  assert.throws(() => writeSchema.parse({ key: 'x', content: 'x', client_id: 'fake' }));
  assert.throws(() => rejectSecrets({ content: 'api_key=synthetic-credentials' }));
  assert.throws(() => rejectSecrets({ content: 'LEGACY_TOKEN=synthetic-credentials' }));
  assert.doesNotThrow(() => rejectSecrets({ content: '用户希望密钥只放环境变量。' }));
  assert.deepEqual(fuse([['a', 'b', 'a'], ['b', 'c']], 3), ['b', 'a', 'c']);
});

test('本机地址例外仅允许 HTTP，不接受其他协议', async () => {
  const id = '319ea735-b71b-442f-92f4-c1e1b35ad09f';
  for (const protocol of ['ftp:', 'file:', 'ws:']) {
    const url = `${protocol}//localhost/callback`;
    await assert.rejects(createOAuth({} as Pool, config({
      ADMIN_ENABLED: 'true', PUBLIC_URL: 'https://memory.example.test', OAUTH_COOKIE_KEY: 'y'.repeat(32),
      OAUTH_CLIENTS_JSON: JSON.stringify([{ client_id: 'synthetic', redirect_uris: [url] }]),
    })), /回调地址必须使用 HTTPS 或本机 HTTP/);
    await assert.rejects(organize({} as Pool, config({
      EXTERNAL_ORGANIZE_ENABLED: 'true', LLM_MODEL: 'synthetic', LLM_API_KEY: 'synthetic', LLM_BASE_URL: url,
    }), [id]), { message: 'unsafe_llm_url' });
  }
});

test('OAuth 要求启用 HTTPS 管理台和有效 Cookie 密钥', async () => {
  for (const env of [{ PUBLIC_URL: 'https://memory.example.test' }, { ADMIN_ENABLED: 'true' }]) {
    await assert.rejects(createOAuth({} as Pool, config(env)), /ADMIN_ENABLED/);
  }
  await assert.rejects(createOAuth({} as Pool, config({
    ADMIN_ENABLED: 'true', PUBLIC_URL: 'https://memory.example.test',
  })), /OAUTH_COOKIE_KEY/);
});

test('管理台默认关闭，独立 Bearer 可访问且权限不足触发质询', async t => {
  const invalidToken = 'synthetic-invalid-token-for-authorization';
  const reader = 'synthetic-static-bearer-read-client';
  const writer = 'synthetic-static-bearer-write-client';
  const makeRecord = (token: string, client_id: string, scopes: string[]) => [
    createHash('sha256').update(token).digest('hex'), { id: client_id, client_id, scopes, active: true },
  ] as const;
  const records = new Map([
    makeRecord(reader, 'synthetic-reader', ['memory:read']),
    makeRecord(writer, 'synthetic-writer', ['memory:read', 'memory:write']),
  ]);
  const actors: string[] = [];
  t.mock.method(Store.prototype, 'write', async (clientId: string) => {
    actors.push(clientId);
    return { status: 'deleted', id: 'synthetic-deleted-memory' };
  });
  const app = createApp({
    cfg: config({}),
    pool: { query: async (sql: string, args: string[]) => {
      if (sql.includes('GROUP BY namespace')) throw new SyntaxError('synthetic server-side parse error');
      return { rows: sql.includes('FROM client_tokens') ? [records.get(args[0]!)] : [] };
    } },
    provider: {
      callback: () => (_req: express.Request, res: express.Response) => res.status(404).end(),
      AccessToken: { find: async () => undefined },
    },
    qdrant: {},
  } as unknown as Parameters<typeof createApp>[0]);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const address = server.address(); assert(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(base)).status, 404);
    assert.equal((await fetch(`${base}/admin/`)).status, 404);
    assert.equal((await fetch(`${base}/ui/login`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${base}/v1/tasks`, { headers: { Cookie: 'uni_memory_admin=synthetic' } })).status, 401);
    const malformed = await fetch(`${base}/v1/memories`, {
      method: 'POST', headers: { Authorization: `Bearer ${writer}`, 'Content-Type': 'application/json' }, body: '{',
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: 'invalid_input' });
    const internal = await fetch(`${base}/v1/namespaces`, { headers: { Authorization: `Bearer ${reader}` } });
    assert.equal(internal.status, 500);
    assert.deepEqual(await internal.json(), { error: 'internal_error' });
    const input = { namespace: 'global', key: 'synthetic.auth', type: 'fact', content: '合成事实', source: { reference: 'synthetic:test' }, idempotency_key: 'synthetic-auth-test' };
    const mcp = (token: string) => fetch(`${base}/mcp`, {
      method: 'POST', headers: {
        Authorization: `bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'memory_write',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'memory_write', arguments: input, _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {},
        } },
      }),
    });
    const invalid = await mcp(invalidToken);
    assert.equal(invalid.status, 401);
    assert.match(invalid.headers.get('www-authenticate') ?? '', /error="invalid_token".*resource_metadata="/);
    const denied = await mcp(reader);
    assert.equal(denied.status, 403);
    const challenge = denied.headers.get('www-authenticate') ?? '';
    assert.match(challenge, /error="insufficient_scope"/);
    assert.match(challenge, /scope="memory:write"/);
    assert.match(challenge, /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
    const allowed = await mcp(writer);
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).result.isError, undefined);
    assert.deepEqual(actors, ['synthetic-writer']);
  } finally { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); }
});

test('代理 Host 不影响应用；非可信来源不能伪造 OAuth HTTPS', async () => {
  for (const trusted of [false, true]) {
    const cfg = config({ PUBLIC_URL: 'https://memory.example.test', TRUST_PROXY: trusted ? 'loopback' : '' });
    const provider = { callback: () => (req: express.Request, res: express.Response) => {
      res.json({ protocol: req.headers['x-forwarded-proto'], forwardedHost: req.headers['x-forwarded-host'] ?? null });
    } } as unknown as Provider;
    const app = createApp({ cfg, provider, pool: {}, qdrant: {} } as unknown as Parameters<typeof createApp>[0]);
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const address = server.address(); assert(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}`;
      const response = await fetch(`${base}/oauth/synthetic`, { headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'attacker.invalid' } });
      assert.equal(response.status, trusted ? 200 : 403);
      if (trusted) assert.deepEqual(await response.json(), { protocol: 'https', forwardedHost: null });
      else assert.deepEqual(await response.json(), { error: 'https_required' });
      assert.equal((await fetch(`${base}/interaction/synthetic`, { method: 'POST' })).status, 404);
    } finally { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); }
  }
});
