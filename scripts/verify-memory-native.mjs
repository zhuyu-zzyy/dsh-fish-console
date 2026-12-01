import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const modules = process.env.FISH_CONSOLE_DSH_MODULES;
if (!modules || !path.isAbsolute(modules) || !fs.existsSync(path.join(modules, '@deepseek-ai/dsh-agent-loop/lib/index.js'))) {
  throw new Error('先运行 scripts/extract-dsh-test-sdk.mjs，再将输出 modules 目录设置为 FISH_CONSOLE_DSH_MODULES。原生验证不允许跳过。');
}
const result = spawnSync(process.execPath, ['--test', 'test/native-memory.test.js', 'test/native-memory-extraction.test.js'], { cwd: root, env: process.env, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
