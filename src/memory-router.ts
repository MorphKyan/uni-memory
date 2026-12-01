import express, { type RequestHandler } from 'express';
import { requireScope, type Identity } from './auth.js';
import { summarizeMemoryResult, type MemoryAudit } from './audit.js';
import type { Journal } from './journal.js';
import type { Search } from './search.js';
import type { MemoryStatus } from './status.js';
import type { Store } from './store.js';

function scope(name: string): RequestHandler {
  return (_req, res, next) => { requireScope(res.locals.identity as Identity, name); next(); };
}

function queryScope(req: express.Request) {
  const input: Record<string, unknown> = { ...req.query };
  for (const key of ['namespaces', 'tags', 'device_tags']) {
    if (typeof input[key] === 'string') input[key] = [input[key]];
  }
  if (input.include_descendants === 'true' || input.include_descendants === 'false') {
    input.include_descendants = input.include_descendants === 'true';
  }
  return input;
}

function memoryRead(operation: string, run: (req: express.Request, audit: MemoryAudit) => Promise<unknown>): RequestHandler {
  return async (req, res) => {
    const audit: MemoryAudit = {};
    res.locals.auditMemory = audit;
    const result = await run(req, audit);
    Object.assign(audit, summarizeMemoryResult(operation, result));
    res.json(result);
  };
}

export function createMemoryRouter(store: Store, search: Search, status: MemoryStatus, journal: Journal) {
  const router = express.Router();
  const read = scope('memory:read');
  const write = scope('memory:write');

  function memoryMutation(operation: 'write' | 'delete'): RequestHandler {
    return async (req, res) => {
      const audit: MemoryAudit = {};
      const work = store[operation]((res.locals.identity as Identity).clientId, req.body, () => { audit.idempotent_replay = true; })
        .then(result => {
          res.locals.auditMemory = Object.assign(audit, summarizeMemoryResult(`memory_${operation}`, result));
          return result;
        });
      res.locals.auditWork = work;
      const result = await work;
      res.status(result.status === 'conflict' ? 409 : result.status === 'created' ? 201 : 200).json(result);
    };
  }

  router.get('/memories/core', read, memoryRead('memory_context', req => store.core(queryScope(req))));
  router.get('/status', read, async (req, res) => { res.json(await status.get(queryScope(req))); });
  router.post('/memories/search', read, memoryRead('memory_search', (req, audit) => {
    audit.search_timings_ms = {};
    return search.search(req.body, audit.search_timings_ms);
  }));
  router.get('/namespaces', read, memoryRead('memory_namespaces', req => store.namespaces(req.query)));
  router.post('/memories/list', read, memoryRead('memory_list', req => store.list(req.body)));
  router.get('/memories', read, memoryRead('memory_get', req => store.get(req.query)));
  router.get('/memories/history', read, memoryRead('memory_history', req => store.history(req.query)));
  router.post('/memories', write, memoryMutation('write'));
  router.post('/memories/delete', write, memoryMutation('delete'));
  router.get('/tasks', scope('memory:admin'), async (_req, res) => {
    res.json((await store.pool.query('SELECT memory_id,attempts,failed,available_at,error_code FROM index_jobs ORDER BY available_at LIMIT 100')).rows);
  });
  router.post('/journal/records/search', read, async (req, res) => { res.json(await journal.read(req.body)); });
  router.post('/journal/events/search', read, async (req, res) => { res.json(await journal.events(req.body)); });
  router.post('/journal/records', write, async (req, res) => { res.json(await journal.write(req.body)); });
  return router;
}
