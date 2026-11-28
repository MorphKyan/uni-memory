import type { Pool } from 'pg';
import { z } from 'zod';

export async function listOAuthGrants(pool: Pool) {
  return (await pool.query(`SELECT id,payload->>'clientId' AS client_id,expires_at
    FROM oauth_state WHERE model='Grant' AND expires_at>now() ORDER BY expires_at DESC,id`)).rows;
}

export async function revokeOAuthGrant(pool: Pool, input: unknown) {
  const id = z.string().min(1).max(256).parse(input);
  const { rows } = await pool.query<{ model: string; client_id: string | null }>(
    "DELETE FROM oauth_state WHERE grant_id=$1 OR (model='Grant' AND id=$1) RETURNING model,payload->>'clientId' AS client_id", [id]);
  return rows.find(row => row.model === 'Grant')?.client_id;
}
