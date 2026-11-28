<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ArrowUpRight, BookOpen, CalendarDays, ChevronLeft, ChevronRight, Layers3, LockKeyhole, LogOut, Search } from '@lucide/vue';

interface JournalEvent {
  id: string;
  title: string;
  theme: string | null;
  repo_id: string | null;
}
interface EventSummary extends JournalEvent { last_day: string }
interface JournalRecord {
  id: string;
  occurred_on: string;
  occurred_time: string | null;
  content: string;
  event: JournalEvent | null;
}

const route = useRoute();
const router = useRouter();
const token = ref('');
const tokenInput = ref('');
const unlocked = ref(false);
const loading = ref(false);
const error = ref('');
const records = shallowRef<JournalRecord[]>([]);
const events = shallowRef<EventSummary[]>([]);
const cursor = ref<string | null>(null);
const eventSearch = ref('');
const eventQuery = ref('');
let request: AbortController | undefined;

const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const today = () => dateFormat.format(new Date());
const displayFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
const day = computed(() => typeof route.query.day === 'string' && /^\d{4}-\d\d-\d\d$/.test(route.query.day) ? route.query.day : today());
const eventId = computed(() => typeof route.query.event === 'string' ? route.query.event : '');
const recordId = computed(() => typeof route.query.record === 'string' ? route.query.record : '');
const byEvent = computed(() => route.query.view === 'events' || !!eventId.value);
const eventList = computed(() => byEvent.value && !eventId.value && !recordId.value);
const heading = computed(() => {
  if (recordId.value) return '日记记录';
  if (eventId.value) return records.value[0]?.event?.title ?? '事件记录';
  if (eventList.value) return '事件';
  const value = new Date(day.value + 'T00:00:00Z');
  return Number.isNaN(value.valueOf()) ? day.value : displayFormat.format(value);
});

function navigateDay(value: string) {
  if (value === day.value && !byEvent.value && !recordId.value) void load();
  else if (value) void router.push({ query: { day: value } });
}

function shiftDay(delta: number) {
  const date = new Date(day.value + 'T00:00:00Z');
  if (!Number.isNaN(date.valueOf())) {
    date.setUTCDate(date.getUTCDate() + delta);
    navigateDay(date.toISOString().slice(0, 10));
  }
}

async function load(append = false) {
  request?.abort();
  const controller = new AbortController();
  request = controller;
  loading.value = true;
  error.value = '';
  const list = eventList.value;
  const after = append ? cursor.value : null;
  if (!append) {
    records.value = [];
    events.value = [];
    cursor.value = null;
  }
  const filters = list ? { query: eventQuery.value || undefined }
    : recordId.value ? { record_id: recordId.value }
    : eventId.value ? { event_id: eventId.value } : { day: day.value };
  try {
    const response = await fetch('/v1/journal/' + (list ? 'events' : 'records') + '/search', {
      method: 'POST', signal: controller.signal, cache: 'no-store', redirect: 'error',
      headers: { Authorization: 'Bearer ' + token.value, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...filters, cursor: after ?? undefined }),
    });
    if (controller.signal.aborted) return;
    if (response.status === 401 || response.status === 403) {
      token.value = '';
      unlocked.value = false;
      records.value = [];
      events.value = [];
      error.value = response.status === 403 ? '请使用具有 memory:read 权限的令牌。' : '令牌无效或已过期。';
      return;
    }
    if (!response.ok) throw new Error('journal request failed');
    const result = await response.json();
    if (controller.signal.aborted) return;
    if (list) events.value = [...events.value, ...result.events];
    else records.value = [...records.value, ...result.records];
    cursor.value = result.next_cursor;
    unlocked.value = true;
  } catch {
    if (!controller.signal.aborted) error.value = '暂时无法读取日记，请重试。';
  } finally {
    if (!controller.signal.aborted) loading.value = false;
  }
}

function unlock() {
  token.value = tokenInput.value.trim();
  tokenInput.value = '';
  if (token.value) void load();
}

function lock() {
  request?.abort();
  token.value = '';
  unlocked.value = false;
  loading.value = false;
  error.value = '';
  records.value = [];
  events.value = [];
  cursor.value = null;
  eventSearch.value = '';
  eventQuery.value = '';
}

function searchEvents() {
  eventQuery.value = eventSearch.value.trim();
  void load();
}

watch(() => route.fullPath, () => { if (token.value) void load(); });
</script>

