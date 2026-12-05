import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, InsufficientScopeError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createPool } from '../src/db.js';
import { migrate, readMigrations } from '../src/migrations.js';
import { Store } from '../src/store.js';
import { Search } from '../src/search.js';
import { Qdrant } from '../src/qdrant.js';
import { Indexer } from '../src/indexer.js';
import { config, type Config } from '../src/config.js';
import { createApp } from '../src/app.js';
import { readAudit } from '../src/audit.js';
import { changeBearer, createBearer, listBearers } from '../src/tokens.js';
import { createOAuth } from '../src/oauth.js';
import { generateAdminSecret } from '../src/admin-credentials.js';
import { Secret, TOTP } from 'otpauth';
import { collectionName, type Embedder } from '../src/embedding.js';
import { organize } from '../src/organize.js';
import { scopeSchema } from '../src/scope.js';
import { MemoryStatus } from '../src/status.js';
const globalScope = scopeSchema.parse({ namespaces: ['global'] });

const connection = process.env.DATABASE_URL;
if (!connection || new URL(connection).pathname !== '/uni_memory_test') throw new Error('集成测试仅允许专用 uni_memory_test 数据库');
const pool = createPool(connection);
const store = new Store(pool);
function writtenMemory(result: Awaited<ReturnType<Store['write']>>) {
  assert(result.status !== 'deleted' && result.status !== 'conflict', result.status);
  return result.memory;
}
let qdrant: Qdrant; let cfg: Config; let server: Server; let base: string;
let writer: string; let reader: string; let admin: string;
const fact = (key: string = randomUUID(), content = '合成事实：测试用户偏好中文。') => ({ namespace: 'global', type: 'fact' as const, key, content, source: { reference: 'synthetic:test' }, idempotency_key: randomUUID() });
async function request(path: string, token = reader, body?: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
}
before(async () => {
  await migrate(pool);
  await pool.query('TRUNCATE memories,memory_sources,memory_events,idempotency,index_jobs,index_entries,index_generations,client_tokens,oauth_state,request_audit RESTART IDENTITY');
  server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  base = `http://127.0.0.1:${address.port}`;
  cfg = config({ ...process.env, PUBLIC_URL: base, TRUST_PROXY: '' });
  qdrant = new Qdrant(cfg);
  await qdrant.collectionNames();
  writer = (await createBearer(pool, { client_id: 'codex-test', scopes: ['memory:read', 'memory:write'] })).token;
  reader = (await createBearer(pool, { client_id: 'codebuddy-test', scopes: ['memory:read'] })).token;
  admin = (await createBearer(pool, { client_id: 'admin-test', scopes: ['memory:admin'] })).token;
  server.on('request', createApp({ cfg, pool, qdrant }));
});
after(async () => {
  if (server) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  await pool.end();
});

test('CLI 管理现有 Bearer 的数据操作，并统计 REST 和 MCP 审计', async () => {
  const client = 'audit-' + randomUUID();
  const clientBefore = client + '-previous';
  const existing = await createBearer(pool, { client_id: clientBefore, scopes: ['memory:read'] });
  const listed = await listBearers(pool);
  const old = listed.find(row => row.id === existing.bearer.id);
  assert(old);
  assert.equal(old.client_id, clientBefore);
  assert(!JSON.stringify(listed).includes(existing.token));
  assert(!JSON.stringify(listed).includes('token_hash'));
  const issued = await createBearer(pool, { client_id: client, scopes: ['memory:read'], days: 1 });
  assert.equal((await request('/v1/namespaces', issued.token)).status, 200);

  const expires = new Date(Date.now() + 2 * 86400_000).toISOString();
  const { bearer: settings } = await changeBearer(pool, old.id, 'edit', {
    expected_version: old.version, client_id: client, scopes: ['memory:read', 'memory:write'], expires_at: expires,
  });
  assert.equal(settings.expires_at.toISOString(), expires);
  assert.deepEqual(settings.scopes, ['memory:read', 'memory:write']);
  assert.equal(settings.client_id, client);
  await assert.rejects(changeBearer(pool, old.id, 'rotate', { expected_version: old.version }), { status: 409 });
  const rotation = await changeBearer(pool, old.id, 'rotate', { expected_version: settings.version });
  assert(rotation.token);
  assert.equal(rotation.bearer.id, old.id);
  assert.equal((await request('/v1/namespaces', existing.token)).status, 401);

  const query = 'synthetic private query text';
  const read = await request('/v1/memories/search', rotation.token, { namespaces: ['global'], query }, { 'X-Forwarded-For': '198.51.100.11' });
  assert.equal(read.status, 200);
  const requestId = read.headers.get('x-request-id');
  assert(requestId);
  const rpc = (name: string, args: unknown) => request('/mcp', issued.token, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
  }, { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': name });
  assert(!(await (await rpc('memory_list', { namespaces: ['global'] })).json()).result.isError);
  const denied = await rpc('memory_write', fact());
  assert.equal(denied.status, 403);
  const challenge = denied.headers.get('www-authenticate');
  assert(challenge?.includes('error="insufficient_scope"') && challenge.includes('scope="memory:write"'));
  const batched = await request('/mcp', issued.token, [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_context', arguments: { namespaces: ['global'] } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_write', arguments: fact() } },
  ], { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26' });
  assert.equal(batched.status, 400);
  assert.equal((await batched.json()).error.code, -32600);
  const batchId = batched.headers.get('x-request-id');
  assert(batchId);
  const revoke = (version?: number) => spawnSync(process.execPath, [
    fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'token-revoke', old.id,
    ...(version === undefined ? [] : [String(version)]),
  ], { encoding: 'utf8', timeout: 5000 });
  assert.equal(revoke().status, 1);
  const stale = revoke(settings.version);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /bearer_changed/);
  const revoked = revoke(rotation.bearer.version);
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal((await request('/v1/namespaces', rotation.token)).status, 401);
  await assert.rejects(changeBearer(pool, old.id, 'rotate', { expected_version: rotation.bearer.version + 1 }), { status: 409 });

  let report;
  for (let i = 0; i < 20; i++) {
    report = await readAudit(pool, { client });
    if (report.entries.length >= 6) break;
    await delay(25);
  }
  assert(report);
  const search = report.entries.find((row: { request_id: string }) => row.request_id === requestId);
  assert.equal(search.token_id, old.id);
  assert.equal(search.details.input.query_length, query.length);
  assert.equal(search.details.source_ip, '127.0.0.1');
  assert.equal(search.details.returned_count, 0);
  assert.equal(search.details.search_degraded, true);
  assert(search.details.search_timings_ms.postgresql >= 0);
  assert(search.duration_ms >= search.details.search_timings_ms.postgresql);
  assert(report.entries.some((row: { tool: string; outcome: string }) => row.tool === 'memory_list' && row.outcome === 'success'));
  assert(report.entries.some((row: { tool: string; outcome: string; status: number }) => row.tool === 'memory_write' && row.outcome === 'error' && row.status === 403));
  const batch = report.entries.find((row: { request_id: string }) => row.request_id === batchId);
  assert.equal(batch.outcome, 'error');
  assert.equal(batch.details.error, 'invalid_input');
  assert.equal(batch.tool, null);
  assert(report.buckets?.some((bucket: { outcome: string; count: number }) => bucket.outcome === 'error' && bucket.count >= 2));
  for (const value of [query, rotation.token, issued.token, '198.51.100.11']) assert(!JSON.stringify(report).includes(value));
  const errors = await readAudit(pool, { client, channel: 'mcp', outcome: 'error' });
  assert.equal(errors.entries.length, 2);
  const paged = client + '-page';
  await pool.query(`INSERT INTO request_audit(request_id,started_at,channel,route,method,status,duration_ms,client_id,outcome,details)
    SELECT gen_random_uuid(),now()-n*interval '1 second','rest','/v1/namespaces','GET',200,1,$1,'success','{}'
    FROM generate_series(1,51) n ORDER BY n`, [paged]);
  const firstPage = await readAudit(pool, { client: paged });
  assert.equal(firstPage.entries.length, 50);
  assert(Date.parse(firstPage.entries[0].started_at) > Date.parse(firstPage.entries[49].started_at));
  assert(firstPage.until);
  const lastPage = await readAudit(pool, { client: paged, before: firstPage.next, until: firstPage.until.toISOString() });
  assert.equal(lastPage.entries.length, 1);
  assert.equal(lastPage.next, null);
  assert(Date.parse(firstPage.entries[49].started_at) > Date.parse(lastPage.entries[0].started_at));
});

