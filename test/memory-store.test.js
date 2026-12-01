import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMemoryStore } from '../lib/memory/client.js';

const companion = { profile: 'synthetic-test', kind: 'companion', roleId: 'fish', principalId: 'owner-a', audience: 'local-owner', spaceId: 'companion-a' };
const work = { ...companion, kind: 'work', spaceId: 'project-a' };
const source = { sessionId: 'test-session', eventId: 'test-event', kind: 'user', excerpt: '合成测试原话' };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-store-test-'));
  const file = path.join(dir, 'memory.sqlite'); const stores = [];
  const open = options => { const store = createMemoryStore({ file, ...options }); stores.push(store); return store; };
  t.after(async () => { await Promise.allSettled(stores.map(store => store.close())); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, file, open };
}

test('真实 SQLite Worker 保存陪伴和工作中文；来源和事件时间独立保留，无关查询为空', async t => {
  const { open } = fixture(t), store = open();
  const tea = await store.remember({ scope: companion, sourceId: 'tea', source, text: '我喜欢茉莉花茶，周末想去海边散步。', kind: 'preference', occurredAt: '2024-06-01' });
  const project = await store.remember({ scope: work, sourceId: 'deployment', text: '部署前执行数据库迁移；Python开发接口使用SQLite数据库。', kind: 'task' });
  assert.deepEqual(tea.source, source); assert.equal(tea.occurredAt, '2024-06-01');
  assert.match(tea.recordedAt, /^\d{4}-\d{2}-\d{2}T/); assert.notEqual(tea.recordedAt.slice(0, 10), tea.occurredAt);
  assert.equal(project.occurredAt, null); assert.equal(project.revision, 1);
  assert.deepEqual((await store.search({ scope: companion, query: '茉莉花茶' })).map(row => row.id), [tea.id]);
  for (const query of ['数据库迁移', 'Python', 'SQLite', '开发接口']) {
    assert.deepEqual((await store.search({ scope: work, query })).map(row => row.id), [project.id]);
  }
  assert.deepEqual(await store.search({ scope: companion, query: '量子纠缠' }), []);
  assert.deepEqual(await store.search({ scope: work, query: '' }), []);
  assert.deepEqual(await store.search({ scope: work, query: '" ) OR * --' }), []);
  assert.deepEqual(await store.stats(), { schemaVersion: 3, tokenizerVersion: 1, active: 2, deleted: 0 });
});

test('技术符号不会被剥离为同一词；纯中文单字和全角拉丁文本可查', async t => {
  const store = fixture(t).open();
  const cpp = await store.remember({ scope: work, sourceId: 'cpp', text: 'C++编译任务尚未完成' });
  const cs = await store.remember({ scope: work, sourceId: 'cs', text: 'C#单元测试已经通过' });
  const full = await store.remember({ scope: work, sourceId: 'full', text: '使用Ｐｙｔｈｏｎ进行构建，目录 src/memory' });
  assert.deepEqual((await store.search({ scope: work, query: 'C++' })).map(row => row.id), [cpp.id]);
  assert.deepEqual((await store.search({ scope: work, query: 'C#' })).map(row => row.id), [cs.id]);
  assert.deepEqual((await store.search({ scope: work, query: 'python' })).map(row => row.id), [full.id]);
  assert.deepEqual((await store.search({ scope: work, query: 'memory' })).map(row => row.id), [full.id]);
  assert.deepEqual((await store.search({ scope: work, query: '译' })).map(row => row.id), [cpp.id]);
});

test('六个授权维度在 topK 之前隔离，禁止模型传入多余或缺失 scope 字段', async t => {
  const store = fixture(t).open();
  const own = await store.remember({ scope: companion, sourceId: 'own', text: '茉莉花茶是喜欢的饮料，也喜欢雨后的公园和海边散步。' });
  const variants = [
    { ...companion, profile: 'other-profile' }, { ...companion, kind: 'work' },
    { ...companion, roleId: 'other-role' }, { ...companion, principalId: 'other-person' },
    { ...companion, audience: 'public-group' }, { ...companion, spaceId: 'other-space' },
  ];
  for (const [index, scope] of variants.entries()) {
    for (let i = 0; i < 5; i++) await store.remember({ scope, sourceId: `outside-${index}-${i}`, text: '茉莉花茶' });
  }
  assert.deepEqual((await store.search({ scope: companion, query: '茉莉花茶', limit: 1 })).map(row => row.id), [own.id]);
  for (const scope of variants) assert.ok((await store.search({ scope, query: '茉莉花茶' })).every(row => row.id !== own.id));
  await assert.rejects(store.search({ scope: { ...companion, admin: true }, query: '茶' }), { code: 'MEMORY_INVALID_INPUT' });
  const missing = { ...companion }; delete missing.audience;
  await assert.rejects(store.remember({ scope: missing, sourceId: 'bad', text: '不能写入' }), { code: 'MEMORY_INVALID_INPUT' });
});

test('核心常驻独立于查询门槛；超出常驻数的事实仍参与普通检索且无跨库缓存', async t => {
  const store = fixture(t).open();
  const texts = ['喜欢茉莉花茶', '生日希望去海边', '工作项目使用容器部署'];
  const rows = [];
  for (const [i, text] of texts.entries()) rows.push(await store.remember({ scope: companion, sourceId: `pin-${i}`, text, pinned: true }));
  const empty = await store.recall({ scope: companion, query: '', coreLimit: 1 });
  assert.equal(empty.core.length, 1); assert.deepEqual(empty.matches, []);
  assert.equal(empty.coreTotal, 3); assert.equal(empty.coreOmitted, 2);
  const outsideCore = rows.find(row => row.id !== empty.core[0].id);
  const result = await store.recall({ scope: companion, query: outsideCore.text, coreLimit: 1 });
  assert.ok(result.matches.some(row => row.id === outsideCore.id));
  assert.ok(result.matches.every(row => row.id !== result.core[0].id));
  const other = await store.remember({ scope: work, sourceId: 'different', text: '喜欢桂花乌龙' });
  assert.deepEqual((await store.search({ scope: work, query: '桂花乌龙' })).map(row => row.id), [other.id]);
  assert.deepEqual(await store.search({ scope: companion, query: '桂花乌龙' }), []);
});

test('并发重放按来源幂等，冲突回滚；SQLite 和索引重启后保持一致', async t => {
  const { open } = fixture(t), store = open();
  const input = { scope: work, sourceId: 'same-event', text: '项目迁移已经完成', source };
  const repeated = await Promise.all(Array.from({ length: 20 }, () => store.remember(input)));
  assert.equal(new Set(repeated.map(row => row.id)).size, 1);
  const reordered = Object.fromEntries(Object.entries(work).reverse());
  assert.equal((await store.remember({ ...input, scope: reordered })).id, repeated[0].id);
  await assert.rejects(store.remember({ ...input, text: '冲突文本不应索引' }), { code: 'MEMORY_SOURCE_CONFLICT' });
  assert.deepEqual(await store.search({ scope: work, query: '冲突文本' }), []);
  await Promise.all(Array.from({ length: 10 }, (_, i) => store.remember({ scope: work, sourceId: `parallel-${i}`, text: `并发任务编号${i}` })));
  assert.equal((await store.stats()).active, 11);
  await store.close(); const reopened = open();
  assert.equal((await reopened.stats()).active, 11);
  assert.equal((await reopened.search({ scope: work, query: '项目迁移' }))[0].id, repeated[0].id);
  assert.equal((await reopened.rebuildIndex()).indexed, 11);
  assert.equal((await reopened.search({ scope: work, query: '并发任务', limit: 100 })).length, 10);
});

