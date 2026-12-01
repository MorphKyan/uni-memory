<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { Copy, KeyRound, Plus } from '@lucide/vue';
import Button from '../components/Button.vue';
import Modal from '../components/Modal.vue';
import { api, ApiError, errorText } from '../api';
import { dateInput, dateLabel } from '../ui';

interface Grant { id: string; client_id: string; expires_at: string }
interface Bearer extends Grant { scopes: string[]; revoked_at: string | null; version: number }
type Action = { kind: 'create' } | { kind: 'oauth-revoke'; row: Grant }
  | { kind: 'edit' | 'rotate' | 'revoke'; row: Bearer };
const scopes = [
  { id: 'memory:read', label: '读取记忆' },
  { id: 'memory:write', label: '写入记忆' },
  { id: 'memory:admin', label: '管理权限' },
];
const titles: Record<Action['kind'], string> = {
  create: '签发令牌', edit: '编辑令牌', rotate: '轮换令牌', revoke: '撤销令牌', 'oauth-revoke': '撤销 OAuth 授权',
};
const descriptions: Record<Action['kind'], string> = {
  create: '为 MCP 客户端设置标识、权限和有效期。', edit: '修改客户端标识、权限或到期时间。',
  rotate: '旧令牌会立即失效，需要在客户端替换。', revoke: '撤销后，这枚令牌会立即失效。',
  'oauth-revoke': '此授权下的客户端访问将失效。客户端需要重新授权。',
};
const bearers = ref<Bearer[]>([]);
const grants = ref<Grant[]>([]);
const loading = ref(true);
const busy = ref(false);
const pageError = ref('');
const operationError = ref('');
const notice = ref('');
const action = ref<Action | null>(null);
const form = ref({ client: '', scopes: ['memory:read'], days: 90, expiry: '' });
const secret = ref('');
const copyStatus = ref('');
const needsRefresh = ref(false);
const hasForm = computed(() => action.value?.kind === 'create' || action.value?.kind === 'edit');

async function load() {
  loading.value = true;
  pageError.value = '';
  try {
    [bearers.value, grants.value] = await Promise.all([api<Bearer[]>('/bearers'), api<Grant[]>('/oauth-grants')]);
  } catch (error) { pageError.value = errorText(error); }
  finally { loading.value = false; }
}
onMounted(load);

function begin(next: Action) {
  const row = next.kind === 'edit' ? next.row : undefined;
  form.value = {
    client: row?.client_id ?? '', scopes: row ? [...row.scopes] : ['memory:read'],
    days: 90, expiry: dateInput(row?.expires_at ?? null),
  };
  needsRefresh.value = false;
  operationError.value = '';
  action.value = next;
}

async function submit() {
  const current = action.value;
  if (!current || busy.value || needsRefresh.value) return;
  const { kind } = current;
  busy.value = true;
  operationError.value = '';
  notice.value = '';
  try {
    const body = { client_id: form.value.client.trim(), scopes: form.value.scopes };
    let result: { token?: string } | undefined;
    if (kind === 'create') {
      result = await api('/bearers', { ...body, days: form.value.days });
    } else if (kind === 'oauth-revoke') {
      await api(`/oauth-grants/${encodeURIComponent(current.row.id)}/revoke`, {});
    } else {
      const { row } = current;
      const update = kind === 'edit' ? {
        ...body, expires_at: form.value.expiry === dateInput(row.expires_at) ? row.expires_at : new Date(form.value.expiry).toISOString(),
      } : {};
      result = await api(`/bearers/${encodeURIComponent(row.id)}/${kind}`, { ...update, expected_version: row.version });
    }
    action.value = null;
    if (result?.token) {
      copyStatus.value = '';
      secret.value = result.token;
    }
    notice.value = `${titles[kind]}成功。`;
    await load();
  } catch (error) {
    operationError.value = errorText(error);
    if (!(error instanceof ApiError) || error.status >= 500 || error.status === 409) {
      needsRefresh.value = true;
      operationError.value += ' 请关闭对话框并刷新列表，核对令牌当前状态。';
    }
  } finally { busy.value = false; }
}

async function copy() {
  try {
    await navigator.clipboard.writeText(secret.value);
    copyStatus.value = '已复制令牌。';
  } catch { copyStatus.value = '无法访问剪贴板，请手动复制。'; }
}

const status = (row: Bearer) => row.revoked_at ? '已撤销' : Date.parse(row.expires_at) <= Date.now() ? '已过期' : '有效';
</script>

