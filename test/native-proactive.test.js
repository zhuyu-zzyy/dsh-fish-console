import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { defaultConfig } from '../lib/roles.js';
import { petEvent } from '../lib/avatar/desktop-host.js';
import { memoryPaths } from '../lib/memory/config.js';

const modules = process.env.FISH_CONSOLE_DSH_MODULES;
const load = (n) => import(pathToFileURL(path.join(modules, '@deepseek-ai', n, 'lib/index.js')).href);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeout = 42000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = await fn();
    if (result) return result;
    await sleep(100);
  }
  throw Error('Timed out waiting for ' + fn);
}
test(
  'DSH native inbox, scheduler, local source, desktop event and follow-up',
  { skip: !modules, timeout: 90000 },
  async (t) => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-proactive-native-')));
    process.env.DSH_HOME = home;
    process.env.DSH_PROFILE = 'trial';
    const prof = defaultConfig(),
      ids = ['session-private-fish', 'session-other-private', 'session-outside'];
    prof.bindings.workspaces = [{ workspace: home, roleId: 'role-default' }];
    prof.roles[0].privateChat.enabled = true;
    prof.roles[0].privateChat.localSessions = ids.slice(0, 2).map((k) => k.slice(8));
    fs.mkdirSync(path.join(home, 'fish-console'));
    fs.writeFileSync(path.join(home, 'fish-console/config.json'), JSON.stringify(prof));
    const [
      { Context, Service },
      { AgentRegistry },
      { SessionStore },
      { SessionProjectionRegistry },
      { SystemPrompt },
      { ToolRuntime },
      { NativeToolExecutor },
      { LlmRuntime, LlmAdapter },
      { AgentLoop },
    ] = await Promise.all(
      [
        'cordis',
        'dsh-agent',
        'dsh-session',
        'dsh-session-projection',
        'dsh-system-prompt',
        'dsh-tools',
        'dsh-tool-executor-native',
        'dsh-llm',
        'dsh-agent-loop',
      ].map(load),
    );
    const ctx = new Context(),
      agents = new AgentRegistry(ctx),
      routes = new Map(),
      captures = [];
    new SessionStore(ctx);
    new SessionProjectionRegistry(ctx);
    new SystemPrompt(ctx, {});
    new LlmRuntime(ctx);
    const tools = new ToolRuntime(ctx, {});
    tools.setExecutor(new NativeToolExecutor(ctx));
    const loop = new AgentLoop(ctx, AgentLoop.Config({ agents: [], maxParallelToolCalls: 1 }));
    await agents[Service.init]?.();
    await loop[Service.init]?.();
    ctx.provide('workspaceRegistry', { list: () => [{ path: home, sessionIds: ids }] });
    ctx.provide('webServer', {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    });
    const plugin = await import('../lib/host.js');
    const previousRoot = process.env.FISH_CONSOLE_UPGRADE_FROM;
    const previousPlugin = previousRoot
      ? await import(pathToFileURL(path.join(previousRoot, 'lib/host.js')).href)
      : plugin;
    let fork;
    const mount = (entry = plugin) =>
      new Promise((resolve, reject) => {
        fork = ctx.plugin({
          name: 'dsh-fish-console',
          inject: entry.inject,
          apply(child) {
            try {
              entry.apply(child);
              resolve();
            } catch (e) {
              reject(e);
              throw e;
            }
          },
        });
      });
    await mount(previousPlugin);
    t.after(async () => {
      await ctx.fiber.dispose();
      fs.rmSync(home, { recursive: true, force: true });
    });
    class Local extends LlmAdapter {
      async *stream(opts) {
        captures.push(opts);
        const text = opts.messages.some((m) => m.id === 'outreach-topic')
          ? '要给企鹅画一顶什么颜色的帽子？'
          : '那我们给它画一顶蓝色的帽子。';
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
    ctx.llm.registerAdapter(['deepseek-account'], new Local());
    const actors = [];
    for (const id of ids)
      actors.push(
        await loop.create(id, { provider: 'deepseek-account', model: 'deepseek-flash' }, { cwd: home }),
      );
    const [person, other, outside] = actors;
    async function api(p, body, expect = 200) {
      const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
      req.method = body ? 'POST' : 'GET';
      req.headers = { host: 'localhost:1', origin: 'http://localhost:1', 'content-type': 'application/json' };
      req.socket = { remoteAddress: '127.0.0.1' };
      let code, data;
      await routes.get('/fish-console/' + p)(req, {
        writeHead(n) {
          code = n;
        },
        end(value) {
          data = JSON.parse(value);
        },
      });
      assert.equal(code, expect, JSON.stringify(data));
      return data;
    }
    const say = async (a, text) => {
      a.followup({
        role: 'user',
        id: crypto.randomUUID(),
        source: { kind: 'user' },
        content: [{ type: 'text', text }],
      });
      await a.whenIdle();
    };
    const assistants = (a) => a.session.log.filter((e) => e.type === 'assistant/message');
    const text = (e) => e?.data.message.content.find((b) => b.type === 'text')?.text;
    let view = await api('memory');
    if (!previousRoot) {
      person.session.append('session/title', { title: '待授权的新私聊' });
      assert.match((await api('proactive')).setup.message, /启用全局记忆/);
      view = await api('memory/config', {
        baseRevision: view.baseRevision,
        config: { ...view.config, enabled: true, companionEnabled: true, bindings: [] },
      });
      const waiting = await api('proactive');
      assert.deepEqual(waiting.targets, []);
      assert.equal(waiting.setup.tab, 'memory');
      assert.match(waiting.setup.message, /已有空白的本人私聊/);
      assert.equal(view.candidates.find(c => c.sessionId === person.id.slice(8)).companionEligible, true);
    }
    const bindings = ids
        .slice(0, 2)
        .map((sessionId) => ({
          sessionId,
          workspace: home,
          roleId: 'role-default',
          principalId: 'me',
          spaceId: 'shared',
          kind: 'companion',
        }));
    await api('memory/config', {
      baseRevision: view.baseRevision,
      config: { ...view.config, enabled: true, companionEnabled: true, bindings },
    });
    const confirmedHobby = '绘制彩铅小动物';
    await say(other, '新增记忆 兴趣爱好 ' + confirmedHobby);
    const confirmation = text(assistants(other).at(-1)).match(/确认保存 [0-9a-f-]{36}/u)?.[0];
    assert.ok(confirmation);
    await say(other, confirmation);
    const db = new DatabaseSync(memoryPaths(home, 'trial').databaseFile);
    t.after(() => db.close());
    const confirmedRows = () => db.prepare('SELECT * FROM companion_confirmed_preferences ORDER BY id').all();
    const before = confirmedRows();
    assert.equal(before.length, 1);
    if (previousRoot) {
      const grants = (await api('memory')).config.bindings;
      await fork.dispose();
      await mount();
      assert.deepEqual((await api('memory')).config.bindings, grants);
      assert.deepEqual(confirmedRows(), before);
    }
    const initial = await api('proactive');
    assert.deepEqual(
      initial.targets.map((t) => t.id).sort(),
      ids
        .slice(0, 2)
        .map((k) => k.slice(8))
        .sort(),
    );
    const cfg = {
      ...initial.config,
      enabled: true,
      sessionId: person.id.slice(8),
      topics: ['drawing'],
      start: '00:00',
      end: '00:00',
    };
    await api('proactive', { ...cfg, action: 'settings', sessionId: outside.id.slice(8) }, 403);
    const saved = await api('proactive', { ...cfg, action: 'settings' });
    const marker = '隔离测试工作记录';
    await say(other, marker);
    await api('proactive', { action: 'trial', revision: saved.config.revision });
    t.diagnostic('Waiting for real 15-second question and the normal background timer');
    const first = await until(() => assistants(person).find((e) => text(e)?.includes('企鹅')));
    await person.whenIdle();
    const packet = captures.find((p) => p.messages.some((m) => m.id === 'outreach-topic'));
    assert.ok(packet);
    assert.equal(packet.messages.length, 2);
    assert.equal(packet.tools?.length || 0, 0);
    assert.ok(!JSON.stringify(packet.messages).includes(marker));
    assert.ok(!JSON.stringify(packet.messages).includes(confirmedHobby));
    assert.equal(petEvent(first).data.message.content[0].text, text(first));
    assert.equal(
      person.session.log.filter((e) => e.type === 'user/message' && e.data.source.kind === 'user').length,
      0,
    );
    assert.equal((await api('proactive')).questions[0].status, 'sent');
    await fork.dispose();
    await mount();
    assert.equal((await api('proactive')).questions[0].status, 'sent');
    await say(person, '蓝色。');
    const modelPacket = captures.at(-1),
      replyIdx = modelPacket.messages.findIndex((m) => m.content[0]?.text === '蓝色。');
    assert.ok(replyIdx > 0);
    assert.equal(modelPacket.messages[replyIdx - 1].content[0].text, text(first));
    assert.equal((await api('proactive')).questions.length, 0);
    await say(person, '五秒后问我，今天的水彩画完了吗？');
    assert.match(text(assistants(person).at(-1)), /约好了/);
    const item = (await api('proactive')).questions[0];
    assert.equal(item.kind, 'reminder');
    await until(() => assistants(person).some((e) => text(e) === '今天的水彩画完了吗？'));
    await person.whenIdle();
    assert.equal(assistants(person).filter((e) => text(e) === '今天的水彩画完了吗？').length, 1);
    await say(other, '接着刚才的问题聊。');
    assert.ok(!JSON.stringify(captures.at(-1).messages).includes('水彩'));
    assert.equal(assistants(outside).length, 0);
    await say(person, '画完了。');
    // Age only synthetic scheduling data. The normal timer must generate a fresh job by itself.
    const scheduler = new DatabaseSync(
      path.join(home, 'fish-console', 'proactive', 'trial', 'questions.sqlite'),
    );
    const yesterday = Date.now() - 86400000;
    scheduler.prepare("UPDATE questions SET day='2000-01-01',sent=? WHERE kind='trial'").run(yesterday);
    scheduler.prepare("UPDATE config SET value=json_set(value,'$.lastActive',?)").run(yesterday);
    const count = assistants(person).length;
    await until(() => assistants(person).length > count);
    await person.whenIdle();
    assert.equal(
      scheduler.prepare("SELECT count(*) n FROM questions WHERE kind='casual' AND status='sent'").get().n,
      1,
    );
    scheduler.close();
    await say(outside, '三分钟后问我，周末画什么？');
    assert.match(text(assistants(outside).at(-1)), /选择已授权/);
    assert.deepEqual(confirmedRows(), before);
    await say(person, '查看兴趣爱好');
    assert.ok(text(assistants(person).at(-1)).includes(confirmedHobby));
    const latest = await api('memory');
    await api('memory/config', {
      baseRevision: latest.baseRevision,
      config: { ...latest.config, bindings: [bindings[1]] },
    });
    assert.equal((await api('proactive')).questions.length, 0);
    await api('proactive', { action: 'trial', revision: saved.config.revision }, 409);
  },
);
