#!/usr/bin/env node
// Browser -> real console HTTP handlers -> SQLite Worker. DSH identity/catalog
// services are synthetic fixtures; this does not start or connect to desktop DSH.
// Dependencies must already exist. No packages or browser binaries are installed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { defaultConfig } from '../lib/roles.js';
import { createMemoryStore } from '../lib/memory/client.js';
import { semanticModelKey } from '../lib/memory/semantic.js';

const options = {};
for (let i = 2; i < process.argv.length; i += 2) {
  if (!['--deps', '--playwright', '--browser', '--artifacts'].includes(process.argv[i]) || !process.argv[i + 1]) {
    throw new Error('Usage: node scripts/verify-memory-ui.mjs --deps EXISTING_NODE_MODULES --playwright PLAYWRIGHT_ENTRY [--browser CHROME_EXECUTABLE] [--artifacts SCREENSHOT_DIRECTORY]');
  }
  options[process.argv[i].slice(2)] = path.resolve(process.argv[i + 1]);
}
if (!options.deps || !options.playwright) throw new Error('Provide existing React/react-dom/esbuild node_modules and a Playwright module entry; this script never installs dependencies.');
const require = createRequire(path.join(options.deps, 'react/package.json'));
const { build } = require('esbuild');
const { chromium } = await import(pathToFileURL(options.playwright).href);
const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-http-ui-')));
const priorHome = process.env.DSH_HOME, priorProfile = process.env.DSH_PROFILE;
process.env.DSH_HOME = home; process.env.DSH_PROFILE = 'ui-test';
const routes = new Map(), hooks = new Map(), effects = [], definitions = new Map(), requests = [];
let browser, page, server, reader, report, embeddingRequests = 0, embeddingFailure = false;
try {
  const config = defaultConfig();
  config.bindings.workspaces = [{ workspace: home, roleId: 'role-default' }];
  config.roles[0].privateChat.enabled = true; config.roles[0].privateChat.localSessions = ['companion'];
  fs.mkdirSync(path.join(home, 'fish-console'));
  fs.writeFileSync(path.join(home, 'fish-console/config.json'), JSON.stringify(config));
  const agents = ['companion', 'work'].map(id => ({ id, session: { id, header: { id, cwd: home } } }));
  const ctx = {
    on(name, fn) { const bucket = hooks.get(name) || new Set(); bucket.add(fn); hooks.set(name, bucket); return () => bucket.delete(fn); },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    agents: { list: () => agents, currentInitiator: () => agents[0], withoutInitiator: run => run() },
    tools: { schemas: () => [...definitions.values()], guard: () => () => {}, register: definition => { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); } },
    systemPrompt: { assemble() {}, context: () => () => {} },
    llm: { stream() { throw new Error('This smoke test must never call a model'); } },
    workspaceRegistry: { list: () => [{ path: home, sessionIds: ['companion', 'work'] }] },
    webServer: { register: route => { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
  };
  const { apply } = await import('../lib/host.js?memory-http-ui'); apply(ctx);
  const source = fs.readFileSync(path.join(plugin, 'lib/client.js'), 'utf8')
    .replace('  function Section() {', '  window.MemoryUnderTest = MemoryPage; window.MemoryStyles = consoleStyles;\n  function Section() {');
  const entry = `import React from ${JSON.stringify(path.join(options.deps, 'react/index.js'))};
import { createRoot } from ${JSON.stringify(path.join(options.deps, 'react-dom/client.js'))};
window.__ModuleLoader__ = { load: ({factory}) => factory(() => React) };
${source}
createRoot(document.getElementById('root')).render(React.createElement('main', {className:'fish-console'}, React.createElement('style', null, window.MemoryStyles), React.createElement(window.MemoryUnderTest, {active:true})));`;
  const bundle = path.join(home, 'memory-ui.js');
  await build({ stdin: { contents: entry, resolveDir: plugin, loader: 'js' }, bundle: true, format: 'iife', external: ['/fish-console/*'], outfile: bundle, define: { 'process.env.NODE_ENV': '"development"' } });
  server = http.createServer(async (req, res) => {
    try {
      if (req.url === '/api/embed' && req.method === 'POST') {
        let raw = ''; for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw); embeddingRequests++;
        assert.equal(body.model, 'synthetic-ui-embedding'); assert.ok(Array.isArray(body.input));
        res.writeHead(embeddingFailure ? 503 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(embeddingFailure ? { error: 'synthetic-unavailable' } : { embeddings: body.input.map(() => [1, 0.5, 0.25]) })); return;
      }
      const route = routes.get(req.url);
      if (route) { requests.push(req.url); await route(req, res); return; }
      if (req.url === '/memory-ui.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(fs.readFileSync(bundle)); return; }
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:light dark}body{margin:0}</style><div id="root"></div><script src="/memory-ui.js"></script></html>'); return;
      }
      res.writeHead(404); res.end();
    } catch (error) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: error.message })); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true, ...(options.browser ? { executablePath: options.browser } : {}) });
  page = await browser.newPage({ viewport: { width: 1000, height: 1000 }, colorScheme: 'light' });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin);
  await page.getByText('启用会话记忆', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('自动提取待确认候选', { exact: true }).isChecked(), false);
  const configFile = path.join(home, 'fish-console/memory/ui-test/config.json');
  const database = path.join(home, 'fish-console/memory/ui-test/memory.sqlite');
  assert.equal(fs.existsSync(database), false, 'Opening management must not create SQLite');
  await page.getByLabel('已知本机会话').selectOption('companion');
  await page.getByLabel('使用者标识').fill('synthetic-person');
  await page.getByLabel('空间标识', { exact: true }).fill('companion-space');
  await page.getByRole('button', { name: '加入绑定草稿', exact: true }).click();
  await page.getByLabel('绑定类型').selectOption('work');
  await page.getByLabel('已知本机会话').selectOption('work');
  await page.getByLabel('空间标识', { exact: true }).fill('work-space');
  await page.getByRole('button', { name: '加入绑定草稿', exact: true }).click();
  assert.equal(fs.existsSync(configFile), false, 'Draft bindings must not be silently saved');
  await page.getByLabel('启用会话记忆', { exact: true }).check();
  await page.getByLabel('自动提取待确认候选', { exact: true }).check();
  await page.getByLabel('每轮最多候选数', { exact: true }).fill('3');
  await page.getByLabel('每天最多提取次数', { exact: true }).fill('8');
  await page.getByRole('button', { name: '保存记忆设置', exact: true }).click();
  await page.getByText('记忆设置已保存。', { exact: true }).waitFor();
  const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(saved.enabled, true); assert.deepEqual(saved.bindings.map(row => row.kind), ['companion', 'work']);
  assert.deepEqual(saved.extraction, { enabled: true, maxPerTurn: 3, maxPerDay: 8 });
  assert.equal(definitions.has('fish_memory_remember'), true, 'Enabling through HTTP must register runtime tools');
  const scope = kind => ({ profile: 'ui-test', kind, roleId: 'role-default', principalId: 'synthetic-person', audience: kind === 'companion' ? 'private' : 'project', spaceId: kind + '-space' });
  reader = createMemoryStore({ file: database });
  const openAdd = async () => {
    const details = page.locator('details').filter({ has: page.locator('summary', { hasText: /^手动添加记忆$/ }) });
    if (await details.getAttribute('open') === null) await details.locator('summary').click();
  };
  await openAdd();
  await page.getByLabel('记忆正文', { exact: true }).fill('陪伴烟测：喜欢桂花乌龙茶，少糖');
  await page.locator('.fc-memory-form').getByLabel('内容类型').selectOption('preference');
  await page.getByLabel('发生日期（可留空）', { exact: true }).fill('2026-11-01');
  await page.getByRole('button', { name: '添加记忆', exact: true }).click();
  const companionCard = page.locator('article').filter({ hasText: '陪伴烟测：喜欢桂花乌龙茶，少糖' });
  await companionCard.waitFor();
  await companionCard.getByRole('button', { name: '设为核心', exact: true }).click();
  await companionCard.getByRole('button', { name: '取消核心', exact: true }).waitFor();
  const pinned = (await reader.list({ scope: scope('companion') })).records;
  assert.equal(pinned.length, 1); assert.equal(pinned[0].pinned, true); assert.equal(pinned[0].revision, 2);
  assert.equal(pinned[0].occurredAt, '2026-11-01'); assert.equal(pinned[0].source.kind, 'manual');
  await page.getByLabel('搜索记忆', { exact: true }).fill('桂花乌龙茶');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await companionCard.waitFor();
  await page.getByRole('button', { name: '工作记忆 · 1 个空间', exact: true }).click();
  await page.getByLabel('搜索记忆', { exact: true }).fill('桂花乌龙茶');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByText('没有匹配的记忆，可以换一个关键词。', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-memory-id]').count(), 0, 'Companion data cannot appear in work results');
  await openAdd();
  await page.getByLabel('记忆正文', { exact: true }).fill('工作烟测：SQLite 发布端口 7431');
  await page.getByRole('button', { name: '添加记忆', exact: true }).click();
  await page.getByText('记忆已添加。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '显示全部', exact: true }).click();
  await page.locator('article').filter({ hasText: '工作烟测：SQLite 发布端口 7431' }).waitFor();
  assert.equal((await reader.list({ scope: scope('work') })).records[0].text, '工作烟测：SQLite 发布端口 7431');
  await page.getByRole('button', { name: '陪伴记忆 · 1 个空间', exact: true }).click();
  await companionCard.waitFor();
  await companionCard.getByRole('button', { name: '删除', exact: true }).click();
  assert.equal(requests.filter(url => url.endsWith('/forget')).length, 0, 'First delete click must only show inline confirmation');
  await companionCard.getByRole('button', { name: '确认删除', exact: true }).click();
  await page.getByText('记忆已删除。', { exact: true }).waitFor();
  assert.equal((await reader.list({ scope: scope('companion') })).total, 0);
  assert.equal((await reader.list({ scope: scope('work') })).total, 1);

  // Seed audited synthetic extraction output through the real job lifecycle.
  // Actual model extraction is covered by native extraction tests separately.
  const candidateFixture = async (kind, values) => {
    await reader.bindSession({ profile: 'ui-test', sessionId: kind, scope: scope(kind) });
    const reservation = await reader.reserveExtraction({ scope: scope(kind), sourceId: 'ui-candidate-fixture-' + kind, sourceSessionId: kind });
    assert.equal(reservation.accepted, true);
    await reader.finishExtraction({ scope: scope(kind), jobId: reservation.jobId, state: 'completed', candidates: values.map((value, index) => ({
      text: value.text, kind: value.kind || 'preference', occurredAt: value.occurredAt || null,
      source: { sessionId: kind, eventId: 'synthetic-committed-user-' + kind + '-' + index, kind: 'user', excerpt: value.excerpt },
    })) });
  };
  await candidateFixture('companion', [
    { text: '候选烟测：喜欢茉莉花茶', excerpt: '我现在喜欢茉莉花茶。' },
    { text: '候选烟测：周末去跑步', kind: 'event', excerpt: '我可能周末去跑步，但还没有确定。' },
  ]);
  await candidateFixture('work', [{ text: '候选烟测：部署前需要数据库备份', kind: 'task', excerpt: '部署之前请先备份数据库。' }]);
  assert.deepEqual(await reader.search({ scope: scope('companion'), query: '茉莉花茶' }), [], 'Pending candidates are not searchable as memories');
  assert.deepEqual(await reader.search({ scope: scope('work'), query: '部署' }), []);
  const reviewPanel = page.locator('[data-memory-review]');
  await reviewPanel.locator('summary').click();
  await page.getByRole('button', { name: '刷新候选', exact: true }).click();
  const acceptCard = page.locator('[data-candidate-id]').filter({ hasText: '候选烟测：喜欢茉莉花茶' });
  await acceptCard.getByText('我现在喜欢茉莉花茶。', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-memory-id]').count(), 0);
  if (options.artifacts) {
    fs.mkdirSync(options.artifacts, { recursive: true });
    const settings = page.locator('details').filter({ has: page.locator('summary', { hasText: /^记忆开关与会话绑定/ }) });
    if (await settings.getAttribute('open') !== null) await settings.locator('summary').first().click();
    await page.screenshot({ path: path.join(options.artifacts, 'memory-candidates-light.png'), fullPage: true });
    await page.emulateMedia({ colorScheme: 'dark' }); await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(options.artifacts, 'memory-candidates-dark.png'), fullPage: true });
    await page.emulateMedia({ colorScheme: 'light' });
  }
  await acceptCard.getByRole('button', { name: '确认入库', exact: true }).click();
  await page.getByText('候选已确认入库，可参与当前空间的记忆检索。', { exact: true }).waitFor();
  const accepted = await reader.search({ scope: scope('companion'), query: '茉莉花茶' });
  assert.equal(accepted.length, 1); assert.equal(accepted[0].source.kind, 'reviewed-extraction');
  assert.equal(accepted[0].source.excerpt, '我现在喜欢茉莉花茶。');
  const dismissCard = page.locator('[data-candidate-id]').filter({ hasText: '候选烟测：周末去跑步' });
  await dismissCard.getByRole('button', { name: '忽略候选', exact: true }).click();
  await page.getByText('候选已忽略，未加入正式记忆。', { exact: true }).waitFor();
  assert.deepEqual(await reader.search({ scope: scope('companion'), query: '跑步' }), []);
  assert.equal((await reader.listCandidates({ scope: scope('companion') })).total, 0);
  await page.getByRole('button', { name: '工作记忆 · 1 个空间', exact: true }).click();
  const workCandidate = page.locator('[data-candidate-id]').filter({ hasText: '候选烟测：部署前需要数据库备份' });
  await workCandidate.waitFor();
  assert.equal(await page.locator('[data-candidate-id]').filter({ hasText: '茉莉花茶' }).count(), 0);
  await workCandidate.getByRole('button', { name: '确认入库', exact: true }).click();
  await page.getByText('候选已确认入库，可参与当前空间的记忆检索。', { exact: true }).waitFor();
  assert.equal((await reader.search({ scope: scope('work'), query: '部署' })).length, 1);
  assert.equal((await reader.listCandidates({ scope: scope('work') })).total, 0);
  const taskCard = page.locator('[data-memory-id]').filter({ hasText: '候选烟测：部署前需要数据库备份' });
  await taskCard.getByRole('button', { name: '编辑记忆', exact: true }).click();
  await taskCard.getByLabel('修订正文', { exact: true }).fill('工作修订烟测：数据库备份已完成');
  await taskCard.getByLabel('任务状态').selectOption('done');
  await taskCard.getByLabel('修订发生日期', { exact: true }).fill('2026-11-09');
  await taskCard.getByRole('button', { name: '保存修订', exact: true }).click();
  await page.getByText('记忆已修订，旧版本保留在修订历史中。', { exact: true }).waitFor();
  const revised = (await reader.list({ scope: scope('work'), kind: 'task', taskStatus: 'done' })).records;
  assert.equal(revised.length, 1); assert.equal(revised[0].revision, 2); assert.equal(revised[0].occurredAt, '2026-11-09');
  const updatedTask = page.locator('[data-memory-id]').filter({ hasText: '工作修订烟测：数据库备份已完成' });
  await updatedTask.getByRole('button', { name: '查看修订历史', exact: true }).click();
  await page.locator('[data-memory-history]').getByText('候选烟测：部署前需要数据库备份', { exact: true }).waitFor();
  assert.equal((await reader.history({ scope: scope('work'), id: revised[0].id })).length, 2);
  assert.equal((await reader.search({ scope: scope('work'), query: '数据库备份' })).length, 0, 'Completed task must leave active recall');
  const filters = page.locator('details').filter({ has: page.locator('summary', { hasText: /^按时间与类型筛选$/ }) });
  await filters.locator('summary').click();
  await page.getByLabel('发生日期起', { exact: true }).fill('2026-11-09');
  await page.getByLabel('发生日期止', { exact: true }).fill('2026-11-09');
  await page.getByLabel('筛选任务状态').selectOption('done');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await updatedTask.waitFor(); assert.equal(await page.locator('[data-memory-id]').count(), 1);
  await page.getByRole('button', { name: '显示全部', exact: true }).click();
  const importing = page.locator('[data-memory-import]'); await importing.locator('summary').click();
  await page.getByLabel('导入来源标识', { exact: true }).fill('synthetic-legacy-work');
  await page.getByLabel('导入 JSON 内容', { exact: true }).fill(JSON.stringify({ version: 2, memories: [
    { id: 'legacy-kept', text: '旧版导入烟测：项目采用 SQLite', createdAt: '2026-10-01T00:00:00Z' },
    { id: 'legacy-deleted', text: '旧版已删除记录不得复活' },
  ], deleted: [{ id: 'legacy-deleted' }] }));
  await page.getByRole('button', { name: '预览导入', exact: true }).click();
  await page.getByRole('button', { name: '确认导入到当前空间', exact: true }).waitFor();
  assert.equal((await reader.list({ scope: scope('work') })).total, 2, 'Preview cannot write formal memory');
  await page.getByRole('button', { name: '确认导入到当前空间', exact: true }).click();
  await page.getByText('导入完成：新增 1 条，重复 0 条。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '预览导入', exact: true }).click();
  await page.getByRole('button', { name: '确认导入到当前空间', exact: true }).click();
  await page.getByText('导入完成：新增 0 条，重复 1 条。', { exact: true }).waitFor();
  assert.equal((await reader.search({ scope: scope('work'), query: '旧版导入' })).length, 1);
  assert.equal((await reader.search({ scope: scope('companion'), query: '旧版导入' })).length, 0);
  const settings = page.locator('details').filter({ has: page.locator('summary', { hasText: /^记忆开关与会话绑定/ }) });
  if (await settings.getAttribute('open') === null) await settings.locator('summary').first().click();
  await settings.getByText('语义检索（可选）', { exact: true }).click();
  assert.equal(await page.getByLabel('启用语义检索', { exact: true }).isChecked(), false);
  await page.getByLabel('启用语义检索', { exact: true }).check();
  await page.getByLabel('嵌入服务地址', { exact: true }).fill(origin);
  await page.getByLabel('嵌入模型名称', { exact: true }).fill('synthetic-ui-embedding');
  await page.getByRole('button', { name: '保存记忆设置', exact: true }).click();
  await page.getByText('记忆设置已保存。', { exact: true }).waitFor();
  assert.equal(embeddingRequests, 0, 'Saving opt-in does not download models or index old records');
  await page.locator('[data-memory-indexes]').locator('summary').click();
  embeddingFailure = true;
  await page.getByRole('button', { name: '补建语义索引', exact: true }).click();
  await page.getByText('语义检索暂不可用，中文关键词检索仍可使用。', { exact: true }).waitFor();
  embeddingFailure = false;
  await page.getByRole('button', { name: '补建语义索引', exact: true }).click();
  await page.getByText(/语义索引已处理：成功 2 条/).waitFor();
  const semantic = JSON.parse(fs.readFileSync(configFile, 'utf8')).semantic;
  const vectors = await reader.vectorSearch({ scope: scope('work'), modelKey: semanticModelKey(semantic), vector: [1, 0.5, 0.25], minScore: 0.3 });
  assert.equal(vectors.length, 2); assert.equal(vectors.some(row => row.taskStatus === 'done'), false);
  await page.getByRole('button', { name: '重建当前空间索引', exact: true }).click();
  assert.equal(requests.some(url => url.endsWith('/indexes/rebuild')), false);
  await page.getByRole('button', { name: '确认重建索引', exact: true }).click();
  await page.getByText('已重建当前空间的中文索引并清除旧向量，记忆正文和修订历史已保留。可继续补建语义索引。', { exact: true }).waitFor();
  assert.equal((await reader.list({ scope: scope('work') })).total, 3);
  assert.equal((await reader.history({ scope: scope('work'), id: revised[0].id })).length, 2);
  assert.equal((await reader.vectorSearch({ scope: scope('work'), modelKey: semanticModelKey(semantic), vector: [1, 0.5, 0.25], minScore: 0.3 })).length, 0);
  await page.getByRole('button', { name: '补建语义索引', exact: true }).click();
  await page.getByText(/语义索引已处理：成功 2 条/).waitFor();
  if (options.artifacts) {
    await settings.locator('summary').first().click();
    if (await importing.getAttribute('open') !== null) await importing.locator('summary').click();
    await updatedTask.getByRole('button', { name: '查看修订历史', exact: true }).click();
    await page.locator('[data-memory-history]').getByText('候选烟测：部署前需要数据库备份', { exact: true }).waitFor();
    await page.screenshot({ path: path.join(options.artifacts, 'memory-revisions-light.png'), fullPage: true });
    await page.emulateMedia({ colorScheme: 'dark' }); await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(options.artifacts, 'memory-revisions-dark.png'), fullPage: true });
    await page.emulateMedia({ colorScheme: 'light' }); await settings.locator('summary').first().click();
  }
  await page.getByLabel('启用会话记忆', { exact: true }).uncheck();
  await page.getByRole('button', { name: '保存记忆设置', exact: true }).click();
  await page.getByText('记忆设置已保存。', { exact: true }).waitFor();
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).enabled, false);
  await page.reload();
  await page.getByRole('button', { name: '工作记忆 · 1 个空间', exact: true }).click();
  await page.locator('article').filter({ hasText: '工作烟测：SQLite 发布端口 7431' }).waitFor();
  assert.deepEqual(errors, []);
  const stats = await reader.stats(); assert.equal(stats.active, 4); assert.equal(stats.deleted, 1);
  report = { ok: true, verification: 'real-browser-http-sqlite', dshServices: 'synthetic-catalog-and-tool-registry', networkModelCalls: 0,
    cases: ['explicit-two-domain-bindings', 'enable-and-disable-persistence', 'extraction-opt-in-and-quotas', 'chinese-create-search', 'scope-isolation', 'pin-CAS', 'inline-confirm-delete', 'pending-excluded-from-recall', 'two-domain-candidate-approval', 'candidate-dismissal', 'revision-history', 'task-completion-and-date-filters', 'legacy-preview-commit-dedup', 'semantic-opt-in-and-local-fixture-index', 'inline-confirm-rebuild-indexes', 'sqlite-readback', 'browser-reload'],
    persisted: { active: stats.active, deleted: stats.deleted }, browserErrors: errors.length, requests: requests.length, syntheticEmbeddingRequests: embeddingRequests };
  if (options.artifacts) for (const file of ['memory-ui-failure.png', 'memory-ui-failure.html']) fs.rmSync(path.join(options.artifacts, file), { force: true });
} catch (error) {
  if (page && options.artifacts) {
    fs.mkdirSync(options.artifacts, { recursive: true });
    await page.screenshot({ path: path.join(options.artifacts, 'memory-ui-failure.png'), fullPage: true }).catch(() => {});
    fs.writeFileSync(path.join(options.artifacts, 'memory-ui-failure.html'), await page.content().catch(() => ''));
  }
  throw error;
} finally {
  await browser?.close();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  await reader?.close();
  for (const dispose of effects.reverse()) await dispose?.();
  priorHome === undefined ? delete process.env.DSH_HOME : (process.env.DSH_HOME = priorHome);
  priorProfile === undefined ? delete process.env.DSH_PROFILE : (process.env.DSH_PROFILE = priorProfile);
  fs.rmSync(home, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify({ ...report, temporaryDataRemoved: !fs.existsSync(home) }, null, 2) + '\n');
