import { ref } from 'vue';

export const session = ref<{ username: string; csrf: string } | null>(null);

const messages: Record<string, string> = {
  invalid_input: '请检查输入格式和长度。',
  authentication_required: '会话已结束，请重新登录。',
  invalid_login: '用户名、密码或动态码不正确，或动态码已使用。',
  interaction_expired: '授权请求已过期。请回到客户端重新发起授权。',
  invalid_csrf: '会话校验失败，请刷新页面后重试。',
  invalid_origin: '请求来源校验失败，请通过配置的 HTTPS 域名访问。',
  https_required: '管理台需要 HTTPS。',
  rate_limited: '登录请求过多，请稍后重试。',
  memory_not_found: '该记忆已删除、已到期或不存在。',
  bearer_changed: '这枚令牌已被其他操作更新，请重新加载列表。',
  internal_error: '服务暂时无法处理请求。',
};

export class ApiError extends Error {
  constructor(public status: number, code: string, public data: unknown, public retryAfter: number) {
    super(messages[code] ?? (status === 409 ? '当前内容已变化，请核对最新版本。' : `操作未完成（HTTP ${status}）。`));
  }
}

export function errorText(error: unknown) {
  if (error instanceof ApiError) return error.message;
  return '无法完成请求，请检查连接后重试。';
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  return adminRequest<T>(`/admin/api${path}`, body);
}

export function oauthDecision<T>(uid: string, body?: { decision: 'continue' | 'allow' | 'deny' }) {
  return adminRequest<T>(`/admin/oauth/${encodeURIComponent(uid)}/decision`, body);
}

async function adminRequest<T>(path: string, body?: unknown): Promise<T> {
  const method = body === undefined ? 'GET' : 'POST';
  const headers: Record<string, string> = { 'x-uni-memory-admin': '1', Accept: 'application/json' };
  const priorSession = session.value;
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    if (priorSession) headers['x-csrf-token'] = priorSession.csrf;
  }
  const response = await fetch(path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store',
  });
  if (response.status === 204) return undefined as T;
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const code = data?.error ?? '';
    if (response.status === 401 && priorSession && session.value === priorSession) session.value = null;
    throw new ApiError(response.status, code, data, Number(response.headers.get('Retry-After')) || 0);
  }
  return response.json() as Promise<T>;
}

export const memoryTypes = {
  fact: '事实', preference: '偏好', decision: '决策', status: '状态',
} as const;
export type MemoryType = keyof typeof memoryTypes;
export interface Memory {
  id: string;
  key: string;
  namespace: string;
  content: string;
  type: MemoryType;
  tags: string[];
  device_tags: string[];
  pinned: boolean;
  expires_at: string | null;
  updated_at: string;
  version: number;
}
export interface Source {
  client_id: string;
  reference: string;
  excerpt: string | null;
  created_at: string;
}
export interface Revision {
  version: number;
  client_id: string;
  snapshot: Partial<Memory>;
  created_at: string;
}
export interface Namespace { namespace: string; count: number }
