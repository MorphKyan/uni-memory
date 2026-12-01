import type { Pool } from 'pg';
import { searchSchema } from './validation.js';
import type { SearchTimings } from './audit.js';
import { visible, type Memory } from './store.js';
import { collectionName, type Embedder } from './embedding.js';
import type { Qdrant } from './qdrant.js';
import { scopeFilter, scopeValues } from './scope.js';
import { transaction } from './db.js';

const similarityThreshold = 0.08;

export function fuse(lists: string[][], limit: number) {
  const scores = new Map<string, number>();
  for (const list of lists) {
    let rank = 1;
    for (const id of new Set(list)) {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + rank));
      rank++;
    }
  }
  return [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([id]) => id);
}
export class Search {
  constructor(private pool: Pool, private qdrant: Qdrant, private embedder?: Embedder) {}
  async search(input: unknown, timings?: SearchTimings) {
    async function measure<T>(stage: keyof SearchTimings, run: () => Promise<T>) {
      if (!timings) return run();
      const started = performance.now();
      try { return await run(); }
      finally { timings[stage] = (timings[stage] ?? 0) + performance.now() - started; }
    }

    const data = searchSchema.parse(input);
    const escaped = data.query.replace(/[\\%_]/g, '\\$&');
    const scope = scopeValues(data);
    const lexical = await measure('postgresql', () => transaction(this.pool, async client => {
      // % 可使用 GIN 索引，保留 similarity 的严格大于边界。
      await client.query(`SET LOCAL pg_trgm.similarity_threshold = ${similarityThreshold}`);
      const { rows } = await client.query<Pick<Memory, 'id' | 'version'>>(
        `SELECT id,version FROM memories WHERE ${visible} AND ${scopeFilter}
         AND (content ILIKE $7 OR key ILIKE $7 OR (content % $6 AND similarity(content,$6)>${similarityThreshold}))
         ORDER BY (key=$6) DESC,(content ILIKE $7) DESC,similarity(content,$6) DESC,updated_at DESC,id LIMIT 100`,
        [...scope, data.query, `%${escaped}%`]);
      return rows;
    }));
    const embedder = this.embedder;
    let reason: string | null = embedder ? 'vector_unavailable' : 'embedding_not_configured';
    let vectorHits: Awaited<ReturnType<Qdrant['search']>> = [];
    if (embedder) {
      try {
        const generation = collectionName(embedder);
        const active = await measure('postgresql', () => this.pool.query(
          'SELECT 1 FROM index_generations WHERE active AND name=$1', [generation]));
        if (active.rowCount) {
          let timer: NodeJS.Timeout | undefined;
          const vector = await measure('embedding', () => Promise.race([
            embedder.embed(data.query, true),
            new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('vector_timeout')), 5000); }),
          ]).finally(() => clearTimeout(timer)));
          vectorHits = await measure('qdrant', () => this.qdrant.search(generation, vector, 100, data));
          reason = null;
        }
      } catch { /* 向量服务故障时沿用关键词结果。 */ }
    }
    const degraded = reason !== null;
    const candidates = [...new Set([...lexical.map(row => row.id), ...vectorHits.map(row => row.id)])];
    if (!candidates.length) return { memories: [], degraded, reason };
    const current = (await measure('postgresql', () => this.pool.query<Memory>(
      `SELECT * FROM memories WHERE ${visible} AND ${scopeFilter} AND id=ANY($6::uuid[])`, [...scope, candidates]))).rows;
    const byId = new Map(current.map(row => [row.id, row]));
    const vectorIds = vectorHits.filter(hit => byId.get(hit.id)?.version === hit.payload.version).map(hit => hit.id);
    const ids = fuse([lexical.filter(row => byId.get(row.id)?.version === row.version).map(row => row.id), vectorIds], data.limit);
    return { memories: ids.map(id => byId.get(id)!), degraded, reason };
  }
}
