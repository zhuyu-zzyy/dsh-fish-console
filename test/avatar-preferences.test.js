import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerAvatar } from '../lib/avatar/host.js';
import { isScene, isMode, sceneModes } from '../lib/avatar/scene-rules.js';

test('共享规则只允许两种模型和自动模式', () => {
  assert.deepEqual(sceneModes.map(row => row.id), ['auto','main','sleep']);
  assert.ok(isMode('auto') && !isScene('auto'));
  for (const id of ['swing', 'eat_rice', 'constructor', null, ['sleep']]) {
    assert.ok(!isScene(id) && !isMode(id));
  }
});

test('旧轮换操作返回 400，重启不会改写原文件或丢失已有设置', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-rotation-'));
  const file = path.join(directory, 'desktop-pet.json');
  const cleanup = [];
  const start = () => {
    const routes = new Map();
    registerAvatar({ on() {}, effect: setup => cleanup.push(setup()) },
      (url, handler) => routes.set(url, handler), async request => request.body,
      (response, code, value) => Object.assign(response, { code, value }), directory, { supported: false });
    return async (body) => {
      const response = {};
      await routes.get('/fish-console/avatar/pet')({ method: body ? 'POST' : 'GET', body }, response);
      return body ? response : response.value;
    };
  };
  try {
    const values = { swing: 120, eat_rice: 90 };
    const bytes = JSON.stringify({ desktopByDefault: true, rotation: values, preserved: 'keep' });
    fs.writeFileSync(file, bytes);
    for (let pass = 0; pass < 2; pass++) {
      const request = start();
      const state = await request();
      assert.equal(state.desktopByDefault, true);
      assert.equal(state.rotation, undefined);
      assert.deepEqual(await request({action:'setRotation',value:values}),
        {code:400,value:{ok:false,error:'未知的桌宠操作'}});
      assert.equal(fs.readFileSync(file,'utf8'), bytes);
      cleanup.splice(0).forEach(dispose => dispose());
    }
  } finally {
    cleanup.forEach(dispose => dispose());
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('带自动启动目标的插件立即卸载时不启动窗口或留下未处理异常', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-pet-dispose-')), cleanup = [];
  try {
    fs.writeFileSync(path.join(directory, 'desktop-pet.json'), JSON.stringify({ desktopByDefault: true, lastSessionId: 'session-A', rotation: { swing: 160, eat_rice: 20 } }));
    registerAvatar({ on() {}, effect: fn => cleanup.push(fn()) }, () => {}, async () => ({}), () => {}, directory, { supported: false });
    cleanup.splice(0).forEach(dispose => dispose());
    await new Promise(setImmediate);
  } finally { cleanup.forEach(dispose => dispose()); fs.rmSync(directory, { recursive: true, force: true }); }
});