test('审计关联可信来源、实际记忆变更、幂等重试和分页返回量', async () => {
  const { token } = await createBearer(pool, { client_id: 'audit-mutations', scopes: ['memory:read', 'memory:write'] });
  const server = createApp({ cfg: { ...cfg, trustProxy: ['loopback', '192.0.2.0/24'] }, pool, qdrant })
    .listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const root = `http://127.0.0.1:${address.port}`;
  async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(root + path, {
      method: 'POST', body: JSON.stringify(body), headers: {
        Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.99, 198.51.100.11, 192.0.2.10, 192.0.2.20', ...headers,
      },
    });
    const bodyText = await response.text();
    return { id: response.headers.get('x-request-id'), status: response.status,
      body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(bodyText) : undefined };
  }
  try {
    const input = { ...fact(), namespace: 'projects/synthetic-audit', content: 'Synthetic private audit fixture' };
    const created = await post('/v1/memories', input);
    assert.equal(created.status, 201);
    const id = created.body.memory.id;
    const update = { ...input, expected_version: 1, content: 'Synthetic updated audit fixture', idempotency_key: randomUUID() };
    const updated = await post('/v1/memories', update);
    const replay = await post('/v1/memories', update);
    const list = await post('/v1/memories/list', { namespaces: [input.namespace], limit: 1 });
    const deleted = await post('/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'memory_delete', arguments: { id, expected_version: 2, idempotency_key: randomUUID() },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
      },
    }, { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': 'tools/call', 'Mcp-Name': 'memory_delete' });
    assert.equal(deleted.status, 200);
    const requests = [created, updated, replay, list, deleted].map(response => response.id);
    let rows = [];
    for (let attempt = 0; attempt < 20; attempt++) {
      rows = (await pool.query('SELECT request_id,details FROM request_audit WHERE request_id=ANY($1::uuid[])', [requests])).rows;
      if (rows.length === requests.length) break;
      await delay(25);
    }
    assert.equal(rows.length, requests.length);
    const byId = new Map(rows.map(row => [row.request_id, row.details]));
    assert(rows.every(row => row.details.source_ip === '198.51.100.11'));
    assert(!JSON.stringify(rows).includes('203.0.113.99'));
    assert(!JSON.stringify(rows).includes('Synthetic'));
    assert(!JSON.stringify(rows).includes(input.key));
    assert.equal(byId.get(created.id).memory_id, id);
    assert.equal(byId.get(created.id).mutation_result, 'created');
    assert.equal(byId.get(updated.id).mutation_result, 'updated');
    assert.equal(byId.get(updated.id).memory_version, 2);
    assert.equal(byId.get(updated.id).idempotent_replay, undefined);
    assert.equal(byId.get(replay.id).idempotent_replay, true);
    assert.equal(byId.get(list.id).returned_count, 1);
    assert.equal(byId.get(list.id).has_more, false);
    const deletion = byId.get(deleted.id);
    assert(deletion.tool_duration_ms >= 0);
    assert.equal(deletion.memory_id, id);
    assert.equal(deletion.mutation_result, 'deleted');
    assert.equal(deletion.input.expected_version, 2);
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }
});

test('管理权限的 Bearer 通过 REST 完成读写、版本冲突、来源历史和删除', async () => {
  const post = (path: string, body: unknown) => request(path, admin, body);
  let memory: { id: string; version: number } | undefined;
  try {
    const input = { ...fact(`synthetic.admin.${randomUUID()}`), namespace: 'projects/admin-synthetic', tags: ['admin-test'] };
    const created = await post('/v1/memories', input); assert.equal(created.status, 201);
    const result = await created.json() as { memory: { id: string; version: number; sources: { client_id: string }[] } };
    memory = result.memory; assert.equal(result.memory.sources[0]!.client_id, 'admin-test');
    const list = await post('/v1/memories/list', { namespaces: [input.namespace] }); assert.equal(list.status, 200);
    assert((await list.json() as { memories: { id: string }[] }).memories.some(item => item.id === memory!.id));
    const update = await post('/v1/memories', { ...input, content: '合成 UI 修改后的事实。', expected_version: memory.version, idempotency_key: randomUUID() });
    assert.equal(update.status, 200); memory = (await update.json() as { memory: typeof memory }).memory!;
    assert.equal(memory.version, 2);
    const stale = await post('/v1/memories', { ...input, content: '合成旧版本修改。', expected_version: 1, idempotency_key: randomUUID() });
    assert.equal(stale.status, 409);
    const events = await request(`/v1/memories/history?id=${memory.id}`, admin);
    assert.equal((await events.json() as unknown[]).length, 2);
    const removed = await post('/v1/memories/delete', { id: memory.id, expected_version: memory.version, idempotency_key: randomUUID() });
    assert.equal(removed.status, 200);
    assert.equal((await request(`/v1/memories?id=${memory.id}`, admin)).status, 404);
    assert.equal((await pool.query('SELECT 1 FROM memory_events WHERE memory_id=$1 UNION ALL SELECT 1 FROM memory_sources WHERE memory_id=$1', [memory.id])).rowCount, 0);
    memory = undefined;
  } finally {
    if (memory) {
      const current = await store.get({ id: memory.id });
      await store.delete('admin-test', { id: current.id, expected_version: current.version, idempotency_key: randomUUID() });
    }
  }
});

test('真实数据库迁移可重复执行，健康检查区分依赖并审计失败', async t => {
  assert.deepEqual(await migrate(pool, await readMigrations()), []);
  assert.equal((await pool.query("SELECT to_regclass('admin_password') AS name")).rows[0].name, null);
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  assert.equal(health.headers.get('x-powered-by'), null);
  assert.equal((await fetch(`${base}/memories`)).status, 404);
  const ready = await fetch(`${base}/readyz`);
  assert.equal(ready.status, 200);

  t.mock.method(qdrant, 'collectionNames', async () => { throw new Error('synthetic vector outage'); });
  const unavailable = await fetch(`${base}/readyz`);
  assert.equal(unavailable.status, 503);
  const requestIds = [health, ready, unavailable].map(response => response.headers.get('x-request-id'));
  assert(requestIds.every(Boolean));
  let rows;
  for (let attempt = 0; attempt < 10; attempt++) {
    rows = (await pool.query('SELECT request_id,status FROM request_audit WHERE request_id=ANY($1::uuid[])', [requestIds])).rows;
    if (rows.some(row => row.request_id === requestIds[2])) break;
    await delay(10);
  }
  assert.deepEqual(rows, [{ request_id: requestIds[2], status: 503 }]);
});

test('分区总览隔离、优先返回并沿用版本冲突与删除规则', async () => {
  const namespaces = ['projects/overview-test', 'projects/overview-test/child'];
  const ids: string[] = [];
  for (const namespace of namespaces) {
    const input = { ...fact('overview', `合成分区总览：${namespace}`), namespace, type: 'status', pinned: false };
    const created = await store.write('overview-test', input);
    const memory = writtenMemory(created);
    ids.push(memory.id);
    assert.equal(memory.pinned, true);
    const updated = await store.write('overview-test', { ...input, content: '合成总览：已更新', expected_version: memory.version, idempotency_key: randomUUID() });
    assert.equal(updated.status, 'updated');
    assert.equal((await store.write('overview-test', { ...input, expected_version: memory.version, idempotency_key: randomUUID() })).status, 'conflict');
  }
  // 超过上下文上限的较新置顶事实也应为总览保留位置。
  for (let i = 0; i < 51; i++) {
    const created = await store.write('overview-test', { ...fact(`detail.${i}`), namespace: namespaces[0], pinned: true });
    ids.push(writtenMemory(created).id);
  }
  const exact = await store.context({ namespaces: [namespaces[0]] });
  assert.equal(exact.length, 50);
  assert.equal(exact[0]!.key, 'overview');
  assert(exact.every(memory => memory.namespace === namespaces[0]));
  const descendants = await store.context({ namespaces: [namespaces[0]], include_descendants: true });
  assert.deepEqual(new Set(descendants.slice(0, 2).map(memory => memory.namespace)), new Set(namespaces));
  for (const id of ids) {
    const memory = await store.get({ id });
    await store.delete('overview-test', { id, expected_version: memory.version, idempotency_key: randomUUID() });
  }
  assert.deepEqual(await store.context({ namespaces: [namespaces[0]], include_descendants: true }), []);
  // 清理本用例的合成墓碑与任务，保持后续索引测试的队列规模。
  await pool.query('DELETE FROM index_jobs WHERE memory_id=ANY($1::uuid[])', [ids]);
  await pool.query('DELETE FROM idempotency WHERE memory_id=ANY($1::uuid[])', [ids]);
  await pool.query('DELETE FROM memories WHERE id=ANY($1::uuid[])', [ids]);
});

