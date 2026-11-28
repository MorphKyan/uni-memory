import { createPool, transaction } from './db.js';
import { config } from './config.js';
import { readAudit } from './audit.js';
import { changeBearer, createBearer, listBearers } from './tokens.js';
import { Store } from './store.js';
import { Qdrant } from './qdrant.js';
import { organize } from './organize.js';
import { AppError } from './validation.js';
import { listOAuthGrants, revokeOAuthGrant } from './oauth-grants.js';
import { Journal } from './journal.js';

const [command, ...args] = process.argv.slice(2);
const pool = createPool(process.env.DATABASE_URL);
const enqueueAll = `INSERT INTO index_jobs(memory_id) SELECT id FROM memories ON CONFLICT(memory_id)
  DO UPDATE SET attempts=0,failed=false,error_code=NULL,available_at=now()`;
try {
  const cfg = config();
  switch (command) {
    case 'token-create': {
      const [client_id, scopes, days] = args;
      if (!client_id || !scopes) throw new Error('用法 token-create CLIENT SCOPES [DAYS]');
      const { bearer, token } = await createBearer(pool, { client_id, scopes: scopes.split(','), days: days === undefined ? undefined : Number(days) });
      console.log(JSON.stringify({ id: bearer.id, token }));
      break;
    }
    case 'token-list':
      console.log(JSON.stringify(await listBearers(pool), null, 2)); break;
    case 'token-edit': {
      const [id, version, client_id, scopes, expires_at] = args;
      if (!scopes) throw new Error('用法 token-edit ID VERSION CLIENT SCOPES EXPIRES_AT');
      console.log(JSON.stringify(await changeBearer(pool, id, 'edit', {
        expected_version: Number(version), client_id, scopes: scopes.split(','), expires_at,
      })));
      break;
    }
    case 'token-rotate':
      console.log(JSON.stringify(await changeBearer(pool, args[0], 'rotate', { expected_version: Number(args[1]) })));
      break;
    case 'token-revoke':
      await pool.query('UPDATE client_tokens SET revoked_at=now(),version=version+1 WHERE id=$1 AND revoked_at IS NULL', [args[0]]); console.log('已撤销'); break;
    case 'oauth-revoke':
      await revokeOAuthGrant(pool, args[0]); console.log('已撤销 OAuth 授权'); break;
    case 'oauth-list':
      console.log(JSON.stringify(await listOAuthGrants(pool), null, 2));
      break;
    case 'audit-list':
      console.log(JSON.stringify(await readAudit(pool, Object.fromEntries(new URLSearchParams(args[0]))), null, 2));
      break;
    case 'journal-read':
      console.log(JSON.stringify(await new Journal(pool).read(JSON.parse(args[0] ?? '{}')), null, 2)); break;
    case 'journal-events':
      console.log(JSON.stringify(await new Journal(pool).events(JSON.parse(args[0] ?? '{}')), null, 2)); break;
    case 'reindex':
      await pool.query(enqueueAll);
      console.log('已登记全量重建任务');
      break;
    case 'reset-index': {
      if (args[0] !== '--confirm') throw new Error('reset-index 必须显式 --confirm，且应用主进程须停止');
      const qdrant = new Qdrant(cfg);
      let collections: { collections: { name: string }[] } | undefined;
      for (let attempt = 0; attempt < 20; attempt++) {
        try { collections = await qdrant.request('/collections') as { collections: { name: string }[] }; break; }
        catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
      }
      if (!collections) throw new Error('Qdrant 尚未就绪');
      for (const item of collections.collections) {
        if (/^uni_mem_[a-f0-9]{20}$/.test(item.name)) await qdrant.request(`/collections/${item.name}`, 'DELETE');
      }
      await transaction(pool, async client => {
        await client.query('DELETE FROM index_entries');
        await client.query('DELETE FROM index_generations');
        await client.query(enqueueAll);
      });
      console.log('已清空本项目向量索引并登记重建'); break;
    }
    case 'retry':
      await pool.query('UPDATE index_jobs SET attempts=0,failed=false,error_code=NULL,available_at=now()');
      console.log('已重置索引重试状态'); break;
    case 'tasks': console.log(JSON.stringify((await pool.query('SELECT * FROM index_jobs ORDER BY available_at')).rows, null, 2)); break;
    case 'organize':
      if (args.shift() !== '--allow-external') throw new Error('整理需显式提供 --allow-external 及记忆 ID');
      console.log(JSON.stringify(await organize(new Store(pool), cfg, args), null, 2)); break;
    default:
      console.error('支持 token-create/token-list/token-edit/token-rotate/token-revoke/oauth-list/oauth-revoke/audit-list/journal-read/journal-events/reindex/reset-index/retry/tasks/organize');
      process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof AppError ? error.code : '管理命令失败，请检查命令参数和依赖配置');
  process.exitCode = 1;
} finally { await pool.end(); }