test('删除校验空间，清除正文和来源摘录，墓碑跨重启阻止来源复活', async t => {
  const { open, file } = fixture(t), store = open();
  const input = { scope: companion, sourceId: 'forget-source', text: '合成敏感偏好：喜欢芒果甜点', source, pinned: true };
  const saved = await store.remember(input);
  assert.equal((await store.forget({ scope: work, id: saved.id })).deleted, false);
  assert.equal((await store.search({ scope: companion, query: '芒果' })).length, 1);
  assert.deepEqual(await store.forget({ scope: companion, id: saved.id }), { id: saved.id, deleted: true });
  assert.deepEqual(await store.recall({ scope: companion, query: '芒果' }), { core: [], matches: [], coreTotal: 0, coreOmitted: 0 });
  await assert.rejects(store.remember(input), { code: 'MEMORY_SOURCE_DELETED' });
  await store.close();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tombstone = db.prepare('SELECT text,source_json,status,revision FROM memories WHERE id=?').get(saved.id);
    assert.equal(tombstone.text, ''); assert.equal(tombstone.source_json, 'null'); assert.equal(tombstone.status, 'deleted'); assert.equal(tombstone.revision, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memory_fts').get().count, 0);
  } finally { db.close(); }
  const reopened = open();
  await assert.rejects(reopened.remember(input), { code: 'MEMORY_SOURCE_DELETED' });
  assert.equal((await reopened.rebuildIndex()).indexed, 0);
  assert.deepEqual(await reopened.search({ scope: companion, query: '芒果' }), []);
});

test('会话身份变化永久阻断，改回旧 scope 或重启都不能重新绑定', async t => {
  const { open } = fixture(t), store = open(), key = { profile: companion.profile, sessionId: 'same-session' };
  assert.equal(await store.sessionBinding(key), null);
  assert.equal((await store.bindSession({ ...key, scope: companion })).blocked, false);
  assert.equal((await store.bindSession({ ...key, scope: { ...companion } })).blocked, false);
  const changed = await store.bindSession({ ...key, scope: work });
  assert.equal(changed.blocked, true); assert.deepEqual(changed.scope, companion);
  assert.equal((await store.bindSession({ ...key, scope: companion })).blocked, true);
  await store.close(); const reopened = open();
  assert.equal((await reopened.sessionBinding(key)).blocked, true);
  assert.equal((await reopened.bindSession({ ...key, scope: companion })).blocked, true);
  assert.equal((await reopened.bindSession({ ...key, sessionId: 'fresh-session', scope: work })).blocked, false);
  const unknown = { ...key, sessionId: 'unknown-route' };
  assert.equal((await reopened.blockSession(unknown)).blocked, true);
  assert.equal((await reopened.bindSession({ ...unknown, scope: companion })).blocked, true);
  const anotherProfile = { ...companion, profile: 'profile-b' };
  assert.equal((await reopened.bindSession({ ...key, profile: 'profile-b', scope: anotherProfile })).blocked, false);
  await assert.rejects(reopened.bindSession({ ...key, profile: 'profile-b', scope: companion }), { code: 'MEMORY_INVALID_INPUT' });
});

test('索引可从正文重建，错误日期及检索表达式不会破坏数据库', async t => {
  const { open, file } = fixture(t), store = open();
  const input = { scope: work, sourceId: 'source', text: '验证数据库备份恢复' };
  for (const occurredAt of ['昨天', '2024-02-30', '2024-13-01', '2024-01-01T25:00:00Z']) await assert.rejects(store.remember({ ...input, occurredAt }), { code: 'MEMORY_INVALID_INPUT' });
  await store.remember(input); await store.close();
  const db = new DatabaseSync(file); db.exec('DELETE FROM memory_fts'); db.close();
  const reopened = open(); assert.deepEqual(await reopened.search({ scope: work, query: '备份恢复' }), []);
  await reopened.rebuildIndex(); assert.equal((await reopened.search({ scope: work, query: '备份恢复' })).length, 1);
  await assert.rejects(reopened.search({ scope: work, query: '备份', limit: -1 }), { code: 'MEMORY_INVALID_INPUT' });
  assert.equal((await reopened.stats()).active, 1);
});

test('拒绝外部/未来版本数据库且不改原字节，Worker 启动失败可重复安全关闭', async t => {
  const { open, file } = fixture(t);
  const db = new DatabaseSync(file); db.exec('CREATE TABLE old_memory(value TEXT); INSERT INTO old_memory VALUES (\'untouched\')'); db.close();
  const before = fs.readFileSync(file), store = open();
  const failed = await Promise.allSettled([store.stats(), store.search({ scope: work, query: '迁移' })]);
  assert.ok(failed.every(result => result.status === 'rejected' && result.reason.code === 'MEMORY_FOREIGN_DATABASE'));
  await store.close(); await store.close(); assert.deepEqual(fs.readFileSync(file), before);
  fs.rmSync(file); const current = open(); await current.stats(); await current.close();
  const future = new DatabaseSync(file); future.exec('PRAGMA user_version=99'); future.close();
  const futureBytes = fs.readFileSync(file), unsupported = open();
  await assert.rejects(unsupported.stats(), { code: 'MEMORY_SCHEMA_VERSION' }); await unsupported.close();
  assert.deepEqual(fs.readFileSync(file), futureBytes);
});

test('close 排空已开始请求且幂等；关闭后拒绝新请求，不留下 Worker', async t => {
  const store = fixture(t).open();
  const writes = Array.from({ length: 8 }, (_, i) => store.remember({ scope: companion, sourceId: `shutdown-${i}`, text: '关闭前保存合成记录' }));
  const closing = store.close(); assert.equal(closing, store.close());
  assert.equal((await Promise.all(writes)).length, 8); await closing;
  await assert.rejects(store.stats(), { code: 'MEMORY_CLOSED' });
});

test('Worker 超时拒绝全部等待请求，主线程仍可执行且 close 可完成', { timeout: 10000 }, async t => {
  const { open, file } = fixture(t), store = open({ timeoutMs: 250 });
  await store.stats();
  const blocker = new DatabaseSync(file); blocker.exec('BEGIN IMMEDIATE');
  try {
    let mainThreadRan = false;
    const pending = Promise.allSettled([
      store.remember({ scope: work, sourceId: 'lock', text: '持锁超时测试数据' }), store.stats(),
    ]);
    setTimeout(() => { mainThreadRan = true; }, 20);
    const results = await pending;
    assert.equal(mainThreadRan, true);
    assert.ok(results.every(result => result.status === 'rejected' && result.reason.code === 'MEMORY_WORKER_TIMEOUT'));
  } finally { blocker.exec('ROLLBACK'); blocker.close(); }
  await store.close();
});

test('三条以上常驻不会被弱查询静默丢弃；超过显式预算返回溢出数量', async t => {
  const store = fixture(t).open(), rows = [];
  for (let i = 0; i < 4; i++) rows.push(await store.remember({ scope: companion, sourceId: `stable-${i}`, text: `常驻偏好编号stable${i}`, pinned: true }));
  for (const query of ['', '你好', '好的', '谢谢', '嗯']) {
    const result = await store.recall({ scope: companion, query });
    assert.equal(result.core.length, 4); assert.equal(result.coreTotal, 4); assert.equal(result.coreOmitted, 0);
    assert.deepEqual(new Set(result.core.map(row => row.id)), new Set(rows.map(row => row.id)));
    assert.deepEqual(result.matches, []);
  }
  for (let i = 4; i < 22; i++) rows.push(await store.remember({ scope: companion, sourceId: `stable-${i}`, text: `常驻偏好编号stable${i}`, pinned: true }));
  const limited = await store.recall({ scope: companion, query: '谢谢' });
  assert.equal(limited.core.length, 20); assert.equal(limited.coreTotal, 22); assert.equal(limited.coreOmitted, 2);
  const omitted = rows.find(row => !limited.core.some(included => included.id === row.id));
  const technicalKey = omitted.text.match(/stable\d+/)[0];
  assert.deepEqual((await store.search({ scope: companion, query: technicalKey })).map(row => row.id), [omitted.id]);
  const disabled = await store.recall({ scope: companion, query: technicalKey, coreLimit: 0 });
  assert.deepEqual(disabled.core, []); assert.equal(disabled.coreTotal, 22); assert.equal(disabled.coreOmitted, 22);
  assert.deepEqual(disabled.matches.map(row => row.id), [omitted.id]);
});

