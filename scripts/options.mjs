import { parseArgs } from 'node:util';

export function stringOptions(...names) {
  const options = Object.fromEntries(names.map(name => [name, { type: 'string' }]));
  const { values, tokens } = parseArgs({ options, tokens: true });
  if (tokens.length !== Object.keys(values).length || Object.values(values).includes('')) {
    throw new Error('参数不可重复或为空');
  }
  return values;
}

export function mcpUrl(value, allowLocalHttp = false) {
  const url = URL.parse(value);
  const localHttp = allowLocalHttp && url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || (!localHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash || url.pathname !== '/mcp') {
    throw new Error('需要不含凭据、查询参数或片段的 HTTPS /mcp 地址' + (allowLocalHttp ? '，本机可使用 HTTP' : ''));
  }
  return url;
}
