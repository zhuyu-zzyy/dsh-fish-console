// Each invocation starts a separate DSH SDK host with a test-only home and registry.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { loadDsh } from '../dsh-runtime.js';

const [phase, dir, portable] = process.argv.slice(2);
process.env.DSH_HOME = dir;
process.env.DSH_PROFILE = phase === 'export' ? 'source' : 'destination';
const [
  { Context, Service },
  { AgentRegistry },
  { AgentLoop },
  { SessionStore },
  { SessionProjectionRegistry },
  { SystemPrompt },
  { ToolRuntime },
  { NativeToolExecutor },
  { LlmRuntime, LlmAdapter },
  { SessionController },
  { SessionQueryError },
  { SessionTitleService },
] = await Promise.all(
  [
    'cordis',
    'dsh-agent',
    'dsh-agent-loop',
    'dsh-session',
    'dsh-session-projection',
    'dsh-system-prompt',
    'dsh-tools',
    'dsh-tool-executor-native',
    'dsh-llm',
    'dsh-api-session-controller',
    'dsh-session-query',
    'dsh-session-title',
  ].map(loadDsh)
);
const ctx = new Context(),
  model = { provider: 'deepseek-account', model: 'deepseek-flash' };
const agents = new AgentRegistry(ctx);
new SessionStore(ctx);
new SessionProjectionRegistry(ctx);
new SystemPrompt(ctx, {});
new LlmRuntime(ctx);
const tools = new ToolRuntime(ctx, {});
tools.setExecutor(new NativeToolExecutor(ctx));
const loop = new AgentLoop(ctx, AgentLoop.Config({ agents: [], maxParallelToolCalls: 1 }));
await agents[Service.init]?.();
await loop[Service.init]?.();
const workspace = {
  id: 'workspace-' + process.env.DSH_PROFILE,
  path: dir,
  title: '陪伴',
  sessionIds: ['session-outside'],
  async attachSession(id) {
    if (!this.sessionIds.includes(id)) this.sessionIds.push(id);
  },
};
const next = { ...workspace, id: 'second-home', path: path.join(dir, 'second-home'), sessionIds: [] };
fs.mkdirSync(next.path, { recursive: true });
const registry = {
  list: () => [workspace, next],
  get: (id) => [workspace, next].find((w) => w.id === id),
  archivedSessionIds: [],
};
const routes = new Map();
ctx.provide('workspaceRegistry', registry);
ctx.provide('webServer', {
  register(r) {
    routes.set(r.path, r.handler);
    return () => routes.delete(r.path);
  },
});
ctx.provide('typert', {
  resources: { register() {} },
  lookups: { configure() {}, register() {} },
  contexts: { configureHost() {} },
});
ctx.provide('fileUploads', { registerAgentResolver: () => () => {} });
ctx.provide('agentDefaultModel', { currentSelection: () => model });
ctx.provide('sessionQuery', {
  listSessions: async () => agents.list().map((a) => ({ header: a.session.header })),
  async observeSession() {
    throw new SessionQueryError('new', 'SESSION_QUERY_SESSION_NOT_FOUND');
  },
});
const titles = new SessionTitleService(ctx, { fallbackMaxWords: 10, fallbackMaxBytes: 80, maxTitleBytes: 200 });
await titles[Service.init]();
const sessions = new SessionController(ctx, { nativeOpen: false });
await sessions[Service.init]();
const outside = await loop.create('session-outside', model, { cwd: dir });
let calls = 0;
class Local extends LlmAdapter {
  async *stream() {
    calls++;
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: '收到。' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '收到。' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}
ctx.llm.registerAdapter(['deepseek-account'], new Local());
const registryFile = path.join(dir, 'test-registry.json');
if (phase === 'restart') {
  const id = JSON.parse(fs.readFileSync(registryFile));
  workspace.sessionIds.push(id);
  await loop.create(id, model, { cwd: dir });
}
const plugin = await import(
  process.env.FISH_BACKUP_TEST_PLUGIN ? pathToFileURL(process.env.FISH_BACKUP_TEST_PLUGIN) : '../../lib/host.js'
);
await new Promise((resolve, reject) =>
  ctx.plugin({
    name: 'fish-console',
    inject: plugin.inject,
    apply(child) {
      try {
        plugin.apply(child);
        resolve();
      } catch (e) {
        reject(e);
        throw e;
      }
    },
  })
);
async function api(name, body, expected = 200, origin = 'http://localhost:1') {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = body ? 'POST' : 'GET';
  req.socket = { remoteAddress: '127.0.0.1' };
  req.headers = { host: 'localhost:1', origin, 'content-type': 'application/json' };
  let code, value;
  await routes.get('/fish-console/' + name)(req, {
    writeHead(c) {
      code = c;
    },
    end(s) {
      value = JSON.parse(s);
    },
  });
  assert.equal(code, expected, value.error);
  return value;
}
async function say(agent, text) {
  agent.followup({
    role: 'user',
    id: crypto.randomUUID(),
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  });
  await agent.whenIdle();
  return agent.session.log.findLast((e) => e.type === 'assistant/message').data.message.content[0].text;
}
const password = '原生备份测试密码',
  scope = { roleId: 'role-migrated-fish', principalId: '合成用户', spaceId: '陪伴测试' };
try {
  let data, room, memory;
  if (phase !== 'restart') {
    assert.deepEqual((await api('memory-backup/status', {})).spaces, []);
    if (phase === 'restore') {
      data = fs.readFileSync(portable).toString('base64');
      assert.deepEqual((await api('memory-backup/inspect', { data, password })).scope, scope);
      assert.equal(fs.existsSync(path.join(dir, 'fish-console', 'memory', 'destination', 'memory.sqlite')), false);
    }
    const config = await api('config');
    const added = await api('memory-backup/role', {
      roleId: scope.roleId,
      baseRevision: config.baseRevision,
      confirm: true,
    });
    assert.deepEqual(added.config.bindings.workspaces, []);
    assert.deepEqual(added.config.roles.at(-1).privateChat.localSessions, []);
    room = (await api('memory-backup/workspace', { workspaceId: workspace.id, revision: 0, scope, confirm: true }))
      .companion;
    fs.writeFileSync(registryFile, JSON.stringify(room.nativeId));
  } else room = (await api('companion')).companion;
  assert.equal(room.status, 'active');
  const person = agents.get(room.nativeId);
  memory = await api('memory');
  assert.deepEqual(
    memory.config.bindings.map((r) => r.sessionId),
    [room.nativeId.slice(8)]
  );
  const space = memory.spaces[0].id;
  await api('memory-backup/status', { space }, 403, 'http://unrelated.example');
  if (phase === 'export') {
    const draft = await say(person, '新增记忆 兴趣爱好 绘制彩铅小动物');
    const confirmation = draft.match(/确认保存 [0-9a-f-]{36}/u)?.[0];
    assert.ok(confirmation, draft);
    assert.match(await say(person, confirmation), /已保存至全局记忆/);
    const count = calls,
      exported = await api('memory-backup/export', { space, password });
    assert.equal(calls, count);
    fs.writeFileSync(portable, Buffer.from(exported.data, 'base64'));
  } else if (phase === 'restore') {
    const before = calls,
      body = { space, data, password, mode: 'full' };
    const preview = await api('memory-backup/preview', body);
    assert.equal(preview.counts.add, 1);
    await api('memory-backup/restore', { ...body, ticket: preview.ticket, confirm: true, decisions: {} });
    assert.equal(calls, before);
    const replay = { ...body, mode: 'merge' },
      again = await api('memory-backup/preview', replay);
    assert.equal(again.counts.same, 1);
    await api('memory-backup/restore', { ...replay, ticket: again.ticket, confirm: true, decisions: {} });
  }
  const answer = await say(person, '查看兴趣爱好');
  assert.match(answer, /绘制彩铅小动物/);
  const id = answer.match(/[0-9a-f]{64}/u)?.[0];
  assert.ok(id);
  const sourceText = await say(person, '查看记忆来源 ' + id);
  const detail = (await api('memory/records', { space, id, baseRevision: memory.baseRevision })).records[0];
  assert.equal(detail.source.quote, '绘制彩铅小动物');
  if (phase !== 'export') {
    assert.match(sourceText, /原会话在本机不可用/);
    assert.equal(detail.source.archived, true);
  }
  assert.doesNotMatch(await say(outside, '查看兴趣爱好'), /绘制彩铅小动物/);
  if (phase === 'export') {
    const current = await api('memory');
    await api('memory/config', {
      baseRevision: current.baseRevision,
      config: { ...current.config, enabled: false, companionEnabled: false },
    });
    const archived = await api('memory-backup/status', {});
    assert.equal(archived.detached.length, 1);
    assert.deepEqual(Object.keys(archived.detached[0]).sort(), ['created', 'id', 'kind', 'name', 'size']);
    await api('memory-backup/delete', { historyId: archived.detached[0].id, confirm: true });
    assert.deepEqual((await api('memory-backup/status', {})).detached, []);
  }
  if (phase === 'restart') {
    const moved = (
      await api('companion', {
        action: 'activate',
        revision: room.revision,
        workspaceId: next.id,
        roleId: scope.roleId,
        memorySpace: space,
      })
    ).companion;
    const second = agents.get(moved.nativeId);
    assert.match(await say(second, '查看兴趣爱好'), /绘制彩铅小动物/);
    assert.doesNotMatch(await say(person, '查看兴趣爱好'), /绘制彩铅小动物/);
    const current = await api('memory');
    await api('memory/config', {
      baseRevision: current.baseRevision,
      config: {
        ...current.config,
        bindings: current.config.bindings.filter((binding) => binding.sessionId !== room.nativeId.slice(8)),
      },
    });
    assert.doesNotMatch(await say(second, '查看兴趣爱好'), /绘制彩铅小动物/);
  }
  process.stdout.write(
    JSON.stringify({
      id,
      room: room.nativeId,
      origin: detail.source.sessionId,
      message: detail.source.messageId,
      confirmation: detail.source.confirmationId,
    })
  );
} finally {
  await ctx.fiber.dispose();
}