test('整句低信息问候不会命中历史寒暄，两类空间同样处理且保留具体查询', async t => {
  const store = fixture(t).open();
  for (const scope of [companion, work]) {
    await store.remember({ scope, sourceId: 'greeting', text: '你好，好的，谢谢，嗯，历史寒暄记录' });
    const useful = await store.remember({ scope, sourceId: 'useful', text: '茉莉花茶偏好与数据库迁移方案' });
    for (const query of ['你好', '好的', '谢谢', '嗯', '你好！', '您好，谢谢。', '好的，谢谢', '嗯嗯', '😊']) {
      assert.deepEqual(await store.search({ scope, query }), []);
    }
    for (const query of ['茉莉花茶', '数据库迁移']) assert.equal((await store.search({ scope, query }))[0].id, useful.id);
  }
});

test('陪伴与工作各六组关键词验收，查询命中自己的目标且排除另一空间', async t => {
  const store = fixture(t).open();
  const examples = [
    [companion, [
      ['喜欢茉莉花茶，不加糖。', '茉莉花茶'],
      ['周末约定去海边散步。', '海边散步'],
      ['生日想吃草莓蛋糕。', '草莓蛋糕'],
      ['天气转凉，记得带围巾。', '围巾'],
      ['收藏一本天文摄影画册。', '天文摄影'],
      ['睡前播放轻柔钢琴曲。', '钢琴曲'],
    ]],
    [work, [
      ['上线前执行数据库迁移。', '数据库迁移'],
      ['容器镜像需要离线打包。', '离线打包'],
      ['接口采用OAuth授权流程。', 'OAuth'],
      ['构建流程使用Python脚本。', 'Python'],
      ['定期检查磁盘剩余空间。', '磁盘'],
      ['实验记录保留原始谱图。', '原始谱图'],
    ]],
  ];
  const saved = [];
  for (const [scope, rows] of examples) {
    for (const [i, [text, query]] of rows.entries()) saved.push({ scope, query, record: await store.remember({ scope, sourceId: `balanced-${i}`, text }) });
  }
  for (const { scope, query, record } of saved) {
    assert.deepEqual((await store.search({ scope, query, limit: 3 })).map(row => row.id), [record.id]);
    const other = scope.kind === 'companion' ? work : companion;
    assert.deepEqual(await store.search({ scope: other, query }), []);
  }
});

test('多个 Worker 同时首次打开同一数据库，初始化和跨连接来源去重一致', async t => {
  const { open } = fixture(t), stores = Array.from({ length: 6 }, () => open());
  const input = { scope: work, sourceId: 'shared-first-open', text: '多个连接共同创建数据库的合成记录' };
  const records = await Promise.all(stores.map(store => store.remember(input)));
  assert.equal(new Set(records.map(row => row.id)).size, 1);
  assert.ok((await Promise.all(stores.map(store => store.stats()))).every(stats => stats.active === 1));
});

test('管理列表稳定分页、只列当前空间的有效记忆，并复用中文检索', async t => {
  const store = fixture(t).open();
  for (let i = 0; i < 29; i++) await store.remember({ scope: work, sourceId: `page-${i}`, text: i % 3 ? `工作事项编号${i}` : `数据库迁移编号${i}` });
  for (let i = 0; i < 3; i++) await store.remember({ scope: companion, sourceId: `private-${i}`, text: '数据库迁移仅本人陪伴空间' });
  const removed = await store.remember({ scope: work, sourceId: 'removed', text: '数据库迁移已经删除' });
  await store.forget({ scope: work, id: removed.id });
  const all = await store.list({ scope: work, limit: 100 });
  assert.equal(all.total, 29); assert.equal(all.records.length, 29); assert.equal(all.limit, 100); assert.equal(all.offset, 0);
  const expected = [...all.records].sort((a, b) => b.recordedAt.localeCompare(a.recordedAt) || a.id.localeCompare(b.id));
  assert.deepEqual(all.records.map(row => row.id), expected.map(row => row.id));
  const pages = [];
  for (const offset of [0, 11, 22]) {
    const page = await store.list({ scope: work, limit: 11, offset });
    assert.equal(page.total, 29); pages.push(...page.records);
  }
  assert.deepEqual(pages.map(row => row.id), all.records.map(row => row.id));
  assert.equal(new Set(pages.map(row => row.id)).size, 29);
  const query = await store.list({ scope: work, query: '数据库迁移', limit: 4, offset: 4 });
  assert.equal(query.total, 10); assert.equal(query.records.length, 4);
  assert.ok(query.records.every(row => row.text.startsWith('数据库迁移编号')));
  assert.deepEqual(await store.list({ scope: work, query: '你好' }), { records: [], total: 0, limit: 20, offset: 0 });
  assert.deepEqual(await store.list({ scope: work, limit: 0 }), { records: [], total: 29, limit: 0, offset: 0 });
  assert.deepEqual((await store.list({ scope: work, offset: 1000 })).records, []);
});

test('管理分页参数严格校验，NaN、无穷、字符串及小数不能退化为全库查询', async t => {
  const store = fixture(t).open();
  for (const limit of [NaN, Infinity, -1, 1.1, '20', null, 101]) await assert.rejects(store.list({ scope: work, limit }), { code: 'MEMORY_INVALID_INPUT' });
  for (const offset of [NaN, Infinity, -1, 1.1, '0', null, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(store.list({ scope: work, offset }), { code: 'MEMORY_INVALID_INPUT' });
  for (const query of [null, 42, []]) await assert.rejects(store.list({ scope: work, query }), { code: 'MEMORY_INVALID_INPUT' });
});

test('常驻设置按 revision 比较更新，并发只有一次成功，来源重放不会撤销管理改动', async t => {
  const { open } = fixture(t), store = open(), second = open();
  const input = { scope: companion, sourceId: 'pin-original', source, text: '陪伴偏好喜欢桂花茶', pinned: false };
  const original = await store.remember(input);
  const attempts = await Promise.allSettled([store, second].map(client => client.pin({ scope: companion, id: original.id, pinned: true, expectedRevision: 1 })));
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'MEMORY_CONFLICT');
  const updated = attempts.find(result => result.status === 'fulfilled').value;
  assert.equal(updated.pinned, true); assert.equal(updated.revision, 2); assert.equal(updated.contentHash, original.contentHash);
  assert.deepEqual(await store.remember(input), updated);
  assert.equal((await store.recall({ scope: companion, query: '' })).core[0].id, original.id);
  assert.equal((await store.search({ scope: companion, query: '桂花茶' }))[0].id, original.id);
  const unchanged = await store.pin({ scope: companion, id: original.id, pinned: true, expectedRevision: 2 });
  assert.equal(unchanged.revision, 3);
  await assert.rejects(store.pin({ scope: work, id: original.id, pinned: false, expectedRevision: 3 }), { code: 'MEMORY_NOT_FOUND' });
  await assert.rejects(store.pin({ scope: companion, id: 'unknown', pinned: false, expectedRevision: 3 }), { code: 'MEMORY_NOT_FOUND' });
  for (const expectedRevision of [undefined, null, NaN, 0, 1.5, '3']) await assert.rejects(store.pin({ scope: companion, id: original.id, pinned: false, expectedRevision }), { code: 'MEMORY_INVALID_INPUT' });
  await assert.rejects(store.pin({ scope: companion, id: original.id, pinned: 1, expectedRevision: 3 }), { code: 'MEMORY_INVALID_INPUT' });
  await assert.rejects(store.remember({ ...input, text: '不允许同来源覆盖新正文' }), { code: 'MEMORY_SOURCE_CONFLICT' });
});

test('带 revision 删除拒绝旧页面及已删条目，不带 revision 保持旧工具幂等行为', async t => {
  const store = fixture(t).open();
  const row = await store.remember({ scope: work, sourceId: 'delete-cas', text: '需要删除的合成工作记录' });
  await store.pin({ scope: work, id: row.id, pinned: true, expectedRevision: 1 });
  await assert.rejects(store.forget({ scope: work, id: row.id, expectedRevision: 1 }), { code: 'MEMORY_CONFLICT' });
  assert.equal((await store.list({ scope: work })).total, 1);
  await assert.rejects(store.forget({ scope: companion, id: row.id, expectedRevision: 2 }), { code: 'MEMORY_NOT_FOUND' });
  for (const expectedRevision of [NaN, null, 0, 2.5]) await assert.rejects(store.forget({ scope: work, id: row.id, expectedRevision }), { code: 'MEMORY_INVALID_INPUT' });
  assert.deepEqual(await store.forget({ scope: work, id: row.id, expectedRevision: 2 }), { id: row.id, deleted: true });
  await assert.rejects(store.forget({ scope: work, id: row.id, expectedRevision: 3 }), { code: 'MEMORY_CONFLICT' });
  await assert.rejects(store.pin({ scope: work, id: row.id, pinned: true, expectedRevision: 3 }), { code: 'MEMORY_CONFLICT' });
  assert.deepEqual(await store.forget({ scope: work, id: row.id }), { id: row.id, deleted: true });
  assert.deepEqual(await store.forget({ scope: work, id: 'unknown' }), { id: 'unknown', deleted: false });
  assert.equal((await store.list({ scope: work })).total, 0);
});

test('变更通知同步失效且与并发操作逐一对应，监听器异常和参数外部修改不影响写入', async t => {
  const store = fixture(t).open(), events = [];
  store.onChange(() => { throw new Error('a broken observer must not interrupt the write'); });
  store.onChange(async () => { throw new Error('async observer must not become an unhandled rejection'); });
  const unsubscribe = store.onChange(event => { assert.ok(Object.isFrozen(event)); assert.ok(Object.isFrozen(event.scope)); events.push(event); });
  const mutableScope = { ...work, profile: ` ${work.profile} ` };
  const first = store.remember({ scope: mutableScope, sourceId: 'event-a', text: '事件通知测试甲' });
  const second = store.remember({ scope: work, sourceId: 'event-b', text: '事件通知测试乙' });
  assert.equal(events.length, 2); assert.ok(events.every(event => event.phase === 'start'));
  assert.equal(events[0].scope.profile, work.profile); assert.notEqual(events[0].operationId, events[1].operationId);
  mutableScope.spaceId = 'changed-after-call';
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.scope.spaceId, work.spaceId); assert.equal(events.length, 4);
  for (const id of new Set(events.map(event => event.operationId))) assert.deepEqual(events.filter(event => event.operationId === id).map(event => event.phase), ['start', 'settled']);
  assert.equal(events.some(event => JSON.stringify(event).includes('事件通知测试')), false);
  await store.pin({ scope: work, id: a.id, pinned: true, expectedRevision: 1 });
  await assert.rejects(store.pin({ scope: work, id: a.id, pinned: false, expectedRevision: 1 }), { code: 'MEMORY_CONFLICT' });
  await store.forget({ scope: work, id: b.id });
  assert.equal(events.length, 10);
  await store.list({ scope: work }); await store.search({ scope: work, query: '事件' });
  assert.equal(events.length, 10);
  unsubscribe(); await store.forget({ scope: work, id: a.id }); assert.equal(events.length, 10);
  await store.close(); assert.throws(() => store.onChange(() => {}), { code: 'MEMORY_CLOSED' });
});

