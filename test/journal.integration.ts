import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createPool } from '../src/db.js';
import { migrate, readMigrations } from '../src/migrations.js';
import { Qdrant } from '../src/qdrant.js';
import { Search } from '../src/search.js';
import { Store } from '../src/store.js';
import { createBearer } from '../src/tokens.js';

test('日记经 REST 与 MCP 跨天关联、幂等写入和更正，浏览页独立提供', async t => {
  const connection = process.env.DATABASE_URL;
  assert(connection && new URL(connection).pathname === '/uni_memory_test', '仅使用专用测试数据库');
  const schema = 'journal_test_' + randomUUID().replaceAll('-', '');
  const basePool = createPool(connection);
  t.after(async () => {
    await basePool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await basePool.end();
  });
  await basePool.query(`CREATE SCHEMA ${schema}`);
  const isolated = new URL(connection);
  isolated.searchParams.set('options', `-c search_path=${schema},public`);
  const pool = createPool(isolated.href);
  t.after(() => pool.end());
  await migrate(pool, await readMigrations());
  const server = createServer().listen(0, '127.0.0.1');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const cfg = config({ PUBLIC_URL: base });
  const qdrant = new Qdrant(cfg);
  const store = new Store(pool);
  server.on('request', createApp({ cfg, qdrant, store, search: new Search(store, qdrant) }));
  const writer = (await createBearer(pool, { client_id: 'journal-writer', scopes: ['memory:read', 'memory:write'] })).token;
  const reader = (await createBearer(pool, { client_id: 'journal-reader', scopes: ['memory:read'] })).token;
  function post(path: string, input: unknown, token?: string) {
    return fetch(base + '/v1/journal/' + path, {
      method: 'POST', headers: {
        'Content-Type': 'application/json', Origin: base, ...(token ? { Authorization: 'Bearer ' + token } : {}),
      }, body: JSON.stringify(input),
    });
  }
  const page = await fetch(base + '/journal/?day=2026-11-29');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /connect-src 'self'/);
  const script = /src="(\/journal\/assets\/[^"]+\.js)"/.exec(await page.text())?.[1];
  assert(script);
  assert.equal((await fetch(base + script, { headers: { Origin: base } })).status, 200);

  const flight = { occurred_on: '2026-11-27', occurred_time: '11:20', content: '订了高铁票',
    event: { title: '参加小王的婚礼', theme: '生活' }, idempotency_key: randomUUID() };
  assert.equal((await post('records/search', { day: flight.occurred_on })).status, 401);
  assert.equal((await post('records', flight, reader)).status, 403);
  const attempts = await Promise.all([post('records', flight, writer), post('records', flight, writer)]);
  assert(attempts.every(response => response.ok));
  const saved = await attempts[0]!.json();
  assert.deepEqual(await attempts[1]!.json(), saved);
  assert.equal((await post('records', { ...flight, content: '改了请求内容' }, writer)).status, 409);

  const client = new Client({ name: 'journal-check', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base),
    { requestInit: { headers: { Authorization: 'Bearer ' + writer } } }));
  const hotel = { occurred_on: '2026-11-29', content: '订好了婚礼期间的酒店', event_id: saved.event_id, idempotency_key: randomUUID() };
  const written = await client.callTool({ name: 'journal_write', arguments: hotel });
  assert(!written.isError, JSON.stringify(written));
  const result = await client.callTool({ name: 'journal_events', arguments: { query: '生活' } });
  assert(!result.isError);
  const contents = result.content as { text: string }[];
  assert.equal(JSON.parse(contents[0]!.text).events[0].id, saved.event_id);

  const firstPage = await post('records/search', { event_id: saved.event_id, limit: 1 }, reader);
  const first = await firstPage.json();
  assert.deepEqual(first.records.map((row: { content: string }) => row.content), [hotel.content]);
  assert.equal(first.records[0].occurred_time, null);
  const second = await (await post('records/search', { event_id: saved.event_id, cursor: first.next_cursor }, reader)).json();
  assert.equal(second.records[0].id, saved.id);
  assert.equal(second.records[0].occurred_time, '11:20');
  assert.equal(second.next_cursor, null);

  const correction = { occurred_on: '2026-11-26', content: '订了去杭州的高铁票', id: saved.id,
    expected_version: saved.version, idempotency_key: randomUUID() };
  assert.equal((await post('records', correction, writer)).status, 200);
  assert.equal((await post('records', { ...correction, idempotency_key: randomUUID() }, writer)).status, 409);
  const old = await (await post('records/search', { day: flight.occurred_on }, reader)).json();
  const moved = await (await post('records/search', { day: correction.occurred_on }, reader)).json();
  assert.deepEqual(old.records, []);
  assert.equal(moved.records[0].event.id, saved.event_id);
  assert.equal(moved.records[0].content, correction.content);
  assert.equal((await post('records/search', { day: '2026-02-31' }, reader)).status, 400);

  let audit: { route: string; tool: string | null; details: unknown }[] = [];
  for (let i = 0; i < 20; i++) {
    audit = (await pool.query<typeof audit[number]>(`SELECT route,tool,details FROM request_audit
      WHERE request_id=$1 OR (client_id='journal-writer' AND tool IN ('journal_events','journal_write'))`,
    [firstPage.headers.get('x-request-id')])).rows;
    if (audit.length === 3) break;
    await delay(25);
  }
  assert.deepEqual(audit.map(row => row.tool ?? row.route).sort(), [
    '/v1/journal/records/search', 'journal_events', 'journal_write',
  ]);
  for (const privateText of [flight.event.title, hotel.content]) assert(!JSON.stringify(audit).includes(privateText));
});