<template>
  <section aria-labelledby="clients-title">
    <header class="page-head">
      <div><h1 id="clients-title">客户端访问</h1><p>管理静态 Bearer 令牌与 OAuth 客户端授权。</p></div>
      <div class="flex flex-wrap gap-2">
        <Button variant="outline" :disabled="loading" @click="load">刷新</Button>
        <Button @click="begin({ kind: 'create' })"><Plus aria-hidden="true" />签发令牌</Button>
      </div>
    </header>
    <p v-if="notice" class="inline-notice mb-4 rounded-md border border-border" role="status">{{ notice }}</p>
    <p v-if="pageError" class="error-text mb-4" role="alert">{{ pageError }}</p>
    <p v-if="loading" class="mb-4 text-sm text-muted-foreground" role="status">正在读取客户端凭据…</p>
    <div class="panel mb-6">
      <div class="panel-heading"><KeyRound :size="17" aria-hidden="true" /><h2>静态 Bearer 令牌</h2></div>
      <div v-if="bearers.length" class="table-scroll">
        <table>
          <thead><tr><th scope="col">客户端</th><th scope="col">权限</th><th scope="col">到期时间</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="row in bearers" :key="row.id">
              <td class="max-w-56 break-all">
                <p class="font-medium">{{ row.client_id }}</p>
                <p class="mt-1 font-mono text-xs text-muted-foreground">{{ row.id }}</p>
              </td>
              <td><div class="flex flex-wrap gap-1"><span v-for="scope in row.scopes" :key="scope" class="badge">{{ scope }}</span></div></td>
              <td class="whitespace-nowrap">{{ dateLabel(row.expires_at) }}</td>
              <td><span class="badge" :class="status(row) === '有效' ? 'text-positive' : ''">{{ status(row) }}</span></td>
              <td>
                <div v-if="!row.revoked_at" class="flex gap-1">
                  <Button variant="ghost" @click="begin({ kind: 'edit', row })">编辑</Button>
                  <Button variant="ghost" @click="begin({ kind: 'rotate', row })">轮换</Button>
                  <Button variant="ghost" class="text-destructive" @click="begin({ kind: 'revoke', row })">撤销</Button>
                </div>
                <span v-else>—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else-if="!loading && !pageError" class="empty">还没有签发静态令牌。</p>
    </div>
    <div class="panel">
      <div class="panel-heading"><h2>OAuth 客户端授权</h2></div>
      <div v-if="grants.length" class="table-scroll">
        <table>
          <thead><tr><th scope="col">客户端</th><th scope="col">授权 ID</th><th scope="col">到期时间</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="row in grants" :key="row.id">
              <td class="break-all font-medium">{{ row.client_id }}</td><td class="max-w-64 break-all font-mono text-xs">{{ row.id }}</td>
              <td class="whitespace-nowrap">{{ dateLabel(row.expires_at) }}</td>
              <td><Button variant="ghost" class="text-destructive" @click="begin({ kind: 'oauth-revoke', row })">撤销授权</Button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else-if="!loading && !pageError" class="empty">没有有效的 OAuth 客户端授权。</p>
    </div>
  </section>

  <Modal :model-value="action !== null" :title="action ? titles[action.kind] : ''" :description="action ? descriptions[action.kind] : ''" :busy="busy" @update:model-value="open => { if (!open) action = null }">
    <form v-if="action" class="grid gap-4" @submit.prevent="submit">
      <template v-if="action.kind === 'create' || action.kind === 'edit'">
        <label class="form-label">客户端标识<input class="field" v-model="form.client" maxlength="80" required /></label>
        <fieldset class="grid gap-2">
          <legend class="mb-2 text-sm font-medium">权限</legend>
          <label v-for="option in scopes" :key="option.id" class="check-label">
            <input v-model="form.scopes" type="checkbox" :value="option.id">{{ option.label }} <code class="text-xs text-muted-foreground">{{ option.id }}</code>
          </label>
        </fieldset>
        <label v-if="action.kind === 'create'" class="form-label">有效期（天）<input v-model.number="form.days" class="field" type="number" min="1" max="365" required></label>
        <label v-else class="form-label">到期时间<input v-model="form.expiry" class="field" type="datetime-local" required></label>
      </template>
      <div v-else class="break-all rounded-md bg-muted p-3 text-sm">
        <p class="font-medium">{{ action.row.client_id }}</p>
        <p class="mt-1 font-mono text-xs text-muted-foreground">{{ action.row.id }}</p>
      </div>
      <p v-if="operationError" class="error-text" role="alert">{{ operationError }}</p>
      <div class="dialog-actions">
        <Button variant="outline" :disabled="busy" @click="action = null">取消</Button>
        <Button type="submit" :variant="hasForm ? 'primary' : 'danger'" :disabled="busy || needsRefresh || (hasForm && !form.scopes.length)">
          {{ busy ? '正在处理…' : titles[action.kind] }}
        </Button>
      </div>
    </form>
  </Modal>
  <Modal :model-value="Boolean(secret)" title="复制新令牌" description="令牌明文仅在此处显示一次。" @update:model-value="open => { if (!open) secret = '' }">
    <label class="form-label">令牌<textarea :value="secret" class="field min-h-20 resize-none break-all font-mono" readonly /></label>
    <p v-if="copyStatus" class="text-sm text-muted-foreground" role="status">{{ copyStatus }}</p>
    <div class="dialog-actions"><Button variant="outline" @click="secret = ''">完成</Button><Button @click="copy"><Copy aria-hidden="true" />复制令牌</Button></div>
  </Modal>
</template>