test('启动阶段 OAuth 配置失败时关闭已创建的推理线程并退出', async () => {
  // 不阻塞测试 HTTP 服务的事件循环，避免子进程运行期间 keep-alive 连接失效。
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.js', import.meta.url))], {
    env: { ...process.env, DATABASE_URL: connection, PUBLIC_URL: 'http://127.0.0.1:3000',
      EMBEDDING_MODEL: 'gemma2', EMBEDDING_DTYPE: 'q4', OAUTH_ENABLED: 'true', OAUTH_COOKIE_KEY: '' },
    stdio: ['ignore', 'ignore', 'pipe'], timeout: 15000,
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(stderr, /启动失败/);
});
test('跨客户端读取、来源身份、幂等、来源合并和显式纠正', async () => {
  const input = fact();
  const result = await request('/v1/memories', writer, input); assert.equal(result.status, 201);
  const created = await result.json(); const id = created.memory.id;
  assert.deepEqual(await (await request('/v1/memories', writer, input)).json(), created);
  assert.equal((await request('/v1/memories', writer, { ...input, content: '不同内容' })).status, 409);
  const read = await (await request(`/v1/memories?id=${id}`)).json();
  assert.equal(read.sources[0].client_id, 'codex-test');
  assert.match(read.sources[0].created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(read.sources, created.memory.sources);
  assert.equal((await request('/v1/memories', writer, { ...input, client_id: 'admin' })).status, 400);
  const other = fact(input.key, input.content);
  other.source.reference = 'synthetic:second';
  const merged = await (await request('/v1/memories', writer, other)).json();
  assert.equal(merged.status, 'merged');
  assert.equal(merged.memory.sources.length, 2);
  const correction = { ...fact(input.key, '合成事实：测试用户偏好中文和英文。'), expected_version: 1 };
  const updated = await (await request('/v1/memories', writer, correction)).json();
  assert.equal(updated.memory.version, 2);
  const conflict = await request('/v1/memories', writer, fact(input.key, '未明确纠正的相反事实'));
  assert.equal(conflict.status, 409);
  const history = await (await request(`/v1/memories/history?id=${id}`)).json();
  assert(history.some((event: any) => event.snapshot.content === input.content));
  assert.deepEqual(history.at(-1).snapshot.sources, updated.memory.sources);
  assert.deepEqual(history.at(-1).snapshot, await (await request(`/v1/memories?id=${id}`)).json());
});
test('并发纠正仅一个版本成功，重复创建不产生两个当前事实', async () => {
  const input = fact();
  const memory = writtenMemory(await store.write('test', input));
  const results = await Promise.all(['新值 A', '新值 B'].map(content => store.write('test', { ...fact(input.key, content), expected_version: 1 })));
  assert.deepEqual(results.map(row => row.status).sort(), ['conflict', 'updated']);
  assert.equal((await store.get({ id: memory.id })).version, 2);
  const duplicate = fact();
  const merged = await Promise.all([store.write('a', duplicate), store.write('b', duplicate)]);
  assert.deepEqual(merged.map(row => row.status).sort(), ['created', 'merged']);
});

test('Unicode key 写入后可按原 key 读取、查历史及合并', async () => {
  const input = fact('ｓｅｒｖｅｒ.①');
  const response = await request('/v1/memories', writer, input);
  assert.equal(response.status, 201);
  const created = await response.json();
  assert.equal(created.memory.key, 'server.1');
  const selector = new URLSearchParams({ namespace: input.namespace, key: input.key });
  const read = await request(`/v1/memories?${selector}`);
  assert.equal(read.status, 200);
  assert.equal((await read.json()).id, created.memory.id);
  const history = await request(`/v1/memories/history?${selector}`);
  assert.equal(history.status, 200);
  assert.equal((await history.json())[0].snapshot.key, 'server.1');
  const merged = await request('/v1/memories', writer, { ...input, key: 'server.1', idempotency_key: randomUUID() });
  assert.equal((await merged.json()).status, 'merged');
});
test('过期事实不可查询；置顶、关键词检索与无模型降级', async () => {
  await store.write('test', { ...fact('test.expired', '永不过期暗号 Pineapple'), pinned: true, expires_at: '2020-01-01T00:00:00Z' });
  await assert.rejects(store.get({ namespace: 'global', key: 'test.expired' }));
  const current = await store.write('test', { ...fact('test.pinned', '当前有效暗号 Blueberry'), pinned: true });
  const memory = writtenMemory(current);
  assert((await store.context(globalScope)).some(row => row.id === memory.id));
  assert(!(await store.context(globalScope)).some(row => row.key === 'test.expired'));
  const search = new Search(pool, qdrant);
  for (const query of ['Blueberry', 'Bluberry', 'test.pinned']) {
    const found = await search.search({ namespaces: ['global'], query });
    assert.equal(found.degraded, true);
    assert.equal(found.memories[0]?.id, memory.id);
  }
  assert.equal((await search.search({ namespaces: ['global'], query: 'Pineapple' })).memories.length, 0);
});

test('同 key 跨分区独立、显式范围和层级边界、类型与多标签过滤', async () => {
  const key = 'partition.shared';
  const entries = [
    { namespace: 'global', type: 'fact', tags: ['linux'] },
    { namespace: 'projects/homelab', type: 'decision', tags: ['unraid', 'linux'] },
    { namespace: 'projects/homelab/linux', type: 'status', tags: ['linux'] },
    { namespace: 'projects/homelab-other', type: 'fact', tags: ['linux'] },
  ];
  for (const entry of entries) await store.write('test', { ...fact(key, 'PartitionNeedle'), ...entry, pinned: true });
  const home = await store.get({ namespace: 'projects/homelab', key });
  assert.equal(home.type, 'decision');
  assert.notEqual(home.id, (await store.get({ namespace: 'global', key })).id);
  assert.equal((await request(`/v1/memories?key=${key}`)).status, 400);
  assert.equal((await request('/v1/memories/context', reader)).status, 400);
  assert.equal((await request('/v1/memories/core?namespaces=global', reader)).status, 404);
  const context = await (await request('/v1/memories/context?namespaces=global&namespaces=projects%2Fhomelab&include_descendants=false')).json();
  assert.deepEqual(context.filter((m: any) => m.key === key).map((m: any) => m.namespace).sort(), ['global', 'projects/homelab']);
  const search = new Search(pool, qdrant);
  const exact = await search.search({ query: 'PartitionNeedle', namespaces: ['projects/homelab'] });
  assert.deepEqual(exact.memories.map(m => m.namespace), ['projects/homelab']);
  const subtree = await search.search({ query: 'PartitionNeedle', namespaces: ['projects/homelab'], include_descendants: true });
  assert.deepEqual(subtree.memories.map(m => m.namespace).sort(), ['projects/homelab', 'projects/homelab/linux']);
  const filtered = await search.search({ query: 'PartitionNeedle', namespaces: ['projects'], include_descendants: true,
    tags: ['linux', 'unraid'], type: 'decision' });
  assert.deepEqual(filtered.memories.map(m => m.id), [home.id]);
  const history = await store.history({ namespace: 'projects/homelab', key });
  assert.equal(history[0].snapshot.namespace, 'projects/homelab');
  assert.equal((await request('/v1/memories/context?namespaces=global&include_descendants=wrong')).status, 400);
});

test('待核实冲突保留双方内容、来源与历史，并按版本解决', async () => {
  const input = { ...fact('partition.conflict', '用户先前陈述：服务器运行 Linux。'), namespace: 'projects/homelab', type: 'fact' };
  const initial = await store.write('a', input);
  const updated = await store.write('b', { ...input, content: '待核实：用户先前陈述运行 Linux；本次引用资料称运行 BSD。',
    expected_version: 1, idempotency_key: randomUUID(), source: { reference: 'synthetic:conflicting-reference' } });
  const pending = writtenMemory(updated);
  assert.equal(pending.id, writtenMemory(initial).id);
  assert.equal(pending.sources.length, 2);
  assert.equal(pending.version, 2);
  assert.equal((await store.history({ id: pending.id })).length, 2);
  const stale = await store.write('a', { ...input, expected_version: 1, idempotency_key: randomUUID() });
  assert.equal(stale.status, 'conflict');
  const resolved = await store.write('a', { ...input, expected_version: 2, idempotency_key: randomUUID() });
  assert.equal(writtenMemory(resolved).version, 3);

});

test('设备标签支持多个计算机名、按版本更新和省略时保留原值', async () => {
  const input = { ...fact(randomUUID(), 'DeviceFilterNeedle'), namespace: 'projects/device-filter', pinned: true };
  const created = await request('/v1/memories', writer, { ...input, device_tags: ['Desk-A', 'LAPTOP-B', 'desk-a'] });
  assert.equal(created.status, 201);
  const { memory } = await created.json();
  assert.deepEqual(memory.device_tags, ['desk-a', 'laptop-b']);
  const scope = { namespaces: [input.namespace], device_tags: ['DESK-A', 'Laptop-B'] };
  assert.deepEqual((await (await request('/v1/memories/list', reader, scope)).json()).memories.map((m: { id: string }) => m.id), [memory.id]);
  assert.equal((await (await request('/v1/memories/search', reader, { ...scope, query: input.content })).json()).memories[0].id, memory.id);
  assert.deepEqual((await store.list({ ...scope, device_tags: ['desk-a', 'absent'] })).memories, []);
  const query = `namespaces=${input.namespace}&device_tags=DESK-A&device_tags=Laptop-B`;
  assert.equal((await (await request(`/v1/memories/context?${query}`)).json())[0].id, memory.id);
  assert.equal((await (await request(`/v1/status?${query}`)).json()).memories.active, 1);
  const update = { ...input, content: '合成更新', expected_version: 1, idempotency_key: randomUUID() };
  assert.deepEqual((await (await request('/v1/memories', writer, update)).json()).memory.device_tags, memory.device_tags);
  assert.deepEqual((await (await request('/v1/memories', writer, update)).json()).memory.device_tags, memory.device_tags);
  const cleared = await request('/v1/memories', writer, { ...update, device_tags: [], expected_version: 2, idempotency_key: randomUUID() });
  assert.deepEqual((await cleared.json()).memory.device_tags, []);
  assert.deepEqual((await store.list(scope)).memories, []);
  assert.deepEqual((await store.history({ id: memory.id })).map(event => event.snapshot.device_tags),
    [memory.device_tags, memory.device_tags, []]);
  assert.equal((await request('/v1/memories', writer, { ...input, device_tags: ['../not-a-host'] })).status, 400);
});

test('原表升级保留正文、来源、版本和历史，旧索引重新登记', async () => {
  const schema = `migration_${randomUUID().replaceAll('-', '')}`;
  await pool.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connection!); url.searchParams.set('options', `-c search_path=${schema},public`);
  const isolated = createPool(url.toString());
  try {
    const files = await readMigrations();
    await migrate(isolated, files.slice(0, 1));
    const id = randomUUID();
    await isolated.query('INSERT INTO memories(id,key,content,version) VALUES($1,$2,$3,3)', [id, 'legacy.example', '合成旧事实']);
    await isolated.query('INSERT INTO memory_sources(memory_id,client_id,reference) VALUES($1,$2,$3)', [id, 'legacy', 'synthetic:legacy']);
    await isolated.query('INSERT INTO memory_events(memory_id,version,client_id,snapshot) VALUES($1,3,$2,$3)', [id, 'legacy', { content: '合成旧事实', version: 3 }]);
    await isolated.query("INSERT INTO index_generations(name,model,dtype,dimensions,active) VALUES('legacy','synthetic','test',3,true)");
    await isolated.query("INSERT INTO index_entries(generation,memory_id,version) VALUES('legacy',$1,3)", [id]);
    await migrate(isolated, files.slice(0, 2));
    await isolated.query("UPDATE memories SET verification='confirmed' WHERE id=$1", [id]);
    await isolated.query("UPDATE memory_events SET snapshot=snapshot || '{\"verification\":\"pending\"}'::jsonb WHERE memory_id=$1", [id]);
    await isolated.query(`INSERT INTO idempotency(client_id,key,request_hash,memory_id,result)
      VALUES('legacy','old-request','old-hash',$1,$2)`, [id, { status: 'created', memory: { id, version: 3, content: '合成旧事实', verification: 'confirmed' } }]);
    await migrate(isolated, files);
    const isolatedStore = new Store(isolated);
    const upgraded = await isolatedStore.get({ id });
    const [event] = await isolatedStore.history({ id });
    assert.deepEqual(upgraded.device_tags, []);
    assert.deepEqual(event.snapshot.device_tags, []);
    assert.equal('verification' in upgraded, false);
    assert.equal('verification' in event.snapshot, false);
    const cached = (await isolated.query("SELECT result FROM idempotency WHERE key='old-request'")).rows[0].result;
    assert.equal('verification' in cached.memory, false);
    assert.equal(cached.memory.content, '合成旧事实');
    assert.deepEqual(cached.memory.device_tags, []);
    assert.equal(upgraded.namespace, 'global');
    assert.equal(upgraded.version, 3); assert.equal(upgraded.content, '合成旧事实'); assert.equal(upgraded.sources.length, 1);
    assert.equal(event.snapshot.version, 3);
    assert.equal((await isolated.query('SELECT 1 FROM index_generations WHERE active')).rowCount, 0);
    assert.equal((await isolated.query('SELECT 1 FROM index_entries')).rowCount, 0);
    assert.equal((await isolated.query('SELECT memory_id FROM index_jobs')).rows[0].memory_id, id);
    assert.deepEqual(await migrate(isolated, files), []);
  } finally {
    await isolated.end(); await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});
test('权限、过期与撤销、来源校验、Host/Origin、大小及凭据拒绝', async () => {
  assert.equal((await fetch(`${base}/v1/memories/context?namespaces=global`)).status, 401);
  assert.equal((await request('/v1/memories', reader, fact())).status, 403);
  assert.equal((await request('/v1/tasks', reader)).status, 403);
  assert.equal((await request('/v1/tasks', admin)).status, 200);
  assert.equal((await request('/v1/memories/context', reader, undefined, { Origin: 'https://attacker.invalid' })).status, 403);
  const invalidHost = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(`${base}/v1/memories/context?namespaces=global`, { headers: { Host: 'attacker.invalid', Authorization: `Bearer ${reader}` } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(invalidHost, 403);
  assert.equal((await request('/v1/memories', writer, fact(randomUUID(), 'x'.repeat(40000)))).status, 413);
  assert.equal((await request('/v1/memories', writer, fact(randomUUID(), 'api_key=synthetic_credentials_for_rejection'))).status, 422);
  const expired = await createBearer(pool, { client_id: 'expired', scopes: ['memory:read'] });
  await pool.query("UPDATE client_tokens SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.bearer.id]);
  assert.equal((await request('/v1/memories/context', expired.token)).status, 401);
  const revoked = await createBearer(pool, { client_id: 'revoked', scopes: ['memory:read'] });
  await pool.query('UPDATE client_tokens SET revoked_at=now() WHERE id=$1', [revoked.bearer.id]);
  assert.equal((await request('/v1/memories/context', revoked.token)).status, 401);
});
test('发现有效分区与直属数量，分页完整浏览、精度和过滤一致', async () => {
  const parent = 'projects/browse-test';
  const ids: string[] = [];
  async function add(namespace: string, key: string, extra = {}) {
    const result = await store.write('browse-test', { ...fact(key), namespace, ...extra });
    const memory = writtenMemory(result);
    ids.push(memory.id); return memory.id;
  }
  try {
    // 超过上下文和检索的 50 条上限，固定为相同微秒时间验证 ID 次序和游标精度。
    for (let i = 0; i < 105; i++) await add(parent, `detail.${i}`);
    await pool.query("UPDATE memories SET created_at='2026-01-01T00:00:00.123456Z' WHERE id=ANY($1::uuid[])", [ids]);
    const child = await add(`${parent}/child`, 'target', { tags: ['a', 'b'], type: 'decision' });
    await add(`${parent}-other`, 'boundary');
    await add(`${parent}/expired`, 'expired', { expires_at: '2020-01-01T00:00:00Z' });
    const deleted = await add(`${parent}/deleted`, 'deleted');
    await store.delete('browse-test', { id: deleted, expected_version: 1, idempotency_key: randomUUID() });
    const expectedNamespaces = [{ namespace: parent, count: 105 }, { namespace: `${parent}/child`, count: 1 }];
    assert.deepEqual(await (await request(`/v1/namespaces?parent=${parent}`)).json(), { namespaces: expectedNamespaces });
    const all = await (await request('/v1/namespaces')).json();
    assert.deepEqual(all.namespaces.filter((n: { namespace: string }) => n.namespace === parent || n.namespace.startsWith(`${parent}/`)), expectedNamespaces);
    assert.deepEqual(await store.namespaces({ parent: 'projects/no-such-partition' }), { namespaces: [] });

    const firstResponse = await request('/v1/memories/list', reader, { namespaces: [parent] });
    assert.equal(firstResponse.status, 200);
    const first = await firstResponse.json();
    assert.equal(first.memories.length, 50);
    assert(first.next_cursor);
    assert.equal(first.memories[0].sources, undefined);
    assert.equal(first.memories[0].cursor_created_at, undefined);
    const lastId = first.memories.at(-1).id;
    const old = await store.get({ id: lastId });
    await store.write('browse-test', { ...fact(old.key, '已编辑的合成事实'), namespace: parent, expected_version: old.version });
    // 下一页之前删除一条尚未返回的记录，不能造成 offset 式跳过其他记录。
    const expected = (await pool.query('SELECT id FROM memories WHERE namespace=$1 ORDER BY created_at,id', [parent])).rows.map(row => row.id);
    const removed = expected.at(-1)!;
    await store.delete('browse-test', { id: removed, expected_version: 1, idempotency_key: randomUUID() });
    const seen = first.memories.map((m: { id: string }) => m.id);
    let cursor = first.next_cursor;
    while (cursor) {
      const page = await (await request('/v1/memories/list', reader, { namespaces: [parent], cursor })).json();
      assert(page.memories.length > 0);
      seen.push(...page.memories.map((m: { id: string }) => m.id));
      assert(seen.length <= 105, '游标必须向前推进');
      cursor = page.next_cursor;
    }
    assert.deepEqual(seen, expected.filter(id => id !== removed));
    const scope = { namespaces: [parent], include_descendants: true, tags: ['a', 'b'], type: 'decision' };
    const filtered = await (await request('/v1/memories/list', reader, scope)).json();
    assert.deepEqual(filtered.memories.map((m: { id: string }) => m.id), [child]);
    assert.equal(filtered.next_cursor, null);
    for (const override of [{ include_descendants: false }, { tags: ['a', 'missing'] }, { type: 'fact' }]) {
      assert.deepEqual(await store.list({ ...scope, ...override }), { memories: [], next_cursor: null });
    }
    const subtree = await store.list({ namespaces: [parent], include_descendants: true, limit: 100 });
    assert.equal(subtree.memories.length, 100);
    const end = await store.list({ namespaces: [parent], include_descendants: true, limit: 100, cursor: subtree.next_cursor });
    assert.equal(end.memories.length, 5);
    assert.deepEqual(end.memories.map(m => m.id), [...expected.filter(id => id !== removed).slice(100), child]);
    assert.equal(end.next_cursor, null);
    for (const body of [{}, { namespaces: [parent], limit: 101 }, { namespaces: [parent], cursor: 'bm90LWpzb24' }, { namespaces: [parent], cursor: 'e30' }]) {
      assert.equal((await request('/v1/memories/list', reader, body)).status, 400);
    }
    assert.equal((await request('/v1/namespaces?parent=projects/')).status, 400);
    assert.equal((await fetch(`${base}/v1/namespaces`)).status, 401);
    assert.equal((await fetch(`${base}/v1/memories/list`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ namespaces: [parent] }) })).status, 401);
  } finally {
    // 仅清理由本用例建立的合成事实，避免后续索引测试处理大量额外记录。
    await pool.query('DELETE FROM memory_sources WHERE memory_id=ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM memory_events WHERE memory_id=ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM index_jobs WHERE memory_id=ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM idempotency WHERE memory_id=ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM memories WHERE id=ANY($1::uuid[])', [ids]);
  }
});

test('status 统计分区与有效期、版本索引和任务状态，REST 沿用读取权限', async () => {
  const parent = 'projects/status-test';
  const ids: string[] = [];
  const embedder = syntheticEmbedder('synthetic-status-statistics');
  const generation = collectionName(embedder);
  async function add(namespace: string, key: string, extra = {}) {
    const result = await store.write('status-test', { ...fact(key), namespace, ...extra });
    const memory = writtenMemory(result);
    ids.push(memory.id); return memory.id;
  }
  try {
    const id = await add(parent, 'active', { pinned: true, tags: ['status'] });
    await add(`${parent}/child`, 'child');
    await add(`${parent}-other`, 'boundary');
    await add(parent, 'expired', { expires_at: '2020-01-01T00:00:00Z' });
    const deleted = await add(parent, 'deleted');
    await store.delete('status-test', { id: deleted, expected_version: 1, idempotency_key: randomUUID() });
    const response = await request(`/v1/status?namespaces=${parent}&include_descendants=false`);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, 'degraded');
    assert.equal(result.database, 'ok'); assert.equal(result.qdrant, 'ok');
    assert.equal(result.embedding.state, 'disabled'); assert.equal(result.search_mode, 'keyword');
    assert.deepEqual({ ...result.memories, last_updated_at: null }, { active: 1, pinned: 1, expired: 1, last_updated_at: null });
    assert(Number.isFinite(Date.parse(result.memories.last_updated_at)));
    assert.equal((await (await request(`/v1/status?namespaces=${parent}&include_descendants=true`)).json()).memories.active, 2);
    assert.equal((await (await request(`/v1/status?namespaces=${parent}&namespaces=${parent}/child`)).json()).memories.active, 2);
    assert.equal((await (await request(`/v1/status?namespaces=${parent}&tags=status&type=fact`)).json()).memories.active, 1);
    const empty = await (await request('/v1/status?namespaces=projects/no-such-status')).json();
    assert.deepEqual(empty.memories, { active: 0, pinned: 0, expired: 0, last_updated_at: null });
    for (const suffix of ['', '?namespaces=global&include_descendants=0', '?namespaces=global&extra=1']) {
      assert.equal((await request(`/v1/status${suffix}`)).status, 400);
    }
    assert.equal((await fetch(`${base}/v1/status?namespaces=global`)).status, 401);
    const writeOnly = await createBearer(pool, { client_id: 'status-write-only', scopes: ['memory:write'] });
    assert.equal((await request(`/v1/status?namespaces=${parent}`, writeOnly.token)).status, 403);
    assert.equal((await request(`/v1/status?namespaces=${parent}`, admin)).status, 200);

    await pool.query('INSERT INTO index_generations(name,model,dtype,dimensions) VALUES($1,$2,$3,$4)',
      [generation, embedder.model, embedder.dtype, embedder.dimensions]);
    await pool.query('INSERT INTO index_entries(generation,memory_id,version) VALUES($1,$2,1)', [generation, id]);
    const service = new MemoryStatus(pool, qdrant, embedder);
    const indexed = await service.get({ namespaces: [parent] });
    assert.equal(indexed.index?.indexed, 1);
    assert.equal(indexed.index?.queued, result.index.queued);
    await pool.query('UPDATE memories SET version=version+1 WHERE id=$1', [id]);
    await pool.query('UPDATE index_jobs SET failed=true WHERE memory_id=$1', [id]);
    const stale = await service.get({ namespaces: [parent] });
    assert.equal(stale.index?.indexed, 0);
    assert.equal(stale.index?.failed, result.index.failed + 1);
    assert.equal(stale.index?.queued, result.index.queued - 1);
    assert(!JSON.stringify(stale).includes('合成事实'));
  } finally {
    await pool.query('DELETE FROM index_generations WHERE name=$1', [generation]);
    for (const table of ['index_jobs', 'idempotency', 'memory_events', 'memory_sources']) {
      await pool.query(`DELETE FROM ${table} WHERE memory_id=ANY($1::uuid[])`, [ids]);
    }
    await pool.query('DELETE FROM memories WHERE id=ANY($1::uuid[])', [ids]);
  }
});

