import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import pkg from '../package.json' with { type: 'json' };

export const root = dirname(import.meta.dirname);
export const version = pkg.version;

export function pluginOptions(...names) {
  const options = Object.fromEntries(['output', ...names].map(name => [name, { type: 'string' }]));
  const { values, tokens } = parseArgs({ options, tokens: true });
  if (tokens.length !== Object.keys(values).length || Object.values(values).includes('')) {
    throw new Error('打包参数不可重复或为空');
  }
  if (!values.output) throw new Error('必须指定 --output NEW_DIRECTORY');
  if (values['client-id'] && !/^[A-Za-z0-9._-]{1,128}$/.test(values['client-id'])) {
    throw new Error('client-id 格式无效');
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

export async function createOutput(path) {
  const output = resolve(path);
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output); // 专用空目录，拒绝与已有插件内容混用。
  return output;
}

export function writeJson(path, value) {
  return writeFile(path, JSON.stringify(value, null, 2) + '\n');
}
