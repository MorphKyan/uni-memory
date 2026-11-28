import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { transaction } from './db.js';
import { AppError, rejectSecrets } from './validation.js';

const date = z.iso.date().refine(value => !value.startsWith('0000'));
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const query = z.string().trim().min(1).max(200).optional();
const limit = z.number().int().min(1).max(100).default(30);
const cursor = z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/).optional();
const eventDetails = z.object({
  title: z.string().trim().min(1).max(200),
  theme: z.string().trim().min(1).max(100).optional(),
  repo_id: z.string().trim().min(1).max(240).optional(),
}).strict();

export const journalWriteSchema = z.object({
  id: z.uuid().optional(),
  expected_version: z.number().int().positive().optional(),
  event_id: z.uuid().nullable().optional(),
  event: eventDetails.optional(),
  occurred_on: date,
  occurred_time: time.nullable().default(null),
  content: z.string().trim().min(1).max(4000),
  idempotency_key: z.uuid(),
}).strict().refine(value => !!value.id === (value.expected_version !== undefined)
  && !(value.event && value.event_id !== undefined), '更正需记录 ID 与版本；用 event 或 event_id 关联事件');

export const journalReadSchema = z.object({
  day: date.optional(), event_id: z.uuid().optional(), record_id: z.uuid().optional(),
  query, limit, cursor,
}).strict().refine(value => !!(value.day || value.event_id || value.record_id || value.query), '需要日期、事件、记录或查询词');

export const journalEventsSchema = z.object({
  query, limit, cursor,
}).strict();

const recordCursor = z.tuple([date, time, z.uuid()]);
const eventCursor = z.tuple([date, z.uuid()]);

function decodeCursor<T>(value: string | undefined, schema: z.ZodType<T>) {
  if (!value) return null;
  try { return schema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))); }
  catch { throw new AppError(400, 'invalid_cursor'); }
}

function paginate<T>(rows: T[], count: number, position: (row: T) => unknown) {
  const items = rows.slice(0, count);
  return { items, next_cursor: rows.length > count
    ? Buffer.from(JSON.stringify(position(items.at(-1)!))).toString('base64url') : null };
}

export interface JournalEvent {
  id: string;
  title: string;
  theme: string | null;
  repo_id: string | null;
}
interface JournalRecord {
  id: string;
  occurred_on: string;
  occurred_time: string | null;
  content: string;
  version: number;
  event: JournalEvent | null;
}
type WriteResult = { id: string; event_id: string | null; version: number };

export class Journal {
  constructor(private pool: Pool) {}

  async read(input: unknown) {
    const data = journalReadSchema.parse(input);
    const after = decodeCursor(data.cursor, recordCursor);
    const result = await this.pool.query<JournalRecord>(`SELECT r.id, to_char(r.occurred_on::timestamp, 'YYYY-MM-DD') AS occurred_on,
      left(r.occurred_time::text, 5) AS occurred_time, r.content, r.version,
      CASE WHEN e.id IS NOT NULL THEN to_json(e) END AS event
      FROM journal_records r LEFT JOIN journal_events e ON e.id=r.event_id
      WHERE ($1::date IS NULL OR r.occurred_on=$1)
        AND ($2::uuid IS NULL OR r.event_id=$2)
        AND ($3::uuid IS NULL OR r.id=$3)
        AND ($4::text IS NULL OR strpos(lower(concat_ws(' ', e.title, e.theme, e.repo_id, r.content)), lower($4))>0)
        AND ($5::date IS NULL OR (r.occurred_on, coalesce(r.occurred_time, time '00:00'), r.id)<($5,$6::time,$7::uuid))
      ORDER BY r.occurred_on DESC, coalesce(r.occurred_time, time '00:00') DESC, r.id DESC
      LIMIT $8`, [data.day, data.event_id, data.record_id, data.query, ...(after ?? [null, null, null]), data.limit + 1]);
    const page = paginate(result.rows, data.limit, row => [row.occurred_on, row.occurred_time ?? '00:00', row.id]);
    return { records: page.items, next_cursor: page.next_cursor };
  }

  async events(input: unknown) {
    const data = journalEventsSchema.parse(input);
    const after = decodeCursor(data.cursor, eventCursor);
    const result = await this.pool.query<JournalEvent & { last_day: string }>(`SELECT e.*, to_char(latest.occurred_on::timestamp, 'YYYY-MM-DD') AS last_day
      FROM journal_events e JOIN LATERAL (
        SELECT occurred_on FROM journal_records WHERE event_id=e.id ORDER BY occurred_on DESC LIMIT 1
      ) latest ON true
      WHERE ($1::text IS NULL OR strpos(lower(concat_ws(' ', e.title, e.theme, e.repo_id)), lower($1))>0)
        AND ($2::date IS NULL OR (latest.occurred_on, e.id)<($2,$3::uuid))
      ORDER BY latest.occurred_on DESC, e.id DESC LIMIT $4`, [data.query, ...(after ?? [null, null]), data.limit + 1]);
    const page = paginate(result.rows, data.limit, row => [row.last_day, row.id]);
    return { events: page.items, next_cursor: page.next_cursor };
  }

  async write(input: unknown) {
    const data = journalWriteSchema.parse(input);
    rejectSecrets(data);
    const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    return transaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`journal:${data.idempotency_key}`]);
      const prior = (await client.query<WriteResult & { request_hash: string }>(
        'SELECT record_id AS id,event_id,version,request_hash FROM journal_writes WHERE key=$1', [data.idempotency_key],
      )).rows[0];
      if (prior) {
        if (prior.request_hash !== hash) throw new AppError(409, 'idempotency_key_reused');
        return { id: prior.id, event_id: prior.event_id, version: prior.version };
      }
      let eventId = data.event_id;
      if (data.event) {
        eventId = (await client.query<{ id: string }>('INSERT INTO journal_events(title,theme,repo_id) VALUES($1,$2,$3) RETURNING id',
          [data.event.title, data.event.theme, data.event.repo_id])).rows[0]!.id;
      } else if (eventId && !(await client.query('SELECT 1 FROM journal_events WHERE id=$1', [eventId])).rowCount) {
        throw new AppError(404, 'journal_event_not_found');
      }
      const fields = [data.occurred_on, data.occurred_time, data.content, eventId];
      const result = data.id
        ? await client.query<WriteResult>(`UPDATE journal_records SET occurred_on=$1,occurred_time=$2,content=$3,
              event_id=CASE WHEN $5 THEN $4 ELSE event_id END,version=version+1
            WHERE id=$6 AND version=$7 RETURNING id,event_id,version`,
          [...fields, eventId !== undefined, data.id, data.expected_version])
        : await client.query<WriteResult>(`INSERT INTO journal_records(occurred_on,occurred_time,content,event_id)
            VALUES($1,$2,$3,$4) RETURNING id,event_id,version`, fields);
      const saved = result.rows[0];
      if (!saved) throw new AppError(409, 'journal_record_changed');
      await client.query('INSERT INTO journal_writes(key,request_hash,record_id,event_id,version) VALUES($1,$2,$3,$4,$5)',
        [data.idempotency_key, hash, saved.id, saved.event_id, saved.version]);
      return saved;
    });
  }
}
