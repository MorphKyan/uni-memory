import type { Pool, PoolClient } from 'pg';
import { collectionName, type Embedder } from './embedding.js';
import type { Qdrant } from './qdrant.js';
import type { Memory } from './store.js';

export class Indexer {
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private current?: Promise<void>;
  private nextCollectionCheck = 0;
  private readonly target?: { name: string; embedder: Embedder };
  constructor(private pool: Pool, private qdrant: Qdrant, embedder?: Embedder) {
    if (embedder) this.target = { name: collectionName(embedder), embedder };
  }
  start() {
    const tick = () => {
      if (this.stopped) return;
      this.current = this.tick().catch(() => { /* 依赖错误不输出请求或正文，任务状态可供查询。 */ });
      void this.current.finally(() => { if (!this.stopped) this.timer = setTimeout(tick, 1000); });
    };
    tick();
  }
  async stop() { this.stopped = true; clearTimeout(this.timer); await this.current; }

  private async ensureCollection(client: PoolClient, name: string, dimensions: number) {
    await this.qdrant.ensure(name, dimensions, async () => {
      // 先撤销覆盖记录再建空集合，中途重启仍能从数据库补齐所有向量。
      await client.query(`WITH inactive AS (UPDATE index_generations SET active=false WHERE name=$1)
        DELETE FROM index_entries WHERE generation=$1`, [name]);
    });
    this.nextCollectionCheck = Date.now() + 60_000;
  }

  private async indexMemory(client: PoolClient, memory: Memory) {
    const target = this.target;
    let vector: number[] | undefined;
    if (!memory.deleted_at && target) {
      await this.ensureCollection(client, target.name, target.embedder.dimensions);
      vector = await target.embedder.embed(memory.content);
    }
    await client.query('BEGIN');
    const latest = await client.query<{ version: number }>('SELECT version FROM memories WHERE id=$1 FOR UPDATE', [memory.id]);
    if (latest.rows[0]?.version === memory.version) {
      if (memory.deleted_at) {
        const generations = await client.query<{ name: string }>('SELECT name FROM index_generations');
        for (const { name } of generations.rows) await this.qdrant.delete(name, memory.id);
        await client.query('DELETE FROM index_entries WHERE memory_id=$1', [memory.id]);
      } else if (target && vector) {
        await this.qdrant.upsert(target.name, memory, vector);
        await client.query(`INSERT INTO index_entries(generation,memory_id,version) VALUES($1,$2,$3)
          ON CONFLICT(generation,memory_id) DO UPDATE SET version=EXCLUDED.version`, [target.name, memory.id, memory.version]);
      }
      await client.query('DELETE FROM index_jobs WHERE memory_id=$1', [memory.id]);
    }
    await client.query('COMMIT');
  }

  private async activateWhenComplete(client: PoolClient, name: string) {
    const active = await client.query('SELECT 1 FROM index_generations WHERE active AND name=$1', [name]);
    if (active.rowCount) return;
    await client.query('BEGIN');
    await client.query('LOCK TABLE memories IN SHARE MODE');
    // 切回已有集合时补登记缺失版本，保留现有任务的重试状态。
    const { missing } = (await client.query<{ missing: boolean }>(`WITH missing AS (
      SELECT m.id FROM memories m LEFT JOIN index_entries e ON e.memory_id=m.id AND e.generation=$1
      WHERE m.deleted_at IS NULL AND e.version IS DISTINCT FROM m.version
    ), queued AS (
      INSERT INTO index_jobs(memory_id) SELECT id FROM missing ON CONFLICT DO NOTHING
    ) SELECT EXISTS(SELECT 1 FROM missing) AS missing`, [name])).rows[0]!;
    if (!missing) {
      await client.query('UPDATE index_generations SET active=false WHERE active AND name<>$1', [name]);
      await client.query('UPDATE index_generations SET active=true WHERE name=$1', [name]);
    }
    await client.query('COMMIT');
  }

  async tick() {
    const client = await this.pool.connect();
    let locked = false;
    let broken = false;
    try {
      locked = (await client.query('SELECT pg_try_advisory_lock(170041,2) AS locked')).rows[0].locked;
      if (!locked) return;
      const target = this.target;
      if (target) {
        await client.query(`WITH generation AS (
          INSERT INTO index_generations(name,model,dtype,dimensions) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING name
        ) INSERT INTO index_jobs(memory_id) SELECT id FROM memories WHERE EXISTS (SELECT 1 FROM generation)
          ON CONFLICT(memory_id) DO UPDATE SET attempts=0,failed=false,error_code=NULL,available_at=now()`,
        [target.name, target.embedder.model, target.embedder.dtype, target.embedder.dimensions]);
      }
      const job = (await client.query<Memory>(`SELECT m.* FROM index_jobs j JOIN memories m ON m.id=j.memory_id
        WHERE NOT j.failed AND j.available_at<=now() AND ($1::boolean OR m.deleted_at IS NOT NULL)
        ORDER BY j.available_at, j.memory_id LIMIT 1`, [!!target])).rows[0];
      if (job) {
        try {
          await this.indexMemory(client, job);
        } catch (error) {
          if (client.getTransactionStatus() !== 'I') await client.query('ROLLBACK');
          await client.query(`WITH same_version AS (SELECT id FROM memories WHERE id=$1 AND version=$2 FOR SHARE)
            UPDATE index_jobs SET attempts=attempts+1,failed=(attempts+1>=10),
              available_at=now()+least(3600,power(2,attempts+1)) * interval '1 second',error_code='index_failed'
            FROM same_version WHERE memory_id=same_version.id`, [job.id, job.version]);
          throw error;
        }
      }
      if (target) {
        if (Date.now() >= this.nextCollectionCheck) await this.ensureCollection(client, target.name, target.embedder.dimensions);
        await this.activateWhenComplete(client, target.name);
      }
    } finally {
      try {
        if (client.getTransactionStatus() !== 'I') await client.query('ROLLBACK');
        if (locked) await client.query('SELECT pg_advisory_unlock(170041,2)');
      } catch { broken = true; }
      client.release(broken);
    }
  }
}