test('超时立即报错，但变更 settled 必须等故障 Worker 退出后才发出', { timeout: 10000 }, async t => {
  const { open, file } = fixture(t), store = open({ timeoutMs: 250 }), events = [];
  await store.stats(); store.onChange(event => events.push(event));
  const blocker = new DatabaseSync(file); blocker.exec('BEGIN IMMEDIATE');
  const started = Date.now();
  try {
    await assert.rejects(store.remember({ scope: work, sourceId: 'blocked-change', text: '持锁期间待确认写入' }), { code: 'MEMORY_WORKER_TIMEOUT' });
    assert.ok(Date.now() - started < 2000, 'the RPC deadline must not wait for the SQLite lock');
    assert.deepEqual(events.map(event => event.phase), ['start']);
  } finally { blocker.exec('ROLLBACK'); blocker.close(); }
  await store.close();
  assert.deepEqual(events.map(event => event.phase), ['start', 'settled']);
  assert.equal(events[0].operationId, events[1].operationId);
});

const extractedPreference = sessionId => ({ text: '我喜欢茉莉花茶', kind: 'preference', occurredAt: null,
  source: { sessionId, eventId: 'committed-user-message-1', kind: 'user', excerpt: '我喜欢茉莉花茶，晚上想喝一杯。' } });
async function extractionFixture(store, scope = companion, sourceId = 'synthetic-source-hash') {
  const sessionId = `extract-${scope.kind}-${scope.spaceId}`;
  await store.bindSession({ profile: scope.profile, sessionId, scope });
  const reservation = await store.reserveExtraction({ scope, sourceId, sourceSessionId: sessionId });
  return { sessionId, jobId: reservation.jobId, candidate: extractedPreference(sessionId) };
}

test('v1→v3 事务迁移保留记忆、索引、墓碑与会话阻断；并发打开只迁移一次', async t => {
  const { open, file } = fixture(t), store = open();
  const input = { scope: companion, sourceId: 'legacy-memory', text: '旧版保存的桂花茶偏好', source, pinned: true, occurredAt: '2023-02-01' };
  const saved = await store.remember(input);
  const deleted = await store.remember({ scope: work, sourceId: 'legacy-deleted', text: '旧版已删除内容' });
  await store.forget({ scope: work, id: deleted.id });
  const sessionKey = { profile: companion.profile, sessionId: 'legacy-session' };
  await store.bindSession({ ...sessionKey, scope: companion }); await store.blockSession(sessionKey);
  await store.close();
  // Removing only v2's new tables yields the exact persisted v1 layout. This
  // synthetic database exercises migration without reading any real memories.
  const legacy = new DatabaseSync(file);
  legacy.exec('DROP TABLE memory_embeddings; DROP TABLE embedding_models; DROP TABLE memory_revisions; ALTER TABLE memories DROP COLUMN task_status; DROP TABLE extraction_candidates; DROP TABLE extraction_jobs; PRAGMA user_version=1');
  const before = legacy.prepare('SELECT * FROM memories ORDER BY id').all();
  const oldFts = legacy.prepare('SELECT * FROM memory_fts ORDER BY id').all(); legacy.close();
  const a = open(), b = open(); await Promise.all([a.stats(), b.stats()]);
  assert.equal((await a.stats()).schemaVersion, 3);
  assert.deepEqual(await a.remember(input), saved);
  assert.deepEqual((await a.search({ scope: companion, query: '桂花茶' })).map(row => row.id), [saved.id]);
  assert.equal((await a.sessionBinding(sessionKey)).blocked, true);
  await assert.rejects(a.remember({ scope: work, sourceId: 'legacy-deleted', text: '旧版已删除内容' }), { code: 'MEMORY_SOURCE_DELETED' });
  await a.close(); await b.close();
  const migrated = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 3);
    const migratedRows = migrated.prepare('SELECT * FROM memories ORDER BY id').all().map(({ task_status, ...row }) => Object.assign(Object.create(null), row));
    assert.deepEqual(migratedRows, before);
    assert.deepEqual(migrated.prepare('SELECT * FROM memory_fts ORDER BY id').all(), oldFts);
    assert.equal(migrated.prepare('SELECT COUNT(*) AS count FROM extraction_candidates').get().count, 0);
  } finally { migrated.close(); }
});

test('迁移前拒绝部分损坏的 v1，失败迁移不会留下半套 v2 表', async t => {
  const { open, file } = fixture(t), store = open(); await store.stats(); await store.close();
  const legacy = new DatabaseSync(file);
  legacy.exec('DROP TABLE memory_embeddings; DROP TABLE embedding_models; DROP TABLE memory_revisions; ALTER TABLE memories DROP COLUMN task_status; DROP TABLE extraction_candidates; DROP TABLE extraction_jobs; PRAGMA user_version=1; DROP INDEX memory_scope; PRAGMA journal_mode=DELETE'); legacy.close();
  const bytes = fs.readFileSync(file), damaged = open();
  await assert.rejects(damaged.stats(), { code: 'MEMORY_SCHEMA_VERSION' }); await damaged.close();
  assert.deepEqual(fs.readFileSync(file), bytes);
  const conflict = new DatabaseSync(file);
  conflict.exec('CREATE INDEX memory_scope ON memories(scope_key,status,pinned,recorded_at); CREATE TABLE extraction_candidates(unexpected TEXT)'); conflict.close();
  const partial = open(); await assert.rejects(partial.stats()); await partial.close();
  const readback = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(readback.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(readback.prepare("SELECT 1 FROM sqlite_master WHERE name='extraction_jobs'").get(), undefined);
    assert.deepEqual(readback.prepare('PRAGMA table_info(extraction_candidates)').all().map(row => row.name), ['unexpected']);
  } finally { readback.close(); }
});

