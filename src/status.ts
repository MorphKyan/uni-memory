import type { Pool } from 'pg';
import { collectionName, type Embedder } from './embedding.js';
import type { Qdrant } from './qdrant.js';
import { scopeFilter, scopeSchema, scopeValues, type MemoryScope } from './scope.js';
import { visible } from './store.js';
import { appVersion } from './config.js';

export interface MemoryStatistics {
  memories: { active: number; pinned: number; expired: number; last_updated_at: string | null };
  index: { total: number; indexed: number; queued: number; failed: number; active_generation: string | null };
}

async function statistics(pool: Pool, scope: MemoryScope, generation: string | null) {
  // 同一 SQL 快照内统计，索引与任务覆盖整个实例。
  const { rows } = await pool.query<MemoryStatistics>(`WITH scoped AS (
    SELECT expires_at,pinned,updated_at FROM memories WHERE deleted_at IS NULL AND ${scopeFilter}
  ), valid AS (SELECT id,version FROM memories WHERE ${visible})
  SELECT (SELECT json_build_object(
    'active',count(*) FILTER (WHERE expires_at IS NULL OR expires_at>now())::int,
    'pinned',count(*) FILTER (WHERE (expires_at IS NULL OR expires_at>now()) AND pinned)::int,
    'expired',count(*) FILTER (WHERE expires_at<=now())::int,
    'last_updated_at',max(updated_at)) FROM scoped) AS memories,
    (SELECT json_build_object('total',count(*)::int,
      'indexed',count(*) FILTER (WHERE e.version=m.version)::int,
      'queued',(SELECT count(*)::int FROM index_jobs WHERE NOT failed),
      'failed',(SELECT count(*)::int FROM index_jobs WHERE failed),
      'active_generation',(SELECT name FROM index_generations WHERE active))
    FROM valid m LEFT JOIN index_entries e ON e.memory_id=m.id AND e.generation=$6) AS index`,
  [...scopeValues(scope), generation]);
  return rows[0]!;
}

export class MemoryStatus {
  constructor(private pool: Pool, private qdrant: Qdrant, private embedder?: Embedder) {}
  async get(input: unknown) {
    const scope = scopeSchema.parse(input);
    const generation = this.embedder ? collectionName(this.embedder) : null;
    const [database, vectors] = await Promise.allSettled([
      statistics(this.pool, scope, generation), this.qdrant.collectionNames(),
    ]);
    const embedding = this.embedder ? {
      model: this.embedder.model, dtype: this.embedder.dtype, dimensions: this.embedder.dimensions,
      state: this.embedder.status.state, error_code: this.embedder.status.error_code,
    } : { model: null, dtype: null, dimensions: null, state: 'disabled', error_code: null };
    const diagnostics = {
      checked_at: new Date().toISOString(), version: appVersion, uptime_seconds: Math.floor(process.uptime()),
      scope, embedding, qdrant: vectors.status === 'fulfilled' ? 'ok' : 'unavailable',
    };
    if (database.status === 'rejected') {
      return { ...diagnostics, status: 'unavailable', database: 'unavailable', search_mode: 'unavailable', memories: null, index: null };
    }
    const { memories, index } = database.value;
    const collectionExists = generation !== null && vectors.status === 'fulfilled' && vectors.value.includes(generation);
    const hybrid = embedding.state === 'ready' && collectionExists && index.active_generation === generation;
    const complete = index.queued === 0 && index.failed === 0 && index.indexed === index.total;
    return {
      ...diagnostics, database: 'ok', memories, status: hybrid && complete ? 'ok' : 'degraded',
      index: { ...index, target_generation: generation, collection_exists: collectionExists },
      search_mode: hybrid ? 'hybrid' : 'keyword',
    };
  }
}
