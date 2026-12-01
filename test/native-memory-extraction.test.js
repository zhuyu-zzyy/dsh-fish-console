import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { defaultConfig } from '../lib/roles.js';
import { loadDsh, createTools } from './dsh-runtime.js';
import { createMemoryExtractor } from '../lib/memory/extractor.js';

const native = { skip: !process.env.FISH_CONSOLE_DSH_MODULES, timeout: 15000 };
const restore = (key, value) => value === undefined ? delete process.env[key] : (process.env[key] = value);
const input = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const streamText = async function* (text, finish = 'stop') {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text: text.slice(0, 13) };
  yield { type: 'text-delta', index: 0, text: text.slice(13) };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: finish } };
};

test('真实已提交事件到候选审核：默认关闭、双类隔离、仅用户原话、候选不自动成为正式记忆', native, async () => {
  const [{ Context, Service }, { AgentRegistry }, { SessionStore }, { SessionProjectionRegistry }, { AgentLoop }, { SystemPrompt }, { ToolRuntime }, { LlmRuntime }] = await Promise.all(
    ['cordis', 'dsh-agent', 'dsh-session', 'dsh-session-projection', 'dsh-agent-loop', 'dsh-system-prompt', 'dsh-tools', 'dsh-llm'].map(loadDsh));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-native-extraction-')));
  const oldHome = process.env.DSH_HOME, oldProfile = process.env.DSH_PROFILE;
  process.env.DSH_HOME = home; process.env.DSH_PROFILE = 'desktop';
  const ctx = new Context(), routes = new Map(), extractionCalls = [], committedEvents = [];
  const ids = { companion: 'extraction-companion', work: 'extraction-work' };
  let plugin;
  async function request(endpoint, body) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = body === undefined ? 'GET' : 'POST';
    req.headers = { host: 'localhost:1', origin: 'http://localhost:1', 'content-type': 'application/json' };
    req.socket = { remoteAddress: '127.0.0.1' };
    let code, value;
    await routes.get('/fish-console/memory' + endpoint)(req, { writeHead(status) { code = status; }, end(text) { value = JSON.parse(text); } });
    assert.equal(code, 200, JSON.stringify({ endpoint, code, value }));
    return value;
  }
  async function extractionIdle(expected) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const status = (await request('/status')).extraction;
      if (!status.running && status.queued === 0 && status.completed >= expected) return status;
      if (status.failed) assert.fail(JSON.stringify(status));
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('提取队列未完成：' + JSON.stringify((await request('/status')).extraction));
  }
  const latestContext = agent => JSON.stringify(agent.session.log.filter(event => event.type === 'user/message' && event.data.source?.kind === 'runtime-context').at(-1)?.data || {});
  try {
    const config = defaultConfig();
    config.bindings.workspaces = [{ workspace: home, roleId: 'role-default' }];
    config.roles[0].privateChat = { ...config.roles[0].privateChat, enabled: true, localSessions: [ids.companion] };
    fs.mkdirSync(path.join(home, 'fish-console'));
    fs.writeFileSync(path.join(home, 'fish-console', 'config.json'), JSON.stringify(config));
    const agents = new AgentRegistry(ctx); new SessionStore(ctx); new SessionProjectionRegistry(ctx);
    new SystemPrompt(ctx, {}); const tools = await createTools(ctx, ToolRuntime), llm = new LlmRuntime(ctx);
    const loop = new AgentLoop(ctx, { agents: [], maxParallelToolCalls: 1 });
    await agents[Service.init]?.(); await loop[Service.init]?.();
    const companion = await loop.create(ids.companion, { provider: 'synthetic-no-network', model: 'shared-test-model' }, { cwd: home });
    const work = await loop.create(ids.work, { provider: 'synthetic-no-network', model: 'shared-test-model' }, { cwd: home });
    ctx.provide('workspaceRegistry', { list: () => [{ path: home, sessionIds: Object.values(ids) }] });
    ctx.provide('webServer', { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } });
    const host = await import('../lib/host.js?native-memory-extraction-http');
    await new Promise((resolve, reject) => {
      plugin = ctx.plugin({ name: 'native-memory-extraction-host', inject: host.inject, apply(child) {
        try { host.apply(child); resolve(); } catch (error) { reject(error); throw error; }
      } });
    });
    ctx.on('session/event', (session, event) => {
      if (!['turn/start', 'user/message', 'assistant/message', 'turn/end'].includes(event.type)) return;
      assert.equal(Object.isFrozen(event), true);
      assert.equal(session.log[event.seq], event, '通知时事件已进入真实 session.log');
      committedEvents.push({ sessionId: session.id, type: event.type, seq: event.seq, data: event.data });
    });
    ctx.on('llm/stream', (options, _next) => {
      if (Object.hasOwn(options, 'toolHistory')) return streamText('ASSISTANT-GUESS：我猜测使用者喜欢蜂蜜汽水，不可自动记为用户事实。');
      const payload = JSON.parse(options.messages[1].content[0].text);
      assert.equal(agents.currentInitiator(), undefined, '辅助提取不得继承私人 agent initiator');
      assert.equal(Object.hasOwn(options, 'sessionId'), false); assert.equal(Object.hasOwn(options, 'tools'), false);
      assert.equal(options.provider, 'synthetic-no-network'); assert.equal(options.model, 'shared-test-model');
      assert.ok(committedEvents.some(event => event.type === 'turn/end' && event.data.reason?.kind === 'completed'), '只在完成轮次之后提取');
      const source = payload.messages[0];
      extractionCalls.push(payload.messages);
      const output = { candidates: [{ text: source.text, kind: source.text.includes('项目') ? 'fact' : 'preference',
        occurredAt: null, sourceMessageId: source.id, excerpt: source.text }] };
      return streamText(JSON.stringify(output));
    });
    const initial = await request('');
    assert.equal(initial.status.extraction.enabled, false);
    const bindings = ['companion', 'work'].map(kind => ({ sessionId: ids[kind], kind, roleId: 'role-default',
      principalId: 'synthetic-owner', spaceId: kind + '-extraction-space', workspace: home }));
    let configured = await request('/config', { baseRevision: initial.baseRevision, config: { version: 1, enabled: true, bindings } });
    const spaces = Object.fromEntries(configured.spaces.map(row => [row.kind, row.id]));
    await request('/remember', { space: spaces.companion, baseRevision: configured.baseRevision,
      requestId: 'extraction-context-sentinel', text: 'RUNTIME-CONTEXT-SHOULD-NOT-EXTRACT', pinned: true });
    companion.followup(input('before-extraction-enabled', '关闭提取时说过的旧偏好，不应被启用后回扫'));
    await companion.whenIdle();
    assert.equal(extractionCalls.length, 0);
    assert.equal(companion.session.log.filter(event => event.type === 'turn/end').at(-1).data.reason.kind, 'completed');

    configured = await request('/config', { baseRevision: configured.baseRevision,
      config: { ...configured.config, extraction: { enabled: true, maxPerTurn: 3, maxPerDay: 20 } } });
    const companionText = '我喜欢蜜桃乌龙茶，少冰。', workText = '青岚项目使用本地 SQLite 存储。';
    companion.followup(input('companion-committed-source', companionText));
    work.followup(input('work-committed-source', workText));
    await Promise.all([companion.whenIdle(), work.whenIdle()]);
    const completed = await extractionIdle(2);
    assert.equal(completed.failed, 0); assert.equal(extractionCalls.length, 2);
    assert.deepEqual(extractionCalls.flat().sort((a, b) => a.id.localeCompare(b.id)), [
      { id: 'companion-committed-source', text: companionText }, { id: 'work-committed-source', text: workText },
    ]);
    assert.ok(!JSON.stringify(extractionCalls).includes('ASSISTANT-GUESS'));
    assert.ok(!JSON.stringify(extractionCalls).includes('RUNTIME-CONTEXT-SHOULD-NOT-EXTRACT'));
    assert.ok(!JSON.stringify(extractionCalls).includes('关闭提取时'));
    const companionCandidates = await request('/candidates', { space: spaces.companion });
    const workCandidates = await request('/candidates', { space: spaces.work });
    assert.equal(companionCandidates.total, 1); assert.equal(workCandidates.total, 1);
    const companionCandidate = companionCandidates.candidates[0], workCandidate = workCandidates.candidates[0];
    assert.equal(companionCandidate.source.sessionId, ids.companion); assert.equal(companionCandidate.source.eventId, 'companion-committed-source');
    assert.equal(companionCandidate.source.excerpt, companionText); assert.equal(workCandidate.source.excerpt, workText);
    assert.equal((await request('/records', { space: spaces.companion, query: '蜜桃乌龙茶' })).total, 0, '待审候选不进入正式检索');
    assert.equal((await request('/records', { space: spaces.work })).total, 0);
    const accepted = await request('/candidates/review', { space: spaces.companion, baseRevision: configured.baseRevision,
      id: companionCandidate.id, expectedRevision: companionCandidate.revision, decision: 'accept' });
    assert.equal(accepted.memory.text, companionText); assert.equal(accepted.memory.source.kind, 'reviewed-extraction');
    await request('/candidates/review', { space: spaces.work, baseRevision: configured.baseRevision,
      id: workCandidate.id, expectedRevision: workCandidate.revision, decision: 'dismiss' });
    assert.equal((await request('/candidates', { space: spaces.companion })).total, 0);
    assert.equal((await request('/candidates', { space: spaces.work })).total, 0);
    assert.equal((await request('/records', { space: spaces.work })).total, 0, '丢弃候选不会写入记忆');

    configured = await request('/config', { baseRevision: configured.baseRevision,
      config: { ...configured.config, extraction: { enabled: false, maxPerTurn: 3, maxPerDay: 20 } } });
    companion.followup(input('reviewed-recall-query', '蜜桃乌龙茶偏好是什么？'));
    work.followup(input('dismissed-recall-query', '青岚项目使用哪种存储？'));
    await Promise.all([companion.whenIdle(), work.whenIdle()]);
    assert.ok(latestContext(companion).includes(companionText));
    assert.ok(!latestContext(work).includes(workText));
    assert.equal(extractionCalls.length, 2); assert.deepEqual(llm.listProviders(), []);
    assert.ok(tools);
  } finally {
    await plugin?.dispose(); await ctx.fiber.dispose();
    restore('DSH_HOME', oldHome); restore('DSH_PROFILE', oldProfile);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('真实 LlmRuntime 辅助流：withoutInitiator 清除继承归属，完整JSON仍不能接受max-tokens终止', native, async () => {
  const [{ Context, Service }, { AgentRegistry }, { SessionStore }, { SessionProjectionRegistry }, { LlmRuntime }] = await Promise.all(['cordis', 'dsh-agent', 'dsh-session', 'dsh-session-projection', 'dsh-llm'].map(loadDsh));
  const ctx = new Context(); new SessionStore(ctx); new SessionProjectionRegistry(ctx);
  const agents = new AgentRegistry(ctx), llm = new LlmRuntime(ctx);
  await agents[Service.init]?.();
  const source = { id: 'committed-test', text: '我喜欢清淡的食物。' };
  let calls = 0;
  ctx.on('llm/stream', options => {
    calls++; assert.equal(agents.currentInitiator(), undefined); assert.equal(Object.hasOwn(options, 'toolHistory'), false);
    return streamText(JSON.stringify({ candidates: [{ text: source.text, kind: 'preference', occurredAt: null, sourceMessageId: source.id, excerpt: source.text }] }), 'max-tokens');
  });
  const extractor = createMemoryExtractor({ ctx: { agents, llm } });
  try {
    await assert.rejects(() => agents.withInitiator({ id: 'private-causal-agent' }, () => extractor.extract({ messages: [source],
      model: { provider: 'synthetic-no-network', model: 'synthetic' } })), { code: 'MEMORY_EXTRACT_INCOMPLETE' });
    assert.equal(calls, 1); assert.deepEqual(llm.listProviders(), []);
  } finally { extractor.dispose(); await ctx.fiber.dispose(); }
});