test('提取按空间和UTC日持久配额，失败取消也计数；重启不重跑同一来源', async t => {
  const { open, file } = fixture(t), store = open(), sessionId = 'quota-session';
  await store.bindSession({ profile: companion.profile, sessionId, scope: companion });
  const args = { scope: companion, sourceSessionId: sessionId, maxPerDay: 2 };
  const first = await store.reserveExtraction({ ...args, sourceId: 'job-a' });
  assert.equal(first.accepted, true); assert.equal(first.state, 'running'); assert.equal(first.quotaDay, new Date().toISOString().slice(0, 10));
  const duplicate = await store.reserveExtraction({ ...args, sourceId: 'job-a' });
  assert.equal(duplicate.accepted, false); assert.equal(duplicate.reason, 'duplicate'); assert.equal(duplicate.jobId, first.jobId);
  await store.finishExtraction({ scope: companion, jobId: first.jobId, state: 'failed', errorCode: 'MODEL_TIMEOUT' });
  const second = await store.reserveExtraction({ ...args, sourceId: 'job-b' });
  await store.finishExtraction({ scope: companion, jobId: second.jobId, state: 'cancelled', errorCode: 'DISABLED' });
  assert.deepEqual(await store.reserveExtraction({ ...args, sourceId: 'job-c' }), { accepted: false, jobId: null, reason: 'daily-limit' });
  await store.close(); const reopened = open();
  assert.equal((await reopened.reserveExtraction({ ...args, sourceId: 'job-a' })).reason, 'duplicate');
  assert.equal((await reopened.reserveExtraction({ ...args, sourceId: 'job-c' })).reason, 'daily-limit');
  // A different authorized space has an independent budget.
  await reopened.bindSession({ profile: work.profile, sessionId: 'work-quota-session', scope: work });
  assert.equal((await reopened.reserveExtraction({ scope: work, sourceSessionId: 'work-quota-session', sourceId: 'job-a', maxPerDay: 1 })).accepted, true);
  await reopened.close();
  const db = new DatabaseSync(file);
  db.prepare('UPDATE extraction_jobs SET quota_day=? WHERE source_id IN (?,?)').run('2000-01-01', 'job-a', 'job-b'); db.close();
  const newDay = open();
  assert.equal((await newDay.reserveExtraction({ ...args, sourceId: 'job-c' })).accepted, true);
  assert.equal((await newDay.reserveExtraction({ ...args, sourceId: 'job-a' })).reason, 'duplicate');
  for (const maxPerDay of [0, NaN, 101, 1.5, '2']) await assert.rejects(newDay.reserveExtraction({ ...args, sourceId: 'invalid', maxPerDay }), { code: 'MEMORY_INVALID_INPUT' });
});

test('候选只进入审核池不参与召回，来源证据必填；错误批次事务回滚', async t => {
  const store = fixture(t).open(), { sessionId, jobId, candidate } = await extractionFixture(store);
  const events = []; store.onChange(event => events.push(event));
  const badSources = [undefined, { ...candidate.source, excerpt: '' }, { ...candidate.source, kind: 'assistant' }, { ...candidate.source, eventId: '' }, { ...candidate.source, sessionId: 'another-session' }];
  for (const badSource of badSources) {
    await assert.rejects(store.finishExtraction({ scope: companion, jobId, state: 'completed', candidates: [candidate, { ...candidate, source: badSource }] }), { code: 'MEMORY_INVALID_INPUT' });
    assert.equal((await store.listCandidates({ scope: companion })).total, 0);
  }
  await assert.rejects(store.finishExtraction({ scope: companion, jobId, state: 'completed', candidates: Array(11).fill(candidate) }), { code: 'MEMORY_INVALID_INPUT' });
  await assert.rejects(store.finishExtraction({ scope: companion, jobId, state: 'completed', candidates: [{ ...candidate, text: '长'.repeat(2001) }] }), { code: 'MEMORY_INVALID_INPUT' });
  const finished = await store.finishExtraction({ scope: companion, jobId, state: 'completed', candidates: [candidate] });
  assert.equal(finished.state, 'completed'); assert.equal(finished.candidateCount, 1);
  assert.deepEqual(events, []);
  const pending = await store.listCandidates({ scope: companion });
  assert.equal(pending.total, 1); assert.equal(pending.candidates[0].source.sessionId, sessionId);
  assert.equal(pending.candidates[0].source.eventId, candidate.source.eventId);
  assert.equal(pending.candidates[0].source.excerpt, candidate.source.excerpt);
  assert.equal(pending.candidates[0].revision, 1);
  assert.deepEqual(await store.search({ scope: companion, query: '茉莉花茶' }), []);
  assert.equal((await store.recall({ scope: companion, query: '' })).coreTotal, 0);
  assert.equal((await store.rebuildIndex()).indexed, 0);
  assert.equal((await store.listCandidates({ scope: work })).total, 0);
  await assert.rejects(store.finishExtraction({ scope: work, jobId, state: 'completed', candidates: [] }), { code: 'MEMORY_NOT_FOUND' });
  await assert.rejects(store.finishExtraction({ scope: companion, jobId, state: 'completed', candidates: [candidate] }), { code: 'MEMORY_CONFLICT' });
  assert.equal((await store.listCandidates({ scope: companion })).total, 1);
});

test('审核原子CAS只接受一次，正式记忆保留证据且删除后不能由候选重放恢复', async t => {
  const { open, file } = fixture(t), store = open(), second = open();
  const { jobId, candidate } = await extractionFixture(store);
  await store.finishExtraction({ scope: companion, jobId, state: 'completed', candidates: [candidate] });
  const pending = (await store.listCandidates({ scope: companion })).candidates[0];
  await assert.rejects(store.reviewCandidate({ scope: work, id: pending.id, expectedRevision: 1, decision: 'accept' }), { code: 'MEMORY_NOT_FOUND' });
  const events = []; store.onChange(event => events.push(event));
  const attempts = await Promise.allSettled([store, second].map(client => client.reviewCandidate({ scope: companion, id: pending.id, expectedRevision: 1, decision: 'accept' })));
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'MEMORY_CONFLICT');
  assert.deepEqual(events.map(event => event.phase), ['start', 'settled']);
  const { memory, candidate: accepted } = attempts.find(result => result.status === 'fulfilled').value;
  assert.equal(memory.pinned, false); assert.equal(memory.sourceId, `candidate:${pending.id}`);
  assert.equal(memory.source.kind, 'reviewed-extraction'); assert.equal(memory.source.eventId, candidate.source.eventId);
  assert.equal(memory.source.excerpt, candidate.source.excerpt);
  assert.equal(accepted.status, 'accepted'); assert.equal(accepted.revision, 2); assert.equal(accepted.memoryId, memory.id);
  assert.equal(accepted.text, ''); assert.equal(accepted.source, null);
  assert.equal((await store.listCandidates({ scope: companion })).total, 0);
  assert.deepEqual((await store.search({ scope: companion, query: '茉莉花茶' })).map(row => row.id), [memory.id]);
  await store.forget({ scope: companion, id: memory.id, expectedRevision: 1 });
  await store.close(); await second.close(); const restarted = open();
  for (const expectedRevision of [1, 2]) await assert.rejects(restarted.reviewCandidate({ scope: companion, id: pending.id, expectedRevision, decision: 'accept' }), { code: 'MEMORY_CONFLICT' });
  await assert.rejects(restarted.remember({ scope: companion, sourceId: memory.sourceId, text: memory.text, kind: memory.kind, source: memory.source, pinned: false, occurredAt: memory.occurredAt }), { code: 'MEMORY_SOURCE_DELETED' });
  assert.deepEqual(await restarted.search({ scope: companion, query: '茉莉花茶' }), []);
  await restarted.close();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT text FROM extraction_candidates WHERE id=?').get(pending.id).text, '');
    assert.equal(db.prepare('SELECT source_json FROM extraction_candidates WHERE id=?').get(pending.id).source_json, 'null');
  } finally { db.close(); }
});