<template>
  <header class="masthead">
    <div class="masthead-inner">
      <RouterLink class="wordmark" to="/" aria-label="uni-memory 日记首页">
        <span class="mark"><BookOpen :size="19" aria-hidden="true" /></span>
        <span>uni-memory <span class="brand-divider">/</span> <span class="brand-section">日记</span></span>
      </RouterLink>
      <button v-if="unlocked" class="button quiet" type="button" @click="lock">
        <LogOut :size="16" aria-hidden="true" /> 锁定
      </button>
    </div>
  </header>

  <main class="journal">
    <section v-if="!unlocked" class="access" aria-labelledby="access-title">
      <span class="access-icon"><LockKeyhole :size="25" aria-hidden="true" /></span>
      <h1 id="access-title">打开日记</h1>
      <p>使用 uni-memory 的读取令牌查看活动时间线。</p>
      <form class="access-form" @submit.prevent="unlock">
        <label for="journal-token">访问令牌</label>
        <input id="journal-token" v-model="tokenInput" type="password" autocomplete="off" required maxlength="4096" />
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button class="button primary" type="submit" :disabled="loading">{{ loading ? '正在打开…' : '打开日记' }}</button>
      </form>
    </section>

    <template v-else>
      <div class="journal-heading">
        <h1>日记</h1>
        <nav class="views" aria-label="日记浏览方式">
          <RouterLink v-slot="{ href, navigate }" :to="{ query: { day } }" custom>
            <a :href="href" :class="{ selected: !byEvent && !recordId }" :aria-current="!byEvent && !recordId ? 'page' : undefined" @click="navigate">
              <CalendarDays :size="17" aria-hidden="true" /> 按天
            </a>
          </RouterLink>
          <RouterLink v-slot="{ href, navigate }" :to="{ query: { view: 'events' } }" custom>
            <a :href="href" :class="{ selected: byEvent && !recordId }" :aria-current="byEvent && !recordId ? 'page' : undefined" @click="navigate">
              <Layers3 :size="17" aria-hidden="true" /> 按事件
            </a>
          </RouterLink>
        </nav>
      </div>

      <section class="journal-section" :aria-busy="loading" aria-labelledby="view-title">
        <div class="section-head">
          <div>
            <RouterLink v-if="eventId && !recordId" class="back-link" :to="{ query: { view: 'events' } }">
              <ChevronLeft :size="16" aria-hidden="true" /> 全部事件
            </RouterLink>
            <h2 id="view-title">{{ heading }}</h2>
            <p v-if="eventId && records[0]?.event?.theme" class="event-meta">{{ records[0].event.theme }}</p>
          </div>
          <div v-if="!byEvent && !recordId" class="calendar-controls">
            <button class="button" type="button" aria-label="前一天" @click="shiftDay(-1)"><ChevronLeft :size="19" aria-hidden="true" /></button>
            <input :value="day" type="date" aria-label="选择日期" @change="navigateDay(($event.target as HTMLInputElement).value)" />
            <button class="button" type="button" aria-label="后一天" @click="shiftDay(1)"><ChevronRight :size="19" aria-hidden="true" /></button>
            <button class="button quiet" type="button" @click="navigateDay(today())">今天</button>
          </div>
          <form v-if="eventList" class="search" role="search" @submit.prevent="searchEvents">
            <input v-model="eventSearch" aria-label="搜索事件" type="search" maxlength="200" placeholder="事件名、主题或代码库" />
            <button class="button" type="submit" aria-label="搜索"><Search :size="18" aria-hidden="true" /></button>
          </form>
        </div>

        <div v-if="error" class="empty" role="alert">
          <p class="error">{{ error }}</p>
          <button class="button" type="button" @click="load()">重试</button>
        </div>
        <p v-else-if="loading && !events.length && !records.length" class="empty" role="status">正在读取日记…</p>
        <template v-else-if="eventList">
          <ul v-if="events.length" class="event-list">
            <li v-for="event in events" :key="event.id">
              <RouterLink :to="{ query: { event: event.id } }">
                <div>
                  <strong>{{ event.title }}</strong>
                  <p v-if="event.theme || event.repo_id" class="event-meta">{{ [event.theme, event.repo_id].filter(Boolean).join(' · ') }}</p>
                </div>
                <span class="last-day">{{ event.last_day }} <ArrowUpRight :size="17" aria-hidden="true" /></span>
              </RouterLink>
            </li>
          </ul>
          <p v-else class="empty">{{ eventQuery ? '没有匹配的事件。' : '还没有事件。' }}</p>
        </template>
        <template v-else>
          <ol v-if="records.length" class="timeline">
            <li v-for="record in records" :key="record.id" class="timeline-row">
              <div class="timeline-time">
                <RouterLink v-if="eventId || recordId" :to="{ query: { day: record.occurred_on } }">{{ record.occurred_on }}</RouterLink>
                <time v-if="record.occurred_time" :datetime="record.occurred_on + 'T' + record.occurred_time">{{ record.occurred_time }}</time>
              </div>
              <article>
                <p>{{ record.content }}</p>
                <footer v-if="!recordId || record.event">
                  <RouterLink v-if="record.event && !eventId" class="event-link" :to="{ query: { event: record.event.id } }">
                    <Layers3 :size="14" aria-hidden="true" /> {{ record.event.title }}
                  </RouterLink>
                  <RouterLink v-if="!recordId" class="record-link" :to="{ query: { record: record.id } }">查看记录 <ArrowUpRight :size="14" aria-hidden="true" /></RouterLink>
                </footer>
              </article>
            </li>
          </ol>
          <p v-else class="empty">{{ recordId ? '找不到这条日记记录。' : eventId ? '找不到这个事件的记录。' : '这一天还没有日记。' }}</p>
        </template>
        <div v-if="cursor && !error" class="paginate">
          <button class="button" type="button" :disabled="loading" @click="load(true)">{{ loading ? '正在加载…' : '加载更多' }}</button>
        </div>
      </section>
    </template>
  </main>
</template>
