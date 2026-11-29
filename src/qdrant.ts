import type { Config } from './config.js';
import type { MemoryScope } from './scope.js';
import type { Memory } from './store.js';
import { z } from 'zod';

interface Collection {
  config: { params: { vectors: { size?: number; distance?: string } } };
  payload_schema: Record<string, unknown>;
}
const vectorHit = z.object({ id: z.uuid(), payload: z.object({ version: z.number().int().positive() }) });

export class Qdrant {
  constructor(private cfg: Pick<Config, 'qdrantUrl' | 'qdrantKey'>) {}
  async request<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetch(`${this.cfg.qdrantUrl.replace(/\/$/, '')}${path}`, {
      method, redirect: 'error', headers: { 'content-type': 'application/json', ...(this.cfg.qdrantKey ? { 'api-key': this.cfg.qdrantKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`qdrant_${response.status}`);
    return (await response.json() as { result: T }).result;
  }
  async collectionNames() {
    const { collections } = await this.request<{ collections: { name: string }[] }>('/collections');
    return collections.map(collection => collection.name);
  }
  async ensure(name: string, dimensions: number, beforeCreate?: () => Promise<void>) {
    let payloadSchema: Record<string, unknown> = {};
    try {
      const collection = await this.request<Collection>(`/collections/${name}`);
      payloadSchema = collection.payload_schema;
      const { size, distance } = collection.config.params.vectors;
      if (size !== dimensions || distance !== 'Cosine') throw new Error('qdrant_dimension_mismatch');
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'qdrant_404') throw error;
      await beforeCreate?.();
      await this.request(`/collections/${name}`, 'PUT', { vectors: { size: dimensions, distance: 'Cosine' } });
    }
    for (const field of ['namespace', 'namespace_paths', 'tags', 'device_tags', 'type']) {
      if (!payloadSchema[field]) await this.request(`/collections/${name}/index?wait=true`, 'PUT', { field_name: field, field_schema: 'keyword' });
    }
  }
  async upsert(name: string, memory: Memory, vector: number[]) {
    const { id, version, namespace, tags, device_tags, type } = memory;
    const namespace_paths = namespace.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'));
    await this.request(`/collections/${name}/points?wait=true`, 'PUT', {
      points: [{ id, vector, payload: { version, namespace, namespace_paths, tags, device_tags, type } }],
    });
  }
  async delete(name: string, id: string) {
    try { await this.request(`/collections/${name}/points/delete?wait=true`, 'POST', { points: [id] }); }
    catch (error) { if (!(error instanceof Error) || error.message !== 'qdrant_404') throw error; }
  }
  async search(name: string, vector: number[], limit: number, scope: MemoryScope) {
    const must: unknown[] = [
      { key: scope.include_descendants ? 'namespace_paths' : 'namespace', match: { any: scope.namespaces } },
      ...scope.tags.map(tag => ({ key: 'tags', match: { value: tag } })),
      ...scope.device_tags.map(tag => ({ key: 'device_tags', match: { value: tag } })),
    ];
    if (scope.type) must.push({ key: 'type', match: { value: scope.type } });
    const { points } = await this.request<{ points: unknown[] }>(
      `/collections/${name}/points/query`, 'POST', { query: vector, limit, with_payload: ['version'], filter: { must } });
    return points.flatMap(point => {
      const hit = vectorHit.safeParse(point);
      return hit.success ? [hit.data] : [];
    });
  }
}