test('拒绝候选清正文与摘录留墓碑，非法状态、旧版本及跨空间不能更改', async t => {
  const store = fixture(t).open(), { jobId, candidate } = await extractionFixture(store, work);
  await store.finishExtraction({ scope: work, jobId, state: 'completed', candidates: [candidate] });
  const pending = (await store.listCandidates({ scope: work })).candidates[0];
  await assert.rejects(store.reviewCandidate({ scope: work, id: pending.id, expectedRevision: 2, decision: 'dismiss' }), { code: 'MEMORY_CONFLICT' });
  await assert.rejects(store.reviewCandidate({ scope: work, id: pending.id, expectedRevision: 1, decision: 'ignore' }), { code: 'MEMORY_INVALID_INPUT' });
  const result = await store.reviewCandidate({ scope: work, id: pending.id, expectedRevision: 1, decision: 'dismiss' });
  assert.equal(result.candidate.status, 'dismissed'); assert.equal(result.candidate.text, ''); assert.equal(result.candidate.source, null);
  assert.equal(result.memory, undefined); assert.equal(result.candidate.revision, 2);
  await assert.rejects(store.reviewCandidate({ scope: work, id: pending.id, expectedRevision: 2, decision: 'accept' }), { code: 'MEMORY_CONFLICT' });
  assert.deepEqual(await store.search({ scope: work, query: '茉莉花茶' }), []);
  for (const limit of [NaN, -1, 101]) await assert.rejects(store.listCandidates({ scope: work, limit }), { code: 'MEMORY_INVALID_INPUT' });
  await assert.rejects(store.listCandidates({ scope: work, offset: NaN }), { code: 'MEMORY_INVALID_INPUT' });
  await assert.rejects(store.listCandidates({ scope: work, status: 'accepted' }), { code: 'MEMORY_INVALID_INPUT' });
});

test('提取结束及候选审核重验会话fence，路由变化取消任务并禁止审核', async t => {
  const store = fixture(t).open();
  assert.deepEqual(await store.reserveExtraction({ scope: companion, sourceId: 'unbound', sourceSessionId: 'missing' }), { accepted: false, jobId: null, reason: 'session-blocked' });
  const first = await extractionFixture(store, companion, 'first');
  await store.blockSession({ profile: companion.profile, sessionId: first.sessionId });
  const cancelled = await store.finishExtraction({ scope: companion, jobId: first.jobId, state: 'completed', candidates: [first.candidate] });
  assert.equal(cancelled.state, 'cancelled'); assert.equal(cancelled.errorCode, 'SESSION_BLOCKED'); assert.equal(cancelled.candidateCount, 0);
  await assert.rejects(store.finishExtraction({ scope: companion, jobId: first.jobId, state: 'completed', candidates: [first.candidate] }), { code: 'MEMORY_CONFLICT' });
  assert.equal((await store.listCandidates({ scope: companion })).total, 0);
  const other = await extractionFixture(store, work, 'second');
  await store.finishExtraction({ scope: work, jobId: other.jobId, state: 'completed', candidates: [other.candidate] });
  const pending = (await store.listCandidates({ scope: work })).candidates[0];
  await store.bindSession({ profile: work.profile, sessionId: other.sessionId, scope: companion });
  for (const decision of ['accept', 'dismiss']) await assert.rejects(store.reviewCandidate({ scope: work, id: pending.id, expectedRevision: 1, decision }), { code: 'MEMORY_CONFLICT' });
  assert.equal((await store.stats()).active, 0);
});

test('运行任务不保存原始对话；finish只存预定义错误码，session-前缀规范化', async t => {
  const { open, file } = fixture(t), store = open();
  await store.bindSession({ profile: companion.profile, sessionId: 'normalized', scope: companion });
  const job = await store.reserveExtraction({ scope: companion, sourceId: 'one-way-source-hash', sourceSessionId: 'session-normalized' });
  assert.equal(job.sourceSessionId, 'normalized');
  await assert.rejects(store.finishExtraction({ scope: companion, jobId: job.jobId, state: 'failed', errorCode: '模型异常含私人原文' }), { code: 'MEMORY_INVALID_INPUT' });
  await store.close();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT * FROM extraction_jobs WHERE id=?').get(job.jobId);
    assert.equal(row.state, 'running'); assert.equal(row.error_code, null);
    assert.equal(Object.hasOwn(row, 'text'), false); assert.equal(Object.hasOwn(row, 'prompt'), false);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM extraction_candidates').get().count, 0);
  } finally { db.close(); }
});

test('v2→v3 保留候选和配额，旧任务初始化为open，迁移不编造历史版本', async t => {
  const { open, file } = fixture(t), store = open();
  const task = await store.remember({ scope: work, sourceId: 'v2-task', text: '旧版待执行的部署任务', kind: 'task' });
  const pinned = await store.pin({ scope: work, id: task.id, expectedRevision: 1, pinned: true });
  const { jobId, candidate } = await extractionFixture(store, work);
  await store.finishExtraction({ scope: work, jobId, state: 'completed', candidates: [candidate] });
  const beforeCandidates = await store.listCandidates({ scope: work }); await store.close();
  const legacy = new DatabaseSync(file);
  legacy.exec('DROP TABLE memory_embeddings; DROP TABLE embedding_models; DROP TABLE memory_revisions; ALTER TABLE memories DROP COLUMN task_status; PRAGMA user_version=2'); legacy.close();
  const reopened = open();
  assert.equal((await reopened.stats()).schemaVersion, 3);
  const current = (await reopened.list({ scope: work })).records[0];
  assert.equal(current.id, task.id); assert.equal(current.taskStatus, 'open'); assert.equal(current.revision, pinned.revision);
  assert.deepEqual(await reopened.listCandidates({ scope: work }), beforeCandidates);
  const history = await reopened.history({ scope: work, id: task.id });
  assert.equal(history.length, 1); assert.equal(history[0].revision, 2); assert.equal(history[0].changeKind, 'migration');
  const duplicate = await reopened.reserveExtraction({ scope: work, sourceId: 'synthetic-source-hash', sourceSessionId: candidate.source.sessionId });
  assert.equal(duplicate.accepted, false); assert.equal(duplicate.reason, 'duplicate');
});

test('修订保留证据与时间，当前检索立即更新；来源重放不覆盖新文本，CAS拒绝旧版本', async t => {
  const { open } = fixture(t), store = open(), second = open();
  const input = { scope: companion, sourceId: 'revise-source', text: '喜欢茉莉花茶', kind: 'preference', occurredAt: '2020-01-02', source };
  const original = await store.remember(input);
  const events = []; store.onChange(event => events.push(event));
  const attempts = await Promise.allSettled([store, second].map(client => client.revise({ scope: companion, id: original.id, expectedRevision: 1, text: '现在喜欢桂花乌龙', occurredAt: '2025-06-01' })));
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'MEMORY_CONFLICT');
  const revised = attempts.find(result => result.status === 'fulfilled').value;
  assert.equal(revised.revision, 2); assert.equal(revised.recordedAt, original.recordedAt);
  assert.equal(revised.source.kind, 'manual-revision'); assert.equal(revised.contentHash, original.contentHash);
  assert.deepEqual(events.map(event => event.phase), ['start', 'settled']);
  assert.deepEqual(await store.search({ scope: companion, query: '茉莉花茶' }), []);
  assert.deepEqual((await store.search({ scope: companion, query: '桂花乌龙' })).map(row => row.id), [original.id]);
  assert.deepEqual(await store.remember(input), revised);
  await store.pin({ scope: companion, id: original.id, expectedRevision: 2, pinned: true });
  const history = await store.history({ scope: companion, id: original.id });
  assert.deepEqual(history.map(row => row.revision), [3, 2, 1]);
  assert.deepEqual(history.map(row => row.changeKind), ['pin', 'revision', 'created']);
  assert.equal(history[2].text, original.text); assert.deepEqual(history[2].source, source);
  assert.equal(history[2].occurredAt, '2020-01-02'); assert.equal(history[1].occurredAt, '2025-06-01');
  assert.ok(history.every(row => Number.isFinite(Date.parse(row.changedAt))));
  await assert.rejects(store.history({ scope: work, id: original.id }), { code: 'MEMORY_NOT_FOUND' });
  await assert.rejects(store.revise({ scope: work, id: original.id, expectedRevision: 3, text: '不能跨空间改动' }), { code: 'MEMORY_NOT_FOUND' });
});

