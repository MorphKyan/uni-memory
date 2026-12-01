<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ArrowRight, Database, Pencil, Plus, Search, Trash2 } from '@lucide/vue';
import Button from '../components/Button.vue';
import Modal from '../components/Modal.vue';
import { api, ApiError, errorText, memoryTypes, type Memory, type MemoryType, type Namespace, type Revision, type Source } from '../api';
import { dateInput, dateLabel } from '../ui';

const scope = ref({ namespace: 'global', type: '' as MemoryType | '', query: '', descendants: false, tags: '', devices: '' });
const partitions = ref<Namespace[]>([]);
const rows = ref<Memory[]>([]);
const cursor = ref<string | null>(null);
const selected = ref<(Memory & { sources: Source[] }) | null>(null);
const history = ref<Revision[] | null>(null);
const listError = ref('');
const detailError = ref('');
const notice = ref('');
const listBusy = ref(false);
const detailBusy = ref(false);
const historyBusy = ref(false);
const degraded = ref(false);
const editOpen = ref(false);
const deleteOpen = ref(false);
const saving = ref(false);
const operationError = ref('');
const conflict = ref<Memory | null>(null);
const editing = ref<Memory | null>(null);
const deleting = ref<Memory | null>(null);
const draft = ref(newDraft());
const currentKey = computed(() => draft.value.key.normalize('NFKC').trim());
let applied: { path: string; body: Record<string, unknown> } | undefined;
let operation: { signature: string; key: string } | undefined;
let listRequest = 0;
let detailRequest = 0;

function newDraft(memory?: Memory) {
  return {
    namespace: memory?.namespace ?? scope.value.namespace, key: memory?.key ?? '', content: memory?.content ?? '',
    type: memory?.type ?? 'fact' as MemoryType, tags: memory?.tags.join(', ') ?? '', devices: memory?.device_tags.join(', ') ?? '',
    pinned: memory?.pinned ?? false, expiry: dateInput(memory?.expires_at ?? null), reference: '', excerpt: '',
  };
}

function tags(value: string) { return value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean); }

function keyFor(body: unknown) {
  const signature = JSON.stringify(body);
  if (operation?.signature !== signature) operation = { signature, key: crypto.randomUUID() };
  return operation.key;
}

async function loadPartitions() {
  partitions.value = (await api<{ namespaces: Namespace[] }>('/namespaces')).namespaces;
}

function clearDetail() {
  ++detailRequest;
  selected.value = null;
  history.value = null;
  historyBusy.value = false;
  detailBusy.value = false;
  detailError.value = '';
}

async function browse(append = false) {
  const request = ++listRequest;
  listError.value = '';
  listBusy.value = true;
  if (!append) {
    clearDetail();
    const filters = scope.value;
    const query = filters.query.trim();
    applied = { path: query ? '/memories/search' : '/memories/list', body: {
      namespaces: [filters.namespace.trim()], include_descendants: filters.descendants,
      type: filters.type || undefined, tags: tags(filters.tags), device_tags: tags(filters.devices),
      query: query || undefined, limit: query ? 50 : 30,
    } };
    rows.value = [];
    cursor.value = null;
    degraded.value = false;
  }
  try {
    if (!applied) return;
    const result = await api<{ memories: Memory[]; next_cursor?: string | null; degraded?: boolean }>(applied.path,
      { ...applied.body, cursor: append ? cursor.value : undefined });
    if (request !== listRequest) return;
    rows.value = append ? [...rows.value, ...result.memories] : result.memories;
    cursor.value = result.next_cursor ?? null;
    degraded.value = !!result.degraded;
  } catch (error) {
    if (request === listRequest) listError.value = errorText(error);
  } finally { if (request === listRequest) listBusy.value = false; }
}

onMounted(async () => {
  try {
    await loadPartitions();
    if (!partitions.value.some(item => item.namespace === 'global') && partitions.value[0]) scope.value.namespace = partitions.value[0].namespace;
    await browse();
  } catch (error) { listError.value = errorText(error); }
});

async function show(id: string) {
  clearDetail();
  const request = detailRequest;
  detailBusy.value = true;
  try {
    const detail = await api<Memory & { sources: Source[] }>(`/memories?id=${encodeURIComponent(id)}`);
    if (request === detailRequest) selected.value = detail;
  } catch (error) {
    if (request === detailRequest) detailError.value = errorText(error);
  } finally { if (request === detailRequest) detailBusy.value = false; }
}

