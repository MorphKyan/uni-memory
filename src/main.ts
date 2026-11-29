import { createApp } from './app.js';
import { config } from './config.js';
import { createPool } from './db.js';
import { migrate, readMigrations } from './migrations.js';
import { Store } from './store.js';
import { Qdrant } from './qdrant.js';
import { Search } from './search.js';
import { Indexer } from './indexer.js';
import { EmbeddingWorker } from './embedding.js';
import { createOAuth } from './oauth.js';

let pool: ReturnType<typeof createPool> | undefined;
let embedder: EmbeddingWorker | undefined;
try {
  const cfg = config();
  pool = createPool(process.env.DATABASE_URL);
  await migrate(pool, await readMigrations());
  const store = new Store(pool);
  const qdrant = new Qdrant(cfg);
  embedder = cfg.model ? new EmbeddingWorker(cfg.model, cfg.modelDtype, cfg.modelCache) : undefined;
  const provider = cfg.oauthEnabled ? await createOAuth(pool, cfg) : undefined;
  const app = createApp({ cfg, store, qdrant, search: new Search(store, qdrant, embedder), provider, embedder });
  const indexer = new Indexer(pool, qdrant, embedder);
  const server = app.listen(cfg.port, cfg.host);
  server.once('listening', () => {
    console.log('uni-memory 已启动');
    indexer.start();
  });
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    const stopped = indexer.stop();
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    const force = setTimeout(() => server.closeAllConnections(), 5000).unref();
    await closed;
    clearTimeout(force);
    await embedder?.close();
    await stopped;
    await pool?.end();
  }
  server.on('error', () => { console.error('HTTP 监听失败'); process.exitCode = 1; void shutdown(); });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void shutdown(); });
} catch {
  await embedder?.close();
  await pool?.end();
  console.error('启动失败，请检查配置、迁移和依赖状态');
  process.exitCode = 1;
}
