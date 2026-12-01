import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { stringOptions } from './options.mjs';
import pkg from '../package.json' with { type: 'json' };

export const root = dirname(import.meta.dirname);
export const version = pkg.version;

export async function contextHookSource() {
  const source = await readFile(join(root, 'hooks/uni-memory-context.cjs'), 'utf8');
  return source.replace('const installedVersion = null;', `const installedVersion = ${JSON.stringify(version)};`);
}

export function pluginOptions(...names) {
  const values = stringOptions('output', ...names);
  if (!values.output) throw new Error('必须指定 --output NEW_DIRECTORY');
  if (values['client-id'] && !/^[A-Za-z0-9._-]{1,128}$/.test(values['client-id'])) {
    throw new Error('client-id 格式无效');
  }
  return values;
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