async function showHistory() {
  if (!selected.value) return;
  const id = selected.value.id;
  const request = detailRequest;
  historyBusy.value = true;
  detailError.value = '';
  try {
    const revisions = await api<Revision[]>(`/memories/history?id=${encodeURIComponent(id)}`);
    if (request === detailRequest) history.value = revisions.reverse();
  } catch (error) {
    if (request === detailRequest) detailError.value = errorText(error);
  } finally { if (request === detailRequest) historyBusy.value = false; }
}

function openEditor(memory?: Memory) {
  editing.value = memory ?? null;
  draft.value = newDraft(memory);
  operationError.value = '';
  conflict.value = null;
  operation = undefined;
  editOpen.value = true;
}

function handleConflict(error: unknown) {
  operationError.value = errorText(error);
  if (error instanceof ApiError && error.status === 409 && error.data && typeof error.data === 'object' && 'memory' in error.data) {
    conflict.value = error.data.memory as Memory;
    operationError.value = '记忆已变化。请核对服务端版本后决定如何处理。';
  }
}

function acceptCurrentVersion() {
  if (!conflict.value) return;
  editing.value = conflict.value;
  draft.value.namespace = conflict.value.namespace;
  draft.value.key = conflict.value.key;
  conflict.value = null;
  operationError.value = '';
}

async function save() {
  if (saving.value || conflict.value) return;
  const value = draft.value;
  const original = editing.value;
  saving.value = true;
  operationError.value = '';
  try {
    const body = {
      namespace: value.namespace.trim(), key: currentKey.value, type: value.type, content: value.content,
      tags: tags(value.tags), device_tags: tags(value.devices), pinned: currentKey.value === 'overview' || value.pinned,
      expires_at: currentKey.value === 'overview' ? null
        : original && value.expiry === dateInput(original.expires_at) ? original.expires_at
          : value.expiry ? new Date(value.expiry).toISOString() : null,
      source: { reference: value.reference, excerpt: value.excerpt }, expected_version: original?.version,
    };
    const result = await api<{ status: string; memory?: Memory }>('/memories', { ...body, idempotency_key: keyFor(body) });
    editOpen.value = false;
    if (!result.memory) { notice.value = '这条记忆已经被另一项操作删除。'; await browse(); return; }
    notice.value = result.status === 'merged' ? '记忆来源已合并。' : original ? '记忆已保存。' : '记忆已创建。';
    if (!original) scope.value = { namespace: result.memory.namespace, type: '', query: '', descendants: false, tags: '', devices: '' };
    await Promise.allSettled([loadPartitions(), browse(), show(result.memory.id)]);
  } catch (error) { handleConflict(error); }
  finally { saving.value = false; }
}

function openDelete(memory: Memory) {
  deleting.value = memory;
  conflict.value = null;
  operationError.value = '';
  operation = undefined;
  deleteOpen.value = true;
}

async function remove() {
  if (!deleting.value || saving.value || conflict.value) return;
  const body = { id: deleting.value.id, expected_version: deleting.value.version };
  saving.value = true;
  operationError.value = '';
  try {
    await api('/memories/delete', { ...body, idempotency_key: keyFor(body) });
    deleteOpen.value = false;
    notice.value = '记忆已删除。';
    await Promise.allSettled([loadPartitions(), browse()]);
  } catch (error) { handleConflict(error); }
  finally { saving.value = false; }
}
</script>

