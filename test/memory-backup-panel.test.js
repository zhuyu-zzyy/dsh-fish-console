import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { backupPanel } from '../lib/memory-backup/panel.js';

test('备份页校验文件、映射工作区、逐条选择冲突并确认恢复', { skip: !process.env.FISH_UI_MODULES }, async (t) => {
  const req = createRequire(path.join(process.env.FISH_UI_MODULES, 'fixture.cjs'));
  const { JSDOM } = req('jsdom'),
    dom = new JSDOM('<main></main>', { url: 'http://localhost/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.FileReader = dom.window.FileReader;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const React = req('react'),
    root = req('react-dom/client').createRoot(document.querySelector('main'));
  t.after(async () => {
    await React.act(() => root.unmount());
    dom.window.close();
  });
  const scope = { roleId: 'fish', principalId: '本人', spaceId: '日常' },
    space = { ...scope, id: 'destination' };
  let mapped = false,
    restored = false;
  const row = {
    id: 'x',
    version: 2,
    value: '阅读',
    kind: 'hobby',
    sourceWriter: '旧设备',
    message: 'm',
    confirmation: 'c',
    quote: '阅读',
  };
  const info = () => ({
    spaces: mapped ? [space] : [],
    history: [],
    main: mapped,
    settings: { enabled: false, keep: 7, frequency: 'daily', directory: '/tmp/test' },
  });
  const data = Buffer.from('synthetic-encrypted-fixture').toString('base64');
  const request = async (url, b) => {
    const action = url.split('/').at(-1);
    if (action === 'status') return info();
    if (action === 'workspace') {
      assert.deepEqual(b.scope, scope);
      assert.equal(b.workspaceId, 'w');
      assert.equal(b.confirm, true);
      mapped = true;
      return { companion: { revision: 1, ...scope } };
    }
    assert.equal(b.data, data);
    assert.equal(b.password, '测试文件密码');
    if (action === 'inspect') return { scope, version: 2, generatedAt: '2026-12-02T00:00:00.000Z' };
    assert.equal(b.space, space.id);
    if (action === 'preview')
      return {
        ticket: { expires: Date.now() + 300000 },
        records: [],
        counts: { conflict: 1, protected: 1, withheld: 0, remove: 0, add: 0, same: 0 },
        conflicts: [{ id: 'x', local: { ...row, value: '画画' }, incoming: row }],
      };
    assert.equal(action, 'restore');
    assert.equal(b.confirm, true);
    assert.deepEqual(b.decisions, { x: 'incoming' });
    restored = true;
    return { counts: { add: 0, replace: 1, remove: 0 } };
  };
  const Panel = backupPanel(React, request);
  function Page() {
    const [home, onHome] = React.useState({ revision: 0 });
    return React.createElement(Panel, {
      home,
      onHome,
      roleIds: ['fish'],
      workspaces: [{ id: 'w', title: '新家', available: true }],
      openMemory() {},
    });
  }
  await React.act(async () => {
    root.render(React.createElement(Page));
  });
  const button = (label) => [...document.querySelectorAll('button')].find((b) => b.textContent === label);
  const input = (label) =>
    [...document.querySelectorAll('label')]
      .find((l) => l.firstChild.textContent === label)
      ?.querySelector('input,select');
  const click = async (label) => {
    assert.equal(button(label)?.disabled, false, label);
    await React.act(async () => {
      button(label).click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  };
  const set = async (el, v) =>
    React.act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, v);
      el.dispatchEvent(new dom.window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    });
  const file = input('选择 .fishmemory 文件');
  Object.defineProperty(file, 'files', {
    value: [new dom.window.File([Buffer.from(data, 'base64')], '合成.fishmemory')],
  });
  await React.act(() => file.dispatchEvent(new dom.window.Event('change', { bubbles: true })));
  await set(input('文件密码'), '测试文件密码');
  await click('校验备份');
  assert.equal(button('预览恢复').disabled, true);
  await set(input('目标陪伴工作区'), 'w');
  await click('在所选工作区启用此空间的陪伴记忆');
  await click('预览恢复');
  assert.equal(restored, false);
  assert.equal(button('确认恢复').disabled, true);
  await set(input('冲突处理'), 'incoming');
  await click('确认恢复');
  assert.ok(restored);
  assert.match(document.body.textContent, /恢复完成/);
  assert.equal(input('文件密码').value, '');
});
