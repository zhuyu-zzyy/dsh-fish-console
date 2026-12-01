import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { loadDsh, createTools, assemblePrompt, executeTool } from './dsh-runtime.js';
import { defaultConfig } from '../lib/roles.js';

const native = { skip: !process.env.FISH_CONSOLE_DSH_MODULES, timeout: 15000 };
const scope = (kind, spaceId = kind) => ({ profile: 'synthetic-profile', kind, roleId: 'test-role', principalId: 'test-owner', audience: 'local-private', spaceId });
const input = (id, text, kind = 'user') => ({ id, role: 'user', source: { kind }, content: [{ type: 'text', text }] });
const contextText = assembly => assembly.contexts.filter(item => item.name === 'fish-console.memory').map(item => item.text || '').join('\n');
const restoreEnv = (key, value) => value === undefined ? delete process.env[key] : (process.env[key] = value);

test('真实 AgentLoop + SQLite：陪伴与工作分别召回中文；下一轮刷新；身份变化在模型入口前拒绝', native, async () => {
  const [{ Context, Service }, { AgentRegistry }, { SessionStore }, { SessionProjectionRegistry }, { AgentLoop }, { SystemPrompt }, { ToolRuntime }, { LlmRuntime }, { createMemoryStore }, { registerMemoryRuntime }] = await Promise.all([
    ...['cordis', 'dsh-agent', 'dsh-session', 'dsh-session-projection', 'dsh-agent-loop', 'dsh-system-prompt', 'dsh-tools', 'dsh-llm'].map(loadDsh),
    import('../lib/memory/client.js'), import('../lib/memory/runtime.js'),
  ]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-native-loop-'));
  const previousHome = process.env.DSH_HOME; process.env.DSH_HOME = home;
  const ctx = new Context(), store = createMemoryStore({ file: path.join(home, 'memory.sqlite') });
  let runtime;
  try {
    const agents = new AgentRegistry(ctx); new SessionStore(ctx); new SessionProjectionRegistry(ctx);
    const prompt = new SystemPrompt(ctx, {}), tools = await createTools(ctx, ToolRuntime), llm = new LlmRuntime(ctx);
    const loop = new AgentLoop(ctx, { agents: [], maxParallelToolCalls: 1 });
    await agents[Service.init]?.(); await loop[Service.init]?.();
    const identities = new Map([
      ['companion', { scope: scope('companion'), revision: 'companion-v1' }],
      ['work', { scope: scope('work'), revision: 'work-v1' }],
    ]);
    const current = agent => identities.get(agent.id) || null;
    runtime = registerMemoryRuntime({ on: ctx.on.bind(ctx), effect: fn => ctx.effect(fn), agents, tools, systemPrompt: prompt, llm }, {
      store, enabled: true, eligible: agent => identities.has(agent.id), resolveTurn: async agent => current(agent), checkTurn: current,
    });
    await store.remember({ scope: scope('companion'), sourceId: 'companion-core', text: '称呼我为测试同伴', pinned: true });
    await store.remember({ scope: scope('companion'), sourceId: 'companion-cup', text: '蓝色杯子放在窗台上' });
    await store.remember({ scope: scope('work'), sourceId: 'work-core', text: '项目使用 SQLite 存储', pinned: true });
    await store.remember({ scope: scope('work'), sourceId: 'work-port', text: '发布网关使用端口 4317' });
    const requests = [];
    ctx.on('llm/stream', (request, next) => { requests.push({ sessionId: request.sessionId, text: JSON.stringify(request.messages) }); return next(); });
    const companion = await loop.create('companion', { provider: 'no-provider-no-network', model: 'synthetic' }, { cwd: home });
    const work = await loop.create('work', { provider: 'no-provider-no-network', model: 'synthetic' }, { cwd: home });
    companion.followup(input('companion-input-1', '蓝色杯子放在哪里？'));
    work.followup(input('work-input-1', '发布网关使用哪个端口？'));
    await Promise.all([companion.whenIdle(), work.whenIdle()]);
    assert.equal(requests.length, 2, '两个真实会话均应抵达模型入口');
    const companionRequest = requests.find(item => item.sessionId === 'companion')?.text;
    const workRequest = requests.find(item => item.sessionId === 'work')?.text;
    assert.ok(companionRequest?.includes('蓝色杯子放在窗台上'), companionRequest);
    assert.ok(companionRequest.includes('称呼我为测试同伴'));
    assert.ok(!companionRequest.includes('发布网关使用端口 4317'));
    assert.ok(workRequest?.includes('发布网关使用端口 4317'), workRequest);
    assert.ok(workRequest.includes('项目使用 SQLite 存储'));
    assert.ok(!workRequest.includes('蓝色杯子放在窗台上'));
    assert.deepEqual(llm.listProviders(), [], '测试未注册外部模型');

    companion.followup(input('companion-input-2', '讨论彗星轨道参数'));
    await companion.whenIdle();
    assert.equal(requests.length, 3);
    const latestContext = companion.session.log.filter(event => event.type === 'user/message' && event.data.source?.kind === 'runtime-context').at(-1);
    assert.ok(latestContext, '召回上下文应经真实 DSH 事件提交');
    assert.ok(JSON.stringify(latestContext.data).includes('称呼我为测试同伴'));
    assert.ok(!JSON.stringify(latestContext.data).includes('蓝色杯子放在窗台上'), '新一轮不能继续使用前轮命中快照');

    assert.ok(requests[2].text.includes('蓝色杯子放在窗台上'), '清除本轮快照不会抹掉 DSH 已保留的历史');
    let changed = false;
    ctx.on('agent/request', async ({ agent }, next) => {
      const result = await next();
      // This runs after pre-step permission checks but before refreshContext
      // and the actual LLM call. Emptying only the current snapshot is unsafe:
      // the request surface still includes the first turn's private context.
      if (agent === companion && !changed) {
        changed = true;
        identities.set('companion', { scope: scope('work'), revision: 'changed-audience-v2' });
      }
      return result;
    });
    companion.followup(input('companion-input-3', '发布网关使用哪个端口？'));
    await companion.whenIdle();
    assert.equal(changed, true);
    assert.equal(requests.length, 3, 'pre-step 后身份变化也必须阻止带有旧私人历史的模型调用');
    companion.followup(input('companion-input-4', '请继续'));
    await companion.whenIdle();
    assert.equal(requests.length, 3, '已带私人上下文的会话变更身份后不能继续进入模型');
    assert.equal(companion.session.log.filter(event => event.type === 'turn/end').at(-1)?.data.reason?.kind, 'blocked');
  } finally {
    runtime?.dispose(); await ctx.fiber.dispose(); await store.close();
    restoreEnv('DSH_HOME', previousHome); fs.rmSync(home, { recursive: true, force: true });
  }
});

test('真实 DSH 工具与提示：写入/中文检索/删除、作用域防越权、动态刷新和卸载重挂', native, async () => {
  const [{ Context }, { SystemPrompt }, { ToolRuntime }, { LlmRuntime }, { createMemoryStore }, { registerMemoryRuntime }] = await Promise.all([
    ...['cordis', 'dsh-system-prompt', 'dsh-tools', 'dsh-llm'].map(loadDsh),
    import('../lib/memory/client.js'), import('../lib/memory/runtime.js'),
  ]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-native-tools-'));
  const ctx = new Context(), store = createMemoryStore({ file: path.join(home, 'memory.sqlite') });
  const prompt = new SystemPrompt(ctx, {}), tools = await createTools(ctx, ToolRuntime), llm = new LlmRuntime(ctx);
  const makeAgent = id => ({ id, session: { id, header: { cwd: home }, log: [] }, phase: { kind: 'running', turn: 1 }, options: {} });
  const companion = makeAgent('companion-tools'), work = makeAgent('work-tools'), stranger = makeAgent('stranger');
  const identities = new Map([[companion, { scope: scope('companion'), revision: 'companion-1' }], [work, { scope: scope('work'), revision: 'work-1' }]]);
  const current = agent => identities.get(agent) || null;
  const facade = { on: ctx.on.bind(ctx), effect: fn => ctx.effect(fn), tools, systemPrompt: prompt, llm, agents: { list: () => [companion, work, stranger] } };
  const options = { store, enabled: true, eligible: agent => identities.has(agent), resolveTurn: async agent => current(agent), checkTurn: current };
  let runtime = registerMemoryRuntime(facade, options);
  const claim = (agent, text, kind = 'user') => ctx.emit('agent/inbox/claimed', { agent, turn: agent.phase.turn, message: input(`${agent.id}-${agent.phase.turn}`, text, kind) });
  let sequence = 0;
  const invoke = (agent, name, args) => executeTool(tools, agent, name, args, `memory-call-${++sequence}`);
  try {
    claim(companion, '请记住我喜欢桂花乌龙茶');
    const assembly = await assemblePrompt(prompt, tools, companion);
    assert.deepEqual(assembly.tools.map(tool => tool.name).sort(), ['fish_memory_forget', 'fish_memory_remember', 'fish_memory_search']);
    assert.equal((await invoke(companion, 'fish_memory_remember', { text: '我喜欢桂花乌龙茶', kind: 'preference' })).isError, false);
    const found = await invoke(companion, 'fish_memory_search', { query: '桂花乌龙茶' });
    assert.equal(found.isError, false, JSON.stringify(found));
    assert.ok(JSON.stringify(found).includes('我喜欢桂花乌龙茶'));
    claim(work, '桂花乌龙茶'); await assemblePrompt(prompt, tools, work);
    const workFound = await invoke(work, 'fish_memory_search', { query: '桂花乌龙茶' });
    assert.equal(workFound.isError, false, JSON.stringify(workFound));
    assert.ok(!JSON.stringify(workFound).includes('我喜欢桂花乌龙茶'));
    claim(stranger, '桂花乌龙茶');
    assert.equal((await invoke(stranger, 'fish_memory_search', { query: '桂花乌龙茶' })).isError, true);
    assert.equal((await invoke(work, 'fish_memory_search', { query: '桂花乌龙茶', scope: scope('companion') })).isError, true, '模型参数不能选择他人的记忆空间');

    companion.phase.turn++;
    claim(companion, '桂花乌龙茶');
    const recalled = await assemblePrompt(prompt, tools, companion);
    assert.ok(contextText(recalled).includes('我喜欢桂花乌龙茶'));
    identities.set(companion, { scope: scope('companion', 'different-owner'), revision: 'new-owner' });
    assert.ok(!contextText(prompt.refreshContext(recalled, { agent: companion, scope: companion })).includes('我喜欢桂花乌龙茶'), '请求前刷新不能复用失效快照');
    assert.equal((await invoke(companion, 'fish_memory_search', { query: '桂花乌龙茶' })).isError, true);

    const rows = await store.search({ scope: scope('companion'), query: '桂花乌龙茶' });
    assert.equal(rows.length, 1);
    // A different, still-authorized session in the same domain can delete it.
    const cleaner = makeAgent('cleaner'); identities.set(cleaner, { scope: scope('companion'), revision: 'cleaner-1' });
    claim(cleaner, '请忘记饮茶偏好'); await assemblePrompt(prompt, tools, cleaner);
    assert.equal((await invoke(cleaner, 'fish_memory_forget', { id: rows[0].id })).isError, false);
    assert.deepEqual(await store.search({ scope: scope('companion'), query: '桂花乌龙茶' }), []);
    runtime.dispose();
    assert.ok(!tools.schemas(work).some(tool => tool.name.startsWith('fish_memory_')));
    runtime = registerMemoryRuntime(facade, options);
    work.phase.turn++; claim(work, '请记住工作项目采用 WAL'); await assemblePrompt(prompt, tools, work);
    assert.equal((await invoke(work, 'fish_memory_remember', { text: '工作项目采用 WAL' })).isError, false);
    assert.ok((await store.search({ scope: scope('work'), query: 'WAL' })).some(row => row.text === '工作项目采用 WAL'));
    assert.deepEqual(llm.listProviders(), []);
  } finally {
    runtime.dispose(); await ctx.fiber.dispose(); await store.close(); fs.rmSync(home, { recursive: true, force: true });
  }
});

test('真实插件 apply：默认不建库，显式测试配置接入两类记忆，重载后的归属变化继续拒绝', native, async () => {
  const [{ Context, Service }, { AgentRegistry }, { SessionStore }, { SessionProjectionRegistry }, { AgentLoop }, { SystemPrompt }, { ToolRuntime }, { LlmRuntime }, { createMemoryStore }] = await Promise.all([
    ...['cordis', 'dsh-agent', 'dsh-session', 'dsh-session-projection', 'dsh-agent-loop', 'dsh-system-prompt', 'dsh-tools', 'dsh-llm'].map(loadDsh),
    import('../lib/memory/client.js'),
  ]);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-native-host-')));
  const previousHome = process.env.DSH_HOME, previousProfile = process.env.DSH_PROFILE;
  process.env.DSH_HOME = home; process.env.DSH_PROFILE = 'desktop';
  const config = defaultConfig();
  config.bindings.workspaces = [{ workspace: home, roleId: 'role-default' }];
  config.roles[0].privateChat = { ...config.roles[0].privateChat, enabled: true, localSessions: ['host-companion'] };
  const consoleDir = path.join(home, 'fish-console'), memoryDir = path.join(consoleDir, 'memory', 'desktop');
  fs.mkdirSync(consoleDir); fs.writeFileSync(path.join(consoleDir, 'config.json'), JSON.stringify(config));
  const memoryConfig = { version: 1, enabled: true, bindings: ['companion', 'work'].map(kind => ({
    sessionId: 'host-' + kind, kind, roleId: 'role-default', principalId: 'test-owner', spaceId: kind, workspace: home,
  })) };
  const hostScope = kind => ({ profile: 'desktop', kind, roleId: 'role-default', principalId: 'test-owner', audience: kind === 'companion' ? 'private' : 'project', spaceId: kind });
  let run = 0;
  async function boot(ids) {
    const ctx = new Context();
    try {
      const agents = new AgentRegistry(ctx); new SessionStore(ctx); new SessionProjectionRegistry(ctx);
      const prompt = new SystemPrompt(ctx, {}), tools = await createTools(ctx, ToolRuntime), llm = new LlmRuntime(ctx);
      const loop = new AgentLoop(ctx, { agents: [], maxParallelToolCalls: 1 });
      await agents[Service.init]?.(); await loop[Service.init]?.();
      const routes = new Map(), requests = [], finished = {};
      const facade = { on: ctx.on.bind(ctx), effect: fn => ctx.effect(fn), agents, tools, llm, systemPrompt: prompt,
        workspaceRegistry: { list: () => [{ path: home, sessionIds: ['host-companion', 'host-work'] }] },
        webServer: { register: route => { routes.set(route.path, route.handler); return () => routes.delete(route.path); } } };
      const { apply } = await import('../lib/host.js?native-memory-host=' + ++run); apply(facade);
      ctx.on('llm/stream', (request, next) => { requests.push({ id: request.sessionId, text: JSON.stringify(request.messages) }); return next(); });
      for (const id of ids) {
        const agent = await loop.create(id, { provider: 'no-provider-no-network', model: 'synthetic' }, { cwd: home });
        agent.followup(input(id + '-input-' + run, id === 'host-companion' ? '桂花乌龙茶偏好是什么？' : '发布端口是多少？'));
        await agent.whenIdle();
        finished[id] = agent.session.log.filter(event => event.type === 'turn/end').at(-1)?.data.reason?.kind;
      }
      const req = Readable.from([]); req.method = 'GET'; req.headers = { host: 'localhost:1' }; req.socket = { remoteAddress: '127.0.0.1' };
      let status;
      await routes.get('/fish-console/memory/status')(req, { writeHead: () => {}, end: value => { status = JSON.parse(value); } });
      assert.deepEqual(llm.listProviders(), []);
      return { requests, status, finished, memoryTools: tools.schemas().filter(tool => tool.name.startsWith('fish_memory_')).length };
    } finally { await ctx.fiber.dispose(); }
  }
  try {
    const disabled = await boot(['host-companion']);
    assert.equal(disabled.status.enabled, false);
    assert.equal(disabled.memoryTools, 0);
    assert.equal(disabled.requests.length, 1);
    assert.equal(fs.existsSync(memoryDir), false, '缺省状态不建立记忆目录或数据库');

    fs.mkdirSync(memoryDir, { recursive: true }); fs.writeFileSync(path.join(memoryDir, 'config.json'), JSON.stringify(memoryConfig));
    const seed = createMemoryStore({ file: path.join(memoryDir, 'memory.sqlite') });
    try {
      await seed.remember({ scope: hostScope('companion'), sourceId: 'seed-companion', text: '陪伴测试偏好：桂花乌龙茶，少糖' });
      await seed.remember({ scope: hostScope('work'), sourceId: 'seed-work', text: '工作测试发布端口为 7431' });
    } finally { await seed.close(); }
    const enabled = await boot(['host-companion', 'host-work']);
    assert.equal(enabled.status.enabled, true);
    assert.deepEqual(enabled.status.bindings, { companion: 1, work: 1 });
    assert.equal(enabled.requests.length, 2, JSON.stringify(enabled));
    assert.ok(enabled.requests.find(item => item.id === 'host-companion')?.text.includes('陪伴测试偏好：桂花乌龙茶，少糖'));
    assert.ok(enabled.requests.find(item => item.id === 'host-work')?.text.includes('工作测试发布端口为 7431'));
    assert.ok(!enabled.requests.find(item => item.id === 'host-work')?.text.includes('陪伴测试偏好'));

    memoryConfig.bindings[0].principalId = 'different-owner';
    fs.writeFileSync(path.join(memoryDir, 'config.json'), JSON.stringify(memoryConfig));
    const rebound = await boot(['host-companion', 'host-work']);
    assert.deepEqual(rebound.requests.map(item => item.id), ['host-work']);
    assert.equal(rebound.finished['host-companion'], 'blocked', '持久化归属不能随插件重载丢失');

    memoryConfig.enabled = false;
    fs.writeFileSync(path.join(memoryDir, 'config.json'), JSON.stringify(memoryConfig));
    const paused = await boot(['host-work']);
    assert.equal(paused.status.enabled, false);
    assert.equal(paused.requests.length, 0, '暂停记忆不能放行仍保留私有历史的失效会话');
    assert.equal(paused.finished['host-work'], 'blocked');
  } finally {
    restoreEnv('DSH_HOME', previousHome); restoreEnv('DSH_PROFILE', previousProfile);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('真实 PTC run_code：SDK 记忆工具保留 agent 归属，陪伴与工作嵌套调用互相隔离', native, async () => {
  const [{ Context, Service }, { AgentRegistry }, { SessionStore }, { SessionProjectionRegistry }, { AgentLoop }, { SystemPrompt }, { ToolRuntime }, { LlmRuntime }, { createMemoryStore }, { registerMemoryRuntime }] = await Promise.all([
    ...['cordis', 'dsh-agent', 'dsh-session', 'dsh-session-projection', 'dsh-agent-loop', 'dsh-system-prompt', 'dsh-tools', 'dsh-llm'].map(loadDsh),
    import('../lib/memory/client.js'), import('../lib/memory/runtime.js'),
  ]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-native-ptc-'));
  const previousHome = process.env.DSH_HOME; process.env.DSH_HOME = home;
  const ctx = new Context(), store = createMemoryStore({ file: path.join(home, 'memory.sqlite') });
  let runtime;
  try {
    const agents = new AgentRegistry(ctx); new SessionStore(ctx); new SessionProjectionRegistry(ctx);
    // The PTC executor, SDK, nested-tool pipeline and AgentLoop are native DSH.
    // Only the program-evaluation substrate is an in-process test provider;
    // these constant test programs exercise no OS sandbox or external model.
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const bindingNames = [];
    ctx.provide('ptcRuntime', {
      language: 'typescript', programFormat: 'function-body',
      resolve: request => request,
      async run(request) {
        const bindings = request.bindings.find(item => item.global === 'tools').functions;
        bindingNames.push(Object.keys(bindings));
        return { logs: [], value: await new AsyncFunction('tools', request.program)(bindings) };
      },
      release() {},
    });
    ctx.provide('workingDirectory', { ensure: async () => home });
    const prompt = new SystemPrompt(ctx, {}), tools = await createTools(ctx, ToolRuntime, 'ptc'), llm = new LlmRuntime(ctx);
    const loop = new AgentLoop(ctx, { agents: [], maxParallelToolCalls: 1 });
    await agents[Service.init]?.(); await loop[Service.init]?.();
    const current = agent => ({ scope: scope(agent.id === 'ptc-companion' ? 'companion' : 'work'), revision: agent.id + '-v1' });
    runtime = registerMemoryRuntime({ on: ctx.on.bind(ctx), effect: fn => ctx.effect(fn), agents, tools, systemPrompt: prompt, llm }, {
      store, enabled: true, eligible: agent => ['ptc-companion', 'ptc-work'].includes(agent.id), resolveTurn: async agent => current(agent), checkTurn: current,
    });
    const results = [];
    ctx.on('llm/stream', (request, next) => (async function* () {
      const agent = agents.list().find(item => item.session.id === request.sessionId);
      const code = agent.id === 'ptc-companion'
        ? 'await tools.fish_memory_remember({text:"陪伴 PTC 测试偏好：桂花乌龙茶"}); return await tools.fish_memory_search({query:"桂花乌龙茶"});'
        : 'const other = await tools.fish_memory_search({query:"桂花乌龙茶"}); await tools.fish_memory_remember({text:"工作 PTC 测试数据库：SQLite"}); return other;';
      const result = await executeTool(tools, agent, 'run_code', { code, description: '验证当前会话记忆嵌套调用' }, 'ptc-' + agent.id);
      results.push({ id: agent.id, result });
      for await (const chunk of next()) yield chunk;
    })());
    const companion = await loop.create('ptc-companion', { provider: 'no-provider-no-network', model: 'synthetic' }, { cwd: home });
    const work = await loop.create('ptc-work', { provider: 'no-provider-no-network', model: 'synthetic' }, { cwd: home });
    companion.followup(input('ptc-companion-input', '请记住我的饮茶偏好')); await companion.whenIdle();
    work.followup(input('ptc-work-input', '请记住项目数据库')); await work.whenIdle();
    assert.equal(results.length, 2);
    for (const { result } of results) assert.equal(result.isError, false, JSON.stringify(result));
    assert.ok(JSON.stringify(results[0].result).includes('陪伴 PTC 测试偏好：桂花乌龙茶'));
    assert.ok(!JSON.stringify(results[1].result).includes('陪伴 PTC 测试偏好：桂花乌龙茶'));
    assert.ok(bindingNames.every(names => names.includes('fish_memory_remember') && names.includes('fish_memory_search')));
    const companionRows = await store.search({ scope: scope('companion'), query: '桂花乌龙茶' });
    const workRows = await store.search({ scope: scope('work'), query: 'SQLite' });
    assert.equal(companionRows.length, 1); assert.equal(workRows.length, 1);
    assert.equal(companionRows[0].source.sessionId, companion.session.id);
    assert.equal(workRows[0].source.sessionId, work.session.id);
    assert.ok(companion.session.log.some(event => event.type === 'tool/ptc-dispatch' && event.data.name === 'fish_memory_remember'));
    assert.deepEqual(llm.listProviders(), []);
  } finally {
    runtime?.dispose(); await ctx.fiber.dispose(); await store.close();
    restoreEnv('DSH_HOME', previousHome); fs.rmSync(home, { recursive: true, force: true });
  }
});

test('真实 Cordis 管理接口：默认关闭后同进程启用、写入两类记忆、置顶与删除刷新实际 AgentLoop 上下文', native, async () => {
  const [{ Context, Service }, { AgentRegistry }, { SessionStore }, { SessionProjectionRegistry }, { AgentLoop }, { SystemPrompt }, { ToolRuntime }, { LlmRuntime }] = await Promise.all(
    ['cordis', 'dsh-agent', 'dsh-session', 'dsh-session-projection', 'dsh-agent-loop', 'dsh-system-prompt', 'dsh-tools', 'dsh-llm'].map(loadDsh));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-native-admin-')));
  const previousHome = process.env.DSH_HOME, previousProfile = process.env.DSH_PROFILE;
  process.env.DSH_HOME = home; process.env.DSH_PROFILE = 'desktop';
  const ctx = new Context(), routes = new Map(), requests = [];
  const ids = { companion: 'admin-companion', work: 'admin-work' };
  const memoryDirectory = path.join(home, 'fish-console', 'memory', 'desktop');
  let plugin;
  async function request(endpoint, body) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = body === undefined ? 'GET' : 'POST';
    req.headers = { host: 'localhost:1', origin: 'http://localhost:1', 'content-type': 'application/json' };
    req.socket = { remoteAddress: '127.0.0.1' };
    let code, value;
    const handler = routes.get('/fish-console/memory' + endpoint);
    assert.equal(typeof handler, 'function', '真实插件须注册管理路由');
    await handler(req, { writeHead(status) { code = status; }, end(text) { value = JSON.parse(text); } });
    assert.equal(code, 200, JSON.stringify({ endpoint, code, value }));
    return value;
  }
  const latestContext = agent => {
    const event = agent.session.log.filter(row => row.type === 'user/message' && row.data.source?.kind === 'runtime-context').at(-1);
    assert.ok(event, '真实 AgentLoop 须提交动态上下文事件');
    return JSON.stringify(event.data);
  };
  try {
    const consoleConfig = defaultConfig();
    consoleConfig.bindings.workspaces = [{ workspace: home, roleId: 'role-default' }];
    consoleConfig.roles[0].privateChat = { ...consoleConfig.roles[0].privateChat, enabled: true, localSessions: [ids.companion] };
    fs.mkdirSync(path.join(home, 'fish-console'));
    fs.writeFileSync(path.join(home, 'fish-console', 'config.json'), JSON.stringify(consoleConfig));
    const agents = new AgentRegistry(ctx); new SessionStore(ctx); new SessionProjectionRegistry(ctx);
    new SystemPrompt(ctx, {}); const tools = await createTools(ctx, ToolRuntime), llm = new LlmRuntime(ctx);
    const loop = new AgentLoop(ctx, { agents: [], maxParallelToolCalls: 1 });
    await agents[Service.init]?.(); await loop[Service.init]?.();
    const companion = await loop.create(ids.companion, { provider: 'no-provider-no-network', model: 'synthetic' }, { cwd: home });
    const work = await loop.create(ids.work, { provider: 'no-provider-no-network', model: 'synthetic' }, { cwd: home });
    ctx.provide('workspaceRegistry', { list: () => [{ path: home, sessionIds: Object.values(ids) }] });
    ctx.provide('webServer', { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } });
    const host = await import('../lib/host.js?native-memory-admin-http');
    // A real Cordis child fiber, declared injection, ToolRuntime and prompt
    // registry exercise lazy registrations made by the later HTTP request.
    await new Promise((resolve, reject) => {
      plugin = ctx.plugin({ name: 'native-memory-admin-host', inject: host.inject, apply(child) {
        try { host.apply(child); resolve(); } catch (error) { reject(error); throw error; }
      } });
    });
    const initial = await request('');
    assert.equal(initial.config.enabled, false);
    assert.equal(initial.status.state, 'disabled');
    assert.equal(fs.existsSync(memoryDirectory), false);
    assert.equal(tools.get('fish_memory_remember'), undefined);
    assert.equal(initial.candidates.find(row => row.sessionId === ids.companion)?.companionEligible, true);
    assert.equal(initial.candidates.find(row => row.sessionId === ids.work)?.workEligible, true);
    const bindings = ['companion', 'work'].map(kind => ({ sessionId: ids[kind], kind, roleId: 'role-default',
      principalId: 'native-admin-owner', spaceId: 'native-admin-' + kind, workspace: home }));
    const enabled = await request('/config', { baseRevision: initial.baseRevision, config: { version: 1, enabled: true, bindings } });
    assert.equal(enabled.status.state, 'ready'); assert.equal(enabled.config.enabled, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(memoryDirectory, 'config.json'))).enabled, true);
    for (const name of ['fish_memory_remember', 'fish_memory_search', 'fish_memory_forget']) assert.ok(tools.get(name), name + ' 须在同一 Cordis 实例中完成懒注册');
    const spaces = Object.fromEntries(enabled.spaces.map(row => [row.kind, row.id]));
    const companionText = '陪伴管理测试：喜欢紫苏青梅饮，常温';
    const workText = '工作管理测试：青岚项目发布端口为 8246';
    const savedCompanion = await request('/remember', { space: spaces.companion, baseRevision: enabled.baseRevision,
      requestId: 'native-admin-companion-note', text: companionText, kind: 'preference' });
    const savedWork = await request('/remember', { space: spaces.work, baseRevision: enabled.baseRevision,
      requestId: 'native-admin-work-note', text: workText, kind: 'fact' });
    assert.equal(savedCompanion.memory.source.kind, 'manual');
    assert.equal(savedWork.memory.source.kind, 'manual');
    ctx.on('llm/stream', (options, next) => { requests.push({ id: options.sessionId, text: JSON.stringify(options.messages) }); return next(); });
    companion.followup(input('admin-companion-input-1', '紫苏青梅饮偏好是什么？'));
    work.followup(input('admin-work-input-1', '青岚项目发布端口是多少？'));
    await Promise.all([companion.whenIdle(), work.whenIdle()]);
    assert.equal(requests.length, 2);
    assert.ok(latestContext(companion).includes(companionText));
    assert.ok(!latestContext(companion).includes(workText));
    assert.ok(latestContext(work).includes(workText));
    assert.ok(!latestContext(work).includes(companionText));

    const pinnedCompanion = await request('/pin', { space: spaces.companion, baseRevision: enabled.baseRevision,
      id: savedCompanion.memory.id, pinned: true, expectedRevision: savedCompanion.memory.revision });
    const pinnedWork = await request('/pin', { space: spaces.work, baseRevision: enabled.baseRevision,
      id: savedWork.memory.id, pinned: true, expectedRevision: savedWork.memory.revision });
    assert.equal(pinnedCompanion.memory.pinned, true); assert.equal(pinnedWork.memory.pinned, true);
    companion.followup(input('admin-companion-input-2', '讨论彗星轨道参数'));
    work.followup(input('admin-work-input-2', '讨论彗星轨道参数'));
    await Promise.all([companion.whenIdle(), work.whenIdle()]);
    assert.equal(requests.length, 4);
    assert.ok(latestContext(companion).includes(companionText), '管理端置顶后，无关键词的新轮次也能召回核心记忆');
    assert.ok(latestContext(work).includes(workText));

    await request('/forget', { space: spaces.companion, baseRevision: enabled.baseRevision,
      id: savedCompanion.memory.id, expectedRevision: pinnedCompanion.memory.revision });
    companion.followup(input('admin-companion-input-3', '紫苏青梅饮偏好是什么？'));
    work.followup(input('admin-work-input-3', '青岚项目发布端口是多少？'));
    await Promise.all([companion.whenIdle(), work.whenIdle()]);
    assert.equal(requests.length, 6);
    assert.ok(!latestContext(companion).includes(companionText), '已删除记录不得回填当前轮次的动态上下文');
    assert.ok(latestContext(work).includes(workText), '另一空间的有效记忆保留');
    assert.ok(JSON.stringify(companion.session.log).includes(companionText), 'SQLite 删除不声称抹除 DSH 已提交的历史');
    assert.equal((await request('/records', { space: spaces.companion })).total, 0);
    assert.equal((await request('/records', { space: spaces.work })).total, 1);
    const status = await request('/status');
    assert.equal(status.state, 'ready'); assert.deepEqual(status.bindings, { companion: 1, work: 1 });
    assert.equal(status.runtime.failures, 0); assert.equal(status.runtime.pendingWrites, 0);
    assert.deepEqual(llm.listProviders(), []);
  } finally {
    await plugin?.dispose(); await ctx.fiber.dispose();
    restoreEnv('DSH_HOME', previousHome); restoreEnv('DSH_PROFILE', previousProfile);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
