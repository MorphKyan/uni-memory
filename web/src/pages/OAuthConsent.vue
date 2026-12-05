<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Layers3 } from '@lucide/vue';
import Button from '../components/Button.vue';
import { errorText, oauthDecision, session } from '../api';

type Decision = 'continue' | 'allow' | 'deny';
const { uid } = defineProps<{ uid: string }>();
const details = ref<{ phase: 'login' | 'consent'; clientId: string; scopes: string[] }>();
const loading = ref(true);
const busy = ref(false);
const failure = ref('');
const scopeLabels: Record<string, string> = {
  openid: '确认身份',
  offline_access: '保持连接，无需每次重新授权',
  'memory:read': '读取记忆',
  'memory:write': '写入记忆',
};

async function decide(decision: Decision) {
  if (busy.value) return;
  busy.value = true;
  failure.value = '';
  try {
    const { next } = await oauthDecision<{ next: string }>(uid, { decision });
    window.location.replace(next);
  } catch (error) {
    failure.value = errorText(error);
    busy.value = false;
  }
}

onMounted(async () => {
  try {
    details.value = await oauthDecision(uid);
    if (details.value?.phase === 'login') await decide('continue');
  } catch (error) { failure.value = errorText(error); }
  finally { loading.value = false; }
});
</script>

<template>
  <main class="grid min-h-dvh place-items-center bg-surface px-5 py-12">
    <div class="w-full max-w-[450px]">
      <div class="mb-9 flex items-center gap-2.5 font-semibold tracking-tight">
        <span class="brand-mark"><Layers3 :size="17" aria-hidden="true" /></span>
        uni-memory
      </div>
      <div class="rounded-xl border border-border bg-background px-6 py-7 sm:px-8">
        <h1 class="text-2xl font-semibold tracking-tight">授权客户端</h1>
        <p v-if="loading" class="mt-3 text-sm text-muted-foreground" role="status">正在检查授权请求…</p>
        <template v-else-if="details?.phase === 'consent'">
          <p class="mt-3 break-all text-sm"><strong>{{ details.clientId }}</strong> 请求以下权限：</p>
          <ul class="my-4 list-disc space-y-1 pl-5 text-sm">
            <li v-for="scope in details.scopes" :key="scope">{{ scopeLabels[scope] ?? scope }}</li>
          </ul>
          <p class="mb-4 text-sm text-muted-foreground">当前登录：{{ session?.username }}</p>
          <div class="flex justify-end gap-2">
            <Button variant="ghost" :disabled="busy" @click="decide('deny')">拒绝</Button>
            <Button :disabled="busy" @click="decide('allow')">同意授权</Button>
          </div>
        </template>
        <p v-if="failure" class="error-text mt-4" role="alert">{{ failure }}</p>
        <Button v-if="failure && details?.phase === 'login'" class="mt-4" :disabled="busy" @click="decide('continue')">重试</Button>
      </div>
    </div>
  </main>
</template>
