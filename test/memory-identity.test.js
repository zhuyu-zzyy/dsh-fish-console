import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryIdentity } from '../lib/memory/identity.js';
import { cleanMemoryConfig, loadMemoryConfig, memoryPaths } from '../lib/memory/config.js';
import { createMemoryStore } from '../lib/memory/client.js';
import { defaultConfig } from '../lib/roles.js';

async function fixture(t, kind = 'companion') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-identity-')), workspace = fs.realpathSync(home);
  const store = createMemoryStore({ file: path.join(home, 'memory.sqlite') });
  t.after(async () => { await store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  let config = defaultConfig();
  config.bindings.workspaces = [{ workspace, roleId: 'role-default' }];
  config.roles[0].privateChat.enabled = true;
  config.roles[0].privateChat.localSessions = ['local'];
  let memory = cleanMemoryConfig({ version: 1, enabled: true, bindings: [{ sessionId: 'local', workspace, kind, roleId: 'role-default', principalId: 'person-a', spaceId: kind === 'work' ? 'project-a' : 'companion-a' }] });
  const agent = { id: 'local', session: { id: 'local', header: { id: 'local', cwd: workspace } }, phase: { kind: 'running', turn: 1 } };
  let issues = [], beforeRoutes;
  const options = { store, profile: 'test', getConfig: () => config, getMemoryConfig: () => memory,
    getCatalog: () => ({ lookup: () => ({ id: 'local', workspace }), isLive: candidate => candidate === agent }),
    privateRuntime: { verify: async () => {}, current: () => ({ channel: 'local' }) },
    getRouteIssues: async () => { await beforeRoutes?.(); return issues; } };
  const service = createMemoryIdentity(options);
  const claim = (source = 'user') => service.claim({ agent, turn: agent.phase.turn, message: { id: 'e1', role: 'user', source: { kind: source }, content: '测试输入' } });
  claim();
  return { store, agent, service, claim, options, workspace, memory, config, setIssues: value => { issues = value; }, beforeRoutes: fn => { beforeRoutes = fn; }, setMemory: value => { memory = value; }, setConfig: value => { config = value; } };
}

test('memory config is explicit, profile-local and default-off without creating a file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-config-'));
  try {
    const paths = memoryPaths(home, 'test');
    assert.deepEqual(loadMemoryConfig(paths.configFile), { config: { version: 1, enabled: false, bindings: [] }, error: null });
    assert.deepEqual(fs.readdirSync(home), []);
    assert.throws(() => memoryPaths(home, '../desktop'));
    assert.throws(() => cleanMemoryConfig({ version: 1, enabled: true, bindings: [], database: '/tmp/old-memory' }));
    const binding = { sessionId: 'session-test', workspace: home, kind: 'work', roleId: 'r', principalId: 'p', spaceId: 'project' };
    assert.equal(cleanMemoryConfig({ version: 1, enabled: true, bindings: [binding] }).bindings[0].sessionId, 'test');
    assert.throws(() => cleanMemoryConfig({ version: 1, enabled: true, bindings: [binding, { ...binding, sessionId: 'test' }] }));
    fs.mkdirSync(paths.directory, { recursive: true });
    fs.writeFileSync(paths.configFile, '{bad');
    assert.equal(loadMemoryConfig(paths.configFile).config.enabled, false);
    assert.ok(loadMemoryConfig(paths.configFile).error);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

for (const kind of ['companion', 'work']) test(`${kind}: explicit binding yields stable scope; source/role/child cannot inherit it`, async t => {
  const f = await fixture(t, kind);
  assert.equal(f.service.checkTurn(f.agent), null);
  const resolved = await f.service.resolveTurn(f.agent);
  assert.equal(resolved.scope.kind, kind);
  assert.equal(resolved.scope.audience, kind === 'work' ? 'project' : 'private');
  assert.deepEqual(f.service.checkTurn(f.agent), resolved);
  f.agent.phase.turn++;
  assert.equal(f.service.checkTurn(f.agent), null);
  f.claim('runtime-context');
  assert.equal(await f.service.resolveTurn(f.agent), null);
  f.claim();
  f.agent.session.header.parentSession = 'parent';
  assert.equal(f.service.eligible(f.agent), false);
  assert.equal(await f.service.resolveTurn(f.agent), null);
  delete f.agent.session.header.parentSession;
  f.config.bindings.workspaces[0].roleId = 'different-role';
  assert.equal(await f.service.resolveTurn(f.agent), null);
});

test('mixed native sources reject even if they contain a forged local message header', async t => {
  const f = await fixture(t);
  assert.ok(await f.service.resolveTurn(f.agent));
  f.claim('qq');
  assert.equal(f.service.checkTurn(f.agent), null);
  assert.equal(await f.service.resolveTurn(f.agent), null);
  assert.equal(await f.service.rejectTurn(f.agent), true);
  assert.equal((await f.store.sessionBinding({ profile: 'test', sessionId: 'local' })).blocked, true);
});

test('companion requires current private identity; work requires a separate project binding', async t => {
  const f = await fixture(t);
  f.config.roles[0].privateChat.enabled = false;
  assert.equal(await f.service.resolveTurn(f.agent), null);
  assert.equal(await f.service.rejectTurn(f.agent), false);
  f.setMemory({ ...f.memory, bindings: [{ ...f.memory.bindings[0], kind: 'work', spaceId: 'project-b' }] });
  assert.equal((await f.service.resolveTurn(f.agent)).scope.kind, 'work');
});

test('known platform-forwarding route is refused for both local memory kinds', async t => {
  for (const kind of ['companion', 'work']) {
    const f = await fixture(t, kind);
    f.setIssues([{ kind: 'bili-target' }]);
    assert.equal(await f.service.resolveTurn(f.agent), null);
    assert.equal(await f.store.sessionBinding({ profile: 'test', sessionId: 'local' }), null);
  }
});

test('ownership change invalidates in-flight retrieval and cannot silently reuse history after restart', async t => {
  const f = await fixture(t);
  assert.ok(await f.service.resolveTurn(f.agent));
  f.beforeRoutes(() => { f.memory.bindings[0].principalId = 'person-b'; });
  assert.equal(await f.service.resolveTurn(f.agent), null);
  assert.equal(f.service.checkTurn(f.agent), null);
  f.beforeRoutes(null);
  assert.equal(await f.service.resolveTurn(f.agent), null);
  const restarted = createMemoryIdentity(f.options);
  restarted.claim({ agent: f.agent, turn: 1, message: { role: 'user', source: { kind: 'user' } } });
  assert.equal(await restarted.resolveTurn(f.agent), null);
  assert.equal(await restarted.rejectTurn(f.agent), true);
});

test('workspace intake requires a matching local enqueue strictly after consent and resumption', async t => {
  const f = await fixture(t);
  const grant = { workspace:f.workspace, roleId:'role-default', principalId:'person-a', spaceId:'companion-a', since:100 };
  f.setMemory({ version:1, enabled:true, companionEnabled:true, bindings:[], workspaceGrants:[grant] });
  let resumed = 0;
  const identity = createMemoryIdentity({ ...f.options, intakeSince:()=>resumed, enrollWorkspace:()=>true });
  f.agent.session.isOwnSeq = seq => seq === 1;
  function captured(time, seq=1, sameContent=true) {
    const turn = ++f.agent.phase.turn;
    const message = { id:'m'+turn, role:'user', source:{kind:'user'}, content:[{type:'text',text:'新输入'}] };
    const enqueued = sameContent ? message : {...message,content:[{type:'text',text:'另一次输入'}]};
    f.agent.session.log = [{type:'agent/inbox/spliced',seq,time,data:{inserted:[enqueued]}}];
    identity.claim({agent:f.agent,turn,message});
    return !!identity.capturePrivateSource(f.agent);
  }
  assert.equal(captured(99),false);
  assert.equal(captured(100),false);
  assert.equal(captured(101),true);
  assert.equal(captured(102,2),false);
  assert.equal(captured(103,1,false),false);
  resumed = 120;
  assert.equal(captured(110),false);
  assert.equal(captured(121),true);
});

test('disabled or removed settings retain protection of already used memory sessions', async t => {
  const f = await fixture(t, 'work');
  assert.ok(await f.service.resolveTurn(f.agent));
  f.setMemory({ version: 1, enabled: false, bindings: [] });
  const restarted = createMemoryIdentity(f.options);
  assert.equal(await restarted.resolveTurn(f.agent), null);
  assert.equal(await restarted.rejectTurn(f.agent), true);
  const untouched = { ...f.agent, id: 'new', session: { ...f.agent.session, id: 'new' } };
  assert.equal(await restarted.rejectTurn(untouched), false);
});

for (const kind of ['companion', 'work']) test(`${kind}: extraction grant survives idle only while ownership, routes and durable fence stay valid`, async t => {
  const f = await fixture(t, kind);
  assert.equal(f.service.captureExtraction(f.agent), null);
  assert.ok(await f.service.resolveTurn(f.agent));
  const grant = f.service.captureExtraction(f.agent);
  assert.ok(grant); f.agent.phase = { kind: 'idle' };
  assert.equal(await f.service.verifyExtraction(f.agent, grant), true);
  f.setIssues([{ kind: 'qq-route' }]);
  assert.equal(await f.service.verifyExtraction(f.agent, grant), false);
  f.setIssues([]); f.memory.bindings[0].principalId = 'different-person';
  assert.equal(await f.service.verifyExtraction(f.agent, grant), false);
  f.memory.bindings[0].principalId = 'person-a';
  assert.equal(await f.service.verifyExtraction(f.agent, grant), true);
  await f.store.blockSession({ profile: 'test', sessionId: 'local' });
  assert.equal(await f.service.verifyExtraction(f.agent, grant), false);
});