test('MCP 2026 协议发现和调用保留认证与权限校验', async () => {
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const call = (method: string, params: { name?: string; arguments?: unknown } = {}, token = reader) => request('/mcp', token,
    { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } },
    { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method,
      ...(params.name ? { 'Mcp-Name': params.name } : {}) });
  assert.equal((await call('server/discover', {}, 'invalid')).status, 401);
  const discovered = await call('server/discover');
  assert.equal(discovered.status, 200, await discovered.clone().text());
  const discovery = (await discovered.json()).result;
  assert.equal(discovery.resultType, 'complete');
  assert(discovery.supportedVersions.includes('2026-07-28'));
  const policy = await readFile(new URL('../../docs/shared-memory-policy.md', import.meta.url), 'utf8');
  assert.equal(discovery.instructions, policy.trim());
  const tools = await call('tools/list');
  assert.equal(tools.status, 200);
  assert.equal((await tools.json()).result.tools.length, 12);
  const result = (await (await call('tools/call', { name: 'memory_status', arguments: { namespaces: ['global'] } })).json()).result;
  assert.equal(result.resultType, 'complete');
  assert(!result.isError);
  assert.equal(JSON.parse(result.content[0].text).database, 'ok');
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(JSON.parse(result.content[0].text).version, pkg.version);
  const denied = await call('tools/call', { name: 'memory_write', arguments: fact() });
  assert.equal(denied.status, 403);
  const challenge = denied.headers.get('www-authenticate') ?? '';
  assert.match(challenge, /error="insufficient_scope"/);
  assert.match(challenge, /scope="memory:write"/);
});

