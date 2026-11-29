import { searchSchema } from './validation.js';
import type { SearchTimings } from './audit.js';
import { visible, type Memory, type Store } from './store.js';
import { collectionName, type Embedder } from './embedding.js';
import type { Qdrant } from './qdrant.js';
import { scopeSql } from './scope.js';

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
  constructor(private store: Store, private qdrant: Qdrant, private embedder?: Embedder) {}
  async search(input: unknown, timings?: SearchTimings) {
    async function measure<T>(stage: keyof SearchTimings, run: () => Promise<T>) {
      if (!timings) return run();
      const started = performance.now();
      try { return await run(); }
      finally { timings[stage] = (timings[stage] ?? 0) + performance.now() - started; }
    }

    const data = searchSchema.parse(input);
    const escaped = data.query.replace(/[\\%_]/g, '\\$&');
    const lexicalScope = scopeSql(data, 3);
    const lexical = (await measure('postgresql', () => this.store.pool.query<Pick<Memory, 'id' | 'version'>>(`SELECT id,version FROM memories WHERE ${visible} AND ${lexicalScope.sql}
      AND (content ILIKE $2 OR key ILIKE $2 OR similarity(content,$1)>0.08)
      ORDER BY (key=$1) DESC,(content ILIKE $2) DESC,similarity(content,$1) DESC,updated_at DESC LIMIT 100`,
    [data.query, `%${escaped}%`, ...lexicalScope.values]))).rows;
    let reason: string | null = this.embedder ? null : 'embedding_not_configured';
    let vectorHits: Awaited<ReturnType<Qdrant['search']>> = [];
    const embedder = this.embedder;
    if (embedder) {
      try {
        const generation = collectionName(embedder);
        const active = await measure('postgresql', () => this.store.pool.query(
          'SELECT 1 FROM index_generations WHERE active AND name=$1', [generation]));
        if (!active.rowCount) throw new Error('index_not_ready');
        let timer: NodeJS.Timeout | undefined;
        const vector = await measure('embedding', () => Promise.race([
          embedder.embed(data.query, true),
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('vector_timeout')), 5000); }),
        ]).finally(() => clearTimeout(timer)));
        vectorHits = await measure('qdrant', () => this.qdrant.search(generation, vector, 100, data));
      } catch { reason = 'vector_unavailable'; }
    }
    const degraded = reason !== null;
    const candidates = [...new Set([...lexical.map(row => row.id), ...vectorHits.map(row => row.id)])];
    if (!candidates.length) return { memories: [], degraded, reason };
    const currentScope = scopeSql(data, 2);
    const current = (await measure('postgresql', () => this.store.pool.query<Memory>(
      `SELECT * FROM memories WHERE id=ANY($1::uuid[]) AND ${visible} AND ${currentScope.sql}`, [candidates, ...currentScope.values]))).rows;
    const byId = new Map(current.map(row => [row.id, row]));
    const vectorIds = vectorHits.filter(hit => byId.get(hit.id)?.version === hit.payload.version).map(hit => hit.id);
    const ids = fuse([lexical.filter(row => byId.get(row.id)?.version === row.version).map(row => row.id), vectorIds], data.limit);
    return { memories: ids.map(id => byId.get(id)!), degraded, reason };
  }
}