test('任务完成/取消不再默认召回，管理仍可检索；类型转换和发生日期筛选明确', async t => {
  const store = fixture(t).open();
  const task = await store.remember({ scope: work, sourceId: 'task-status', text: '执行数据库迁移', kind: 'task', pinned: true, occurredAt: '2024-05-06T18:30:00Z' });
  const unknown = await store.remember({ scope: work, sourceId: 'unknown-time', text: '发生日期未知的任务', kind: 'task' });
  assert.equal(task.taskStatus, 'open');
  assert.equal((await store.recall({ scope: work, query: '' })).core.length, 1);
  const done = await store.revise({ scope: work, id: task.id, expectedRevision: 1, taskStatus: 'done' });
  assert.deepEqual(await store.search({ scope: work, query: '数据库迁移' }), []);
  assert.equal((await store.recall({ scope: work, query: '数据库迁移' })).coreTotal, 0);
  assert.equal((await store.search({ scope: work, query: '数据库迁移', includeCompleted: true }))[0].id, task.id);
  assert.equal((await store.list({ scope: work, query: '数据库迁移' })).total, 1);
  assert.equal((await store.list({ scope: work, kind: 'task', taskStatus: 'done' })).records[0].id, task.id);
  assert.deepEqual((await store.list({ scope: work, occurredFrom: '2024-05-06', occurredTo: '2024-05-06' })).records.map(row => row.id), [task.id]);
  assert.equal((await store.list({ scope: work, occurredTo: '2024-05-05' })).total, 0);
  assert.equal((await store.list({ scope: work, taskStatus: 'open' })).records[0].id, unknown.id);
  for (const filters of [{ kind: 'fact', taskStatus: 'open' }, { occurredFrom: '2024-06-01', occurredTo: '2024-05-01' }, { occurredFrom: null }]) await assert.rejects(store.list({ scope: work, ...filters }), { code: 'MEMORY_INVALID_INPUT' });
  const cancelled = await store.revise({ scope: work, id: task.id, expectedRevision: done.revision, taskStatus: 'cancelled' });
  assert.equal((await store.list({ scope: work, taskStatus: 'cancelled' })).total, 1);
  const fact = await store.revise({ scope: work, id: task.id, expectedRevision: cancelled.revision, kind: 'fact' });
  assert.equal(fact.taskStatus, null); assert.equal((await store.search({ scope: work, query: '数据库迁移' }))[0].id, task.id);
  await assert.rejects(store.revise({ scope: work, id: fact.id, expectedRevision: fact.revision, taskStatus: 'done' }), { code: 'MEMORY_INVALID_INPUT' });
  const reopened = await store.revise({ scope: work, id: fact.id, expectedRevision: fact.revision, kind: 'task' });
  assert.equal(reopened.taskStatus, 'open');
});

test('删除同时清除历史正文证据与所有模型向量，迟到修订和向量写回不能复活', async t => {
  const { open, file } = fixture(t), store = open();
  const original = await store.remember({ scope: companion, sourceId: 'delete-every-copy', text: '只属于测试的秘密偏好', source });
  await store.putEmbedding({ scope: companion, id: original.id, expectedRevision: 1, modelKey: 'model-a', vector: [1, 0] });
  const revised = await store.revise({ scope: companion, id: original.id, expectedRevision: 1, text: '更新后的秘密偏好' });
  assert.deepEqual(await store.vectorSearch({ scope: companion, modelKey: 'model-a', vector: [1, 0] }), []);
  await store.putEmbedding({ scope: companion, id: original.id, expectedRevision: revised.revision, modelKey: 'model-a', vector: [1, 0] });
  await store.putEmbedding({ scope: companion, id: original.id, expectedRevision: revised.revision, modelKey: 'model-b', vector: [1, 0, 0] });
  await store.forget({ scope: companion, id: original.id, expectedRevision: revised.revision });
  assert.ok((await store.history({ scope: companion, id: original.id })).every(row => row.text === '' && row.source === null && row.status === 'deleted'));
  await assert.rejects(store.putEmbedding({ scope: companion, id: original.id, expectedRevision: revised.revision, modelKey: 'model-a', vector: [1, 0] }), { code: 'MEMORY_CONFLICT' });
  await assert.rejects(store.revise({ scope: companion, id: original.id, expectedRevision: revised.revision, text: '不能恢复' }), { code: 'MEMORY_CONFLICT' });
  await store.close();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memory_embeddings').get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_revisions WHERE text!='' OR source_json!='null'").get().count, 0);
  } finally { db.close(); }
});

test('向量按scope和模型先隔离再排序，模型维度固定，索引写入不触发正文变更', async t => {
  const store = fixture(t).open(), events = [];
  const a = await store.remember({ scope: companion, sourceId: 'vec-a', text: '陪伴偏好甲' });
  const b = await store.remember({ scope: companion, sourceId: 'vec-b', text: '陪伴偏好乙' });
  const other = await store.remember({ scope: work, sourceId: 'vec-work', text: '工作内容' });
  store.onChange(event => events.push(event));
  await store.putEmbedding({ scope: companion, id: a.id, expectedRevision: 1, modelKey: 'semantic-a', vector: [3, 4] });
  await store.putEmbedding({ scope: companion, id: b.id, expectedRevision: 1, modelKey: 'semantic-a', vector: [-1, 0] });
  await store.putEmbedding({ scope: work, id: other.id, expectedRevision: 1, modelKey: 'semantic-a', vector: [1, 0] });
  await store.putEmbedding({ scope: companion, id: b.id, expectedRevision: 1, modelKey: 'semantic-b', vector: [1, 0, 0] });
  assert.deepEqual(events, []);
  const nearest = await store.vectorSearch({ scope: companion, modelKey: 'semantic-a', vector: [1, 0], limit: 1 });
  assert.equal(nearest.length, 1); assert.equal(nearest[0].id, a.id); assert.equal(nearest[0].revision, 1);
  assert.ok(Math.abs(nearest[0].semanticScore - 0.6) < 1e-6); assert.deepEqual(nearest[0].scope, companion);
  assert.deepEqual(await store.vectorSearch({ scope: companion, modelKey: 'unknown', vector: [1, 0] }), []);
  assert.deepEqual((await store.vectorSearch({ scope: companion, modelKey: 'semantic-b', vector: [1, 0, 0] })).map(row => row.id), [b.id]);
  assert.deepEqual(await store.embeddingCandidates({ scope: companion, modelKey: 'semantic-a' }), []);
  assert.equal((await store.embeddingCandidates({ scope: companion, modelKey: 'semantic-b' }))[0].id, a.id);
  assert.equal((await store.embeddingCandidates({ scope: companion, modelKey: 'fresh-model', limit: 200 })).length, 2);
  for (const limit of [201, NaN, -1, 1.5]) await assert.rejects(store.embeddingCandidates({ scope: companion, modelKey: 'fresh-model', limit }), { code: 'MEMORY_INVALID_INPUT' });
  await assert.rejects(store.putEmbedding({ scope: companion, id: a.id, expectedRevision: 1, modelKey: 'semantic-a', vector: [1, 0, 0] }), { code: 'MEMORY_VECTOR_DIMENSION' });
  await assert.rejects(store.putEmbedding({ scope: work, id: a.id, expectedRevision: 1, modelKey: 'semantic-a', vector: [1, 0] }), { code: 'MEMORY_NOT_FOUND' });
  await assert.rejects(store.vectorSearch({ scope: work, modelKey: 'semantic-a', vector: [1, 0, 0] }), { code: 'MEMORY_VECTOR_DIMENSION' });
  const revised = await store.revise({ scope: companion, id: a.id, expectedRevision: 1, text: '陪伴偏好甲已修订' });
  assert.deepEqual((await store.embeddingCandidates({ scope: companion, modelKey: 'semantic-a' })).map(row => row.id), [a.id]);
  await assert.rejects(store.putEmbedding({ scope: companion, id: a.id, expectedRevision: 1, modelKey: 'semantic-a', vector: [1, 0] }), { code: 'MEMORY_CONFLICT' });
  await store.putEmbedding({ scope: companion, id: a.id, expectedRevision: revised.revision, modelKey: 'semantic-a', vector: [1e300, 0] });
  assert.equal((await store.vectorSearch({ scope: companion, modelKey: 'semantic-a', vector: [Number.MIN_VALUE, 0] }))[0].semanticScore, 1);
});

