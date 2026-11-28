<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RefreshCw } from '@lucide/vue';
import Button from '../components/Button.vue';
import Input from '../components/Input.vue';
import { api, errorText, type Namespace } from '../api';
import { dateLabel } from '../ui';

interface Status {
  status: 'ok' | 'degraded' | 'unavailable';
  checked_at: string;
  version: string;
  uptime_seconds: number;
  database: string;
  qdrant: string;
  search_mode: string;
  embedding: { model: string | null; state: string };
  memories: { active: number; pinned: number; expired: number; last_updated_at: string | null } | null;
  index: { indexed: number; total: number; queued: number; failed: number } | null;
}

const labels: Record<string, string> = {
  ok: '正常', degraded: '降级运行', unavailable: '不可用', ready: '就绪', disabled: '未启用',
  unloaded: '尚未加载', loading: '正在加载', failed: '失败', unknown: '未知', hybrid: '混合检索', keyword: '关键词检索',
};
const data = ref<Status | null>(null);
const namespace = ref('global');
const namespaces = ref<Namespace[]>([]);
const descendants = ref(false);
const error = ref('');
const loading = ref(false);

async function refresh() {
  error.value = '';
  loading.value = true;
  try {
    const params = new URLSearchParams({ namespaces: namespace.value.trim(), include_descendants: String(descendants.value) });
    data.value = await api<Status>(`/status?${params}`);
  } catch (reason) { error.value = errorText(reason); }
  finally { loading.value = false; }
}

onMounted(async () => {
  try {
    namespaces.value = (await api<{ namespaces: Namespace[] }>('/namespaces')).namespaces;
    if (!namespaces.value.some(item => item.namespace === 'global') && namespaces.value[0]) namespace.value = namespaces.value[0].namespace;
  } catch { /* 状态请求会返回自身的错误或诊断。 */ }
  await refresh();
});
</script>

<template>
  <section aria-labelledby="status-title">
    <header class="page-head">
      <div><h1 id="status-title">服务状态</h1><p>查看数据库、向量索引和检索状态。</p></div>
      <Button variant="outline" :disabled="loading" @click="refresh"><RefreshCw aria-hidden="true" />刷新状态</Button>
    </header>
    <p v-if="error" class="error-text mb-4" role="alert">{{ error }}</p>
    <p v-if="loading" class="mb-4 text-sm text-muted-foreground" role="status">正在检查服务状态…</p>
    <form class="panel filter-bar mb-6" @submit.prevent="refresh">
      <label class="form-label grow">记忆统计分区
        <Input v-model="namespace" list="status-partitions" required />
        <datalist id="status-partitions"><option v-for="item in namespaces" :key="item.namespace" :value="item.namespace" /></datalist>
      </label>
      <label class="check-label"><input v-model="descendants" type="checkbox">包含子分区</label>
      <Button variant="outline" type="submit" :disabled="loading">查询</Button>
    </form>
    <template v-if="data">
      <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <article class="panel metric"><p>服务状态</p><strong :class="data.status === 'ok' ? 'text-positive' : 'text-warning'">{{ labels[data.status] }}</strong><small>{{ dateLabel(data.checked_at) }} 更新</small></article>
        <article class="panel metric"><p>有效记忆</p><strong>{{ data.memories?.active ?? '—' }}</strong><small>置顶 {{ data.memories?.pinned ?? '—' }} · 已过期 {{ data.memories?.expired ?? '—' }}</small></article>
        <article class="panel metric"><p>索引覆盖</p><strong>{{ data.index ? `${data.index.indexed} / ${data.index.total}` : '—' }}</strong><small>整个实例</small></article>
        <article class="panel metric"><p>待处理索引任务</p><strong>{{ data.index?.queued ?? '—' }}</strong><small>失败 {{ data.index?.failed ?? '—' }} 项</small></article>
      </div>
      <div class="panel mt-6">
        <div class="panel-heading"><h2>运行信息</h2></div>
        <dl class="status-details">
          <div><dt>PostgreSQL</dt><dd>{{ labels[data.database] }}</dd></div>
          <div><dt>Qdrant</dt><dd>{{ labels[data.qdrant] }}</dd></div>
          <div><dt>向量模型</dt><dd>{{ data.embedding.model ?? '—' }} · {{ labels[data.embedding.state] ?? data.embedding.state }}</dd></div>
          <div><dt>检索模式</dt><dd>{{ labels[data.search_mode] }}</dd></div>
          <div><dt>应用版本</dt><dd>{{ data.version }}</dd></div>
          <div><dt>运行时长</dt><dd>{{ Math.floor(data.uptime_seconds / 3600) }} 小时 {{ Math.floor(data.uptime_seconds / 60) % 60 }} 分钟</dd></div>
        </dl>
      </div>
    </template>
  </section>
</template>
