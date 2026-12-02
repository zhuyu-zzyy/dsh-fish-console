import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { defaultConfig } from '../lib/roles.js';
import { makeOutreach } from '../lib/proactive/service.js';
import { proactiveSettings } from '../lib/avatar/proactive-settings.js';

const packages = process.env.FISH_UI_MODULES;
const sid = 'my-private';
function panelFixture(t, targets = [{ id: sid, title: '测试陪伴私聊' }], targetSetup, companion) {
  const req = createRequire(path.join(packages, 'fixture.cjs'));
  const { JSDOM } = req('jsdom');
  const dom = new JSDOM('<main id="app"></main>', { url: 'http://localhost/', pretendToBeVisual: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const React = req('react'),
    { createRoot } = req('react-dom/client');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-question-ui-'));
  const svc = makeOutreach({
    file: path.join(dir, 'test.sqlite'),
    grant: (id) => (id === sid ? 'test-grant' : null),
    checkGrant: async () => true,
    targets: async () => targets,
    targetSetup, companion,
    getAgent: async () => null,
    now: () => new Date(2026, 11, 1, 14).getTime(),
  });
  const request = async (_url, body) => (body ? svc.action(body) : svc.snapshot());
  const Panel = proactiveSettings(React, request);
  const root = createRoot(document.getElementById('app'));
  t.after(async () => {
    await React.act(() => root.unmount());
    svc.close();
    dom.window.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const mount = async (key, props) => React.act(() => root.render(React.createElement(Panel, { key, ...props })));
  const find = (tag, txt) => [...document.querySelectorAll(tag)].find((e) => e.textContent === txt);
  const click = async (e) => {
    assert.ok(e && !e.disabled);
    await React.act(() => e.click());
  };
  async function type(element, value) {
    await React.act(() => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(element, value);
      element.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      element.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  }
  return { svc, React, dom, mount, click, find, type };
}

test('settings controls reach the service and survive a remount', { skip: !packages }, async (t) => {
  const { svc, React, dom, mount, click, find, type } = panelFixture(t);
  await mount('first');
  await click(find('label', '允许小肥鱼主动提问').querySelector('input'));
  const select = document.querySelector('select');
  await React.act(() => {
    select.value = sid;
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  await click(find('label', '画画').querySelector('input'));
  await click(find('button', '保存主动提问设置'));
  assert.equal((await svc.snapshot()).config.enabled, true);
  await click(find('button', '15 秒后试问一次'));
  assert.equal((await svc.snapshot()).questions[0].kind, 'trial');
  await mount('again');
  assert.equal(document.querySelector('select').value, sid);
  assert.equal(find('label', '画画').querySelector('input').checked, true);
  await type(document.querySelector('input[type=datetime-local]'), '2026-12-02T15:30');
  await type(document.querySelector('input[type=text]'), '试画了一张小鱼吗？');
  await click(find('button', '添加回访'));
  const row = [...document.querySelectorAll('li')].find((li) =>
    li.textContent.includes('试画了一张小鱼吗？'),
  );
  assert.ok(row);
  await click(row.querySelector('button'));
  assert.ok(!(await svc.snapshot()).questions.some((q) => q.kind === 'reminder'));
});

test('陪伴工作区自动接收提问，重新打开面板仍显示主对话和开关', { skip: !packages }, async t => {
  const companion = { snapshot: () => ({ status: 'active', nativeId: 'session-' + sid, title: '与小肥鱼聊天' }) };
  const { svc, mount, find, click } = panelFixture(t, [], undefined, companion);
  await mount('first');
  assert.equal(document.querySelector('select'), null);
  await click(find('label', '允许小肥鱼主动提问').querySelector('input'));
  await click(find('button', '保存主动提问设置'));
  const saved = await svc.snapshot(); assert.equal(saved.valid, true); assert.equal(saved.config.sessionId, sid);
  await mount('again');
  assert.equal(find('label', '允许小肥鱼主动提问').querySelector('input').checked, true);
  assert.match(document.body.textContent, /发送到陪伴工作区的主对话/);
  assert.equal(find('button', '15 秒后试问一次').disabled, false);
});

test('切换控制台和记忆子页保留陪伴工作区草稿，重开仍能进入主对话', { skip: !packages }, async t => {
  const require = createRequire(path.join(packages, 'fixture.cjs'));
  const { JSDOM } = require('jsdom'), React = require('react');
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/' });
  globalThis.window = dom.window; globalThis.document = dom.window.document; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = require('react-dom/client').createRoot(document.querySelector('main'));
  t.after(async () => { await React.act(() => root.unmount()); dom.window.close(); });
  let entry, Section, room = { status: 'new', revision: 0, workspaceId: '', nativeId: '' };
  const posts = [], navigations = [];
  const config = defaultConfig(), workspaces = [{ id: 'w', path: '/work', title: '聊天日志', available: true },
    { id: 'old', path: '/project', title: '原有项目', available: true }];
  config.bindings.workspaces = [{ workspace: '/project', roleId: 'role-default' }];
  const fetch = async (url, opts) => {
    let result;
    if (url === '/fish-console/config') result = { protocolVersion: 7, config, sessions: [], workspaces, companion: room };
    else if (url === '/fish-console/screen') result = { protocolVersion: 1, config: { version: 1, enabled: false, sessions: [] }, baseRevision: 'screen', status: {} };
    else if (url === '/fish-console/memory') result = { config: { enabled: false, companionEnabled: false, bindings: [] }, baseRevision: 'memory', status: {}, spaces: [], candidates: [], companion: room };
    else if (url === '/fish-console/memory-backup/status') result = { spaces: [], detached: [] };
    else if (url === '/fish-console/companion') {
      if (opts.method === 'POST') {
        posts.push(JSON.parse(opts.body));
        room = { status: 'active', revision: 2, nativeId: 'session-unique', workspaceId: 'w', workspace: '/work',
          roleId: 'role-default', title: '与小肥鱼聊天', principalId: '本人', spaceId: '日常' };
      }
      result = { companion: room };
    } else throw Error('unexpected request ' + url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ ...result, ok: true }) };
  };
  const slots = { inject: (_, fn) => fn(), register(options, component) { if (options.id === 'fish-console') Section = component; } };
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    .replace('/fish-console/memory-backup/panel.js?', new URL('../lib/memory-backup/panel.js', import.meta.url).href + '?');
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: v => { entry = v.factory(() => React); } } },
    document, fetch, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval },
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  entry.apply({ get: n => n === 'slots' ? slots : n === 'uiWorkspace' ? { openSession: id => navigations.push(id) } : null });
  const mount = async key => React.act(() => root.render(React.createElement(Section, { key })));
  const switchTab = key => React.act(() => document.getElementById('fc-tab-' + key).click());
  const panel = () => document.querySelector('[role="tabpanel"]');
  const card = () => document.querySelector('section[aria-label="陪伴工作区"]');
  const button = text => [...card().querySelectorAll('button')].find(b => b.textContent === text);
  const selectWorkspace = value => React.act(() => {
    const select = card().querySelector('select'); select.value = value;
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  function checkRoleOrder() {
    assert.equal(panel().firstElementChild, card());
    assert.equal(card().nextElementSibling.querySelector('h3').textContent, '角色信息');
  }
  await mount('first'); assert.ok(button('在这里启用小肥鱼').disabled);
  checkRoleOrder();
  assert.equal(document.querySelector('#fc-tab-bindings, #fc-panel-bindings'), null);
  const summary = [...panel().querySelectorAll('summary')].find(s => s.textContent === '项目会话角色（可选）');
  const projectRoles = summary.closest('details');
  assert.equal(projectRoles.open, false);
  await React.act(() => summary.click());
  assert.equal(projectRoles.open, true);
  const selectedProjects = [...projectRoles.querySelectorAll('label')].filter(label => label.querySelector('input').checked);
  assert.deepEqual(selectedProjects.map(label => label.textContent.trim()), ['原有项目/project']);
  assert.equal(posts.length, 0);
  await selectWorkspace('w');
  await switchTab('private');
  assert.equal(card().querySelector('select').value, 'w');
  assert.equal(button('在这里启用小肥鱼').disabled, false);
  await React.act(() => button('在这里启用小肥鱼').click());
  assert.deepEqual(posts, [{ action: 'activate', workspaceId: 'w', roleId: 'role-default', revision: 0 }]);
  await mount('reopen'); assert.match(card().textContent, /聊天日志/);
  await React.act(() => button('打开主对话').click());
  assert.deepEqual(navigations, ['session-unique']);
  await switchTab('private');
  const privatePanel = panel();
  assert.match(privatePanel.textContent, /主对话「与小肥鱼聊天」已使用/);
  assert.match(privatePanel.textContent, /在其他已选私聊中也使用这些规则/);
  assert.equal(privatePanel.querySelector('details').open, false);
  const managedCard = card();
  await React.act(() => button('管理工作区').click());
  await selectWorkspace('old');
  await React.act(() => button('设置主动提问').click());
  assert.equal(document.activeElement.id, 'fc-tab-proactive');
  assert.equal(document.getElementById('fc-tab-backup'), null);
  for (const key of ['proactive', 'desktop', 'screen', 'memory', 'coverage', 'private', 'role']) {
    await switchTab(key);
    const tab = document.getElementById('fc-tab-' + key);
    assert.equal(tab.getAttribute('aria-selected'), 'true');
    assert.equal(document.getElementById(tab.getAttribute('aria-controls')), panel());
    assert.equal(panel().getAttribute('aria-labelledby'), tab.id);
    assert.equal(document.querySelectorAll('section[aria-label="陪伴工作区"]').length, 1);
    assert.equal(card(), managedCard);
    assert.equal(card().closest('[hidden]'), null);
    if (key === 'memory') {
      const nav = panel().firstElementChild;
      assert.equal(nav.getAttribute('aria-label'), '记忆功能');
      assert.equal(nav.nextElementSibling, card());
      const [manage, backup] = nav.querySelectorAll('[role="tab"]');
      assert.deepEqual([manage.textContent, backup.textContent], ['记忆管理', '备份与恢复']);
      const content = button => document.getElementById(button.getAttribute('aria-controls'));
      const selected = button => {
        assert.equal(button.getAttribute('aria-selected'), 'true');
        assert.equal(content(button).getAttribute('aria-labelledby'), button.id);
        assert.equal(content(button).hidden, false);
        assert.equal(tab.getAttribute('aria-selected'), 'true');
      };
      selected(manage);
      assert.match(content(manage).textContent, /启用全局记忆/);
      assert.equal(content(backup).childElementCount, 0);
      await React.act(() => manage.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
      selected(backup);
      assert.equal(document.activeElement, backup);
      assert.equal(content(manage).hidden, true);
      await switchTab('memory');
      selected(backup);
      assert.match(content(backup).textContent, /小肥鱼 · 记忆备份中心/);
      const back = [...content(backup).querySelectorAll('button')].find(b => b.textContent === '打开记忆设置');
      await React.act(() => back.click());
      selected(manage);
      assert.equal(document.activeElement, manage);
      assert.equal(content(backup).childElementCount, 0);
    } else {
      assert.equal(document.querySelectorAll('[role="tabpanel"]').length, 1);
      if (key === 'role') checkRoleOrder();
      else assert.equal(panel().firstElementChild, card());
    }
    assert.equal(card().querySelector('select').value, 'old');
    assert.ok(button('收起管理'));
  }
  assert.equal(posts.length, 1, '切换标签保留草稿，只有明确启用才保存');
});

test('当前和旧版主动提问的工作区设置按钮都能打开统一角色', { skip: !packages }, async t => {
  let tab, message, opened;
  const { mount, click, find } = panelFixture(t, [], () => ({ tab, message }));
  for (tab of ['bindings', 'role']) {
    message = tab === 'bindings' ? '请在「工作区绑定」中查看。' : '请在「统一角色」选择陪伴工作区。';
    opened = undefined;
    await mount(tab, { openTab: key => { opened = key; } });
    assert.doesNotMatch(document.body.textContent, /工作区绑定/);
    await click(find('button', '打开统一角色'));
    assert.equal(opened, 'role');
  }
});

test('save feedback stays by the button and saved checks reload before a private chat is selected', { skip: !packages }, async (t) => {
  const setup = { tab: 'memory', message: '已有空白的本人私聊可授权。' };
  const { svc, React, mount, click, find, type } = panelFixture(t, [], () => setup);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const poll = () => React.act(async () => { t.mock.timers.tick(12000); });
  const checkbox = (name) => find('label', name).querySelector('input');
  const save = () => find('button', '保存主动提问设置');
  const field = () => save().closest('fieldset');
  let destination;
  await mount('edit', { openTab: tab => { destination = tab; } });
  assert.equal(document.querySelector('select').disabled, true);
  assert.match(field().textContent, /已有空白的本人私聊可授权/);
  await click(find('button', '打开记忆授权'));
  assert.equal(destination, 'memory');
  assert.equal(find('button', '打开与我私聊'), undefined);
  await click(checkbox('允许小肥鱼主动提问'));
  await click(checkbox('小肥鱼的日常'));
  await click(save());
  await poll();
  assert.match(field().querySelector('[role=alert]').textContent, /至少选择一个/);
  assert.equal(checkbox('允许小肥鱼主动提问').checked, true);
  await click(checkbox('音乐'));
  await type(document.querySelector('[aria-label=开始时间]'), '10:15');
  await click(save());
  assert.match(field().querySelector('[role=status]').textContent, /已保存/);
  const { config } = await svc.snapshot();
  assert.deepEqual(config.topics, ['music']);
  await mount('reopen');
  assert.equal(checkbox('允许小肥鱼主动提问').checked, true);
  assert.equal(checkbox('音乐').checked, true);
  assert.equal(checkbox('小肥鱼的日常').checked, false);
  assert.equal(document.querySelector('[aria-label=开始时间]').value, '10:15');
  assert.equal(document.querySelector('select').value, '');
  assert.equal(find('button', '15 秒后试问一次').disabled, true);
  assert.match(field().textContent, /等待选择接收私聊/);
  assert.equal(save().disabled, true);

  // A clean page follows a change from another window. A draft survives the same poll.
  const changed = await svc.action({ ...config, action: 'settings', enabled: false });
  await poll();
  assert.equal(checkbox('允许小肥鱼主动提问').checked, false);
  await click(checkbox('画画'));
  await svc.action({ ...changed.config, action: 'settings', start: '12:30' });
  await poll();
  assert.equal(checkbox('画画').checked, true);
  assert.match(field().querySelector('[role=alert]').textContent, /另一窗口/);
  assert.equal(save().disabled, true);
  await click(find('button', '重新读取'));
  assert.equal(checkbox('画画').checked, false);
  assert.equal(document.querySelector('[aria-label=开始时间]').value, '12:30');
});