test('SDK 客户端完成 MCP 握手、工具发现、读写及工具权限', async () => {
  for (const token of [writer, reader]) {
    const client = new Client({ name: 'synthetic-client', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const list = await client.listTools(); assert.equal(list.tools.length, 12);
      assert(list.tools.some(t => t.name === 'memory_context'));
      assert(!list.tools.some(t => t.name === ['memory', 'core'].join('_')));
      assert(client.getInstructions()?.includes('Shared Memory Policy v1'));
      const writeTool = list.tools.find(t => t.name === 'memory_write')!;
      for (const field of ['namespace', 'type']) assert(writeTool.inputSchema.required?.includes(field));
      assert(writeTool.inputSchema.properties?.device_tags);
      const write = client.callTool({ name: 'memory_write', arguments: { ...fact(), device_tags: ['MCP-Desk', 'mcp-laptop'] } });
      if (token === reader) {
        await assert.rejects(write, { name: InsufficientScopeError.name, requiredScope: 'memory:write' });
      } else {
        assert(!(await write).isError);
      }
      const context = await client.callTool({ name: 'memory_context', arguments: { namespaces: ['global'] } }); assert(!context.isError);
      for (const [name, args] of [['memory_namespaces', {}], ['memory_list', { namespaces: ['global'], device_tags: ['MCP-Desk'], limit: 1 }]] as const) {
        assert.equal(list.tools.find(t => t.name === name)?.annotations?.readOnlyHint, true);
        const result = await client.callTool({ name, arguments: args });
        assert(!result.isError);
        const content = result.content as { type: string; text: string }[];
        const data = JSON.parse(content[0]!.text);
        assert(Array.isArray(name === 'memory_namespaces' ? data.namespaces : data.memories));
        if (name === 'memory_list') assert.deepEqual(data.memories[0].device_tags, ['mcp-desk', 'mcp-laptop']);
      }
      assert((await client.callTool({ name: 'memory_list', arguments: { namespaces: ['global'], cursor: 'bm90LWpzb24' } })).isError);
      assert.equal(list.tools.find(t => t.name === 'memory_status')?.annotations?.readOnlyHint, true);
      const status = await client.callTool({ name: 'memory_status', arguments: { namespaces: ['global'] } });
      assert(!status.isError);
      const data = JSON.parse((status.content as { text: string }[])[0]!.text);
      assert.equal(data.database, 'ok'); assert.equal(data.embedding.state, 'disabled');
      assert.equal(typeof data.memories.active, 'number');
      assert((await client.callTool({ name: 'memory_status', arguments: {} })).isError);
    } finally { await client.close(); }
  }
});
const testRun = randomUUID();
const syntheticEmbedder = (model = 'synthetic-test-only'): Embedder => ({ model: `${model}-${testRun}`, dtype: 'test', dimensions: 3,
  status: { state: 'ready', error_code: null },
  embed: async () => [1, 0, 0],
});
test('真实 Qdrant 索引、旧版本过滤、失败重试、重启恢复和模型集合切换', async () => {
  function runCli(command: 'reindex' | 'retry') {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), command], {
      encoding: 'utf8', timeout: 15000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
  }
  const embedder = syntheticEmbedder();
  const indexer = new Indexer(pool, qdrant, embedder);
  const input = fact('test.vector', 'vector 事实');
  const memory = writtenMemory(await store.write('test', input));
  runCli('reindex');
  for (let i = 0; i < 60 && (await pool.query('SELECT 1 FROM index_jobs')).rowCount; i++) await indexer.tick();
  const generation = collectionName(embedder);
  assert.equal((await pool.query('SELECT name FROM index_generations WHERE active')).rows[0]?.name, generation);
  const status = new MemoryStatus(pool, qdrant, embedder);
  assert.equal((await status.get({ namespaces: ['global'] })).status, 'ok');
  assert((await qdrant.search(generation, [1, 0, 0], 100, globalScope)).some(row => row.id === memory.id));
  let inferenceCalls = 0;
  const changedDimensions: Embedder = {
    ...embedder, dimensions: 4, embed: async () => { inferenceCalls++; return [1, 0, 0, 0]; },
  };
  const mismatched = await new Search(pool, qdrant, changedDimensions).search({ namespaces: ['global'], query: 'vector' });
  assert.equal(mismatched.degraded, true);
  assert.equal(inferenceCalls, 0);
  await store.write('test', { ...fact(input.key, 'vector 更新'), expected_version: 1 });
  const indexing = await status.get({ namespaces: ['global'] });
  assert.equal(indexing.status, 'degraded'); assert.equal(indexing.search_mode, 'hybrid');
  const search = await new Search(pool, qdrant, embedder).search({ namespaces: ['global'], query: '不存在的词语' });
  assert(!search.memories.some(row => row.id === memory.id));
  const broken = new Qdrant({ qdrantUrl: 'http://127.0.0.1:1', qdrantKey: undefined });
  await assert.rejects(new Indexer(pool, broken, embedder).tick());
  assert.equal((await pool.query('SELECT attempts FROM index_jobs WHERE memory_id=$1', [memory.id])).rows[0]?.attempts, 1);
  const restarted = new Indexer(pool, qdrant, embedder);
  await pool.query("UPDATE index_jobs SET attempts=10,failed=true,error_code='index_failed',available_at=now()+interval '1 hour' WHERE memory_id=$1", [memory.id]);
  runCli('retry');
  const job = (await pool.query('SELECT attempts,failed,error_code,available_at<=now() AS ready FROM index_jobs WHERE memory_id=$1', [memory.id])).rows[0];
  assert.deepEqual(job, { attempts: 0, failed: false, error_code: null, ready: true });
  await restarted.tick();
  const fresh = await qdrant.search(generation, [1, 0, 0], 100, globalScope);
  assert.equal(fresh.find(row => row.id === memory.id)?.payload.version, 2);
  const fallback = await new Search(pool, broken, embedder).search({ namespaces: ['global'], query: 'vector' });
  assert.equal(fallback.degraded, true); assert(fallback.memories.some(row => row.id === memory.id));
  const next = syntheticEmbedder('synthetic-test-only-next');
  const switching = new Indexer(pool, qdrant, next);
  await switching.tick();
  assert.equal((await pool.query('SELECT name FROM index_generations WHERE active')).rows[0]?.name, generation);
  for (let i = 0; i < 60 && (await pool.query('SELECT 1 FROM index_jobs')).rowCount; i++) await switching.tick();
  assert.equal((await pool.query('SELECT name FROM index_generations WHERE active')).rows[0]?.name, collectionName(next));
  await store.write('test', { ...fact(input.key, 'vector 切换后更新'), expected_version: 2 });
  await switching.tick();
  assert.equal((await pool.query('SELECT 1 FROM index_jobs')).rowCount, 0);

  await restarted.tick();
  assert.equal((await pool.query('SELECT name FROM index_generations WHERE active')).rows[0]?.name, collectionName(next));
  assert.equal((await pool.query('SELECT 1 FROM index_jobs WHERE memory_id=$1', [memory.id])).rowCount, 1);
  await restarted.tick();
  assert.equal((await pool.query('SELECT name FROM index_generations WHERE active')).rows[0]?.name, generation);
  assert.equal((await qdrant.search(generation, [1, 0, 0], 100, globalScope)).find(row => row.id === memory.id)?.payload.version, 3);

  // 空闲时丢失集合，重启探测后必须重建所有向量才能重新启用。
  await qdrant.request(`/collections/${generation}`, 'DELETE');
  const recovered = new Indexer(pool, qdrant, embedder);
  await recovered.tick();
  assert.equal((await pool.query('SELECT active FROM index_generations WHERE name=$1', [generation])).rows[0].active, false);
  assert.equal((await pool.query('SELECT 1 FROM index_entries WHERE generation=$1', [generation])).rowCount, 0);
  for (let i = 0; i < 60 && (await pool.query('SELECT 1 FROM index_jobs')).rowCount; i++) await recovered.tick();
  assert.equal((await pool.query('SELECT active FROM index_generations WHERE name=$1', [generation])).rows[0].active, true);
  assert.equal((await qdrant.search(generation, [1, 0, 0], 100, globalScope)).find(row => row.id === memory.id)?.payload.version, 3);

  // 旧版本推理失败时，新写入已经重置了任务，不能再推迟新版本的索引。
  await store.write('test', { ...fact(input.key, '等待推理的版本'), expected_version: 3 });
  const failing = new Indexer(pool, qdrant, { ...embedder, embed: async () => {
    await store.write('test', { ...fact(input.key, '并发保存的新版本'), expected_version: 4 });
    throw new Error('synthetic inference failure');
  } });
  await assert.rejects(failing.tick(), /synthetic inference failure/);
  const freshJob = await pool.query('SELECT attempts,available_at<=now() AS ready FROM index_jobs WHERE memory_id=$1', [memory.id]);
  assert.deepEqual(freshJob.rows[0], { attempts: 0, ready: true });
  await recovered.tick();

  // 集合在两次探测之间丢失，写入失败应立即触发重新检查。
  await qdrant.request(`/collections/${generation}`, 'DELETE');
  await store.write('test', { ...fact(input.key, '集合丢失后更新'), expected_version: 5 });
  await assert.rejects(recovered.tick(), /qdrant_404/);
  await recovered.tick();
  assert.equal((await pool.query('SELECT active FROM index_generations WHERE name=$1', [generation])).rows[0].active, false);
  await pool.query('UPDATE index_jobs SET available_at=now() WHERE memory_id=$1', [memory.id]);
  for (let i = 0; i < 60 && (await pool.query('SELECT 1 FROM index_jobs')).rowCount; i++) await recovered.tick();
  assert.equal((await pool.query('SELECT active FROM index_generations WHERE name=$1', [generation])).rows[0].active, true);
  assert.equal((await qdrant.search(generation, [1, 0, 0], 100, globalScope)).find(row => row.id === memory.id)?.payload.version, 6);
});
test('新集合登记任务失败时整体回滚，下一轮仍会登记全部事实', async () => {
  const embedder = syntheticEmbedder('synthetic-test-only-registration');
  const name = collectionName(embedder);
  const limited = createPool(connection);
  const setup = await limited.connect();
  await setup.query('SET statement_timeout=200'); setup.release();
  const blocker = await pool.connect();
  try {
    await qdrant.ensure(name, embedder.dimensions);
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE index_jobs IN ACCESS EXCLUSIVE MODE');
    await assert.rejects(new Indexer(limited, qdrant, embedder).tick());
    await blocker.query('ROLLBACK');
    assert.equal((await pool.query('SELECT 1 FROM index_generations WHERE name=$1', [name])).rowCount, 0);
    const indexer = new Indexer(pool, qdrant, embedder);
    await indexer.tick();
    const missing = await pool.query(`SELECT m.id FROM memories m
      LEFT JOIN index_entries e ON e.memory_id=m.id AND e.generation=$1
      LEFT JOIN index_jobs j ON j.memory_id=m.id
      WHERE m.deleted_at IS NULL AND e.memory_id IS NULL AND j.memory_id IS NULL`, [name]);
    assert.equal(missing.rowCount, 0);
  } finally {
    await blocker.query('ROLLBACK'); blocker.release();
    await limited.end();
    await qdrant.request(`/collections/${name}`, 'DELETE');
    await pool.query('DELETE FROM index_generations WHERE name=$1', [name]);
  }
});

