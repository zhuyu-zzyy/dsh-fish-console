import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

test(
  '三个独立宿主进程从控制台导出、异机恢复、重启后由主对话读回来源',
  {
    skip: !process.env.FISH_CONSOLE_DSH_MODULES,
    timeout: 90000,
  },
  (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-native-backup-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const portable = path.join(root, '迁移.fishmemory'),
      a = path.join(root, 'A'),
      b = path.join(root, 'B');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const script = fileURLToPath(new URL('./fixtures/memory-backup-host.mjs', import.meta.url));
    const run = (phase, dir) =>
      JSON.parse(execFileSync(process.execPath, [script, phase, dir, portable], { encoding: 'utf8', timeout: 25000 }));
    const old = run('export', a),
      restored = run('restore', b),
      restarted = run('restart', b);
    assert.notEqual(old.room, restored.room);
    assert.deepEqual({ ...restored, room: old.room }, old);
    assert.deepEqual(restarted, restored);
  }
);
