<script setup lang="ts">
import { onMounted, ref } from 'vue';
import Button from '../components/Button.vue';
import Input from '../components/Input.vue';
import Modal from '../components/Modal.vue';
import { api, errorText } from '../api';
import { dateLabel } from '../ui';

interface Entry {
  id: string; request_id: string; started_at: string; channel: string; route: string; method: string;
  status: number | null; duration_ms: number; client_id: string | null; token_id: string | null;
  rpc_method: string | null; tool: string | null; outcome: string; details: Record<string, unknown>;
}
interface AuditResult { entries: Entry[]; next: string | null; until?: string; buckets?: { count: number; outcome: string }[] }
const channelLabels: Record<string, string> = { rest: 'REST', mcp: 'MCP', oauth: 'OAuth', admin: '管理台', other: '其他' };
const outcomeLabels: Record<string, string> = { success: '成功', error: '失败', disconnected: '断开' };
const filters = ref({ days: '1', channel: '', outcome: '', client: '' });
let applied = new URLSearchParams();
const rows = ref<Entry[]>([]);
const cursor = ref<string | null>(null);
const until = ref<string | null>(null);
const summary = ref<Record<string, number>>({});
const selected = ref<Entry>();
const open = ref(false);
const error = ref('');
const loading = ref(false);

async function load(append = false) {
  if (loading.value) return;
  error.value = '';
  if (!append) {
    applied = new URLSearchParams(Object.entries(filters.value).map(([key, value]) => [key, value.trim()]).filter(pair => pair[1]));
  }
  const query = new URLSearchParams(applied);
  if (append && cursor.value && until.value) {
    query.set('before', cursor.value);
    query.set('until', until.value);
  }
  loading.value = true;
  try {
    const result = await api<AuditResult>(`/audit?${query}`);
    rows.value = append ? [...rows.value, ...result.entries] : result.entries;
    cursor.value = result.next;
    if (!append) {
      until.value = result.until ?? null;
      summary.value = Object.fromEntries(Object.keys(outcomeLabels).map(outcome =>
        [outcome, (result.buckets ?? []).filter(item => item.outcome === outcome).reduce((count, item) => count + item.count, 0)]));
    }
  } catch (reason) {
    error.value = errorText(reason);
    if (!append) { rows.value = []; cursor.value = null; summary.value = {}; }
  } finally { loading.value = false; }
}
onMounted(() => void load());
</script>

<template>
  <section aria-labelledby="audit-title">
    <header class="page-head"><div><h1 id="audit-title">请求审计</h1><p>查看客户端访问、管理操作及其结果。</p></div></header>
    <div class="panel">
      <form class="filter-bar" @submit.prevent="load()">
        <label class="form-label">时间范围<select v-model="filters.days" class="field"><option v-for="days in [1, 7, 30, 90, 365]" :key="days" :value="String(days)">最近 {{ days }} 天</option></select></label>
        <label class="form-label">入口<select v-model="filters.channel" class="field"><option value="">全部入口</option><option v-for="(label, code) in channelLabels" :key="code" :value="code">{{ label }}</option></select></label>
        <label class="form-label">结果<select v-model="filters.outcome" class="field"><option value="">全部结果</option><option v-for="(label, code) in outcomeLabels" :key="code" :value="code">{{ label }}</option></select></label>
        <label class="form-label grow">客户端<Input v-model="filters.client" maxlength="256" placeholder="按客户端标识匹配" /></label>
        <Button variant="outline" type="submit" :disabled="loading">查询</Button>
      </form>
      <div v-if="Object.keys(summary).length" class="inline-notice flex flex-wrap gap-4 border-b border-border">
        <span v-for="(count, code) in summary" :key="code">{{ outcomeLabels[code] }} {{ count }}</span>
      </div>
      <p v-if="error" class="error-text p-4" role="alert">{{ error }}</p>
      <p v-if="loading && !rows.length" class="empty" role="status">正在读取审计记录…</p>
      <p v-else-if="!rows.length && !error" class="empty">没有符合筛选条件的请求。</p>
      <div v-if="rows.length" class="table-scroll">
        <table>
          <thead><tr><th scope="col">时间</th><th scope="col">入口</th><th scope="col">请求</th><th scope="col">客户端</th><th scope="col">结果</th><th scope="col">耗时</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="row in rows" :key="row.id">
              <td class="whitespace-nowrap">{{ dateLabel(row.started_at) }}</td>
              <td>{{ channelLabels[row.channel] ?? row.channel }}</td>
              <td class="break-all font-mono text-xs">{{ row.method }} {{ row.route }}</td>
              <td class="max-w-48 break-all">{{ row.client_id ?? '—' }}</td>
              <td><span class="badge" :class="row.outcome === 'error' ? 'text-destructive' : ''">{{ outcomeLabels[row.outcome] }} {{ row.status }}</span></td>
              <td class="whitespace-nowrap">{{ row.duration_ms }} ms</td>
              <td><Button variant="ghost" @click="selected = row; open = true">查看详情</Button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <Button v-if="cursor" class="m-4" variant="outline" :disabled="loading" @click="load(true)">{{ loading ? '正在读取…' : '加载更多' }}</Button>
    </div>
  </section>
  <Modal v-model="open" title="请求详情" :description="selected?.request_id ?? ''" wide>
    <dl v-if="selected" class="status-details rounded-md border border-border">
      <div><dt>时间</dt><dd>{{ dateLabel(selected.started_at) }}</dd></div>
      <div><dt>请求</dt><dd>{{ selected.method }} {{ selected.route }}</dd></div>
      <div><dt>客户端</dt><dd>{{ selected.client_id ?? '—' }}</dd></div>
      <div><dt>凭据 ID</dt><dd class="break-all">{{ selected.token_id ?? '—' }}</dd></div>
      <div><dt>MCP 方法与工具</dt><dd>{{ [selected.rpc_method, selected.tool].filter(Boolean).join(' · ') || '—' }}</dd></div>
      <div><dt>结果</dt><dd>{{ outcomeLabels[selected.outcome] }} {{ selected.status }} · {{ selected.duration_ms }} ms</dd></div>
    </dl>
    <pre v-if="selected" class="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">{{ JSON.stringify(selected.details, null, 2) }}</pre>
  </Modal>
</template>
