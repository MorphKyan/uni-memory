import type { Pool } from 'pg';
import { z } from 'zod';

export async function listOAuthGrants(pool: Pool) {
  return (await pool.query(`SELECT id,payload->>'clientId' AS client_id,expires_at
    FROM oauth_state WHERE model='Grant' AND expires_at>now() ORDER BY expires_at DESC,id`)).rows;
}

export async function revokeOAuthGrant(pool: Pool, input: unknown) {
  const id = z.string().min(1).max(256).parse(input);
  const { rows } = await pool.query<{ client_id: string }>(`WITH revoked AS (
    DELETE FROM oauth_state WHERE grant_id=$1 OR (model='Grant' AND id=$1)
    RETURNING model,payload->>'clientId' AS client_id
  ) SELECT client_id FROM revoked WHERE model='Grant'`, [id]);
  return rows[0]?.client_id;
}
