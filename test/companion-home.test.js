import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCompanionHome } from '../lib/companion-home.js';
import { openOutreach } from '../lib/proactive/store.js';
import { defaultConfig } from '../lib/roles.js';

test('建房中断后按宿主实际 ID 续建，归档和暂停不会触发替代投递', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-home-retry-')));
  const file = path.join(dir, 'questions.sqlite'), agents = new Map();
  const workspace = { id: 'a', path: dir, sessionIds: ['session-existing'] };
  const registry = { get: id => id === 'a' ? workspace : null, list: () => [workspace], archivedSessionIds: [] };
  let created = 0, titleError = true, blocked = false;
  const api = {
    async create() {
      const id = 'session-returned-' + ++created;
      agents.set(id, { phase: { kind: 'idle' }, session: { id, header: { cwd: dir }, log: [] } });
      workspace.sessionIds.push(id); return { sessionId: id };
    },
    async rename() { if (titleError) throw Error('rename temporarily unavailable'); },
  };
  const ctx = { agents, workspaceRegistry: registry, get: () => api, effect() {} };
  let state, home;
  function start() {
    state = openOutreach(file);
    home = createCompanionHome({ ctx, state, getConfig: defaultConfig, getRouteIssues: async () => blocked ? [{}] : [] });
  }
  start();
  t.after(() => { state.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const activate = () => home.action({ action: 'activate', workspaceId: 'a', roleId: 'role-default', revision: home.snapshot().revision });
  await assert.rejects(activate(), /rename/);
  assert.equal(home.snapshot().status, 'pending');
  assert.equal(state.config().sessionId, '');
  state.close(); start(); titleError = false;
  const result = await activate();
  assert.equal(created, 1); assert.equal(result.nativeId, 'session-returned-1');
  const first = home.current();
  assert.equal(home.desktopTarget(), first.nativeId);
  assert.equal(await home.local(first.sessionId), true);
  blocked = true; assert.equal(await home.local(first.sessionId), false); blocked = false;
  state.configure({ ...state.config(), enabled: true }, first.grant, Date.now());
  const q = state.add(first.sessionId, first.grant, 'reminder', Date.now() + 60000, '稍后画画吗？', 'q');
  registry.archivedSessionIds.push(first.nativeId);
  assert.equal(home.snapshot().status, 'unavailable'); assert.equal(await home.local(first.sessionId), false);
  state.close(); start();
  assert.equal(home.desktopTarget(), ''); assert.equal(created, 1);
  const replacement = await home.action({ action: 'replace', workspaceId: 'a', roleId: 'role-default', revision: result.revision });
  assert.equal(created, 2); assert.equal(replacement.nativeId, 'session-returned-2');
  assert.equal(state.get(q.id).status, 'cancelled');
  home.action({ action: 'pause', revision: replacement.revision });
  assert.equal(home.desktopTarget(), ''); assert.equal(state.config().sessionId, '');
  const resumed = await activate(); assert.equal(resumed.nativeId, replacement.nativeId); assert.equal(created, 2);
  assert.ok(workspace.sessionIds.includes('session-existing'));
});