test('已过期记忆的失败任务不阻止启用当前有效记忆的向量索引', async t => {
  const schema = `index_expiry_${randomUUID().replaceAll('-', '')}`;
  await pool.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connection!);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  const isolated = createPool(url.href);
  t.after(async () => {
    await isolated.end();
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  });
  await migrate(isolated);
  const isolatedStore = new Store(isolated);
  const embedder = syntheticEmbedder('expired-index-job');
  const name = collectionName(embedder);
  await qdrant.ensure(name, embedder.dimensions);
  t.after(() => qdrant.request(`/collections/${name}`, 'DELETE'));
  await isolated.query(`INSERT INTO index_generations(name,model,dtype,dimensions) VALUES($1,$2,$3,$4)`,
    [name, embedder.model, embedder.dtype, embedder.dimensions]);
  const expired = writtenMemory(await isolatedStore.write('test', { ...fact(), expires_at: '2000-01-01T00:00:00Z' }));
  const current = writtenMemory(await isolatedStore.write('test', fact()));
  await isolated.query('UPDATE index_jobs SET failed=true WHERE memory_id=$1', [expired.id]);

  await new Indexer(isolated, qdrant, embedder).tick();

  const status = await new MemoryStatus(isolated, qdrant, embedder).get(globalScope);
  assert.equal(status.search_mode, 'hybrid');
  assert.equal(status.index?.indexed, 1);
  assert.equal(status.index?.failed, 1);
  assert.deepEqual((await qdrant.search(name, [1, 0, 0], 10, globalScope)).map(hit => hit.id), [current.id]);
});

