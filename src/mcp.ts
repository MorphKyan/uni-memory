import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { appVersion } from './config.js';
import { AppError, memorySelector, writeSchema, deleteSchema, searchSchema, namespacesSchema, listSchema } from './validation.js';
import { hasScope, requireScope, type Identity } from './auth.js';
import type { Store } from './store.js';
import type { Search } from './search.js';
import { scopeSchema } from './scope.js';
import type { MemoryStatus } from './status.js';
import { summarizeMemoryResult, type ToolAudit } from './audit.js';
import { type Journal, journalEventsSchema, journalReadSchema, journalWriteSchema } from './journal.js';

const sharedMemoryPolicy = readFileSync(new URL('../../docs/shared-memory-policy.md', import.meta.url), 'utf8').trim();

export function createMcpServer(store: Store, search: Search, status: MemoryStatus, journal: Journal, identity: Identity, audit: (result: ToolAudit) => void) {
  const server = new McpServer({ name: 'uni-memory', version: appVersion }, {
    instructions: sharedMemoryPolicy,
  });
  function tool(name: string, description: string, schema: z.ZodType, scope: string, run: (input: unknown, metrics: ToolAudit) => Promise<unknown>) {
    server.registerTool(name, {
      description, inputSchema: schema,
      annotations: { readOnlyHint: scope === 'memory:read', destructiveHint: name === 'memory_delete', idempotentHint: true, openWorldHint: false },
      scopeChallenge: () => {
        if (hasScope(identity, scope)) return;
        audit({ error: 'insufficient_scope' });
        return { scopes: [scope] };
      },
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: [scope] }] },
    }, async input => {
      const started = performance.now();
      const metrics: ToolAudit = {};
      try {
        requireScope(identity, scope);
        const value = await run(input, metrics);
        Object.assign(metrics, summarizeMemoryResult(name, value));
        if (metrics.mutation_result === 'conflict') metrics.error = 'conflict';
        return { content: [{ type: 'text', text: JSON.stringify(value) }] };
      } catch (error) {
        const code = error instanceof AppError ? error.code : error instanceof z.ZodError ? 'invalid_input' : 'operation_failed';
        metrics.error = code;
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: code }) }] };
      } finally {
        metrics.tool_duration_ms = Math.round(performance.now() - started);
        audit(metrics);
      }
    });
  }
  tool('memory_search', '在指定 namespaces 中融合关键词与向量检索有效记忆；支持子分区、标签、设备与类型过滤，degraded=true 表示仅关键词生效。', searchSchema, 'memory:read', (input, metrics) => {
    metrics.search_timings_ms = {};
    return search.search(input, metrics.search_timings_ms);
  });
  tool('memory_get', '按 id 或 namespace+key 获取完整正文、来源与当前 version（更新或删除前先调用）。', memorySelector, 'memory:read', input => store.get(input));
  tool('memory_write', '全量创建或更新长期记忆（仅写入跨会话复用的稳定事实、偏好、决策与持续状态）；更新需传 expected_version，省略 device_tags 保留原设备列表，每次新操作用唯一 idempotency_key。', writeSchema, 'memory:write',
    (input, metrics) => store.write(identity.clientId, input, () => { metrics.idempotent_replay = true; }));
  tool('memory_history', '按 id 或 namespace+key 查看未删除记忆的变更历史与来源。', memorySelector, 'memory:read', input => store.history(input));
  tool('memory_delete', '按 id 与 expected_version 永久清除记忆及其来源与历史（不可撤销），每次新操作用唯一 idempotency_key。', deleteSchema, 'memory:write',
    (input, metrics) => store.delete(identity.clientId, input, () => { metrics.idempotent_replay = true; }));
  tool('memory_context', '读取指定 namespaces 的 key=overview 总览及置顶有效记忆，适合会话起步补全背景。', scopeSchema, 'memory:read', input => store.context(input));
  tool('memory_namespaces', '列出含有效记忆的分区及直属条目数，可用 parent 过滤自身及子分区。', namespacesSchema, 'memory:read', input => store.namespaces(input));
  tool('memory_list', '分页浏览指定 namespaces 下的有效记忆（按创建时间与 id 升序，用 next_cursor 续页）；返回正文与属性，来源与历史另查。', listSchema, 'memory:read', input => store.list(input));
  tool('memory_status', '统计指定 scope 的记忆数量并采样服务、数据库、向量库及索引状态（不触发模型加载）。', scopeSchema, 'memory:read', input => status.get(input));
  tool('journal_read', '按日期 day、事件 event_id、记录 record_id 或关键词 query 倒序检索日记，用 next_cursor 翻页。', journalReadSchema, 'memory:read', input => journal.read(input));
  tool('journal_events', '列举或搜索可跨客户端复用的日记事件 ID，用 next_cursor 翻页。', journalEventsSchema, 'memory:read', input => journal.events(input));
  tool('journal_write', '在准备回复用户前记录或更新第三人称行动日记；新行动直接写入，补充已有记录传 id 与 expected_version，关联事件传 event_id 或 event，使用 UUID 作为 idempotency_key。', journalWriteSchema, 'memory:write', input => journal.write(input));
  return server;
}
