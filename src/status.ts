import { collectionName, type Embedder } from './embedding.js';
import type { Qdrant } from './qdrant.js';
import { scopeSchema } from './scope.js';
import type { Store } from './store.js';
import { appVersion } from './config.js';

export class MemoryStatus {
  constructor(private store: Store, private qdrant: Qdrant, private embedder?: Embedder) {}
  async get(input: unknown) {
    const scope = scopeSchema.parse(input);
    const generation = this.embedder ? collectionName(this.embedder) : null;
    const [database, vectors] = await Promise.allSettled([
      this.store.statistics(scope, generation), this.qdrant.collectionNames(),
    ]);
    const embedding = this.embedder ? {
      model: this.embedder.model, dtype: this.embedder.dtype, dimensions: this.embedder.dimensions,
      state: this.embedder.status?.state ?? 'unknown', error_code: this.embedder.status?.error_code ?? null,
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