test('推理过程中发生删除不会把旧向量写回索引', async () => {
  const input = fact('test.delete-during-index', '索引过程中的合成事实');
  const memory = writtenMemory(await store.write('test', input));
  let first = true;
  const embedder = syntheticEmbedder('synthetic-test-only-next');
  embedder.embed = async () => {
    if (first) { first = false; await store.delete('racer', { id: memory.id, expected_version: 1, idempotency_key: randomUUID() }); }
    return [1, 0, 0];
  };
  const indexer = new Indexer(pool, qdrant, embedder);
  await indexer.tick();
  await indexer.tick();
  await assert.rejects(store.get({ id: memory.id }));
  assert(!(await qdrant.search(collectionName(embedder), [1, 0, 0], 100, globalScope)).some(hit => hit.id === memory.id));
});
test('删除即时清除数据库正文、历史、来源和幂等缓存，并传播所有集合', async () => {
  const input = fact('test.deleted', '删除后不得保留的合成正文');
  const memory = writtenMemory(await store.write('test', input));
  const embedder = syntheticEmbedder('synthetic-test-only-next');
  const indexer = new Indexer(pool, qdrant, embedder);
  for (let i = 0; i < 20 && (await pool.query('SELECT 1 FROM index_jobs')).rowCount; i++) await indexer.tick();
  await store.delete('test', { id: memory.id, expected_version: 1, idempotency_key: randomUUID() });
  await assert.rejects(store.get({ id: memory.id }));
  await assert.rejects(store.history({ id: memory.id }));
  assert.equal((await pool.query('SELECT 1 FROM memory_sources WHERE memory_id=$1', [memory.id])).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM memory_events WHERE memory_id=$1', [memory.id])).rowCount, 0);
  const replay = await store.write('test', input); assert.equal(replay.status, 'deleted');
  assert(!(JSON.stringify((await pool.query('SELECT result FROM idempotency WHERE memory_id=$1', [memory.id])).rows)).includes(input.content));
  // 即使未配置模型，也必须消费索引删除任务。
  const deletions = new Indexer(pool, qdrant);
  await deletions.tick();
  for (const row of (await pool.query('SELECT name FROM index_generations')).rows) {
    assert(!(await qdrant.search(row.name, [1, 0, 0], 100, globalScope)).some(hit => hit.id === memory.id));
  }
});

test('向量在候选截断前过滤分区、子层级和全部标签，回查再次过滤', async () => {
  const embedder = syntheticEmbedder('synthetic-partition-filter');
  const name = collectionName(embedder);
  const previous = (await pool.query('SELECT name FROM index_generations WHERE active')).rows[0]?.name;
  const result = await store.write('test', { ...fact('partition.vector', '合成向量目标'), namespace: 'projects/vector-filter/home/linux',
    tags: ['linux', 'unraid'], device_tags: ['Desk-A', 'Laptop-B'], type: 'decision' });
  const target = await store.get({ id: writtenMemory(result).id });
  try {
    await qdrant.ensure(name, 3);
    await qdrant.upsert(name, target, [0.9, 0.1, 0]);
    const indexed = await qdrant.request<{ payload: { namespace_paths: string[]; device_tags: string[] } }>(
      `/collections/${name}/points/${target.id}`);
    assert.deepEqual(indexed.payload.namespace_paths, ['projects', 'projects/vector-filter', 'projects/vector-filter/home', 'projects/vector-filter/home/linux']);
    assert.deepEqual(indexed.payload.device_tags, ['desk-a', 'laptop-b']);
    // 集合格式允许数字点 ID 和缺少版本的 payload，这些点不是当前记忆。
    await qdrant.request(`/collections/${name}/points?wait=true`, 'PUT', { points: [
      { id: 123, vector: [1, 0, 0], payload: { ...indexed.payload, version: 1 } },
      { id: randomUUID(), vector: [1, 0, 0], payload: { ...indexed.payload, version: null } },
    ] });
    await qdrant.request(`/collections/${name}/points?wait=true`, 'PUT', { points: Array.from({ length: 110 }, () => ({
      id: randomUUID(), vector: [1, 0, 0], payload: { version: 1, namespace: 'projects/vector-filter/home-other',
        namespace_paths: ['projects', 'projects/vector-filter', 'projects/vector-filter/home-other'], tags: ['linux', 'unraid'], type: 'decision' },
    })) });
    await pool.query('UPDATE index_generations SET active=false');
    await pool.query(`INSERT INTO index_generations(name,model,dtype,dimensions,active) VALUES($1,$2,$3,3,true)
      ON CONFLICT(name) DO UPDATE SET active=true`, [name, embedder.model, embedder.dtype]);
    const search = new Search(pool, qdrant, embedder);
    const scope = { namespaces: ['projects/vector-filter/home'], include_descendants: true,
      tags: ['linux', 'unraid'], device_tags: ['desk-a', 'LAPTOP-B'], type: 'decision' };
    const hits = await search.search({ ...scope, query: 'nonlexical-needle-928104' });
    assert.equal(hits.degraded, false); assert.deepEqual(hits.memories.map(m => m.id), [target.id]);
    for (const override of [{ include_descendants: false }, { tags: ['linux', 'missing'] }, { device_tags: ['missing'] }, { type: 'fact' }]) {
      assert.equal((await search.search({ ...scope, ...override, query: 'nonlexical-needle-928104' })).memories.length, 0);
    }
    // 模拟索引 payload 与当前数据库不一致；返回前必须再次检查范围。
    await pool.query("UPDATE memories SET device_tags='{}' WHERE id=$1", [target.id]);
    assert.equal((await search.search({ ...scope, query: 'nonlexical-needle-928104' })).memories.length, 0);
    await pool.query("UPDATE memories SET device_tags=$2,namespace='projects/elsewhere' WHERE id=$1", [target.id, target.device_tags]);
    assert.equal((await search.search({ ...scope, query: 'nonlexical-needle-928104' })).memories.length, 0);
  } finally {
    await pool.query('UPDATE index_generations SET active=false WHERE name=$1', [name]);
    if (previous) await pool.query('UPDATE index_generations SET active=true WHERE name=$1', [previous]);
    await qdrant.request(`/collections/${name}`, 'DELETE');
    await pool.query('DELETE FROM index_generations WHERE name=$1', [name]);
  }
});

test('reset-index 只删除数据库登记的集合，保留事实并重新登记任务', async t => {
  const indexed = collectionName(syntheticEmbedder('reset-index'));
  const other = collectionName(syntheticEmbedder('another-instance'));
  await qdrant.ensure(other, 3);
  t.after(() => qdrant.request<void>(`/collections/${other}`, 'DELETE'));
  await qdrant.ensure(indexed, 3);
  await pool.query('INSERT INTO index_generations(name,model,dtype,dimensions) VALUES($1,$2,$3,3)', [indexed, 'test', 'test']);
  const saved = fact('reset-index.example');
  await store.write('reset-test', saved);
  const before = (await pool.query('SELECT count(*) FROM memories')).rows[0].count;
  function reset(...args: string[]) {
    return spawnSync(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'reset-index', ...args],
      { encoding: 'utf8', timeout: 30_000 });
  }
  const unconfirmed = reset();
  assert.equal(unconfirmed.status, 1);
  assert.match(unconfirmed.stderr, /--confirm/);
  assert((await qdrant.collectionNames()).includes(indexed));
  const result = reset('--confirm');
  assert.equal(result.status, 0, result.stderr);
  const remaining = await qdrant.collectionNames();
  assert(remaining.includes(other));
  assert(!remaining.includes(indexed));
  assert.equal((await pool.query('SELECT name FROM index_generations')).rowCount, 0);
  assert.equal((await pool.query('SELECT count(*) FROM memories')).rows[0].count, before);
  assert.equal((await store.get({ namespace: saved.namespace, key: saved.key })).content, saved.content);
  assert.equal((await pool.query('SELECT count(*) FROM index_jobs WHERE NOT failed')).rows[0].count, before);
});

test('整理 API 只发送所选当前事实，返回建议不写库，并处理错误/超时/非法响应', async () => {
  const input = fact('test.organize', '选中的合成事实');
  const memory = writtenMemory(await store.write('test', input));
  const second = writtenMemory(await store.write('test', fact('test.organize.second')));
  const ids = [second.id.toUpperCase(), memory.id, second.id];
  let mode = 'valid'; let calls = 0;
  const mock = createServer(async (req, res) => {
    calls++; assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const part of req) body += part;
    const data = JSON.parse(body);
    assert.equal(data.stream, false); assert.equal(data.model, 'synthetic-model');
    assert(!body.includes('synthetic:test')); assert(!body.includes('未选择的合成事实'));
    const facts = JSON.parse(data.messages[1].content) as { id: string }[];
    assert.deepEqual(facts.map(fact => fact.id), [second.id, memory.id]);
    if (mode === 'slow') { setTimeout(() => res.end('{}'), 100); return; }
    if (mode === 'error') { res.writeHead(500).end('{}'); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(mode === 'invalid' ? '{}' : JSON.stringify({ choices: [{ message: { content: JSON.stringify({ suggestions: [{ source_ids: [mode === 'unknown' ? randomUUID() : memory.id], content: '整理建议' }] }) } }] }));
  });
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const addr = mock.address(); assert(addr && typeof addr !== 'string');
  const settings = { ...cfg, organizeEnabled: true, llmBase: `http://127.0.0.1:${addr.port}/v1`, llmKey: 'synthetic-test', llmModel: 'synthetic-model' };
  try {
    await store.write('test', fact('test.not-selected', '未选择的合成事实'));
    const suggestions = await organize(pool, settings, ids);
    assert.equal(suggestions.applied, false);
    assert.deepEqual(suggestions.input_versions.map(fact => fact.id), [second.id, memory.id]);
    assert.equal((await store.get({ id: memory.id })).content, input.content);
    for (mode of ['error', 'invalid', 'unknown', 'slow']) await assert.rejects(organize(pool, settings, ids, mode === 'slow' ? 10 : 1000));
    const beforeDisabled = calls;
    await assert.rejects(organize(pool, { ...settings, organizeEnabled: false }, [memory.id]));
    await assert.rejects(organize(pool, settings, [memory.id, randomUUID()]), { code: 'memory_not_found' });
    assert.equal(calls, beforeDisabled);
  } finally { await new Promise<void>(resolve => { mock.close(() => resolve()); mock.closeAllConnections(); }); }
});

