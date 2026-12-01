import type { Pool, PoolClient } from 'pg';
import { collectionName, type Embedder } from './embedding.js';
import { upsertIndexJob } from './index-jobs.js';
import type { Qdrant } from './qdrant.js';
import { visible, type Memory } from './store.js';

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
      this.current = this.tick().catch(() => false).then(processed => {
        if (!this.stopped) this.timer = setTimeout(tick, processed ? 0 : 1000);
      });
    };
    tick();
  }
  async stop() { this.stopped = true; clearTimeout(this.timer); await this.current; }

  private async checkCollection(client: PoolClient) {
    const target = this.target;
    if (!target || performance.now() < this.nextCollectionCheck) return;
    await this.qdrant.ensure(target.name, target.embedder.dimensions, async () => {
      // 先撤销覆盖记录再建空集合，中途重启仍能从数据库补齐所有向量。
      await client.query(`WITH inactive AS (UPDATE index_generations SET active=false WHERE name=$1)
        DELETE FROM index_entries WHERE generation=$1`, [target.name]);
    });
    this.nextCollectionCheck = performance.now() + 60_000;
  }

  private async indexMemory(client: PoolClient, memory: Memory) {
    const target = this.target;
    let vector: number[] | undefined;
    if (!memory.deleted_at && target) {
      await this.checkCollection(client);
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
        try {
          await this.qdrant.upsert(target.name, memory, vector);
        } catch (error) {
          this.nextCollectionCheck = 0;
          throw error;
        }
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
      WHERE ${visible} AND e.version IS DISTINCT FROM m.version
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
      if (!locked) return false;
      const target = this.target;
      if (target) {
        const { rows } = await client.query<{ created: boolean }>(`WITH generation AS (
          INSERT INTO index_generations(name,model,dtype,dimensions) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING name
        ), queued AS (
          INSERT INTO index_jobs(memory_id) SELECT id FROM memories WHERE EXISTS (SELECT 1 FROM generation) ${upsertIndexJob}
        ) SELECT EXISTS (SELECT 1 FROM generation) AS created`,
        [target.name, target.embedder.model, target.embedder.dtype, target.embedder.dimensions]);
        if (rows[0]!.created) this.nextCollectionCheck = 0;
      }
      const { rows: [job, nextJob] } = await client.query<Memory>(`SELECT m.* FROM index_jobs j JOIN memories m ON m.id=j.memory_id
        WHERE NOT j.failed AND j.available_at<=now() AND ($1::boolean OR m.deleted_at IS NOT NULL)
        ORDER BY j.available_at, j.memory_id LIMIT 2`, [!!target]);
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
      if (target && !nextJob) {
        await this.checkCollection(client);
        await this.activateWhenComplete(client, target.name);
      }
      return !!job;
    } finally {
      try {
        if (client.getTransactionStatus() !== 'I') await client.query('ROLLBACK');
        if (locked) await client.query('SELECT pg_advisory_unlock(170041,2)');
      } catch { broken = true; }
      client.release(broken);
    }
  }
}