test('向量数值/大小边界、任务过滤及过量扫描明确降级，关键词仍可用', async t => {
  const { open, file } = fixture(t), store = open();
  const task = await store.remember({ scope: work, sourceId: 'vector-task', text: '关键词仍然可用', kind: 'task' });
  for (const vector of [[], [0, 0], [NaN, 1], [Infinity], ['1'], Array(4097).fill(1)]) await assert.rejects(store.putEmbedding({ scope: work, id: task.id, expectedRevision: 1, modelKey: 'limits', vector }), { code: 'MEMORY_INVALID_INPUT' });
  await store.putEmbedding({ scope: work, id: task.id, expectedRevision: 1, modelKey: 'limits', vector: [1] });
  await assert.rejects(store.vectorSearch({ scope: work, modelKey: 'limits', vector: [1], minScore: NaN }), { code: 'MEMORY_INVALID_INPUT' });
  await store.revise({ scope: work, id: task.id, expectedRevision: 1, taskStatus: 'done' });
  assert.deepEqual(await store.embeddingCandidates({ scope: work, modelKey: 'limits' }), []);
  assert.deepEqual(await store.vectorSearch({ scope: work, modelKey: 'limits', vector: [1] }), []);
  const sourceRows = Array.from({ length: 245 }, (_, i) => ({ externalId: `budget-${i}`, text: '预算上限测试的关键词记录' }));
  await store.importRecords({ scope: work, sourceKey: 'vector-budget', records: sourceRows.slice(0, 200) });
  await store.importRecords({ scope: work, sourceKey: 'vector-budget', records: sourceRows.slice(200) }); await store.close();
  const db = new DatabaseSync(file), vector = Buffer.alloc(4096 * 4); vector.writeFloatLE(1, 0);
  db.exec('BEGIN IMMEDIATE'); db.prepare('INSERT INTO embedding_models VALUES (?,?)').run('large-budget', 4096);
  const rows = db.prepare("SELECT id,scope_key,revision FROM memories WHERE kind!='task'").all();
  const insert = db.prepare('INSERT INTO memory_embeddings VALUES (?,?,?,?,?,?)');
  for (const row of rows) insert.run(row.id, row.scope_key, 'large-budget', row.revision, 4096, vector);
  db.exec('COMMIT'); db.close();
  const reopened = open();
  await assert.rejects(reopened.vectorSearch({ scope: work, modelKey: 'large-budget', vector: Array(4096).fill(1) }), { code: 'MEMORY_VECTOR_LIMIT' });
  assert.ok((await reopened.search({ scope: work, query: '关键词记录' })).length > 0);
});

test('批量导入来源稳定且整批事务，重放保留人工修订，删除来源不能复活', async t => {
  const { open } = fixture(t), store = open(), events = []; store.onChange(event => events.push(event));
  const records = [
    { externalId: 'old-a', text: '旧版喜欢茉莉花茶', kind: 'preference', source: { ...source, recordedAt: '2020-01-01' } },
    { externalId: 'old-b', text: '旧版工作迁移约定', kind: 'task', occurredAt: '2024-02-03' },
  ];
  const args = { scope: work, sourceKey: 'legacy-fixture', records };
  const imported = await store.importRecords(args);
  assert.equal(imported.imported, 2); assert.equal(imported.duplicates, 0); assert.equal(imported.records.length, 2);
  assert.match(imported.records[0].sourceId, /^import:[a-f0-9]{64}$/);
  assert.equal(imported.records[0].source.recordedAt, '2020-01-01'); assert.equal(imported.records[0].occurredAt, null);
  assert.equal(imported.records[1].taskStatus, 'open');
  assert.deepEqual(events.map(event => event.phase), ['start', 'settled']);
  const revised = await store.revise({ scope: work, id: imported.records[0].id, expectedRevision: 1, text: '人工已改为桂花乌龙' });
  const replayed = await store.importRecords(args);
  assert.equal(replayed.imported, 0); assert.equal(replayed.duplicates, 2); assert.deepEqual(replayed.records[0], revised);
  await assert.rejects(store.importRecords({ ...args, records: [{ externalId: 'new-before-conflict', text: '批次前半不能留下' }, { ...records[0], text: '同来源被悄悄改了' }] }), { code: 'MEMORY_SOURCE_CONFLICT' });
  assert.deepEqual(await store.search({ scope: work, query: '批次前半' }), []);
  assert.equal((await store.list({ scope: work })).total, 2);
  await store.forget({ scope: work, id: revised.id, expectedRevision: revised.revision });
  await assert.rejects(store.importRecords(args), { code: 'MEMORY_SOURCE_DELETED' });
  await store.close(); const reopened = open();
  await assert.rejects(reopened.importRecords(args), { code: 'MEMORY_SOURCE_DELETED' });
  assert.equal((await reopened.importRecords({ ...args, scope: companion })).imported, 2);
  await assert.rejects(reopened.importRecords({ ...args, records: Array(201).fill(records[0]) }), { code: 'MEMORY_INVALID_INPUT' });
  await assert.rejects(reopened.importRecords({ ...args, records: [{ externalId: 'bad-source', text: '测试', source: { ...source, recordedAt: '昨天' } }] }), { code: 'MEMORY_INVALID_INPUT' });
});

test('显式重建只更新所选空间，历史及墓碑不入索引，其他空间和共享模型维度不变', async t => {
  const store = fixture(t).open();
  const old = await store.remember({ scope: companion, sourceId: 'rebuild-old', text: '旧版茉莉花茶偏好' });
  const current = await store.revise({ scope: companion, id: old.id, expectedRevision: 1, text: '新版桂花乌龙偏好' });
  const removed = await store.remember({ scope: companion, sourceId: 'rebuild-deleted', text: '已删除的桃子奶茶' });
  await store.forget({ scope: companion, id: removed.id });
  const other = await store.remember({ scope: work, sourceId: 'rebuild-other', text: '另一工作空间的部署任务' });
  await store.putEmbedding({ scope: companion, id: current.id, expectedRevision: current.revision, modelKey: 'private-tag', vector: [1, 0, 0] });
  await store.putEmbedding({ scope: companion, id: current.id, expectedRevision: current.revision, modelKey: 'shared-tag', vector: [1, 0] });
  await store.putEmbedding({ scope: work, id: other.id, expectedRevision: 1, modelKey: 'shared-tag', vector: [1, 0] });
  const events = []; store.onChange(event => events.push(event));
  const rebuilt = await store.rebuildIndexes({ scope: companion });
  assert.equal(rebuilt.records, 1); assert.equal(rebuilt.removedEmbeddings, 2); assert.equal(rebuilt.removedModels, 1);
  assert.deepEqual(events.map(event => event.phase), ['start', 'settled']);
  assert.deepEqual(await store.search({ scope: companion, query: '茉莉花茶' }), []);
  assert.deepEqual(await store.search({ scope: companion, query: '桃子奶茶' }), []);
  assert.equal((await store.search({ scope: companion, query: '桂花乌龙' }))[0].id, current.id);
  assert.equal((await store.search({ scope: work, query: '部署任务' }))[0].id, other.id);
  assert.deepEqual(await store.vectorSearch({ scope: companion, modelKey: 'shared-tag', vector: [1, 0] }), []);
  assert.equal((await store.vectorSearch({ scope: work, modelKey: 'shared-tag', vector: [1, 0] }))[0].id, other.id);
  await store.putEmbedding({ scope: companion, id: current.id, expectedRevision: current.revision, modelKey: 'private-tag', vector: [1, 0, 0, 0] });
  await assert.rejects(store.putEmbedding({ scope: companion, id: current.id, expectedRevision: current.revision, modelKey: 'shared-tag', vector: [1, 0, 0] }), { code: 'MEMORY_VECTOR_DIMENSION' });
});