<template>
  <section aria-labelledby="memory-title">
    <header class="page-head">
      <div><h1 id="memory-title">记忆库</h1><p>在分区中查找和维护长期记忆。</p></div>
      <Button @click="openEditor()"><Plus aria-hidden="true" />新建记忆</Button>
    </header>
    <div class="panel">
      <form class="filter-bar" @submit.prevent="browse()">
        <label class="form-label grow">搜索
          <span class="relative"><Search class="field-icon" :size="16" aria-hidden="true" /><input v-model="scope.query" class="field pl-9" maxlength="512" placeholder="输入关键词" /></span>
        </label>
        <label class="form-label grow">分区
          <input class="field" v-model="scope.namespace" list="memory-namespaces" maxlength="160" required />
        </label>
        <datalist id="memory-namespaces"><option v-for="item in partitions" :key="item.namespace" :value="item.namespace">{{ item.count }} 条</option></datalist>
        <label class="form-label">类型
          <select v-model="scope.type" class="field"><option value="">全部类型</option><option v-for="(label, type) in memoryTypes" :key="type" :value="type">{{ label }}</option></select>
        </label>
        <Button type="submit" variant="outline" :disabled="listBusy">查询</Button>
        <details class="w-full">
          <summary class="cursor-pointer text-sm text-muted-foreground">更多筛选</summary>
          <div class="mt-3 flex flex-wrap items-end gap-3">
            <label class="form-label grow">标签<input class="field" v-model="scope.tags" placeholder="用逗号分隔" /></label>
            <label class="form-label grow">设备<input class="field" v-model="scope.devices" placeholder="用逗号分隔" /></label>
            <label class="check-label"><input v-model="scope.descendants" type="checkbox">包含子分区</label>
          </div>
        </details>
      </form>
      <div v-if="notice" class="inline-notice border-b border-border" role="status">{{ notice }}</div>
      <div v-if="listError" class="error-text border-b border-border p-4" role="alert">{{ listError }}</div>
      <div v-if="degraded" class="inline-notice border-b border-border" role="status">当前使用关键词检索。</div>
      <div class="memory-grid">
        <div class="memory-list">
          <div class="flex justify-between border-b border-border px-4 py-3 text-xs font-medium text-muted-foreground">
            <span>记忆</span><span>{{ rows.length }} 条</span>
          </div>
          <p v-if="listBusy && !rows.length" class="empty" role="status">正在读取记忆…</p>
          <p v-else-if="!rows.length && !listError" class="empty">这个筛选范围内没有记忆。</p>
          <button v-for="item in rows" :key="item.id" class="memory-row" :aria-pressed="selected?.id === item.id" @click="show(item.id)">
            <span class="min-w-0 grow">
              <span class="block truncate font-medium">{{ item.key }}</span>
              <span class="mt-1 block truncate text-xs text-muted-foreground">{{ item.namespace }}</span>
            </span>
            <span class="badge">{{ memoryTypes[item.type] }}</span>
            <ArrowRight :size="15" class="shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>
          <Button v-if="cursor" variant="ghost" class="m-3" :disabled="listBusy" @click="browse(true)">加载更多</Button>
        </div>
        <div class="min-w-0 p-5 sm:p-6">
          <p v-if="detailError" class="error-text mb-4" role="alert">{{ detailError }}</p>
          <p v-if="detailBusy" class="empty" role="status">正在读取详情…</p>
          <template v-else-if="selected">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0"><p class="mb-1 break-all text-xs text-muted-foreground">{{ selected.namespace }}</p><h2 class="break-all text-lg font-semibold">{{ selected.key }}</h2></div>
              <div class="flex gap-1">
                <Button variant="outline" @click="openEditor(selected)"><Pencil aria-hidden="true" />编辑</Button>
                <Button variant="ghost" class="text-destructive" @click="openDelete(selected)"><Trash2 aria-hidden="true" />删除</Button>
              </div>
            </div>
            <div class="my-4 flex flex-wrap items-center gap-2">
              <span class="badge">{{ memoryTypes[selected.type] }}</span><span class="badge">版本 {{ selected.version }}</span>
              <span v-if="selected.pinned" class="badge">已置顶</span>
              <span v-for="tag in selected.tags" :key="'tag:' + tag" class="badge">{{ tag }}</span>
              <span v-for="device in selected.device_tags" :key="'device:' + device" class="badge">设备 {{ device }}</span>
            </div>
            <p class="whitespace-pre-wrap break-words text-sm leading-7">{{ selected.content }}</p>
            <p class="mt-4 text-xs text-muted-foreground">最近更新 {{ dateLabel(selected.updated_at) }} · {{ selected.expires_at ? '到期 ' + dateLabel(selected.expires_at) : '长期有效' }}</p>
            <div class="mt-6 border-t border-border pt-4">
              <h3 class="text-sm font-semibold">来源</h3>
              <p v-if="!selected.sources.length" class="mt-2 text-sm text-muted-foreground">没有来源记录。</p>
              <div v-for="(source, index) in selected.sources" :key="index" class="mt-3 break-words text-sm">
                <p>{{ source.reference }}</p><p v-if="source.excerpt" class="whitespace-pre-wrap text-muted-foreground">{{ source.excerpt }}</p>
                <p class="text-xs text-muted-foreground">{{ source.client_id }} · {{ dateLabel(source.created_at) }}</p>
              </div>
            </div>
            <div class="mt-6 border-t border-border pt-4">
              <h3 class="mb-2 text-sm font-semibold">版本历史</h3>
              <Button v-if="history === null" variant="outline" :disabled="historyBusy" @click="showHistory">{{ historyBusy ? '正在读取…' : '查看版本历史' }}</Button>
              <p v-else-if="!history.length" class="text-sm text-muted-foreground">没有历史记录。</p>
              <details v-for="(revision, index) in history" :key="index" class="border-b border-border py-2 text-sm">
                <summary class="cursor-pointer">版本 {{ revision.version }} · {{ revision.client_id }} · {{ dateLabel(revision.created_at) }}</summary>
                <pre class="mt-2 whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">{{ JSON.stringify(revision.snapshot, null, 2) }}</pre>
              </details>
            </div>
          </template>
          <div v-else-if="!detailError" class="empty grid place-items-center gap-2">
            <Database :size="20" aria-hidden="true" /><p>选择一条记忆查看详情。</p>
          </div>
        </div>
      </div>
    </div>
  </section>

  <Modal v-model="editOpen" :title="editing ? '编辑记忆' : '新建记忆'" description="填写正文、属性和此次变更的来源。" wide :busy="saving">
    <form class="grid gap-4" @submit.prevent="save">
      <div class="grid gap-3 sm:grid-cols-2">
        <label class="form-label">分区<input class="field" v-model="draft.namespace" :disabled="!!editing" maxlength="160" required /></label>
        <label class="form-label">键<input class="field" v-model="draft.key" :disabled="!!editing" maxlength="160" required /></label>
      </div>
      <label class="form-label">正文<textarea v-model="draft.content" class="field min-h-28 resize-y" maxlength="4000" required /></label>
      <div class="grid gap-3 sm:grid-cols-2">
        <label class="form-label">类型<select v-model="draft.type" class="field"><option v-for="(label, type) in memoryTypes" :key="type" :value="type">{{ label }}</option></select></label>
        <label class="form-label">到期时间<input v-model="draft.expiry" type="datetime-local" :disabled="currentKey === 'overview'" class="field"></label>
        <label class="form-label">标签<input class="field" v-model="draft.tags" placeholder="用逗号分隔" /></label>
        <label class="form-label">设备<input class="field" v-model="draft.devices" placeholder="用逗号分隔" /></label>
      </div>
      <label class="check-label"><input type="checkbox" :checked="currentKey === 'overview' || draft.pinned" :disabled="currentKey === 'overview'" @change="draft.pinned = ($event.target as HTMLInputElement).checked">置顶</label>
      <label class="form-label">来源引用<input class="field" v-model="draft.reference" maxlength="512" required /></label>
      <label class="form-label">来源摘录 <span class="font-normal text-muted-foreground">（可选）</span><input class="field" v-model="draft.excerpt" maxlength="512" /></label>
      <p v-if="operationError" class="error-text" role="alert">{{ operationError }}</p>
      <div v-if="conflict" class="rounded-md border border-border bg-muted p-3 text-sm">
        <p class="font-medium">服务端版本 {{ conflict.version }}</p>
        <p class="my-2 max-h-28 overflow-auto whitespace-pre-wrap break-words">{{ conflict.content }}</p>
        <p class="mb-2 break-words text-xs text-muted-foreground">
          {{ memoryTypes[conflict.type] }} · {{ conflict.pinned ? '已置顶' : '未置顶' }}
          · {{ conflict.expires_at ? '到期 ' + dateLabel(conflict.expires_at) : '长期有效' }}
          · 标签 {{ conflict.tags.join('、') || '无' }} · 设备 {{ conflict.device_tags.join('、') || '无' }}
        </p>
        <Button variant="outline" @click="acceptCurrentVersion">以该版本为基准，保留草稿</Button>
      </div>
      <div class="dialog-actions">
        <Button variant="outline" :disabled="saving" @click="editOpen = false">取消</Button>
        <Button type="submit" :disabled="saving || !!conflict">{{ saving ? '保存中…' : '保存记忆' }}</Button>
      </div>
    </form>
  </Modal>
  <Modal v-model="deleteOpen" title="永久删除记忆" description="此操作会永久清除正文、来源和所有历史版本。" :busy="saving">
    <p class="break-all rounded-md bg-muted p-3 text-sm">{{ deleting?.namespace }} / {{ deleting?.key }}</p>
    <p v-if="operationError" class="error-text" role="alert">{{ operationError }}</p>
    <p v-if="conflict" class="text-sm text-muted-foreground">当前版本为 {{ conflict.version }}。请重新打开详情后确认。</p>
    <div class="dialog-actions">
      <Button variant="outline" :disabled="saving" @click="deleteOpen = false; if (conflict && deleting) void show(deleting.id)">取消</Button>
      <Button variant="danger" :disabled="saving || !!conflict" @click="remove">{{ saving ? '删除中…' : '确认永久删除' }}</Button>
    </div>
  </Modal>
</template>
