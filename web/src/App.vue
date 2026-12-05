<script setup lang="ts">
import { useRoute } from 'vue-router';
import { onMounted, onUnmounted, ref } from 'vue';
import { Activity, ArrowRight, Database, History, KeyRound, Layers3, LogOut } from '@lucide/vue';
import Button from './components/Button.vue';
import { api, ApiError, errorText, session } from './api';

const route = useRoute();
const loading = ref(true);
const sessionError = ref('');
const form = ref({ username: '', password: '', code: '' });
const loginError = ref('');
const busy = ref(false);
const remaining = ref(0);
let timer: ReturnType<typeof setInterval> | undefined;
const navigation = [
  { label: '记忆库', to: '/memories', icon: Database },
  { label: '客户端访问', to: '/clients', icon: KeyRound },
  { label: '服务状态', to: '/status', icon: Activity },
  { label: '请求审计', to: '/audit', icon: History },
];

async function checkSession() {
  sessionError.value = '';
  loading.value = true;
  try {
    const current = await api<{ username: string; csrf: string } | { username: null }>('/session');
    session.value = current.username === null ? null : current;
  } catch (error) { sessionError.value = errorText(error); }
  finally { loading.value = false; }
}

onMounted(checkSession);
onUnmounted(() => clearInterval(timer));

async function login() {
  if (busy.value || remaining.value) return;
  loginError.value = '';
  busy.value = true;
  try {
    session.value = await api('/login', form.value);
  } catch (error) {
    loginError.value = errorText(error);
    if (error instanceof ApiError && error.retryAfter > 0) {
      remaining.value = error.retryAfter;
      const retryAt = Date.now() + remaining.value * 1000;
      timer = setInterval(() => {
        remaining.value = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
        if (!remaining.value) clearInterval(timer);
      }, 1000);
    }
  } finally {
    form.value.password = '';
    form.value.code = '';
    busy.value = false;
  }
}

async function logout() {
  busy.value = true;
  sessionError.value = '';
  try {
    await api('/logout', {});
    session.value = null;
  } catch (error) {
    if (session.value) sessionError.value = errorText(error);
  } finally { busy.value = false; }
}
</script>

<template>
  <div v-if="loading" class="grid min-h-dvh place-items-center text-sm text-muted-foreground" role="status">正在检查会话…</div>
  <main v-else-if="!session" class="grid min-h-dvh place-items-center bg-surface px-5 py-12">
    <div class="w-full max-w-[410px]">
      <div class="mb-9 flex items-center gap-2.5 font-semibold tracking-tight">
        <span class="brand-mark"><Layers3 :size="17" aria-hidden="true" /></span>
        uni-memory
      </div>
      <div class="rounded-xl border border-border bg-background px-6 py-7 sm:px-8">
        <h1 class="text-2xl font-semibold tracking-tight">登录管理台</h1>
        <p v-if="route.name === 'oauth'" class="mt-2 text-sm text-muted-foreground">登录后可查看客户端请求的权限，再决定是否授权。</p>
        <form class="mt-6 grid gap-4" @submit.prevent="login">
          <label class="form-label">用户名<input class="field" v-model="form.username" autocomplete="username" maxlength="80" required /></label>
          <label class="form-label">密码<input class="field" v-model="form.password" type="password" autocomplete="current-password" maxlength="1024" required /></label>
          <label class="form-label">验证器动态码
            <input class="field" v-model="form.code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="6 位数字" required />
          </label>
          <p v-if="loginError" class="error-text" role="alert">{{ loginError }}</p>
          <p v-if="sessionError" class="error-text" role="alert">{{ sessionError }}</p>
          <Button type="submit" class="mt-1 w-full" :disabled="busy || remaining > 0">
            {{ busy ? '验证中…' : remaining ? `${remaining} 秒后重试` : '登录' }}
            <ArrowRight v-if="!busy && !remaining" aria-hidden="true" />
          </Button>
        </form>
      </div>
    </div>
  </main>
  <RouterView v-else-if="route.name === 'oauth'" :key="route.path" />
  <div v-else class="admin-layout">
    <aside class="side-nav">
      <RouterLink to="/memories" class="brand-link">
        <span class="brand-mark"><Layers3 :size="17" aria-hidden="true" /></span>
        uni-memory
      </RouterLink>
      <nav aria-label="管理台导航" class="nav-links">
        <RouterLink v-for="item in navigation" :key="item.to" :to="item.to" class="nav-link">
          <component :is="item.icon" :size="16" aria-hidden="true" />
          {{ item.label }}
        </RouterLink>
      </nav>
      <div class="account-footer">
        <span class="truncate text-sm text-muted-foreground">{{ session.username }}</span>
        <Button variant="ghost" class="px-2" aria-label="退出登录" title="退出登录" :disabled="busy" @click="logout">
          <LogOut aria-hidden="true" />
        </Button>
      </div>
    </aside>
    <main id="main-content" class="workspace">
      <p v-if="sessionError" class="error-text mb-4" role="alert">{{ sessionError }}</p>
      <RouterView />
    </main>
  </div>
</template>
