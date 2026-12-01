import type { Pool, PoolClient } from 'pg';

export const resetIndexJob = 'attempts=0, failed=false, error_code=NULL, available_at=now()';
export const upsertIndexJob = `ON CONFLICT(memory_id) DO UPDATE SET ${resetIndexJob}`;
export const enqueueAllIndexJobs = `INSERT INTO index_jobs(memory_id) SELECT id FROM memories ${upsertIndexJob}`;

export async function enqueueIndexJob(client: PoolClient, id: string) {
  await client.query(`INSERT INTO index_jobs(memory_id) VALUES ($1) ${upsertIndexJob}`, [id]);
}

export async function listIndexJobs(pool: Pool, limit: number | null = null) {
  const { rows } = await pool.query(`SELECT memory_id,attempts,failed,available_at,error_code
    FROM index_jobs ORDER BY available_at,memory_id LIMIT $1`, [limit]);
  return rows;
}
