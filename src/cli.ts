import { createPool, transaction } from './db.js';
import { config } from './config.js';
import { readAudit } from './audit.js';
import { changeBearer, createBearer, listBearers } from './tokens.js';
import { Qdrant } from './qdrant.js';
import { organize } from './organize.js';
import { AppError } from './validation.js';
import { listOAuthGrants, revokeOAuthGrant } from './oauth-grants.js';
import { Journal } from './journal.js';
import { migrate } from './migrations.js';

class UsageError extends Error {}

const [command, ...args] = process.argv.slice(2);
let pool: ReturnType<typeof createPool> | undefined;
const enqueueAll = `INSERT INTO index_jobs(memory_id) SELECT id FROM memories ON CONFLICT(memory_id)
  DO UPDATE SET attempts=0,failed=false,error_code=NULL,available_at=now()`;
try {
  pool = createPool(process.env.DATABASE_URL);
  switch (command) {
    case 'migrate': {
      const applied = await migrate(pool);
      console.log(`迁移完成，本次执行 ${applied.length} 个文件`);
      break;
    }
    case 'token-create': {
      const [client_id, scopes, days] = args;
      if (!client_id || !scopes) throw new UsageError('用法 token-create CLIENT SCOPES [DAYS]');
      const { bearer, token } = await createBearer(pool, { client_id, scopes: scopes.split(','), days: days === undefined ? undefined : Number(days) });
      console.log(JSON.stringify({ id: bearer.id, token }));
      break;
    }
    case 'token-list':
      console.log(JSON.stringify(await listBearers(pool), null, 2)); break;
    case 'token-edit': {
      const [id, version, client_id, scopes, expires_at] = args;
      if (!expires_at || !scopes) throw new UsageError('用法 token-edit ID VERSION CLIENT SCOPES EXPIRES_AT');
      console.log(JSON.stringify(await changeBearer(pool, id, 'edit', {
        expected_version: Number(version), client_id, scopes: scopes.split(','), expires_at,
      })));
      break;
    }
    case 'token-rotate':
      console.log(JSON.stringify(await changeBearer(pool, args[0], 'rotate', { expected_version: Number(args[1]) })));
      break;
    case 'token-revoke':
      await changeBearer(pool, args[0], 'revoke', { expected_version: Number(args[1]) });
      console.log('已撤销');
      break;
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
      if (args[0] !== '--confirm') throw new UsageError('reset-index 需要 --confirm');
      const qdrant = new Qdrant(config());
      await transaction(pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(170041,2)');
        const { rows } = await client.query<{ name: string }>('SELECT name FROM index_generations');
        const existing = new Set(await qdrant.collectionNames());
        for (const { name } of rows) {
          if (existing.has(name) && /^uni_mem_[a-f0-9]{20}$/.test(name)) {
            await qdrant.request(`/collections/${name}`, 'DELETE');
          }
        }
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
      if (args.shift() !== '--allow-external') throw new UsageError('整理需显式提供 --allow-external 及记忆 ID');
      console.log(JSON.stringify(await organize(pool, config(), args), null, 2)); break;
    default:
      console.error('支持 migrate/token-create/token-list/token-edit/token-rotate/token-revoke/oauth-list/oauth-revoke/audit-list/journal-read/journal-events/reindex/reset-index/retry/tasks/organize');
      process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof AppError || error instanceof UsageError ? error.message : '管理命令失败，请检查命令参数、数据库连接和配置');
  process.exitCode = 1;
} finally { await pool?.end(); }