test('OAuth 管理台授权、独立客户端、授权码与 PKCE、拒绝、刷新轮换和撤销', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'uni-memory-oauth-'));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwksPath = join(directory, 'jwks.json');
  await writeFile(jwksPath, JSON.stringify({ keys: [{ ...privateKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' }] }));
  const oauthServer = createServer(); oauthServer.listen(0, '127.0.0.1'); await once(oauthServer, 'listening');
  const address = oauthServer.address(); assert(address && typeof address !== 'string');
  const local = `http://127.0.0.1:${address.port}`;
  const origin = local.replace('http:', 'https:');
  const password = randomUUID();
  const adminSecretPath = join(directory, 'admin.json');
  const adminSecret = await generateAdminSecret(password);
  await writeFile(adminSecretPath, JSON.stringify(adminSecret), { mode: 0o600 });
  const settings = { ...cfg, publicUrl: origin, resource: `${origin}/mcp`, allowedOrigins: [origin],
    oauthRollingGrantClients: ['synthetic-chatgpt'],
    adminEnabled: true, adminUsername: 'synthetic', adminSecretPath, trustProxy: ['loopback'],
    cookieKey: randomBytes(32).toString('hex'), jwksPath,
    oauthClients: JSON.stringify([
      { client_id: 'synthetic-chatgpt', redirect_uris: [`${origin}/callback`] },
      { client_id: 'synthetic-second', application_type: 'native', redirect_uris: ['http://127.0.0.1/callback'] },
    ]) };
  const provider = await createOAuth(pool, settings);
  oauthServer.on('request', createApp({ cfg: settings, pool, qdrant, provider }));
  const jar = new Map<string, string>();
  let csrf = '';
  async function http(path: string, body?: URLSearchParams | object, headers: Record<string, string> = {}) {
    const target = new URL(path, origin);
    assert.equal(target.origin, origin);
    const form = body instanceof URLSearchParams;
    const response = await fetch(local + target.pathname + target.search, { redirect: 'manual', method: body ? 'POST' : 'GET',
      headers: { 'x-forwarded-proto': 'https', 'x-uni-memory-admin': '1',
        Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(body && { Origin: origin, 'x-csrf-token': csrf, 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' }),
        ...headers },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body) });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';'); const index = pair!.indexOf('='); jar.set(pair!.slice(0, index), pair!.slice(index + 1));
    }
    return response;
  }
  async function authorize(verifier: string, clientId = 'synthetic-chatgpt', decision = 'allow') {
    const callbackUrl = (clientId === 'synthetic-second' ? local : origin) + '/callback';
    const params = new URLSearchParams({ client_id: clientId, redirect_uri: callbackUrl, response_type: 'code', scope: 'offline_access memory:read',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: settings.resource, state: 'synthetic-state', prompt: 'consent' });
    let response = await http(`/oauth/auth?${params}`);
    for (let i = 0; i < 12; i++) {
      const location = response.headers.get('location');
      if (location?.startsWith(callbackUrl)) {
        const callback = new URL(location); assert.equal(callback.searchParams.get('state'), 'synthetic-state');
        assert.equal(callback.searchParams.get('iss'), `${origin}/oauth`);
        if (decision === 'deny') {
          assert.equal(callback.searchParams.get('error'), 'access_denied');
          assert.equal(callback.searchParams.get('code'), null);
          return '';
        }
        assert(callback.searchParams.get('code'), await response.text()); return callback.searchParams.get('code')!;
      }
      assert(location, `OAuth missing redirect: ${response.status} ${await response.text()}`);
      response = await http(location);
      if (response.status === 200 && new URL(location, origin).pathname.startsWith('/admin/oauth/')) {
        const api = new URL(location, origin).pathname + '/decision';
        const details = await http(api);
        assert.equal(details.status, 200, await details.clone().text());
        const phase = (await details.json()).phase;
        const answer = await http(api, { decision: phase === 'login' ? 'continue' : decision });
        assert.equal(answer.status, 200, await answer.clone().text());
        response = await http((await answer.json()).next);
      }
    }
    throw new Error('OAuth redirect loop');
  }
  try {
    const otp = new TOTP({ secret: Secret.fromBase32(adminSecret.totp_secret) }).generate();
    const login = await http('/admin/api/login', { username: 'synthetic', password, code: otp });
    assert.equal(login.status, 200);
    ({ csrf } = await login.json());
    const metadata = await (await http('/oauth/.well-known/oauth-authorization-server')).json();
    assert(metadata.code_challenge_methods_supported.includes('S256'));
    const canonicalMetadata = await http('/.well-known/oauth-authorization-server/oauth');
    assert.equal(canonicalMetadata.status, 200);
    assert.deepEqual(await canonicalMetadata.json(), metadata);
    const unauthenticated = await http('/mcp');
    const resourceMetadata = unauthenticated.headers.get('www-authenticate');
    assert.equal(unauthenticated.status, 401);
    assert.equal(resourceMetadata, `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
    assert.deepEqual((await (await http('/.well-known/oauth-protected-resource/mcp')).json()).authorization_servers, [`${origin}/oauth`]);
    const badCallback = await http(`/oauth/auth?${new URLSearchParams({ client_id: 'synthetic-chatgpt', redirect_uri: 'https://attacker.invalid', response_type: 'code', scope: 'openid' })}`);
    assert.equal(badCallback.status, 400);
    const badResource = await http(`/oauth/auth?${new URLSearchParams({ client_id: 'synthetic-chatgpt', redirect_uri: `${origin}/callback`, response_type: 'code', scope: 'openid', resource: 'https://attacker.invalid', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' })}`);
    const badLocation = badResource.headers.get('location');
    assert(badResource.status === 400 || badLocation?.includes('error='));
    const verifier = randomBytes(48).toString('base64url');
    await authorize(verifier, 'synthetic-second', 'deny');
    const code = await authorize(verifier);
    const params = new URLSearchParams({ grant_type: 'authorization_code', client_id: 'synthetic-chatgpt', redirect_uri: `${origin}/callback`, code, code_verifier: verifier, resource: settings.resource });
    const tokenResponse = await http('/oauth/token', params);
    const tokens = await tokenResponse.json(); assert.equal(tokenResponse.status, 200, JSON.stringify(tokens));
    assert(tokens.refresh_token);
    assert.equal(tokens.token_type.toLowerCase(), 'bearer');
    assert(!tokens.id_token);
    const call = await http('/v1/memories/context?namespaces=global', undefined, { Authorization: `Bearer ${tokens.access_token}` }); assert.equal(call.status, 200);
    const replay = await http('/oauth/token', params); assert.equal(replay.status, 400);
    const secondCode = await authorize(verifier, 'synthetic-second');
    const secondParams = new URLSearchParams({ ...Object.fromEntries(params), code: secondCode, client_id: 'synthetic-second', redirect_uri: `${local}/callback` });
    const second = await (await http('/oauth/token', secondParams)).json();
    assert(second.access_token);
    assert.notEqual(second.access_token, tokens.access_token);
    const secondAccess = await provider.AccessToken.find(second.access_token);
    assert.equal(secondAccess?.clientId, 'synthetic-second');
    const wrongVerifierCode = await authorize(verifier);
    const wrong = await http('/oauth/token', new URLSearchParams({ ...Object.fromEntries(params), code: wrongVerifierCode, code_verifier: randomBytes(48).toString('base64url') })); assert.equal(wrong.status, 400);
    const freshCode = await authorize(verifier);
    const fresh = await (await http('/oauth/token', new URLSearchParams({ ...Object.fromEntries(params), code: freshCode }))).json();
    async function makeGrantNearlyExpire(accessToken: string) {
      const grantId = (await provider.AccessToken.find(accessToken))?.grantId;
      assert(grantId);
      const { rows } = await pool.query<{ exp: number }>(`UPDATE oauth_state
        SET expires_at=now()+interval '5 minutes',
          payload=jsonb_set(payload,'{exp}',to_jsonb(floor(extract(epoch from now()))::bigint+300))
        WHERE model='Grant' AND id=$1 RETURNING (payload->>'exp')::int AS exp`, [grantId]);
      return { grantId, exp: rows[0]!.exp };
    }
    const rolling = await makeGrantNearlyExpire(fresh.access_token);
    const fixed = await makeGrantNearlyExpire(second.access_token);
    const refreshed = await (await http('/oauth/token', new URLSearchParams({ grant_type: 'refresh_token', client_id: 'synthetic-chatgpt', refresh_token: fresh.refresh_token, resource: settings.resource }))).json();
    assert(refreshed.access_token); assert(refreshed.refresh_token); assert.notEqual(refreshed.refresh_token, fresh.refresh_token);
    const rollingGrant = await provider.Grant.find(rolling.grantId);
    assert(typeof rollingGrant?.exp === 'number' && rollingGrant.exp - rolling.exp > 13 * 86400);
    const fixedRenewal = await http('/oauth/token', new URLSearchParams({ grant_type: 'refresh_token',
      client_id: 'synthetic-second', refresh_token: second.refresh_token, resource: settings.resource }));
    assert.equal(fixedRenewal.status, 200, await fixedRenewal.clone().text());
    assert.equal((await provider.Grant.find(fixed.grantId))?.exp, fixed.exp);
    const unrelated = await http(metadata.revocation_endpoint, new URLSearchParams({ client_id: 'synthetic-second', token: refreshed.refresh_token }));
    assert.equal(unrelated.status, 200);
    assert.equal((await http('/v1/memories/context?namespaces=global', undefined, { Authorization: `Bearer ${refreshed.access_token}` })).status, 200);
    const revoked = await http(metadata.revocation_endpoint, new URLSearchParams({ client_id: 'synthetic-chatgpt', token: refreshed.refresh_token, token_type_hint: 'refresh_token' }));
    assert.equal(revoked.status, 200);
    const afterRevoke = await http('/oauth/token', new URLSearchParams({ grant_type: 'refresh_token',
      client_id: 'synthetic-chatgpt', refresh_token: refreshed.refresh_token, resource: settings.resource }));
    assert.equal(afterRevoke.status, 400);
    assert.equal((await afterRevoke.json()).error, 'invalid_grant');
    assert.equal(await provider.Grant.find(rolling.grantId), undefined);

    assert.equal((await http('/v1/memories/context?namespaces=global', undefined, { Authorization: `Bearer ${refreshed.access_token}` })).status, 401);
    assert.equal((await http('/v1/memories/context?namespaces=global', undefined, { Authorization: `Bearer ${second.access_token}` })).status, 200);
  } finally {
    await new Promise<void>(resolve => { oauthServer.close(() => resolve()); oauthServer.closeAllConnections(); });
    await rm(directory, { recursive: true, force: true });
  }
});
