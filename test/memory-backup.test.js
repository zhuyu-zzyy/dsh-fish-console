import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { cleanMemoryConfig } from '../lib/memory/config.js';
import { openMemoryDatabase } from '../lib/memory/store.js';
import { grantScope, openSessionPolicy } from '../lib/memory/session-policy.js';
import { openCompanionPreferences, parseConfirmation } from '../lib/memory/companion.js';
import { createBackupService } from '../lib/memory-backup/service.js';
import { canonical, sha, unpack } from '../lib/memory-backup/format.js';
import { seal, unseal } from '../lib/memory-backup/encryption.js';

const password = '合成测试密码_只用于测试',
  hash = (v) => sha(JSON.stringify(v));
function device(t, profile, beforeFirstOpen) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-backup-test-')));
  const file = path.join(dir, 'memory.sqlite'),
    config = path.join(dir, 'config.json');
  const home = profile + '-home',
    other = profile + '-other';
  const grant = (sessionId) => ({
    sessionId,
    workspace: dir,
    kind: 'companion',
    roleId: 'fish',
    principalId: '本人',
    spaceId: '日常',
  });
  const scope = grantScope(profile, grant(home)),
    space = hash(scope),
    allowed = new Set([home, other]);
  let store,
    policy,
    prefs,
    service,
    clock = Date.now();
  const start = () => {
    store = openMemoryDatabase({ file, deferPostingsOnOpen: true });
    policy = openSessionPolicy(file, profile, config);
    const prior = policy.refresh();
    if (!prior.enabled)
      policy.save(
        prior,
        cleanMemoryConfig({ version: 1, enabled: true, bindings: [grant(home), grant(other)], companionEnabled: true })
      );
    if (beforeFirstOpen) {
      const db = new DatabaseSync(file);
      try {
        beforeFirstOpen(db, scope);
      } finally {
        db.close();
        beforeFirstOpen = null;
      }
    }
    prefs = openCompanionPreferences(file, profile);
    service = createBackupService({
      now: () => clock,
      spaces: () => [{ id: space }],
      changed() {},
      context: async (id) => {
        assert.equal(id, space);
        const guard = () => {
          policy.admit(scope, home);
        };
        guard();
        return {
          scope,
          space,
          sid: home,
          main: true,
          allowed,
          guard,
          backup: prefs.backup,
          history: prefs.backup.history,
          stamp: space,
          revision: () => prefs.editRevision(scope),
        };
      },
    });
  };
  const stop = () => {
    service.close();
    prefs.close();
    policy.close();
    store.close();
  };
  start();
  t.after(() => {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    file,
    home,
    other,
    scope,
    space,
    allowed,
    get prefs() {
      return prefs;
    },
    get service() {
      return service;
    },
    restart() {
      stop();
      start();
    },
    advance(days) {
      clock += days * 86400000;
    },
    confirm(text, writer = home, targets = []) {
      const action = parseConfirmation(text);
      assert.ok(action, text);
      const draft = {
        action,
        proof: hash(text),
        source: randomUUID(),
        writer,
        epoch: prefs.eligible(scope, writer),
        key: space,
        editRevision: prefs.editRevision(scope),
        token: randomUUID(),
        target: targets[0]?.value,
      };
      return prefs.commitConfirmation(
        scope,
        writer,
        draft,
        text,
        randomUUID(),
        targets.map((row) => row.id)
      ).ids[0];
    },
    read(writer = home) {
      return prefs.read(scope, writer);
    },
    revoke(sid) {
      const previous = policy.refresh();
      policy.save(previous, { ...previous, bindings: previous.bindings.filter((b) => b.sessionId !== sid) });
    },
    api(action, body = {}) {
      return service.action(action, { space, password, ...body });
    },
    async backup() {
      return (await this.api('export')).data;
    },
    async import(data, mode = 'merge', decisions = {}) {
      const b = { data, mode },
        preview = await this.api('preview', b);
      return this.api('restore', { ...b, ticket: preview.ticket, decisions, confirm: true });
    },
  };
}
const clear = async (data) => unpack((await unseal(Buffer.from(data, 'base64'), password)).parts);

test('两设备逐条保留内容、证据、分类和时间，重复导入、重启与非主对话隔离', async (t) => {
  const a = device(t, 'A'),
    b = device(t, 'B');
  a.confirm('记住我喜欢绿茶，我喜欢摄影');
  a.confirm('新增记忆 生活习惯 饭后散步');
  const captured = await a.backup(),
    before = await clear(captured);
  assert.equal(before.records.length, 3);
  for (const r of before.records) {
    assert.ok(r.createdAt);
    assert.equal(r.updatedAt, r.createdAt);
  }
  assert.equal(Buffer.from(captured, 'base64').includes(Buffer.from('绿茶')), false);
  const added = await b.import(captured, 'full');
  assert.equal(added.counts.add, 3);
  const after = await clear(await b.backup());
  assert.deepEqual(after.records, before.records);
  assert.equal(after.instanceId, before.instanceId);
  assert.equal(b.read().length, 3);
  assert.equal(b.read(b.other).length, 0);
  assert.ok(b.read().every((r) => r.archived && r.sourceWriter === a.home && r.writer === b.home));
  await assert.rejects(b.api('preview', { data: captured, mode: 'full' }), /空的目标/);
  assert.equal((await b.import(captured)).counts.same, 3);
  b.restart();
  assert.deepEqual((await clear(await b.backup())).records, before.records);
  assert.equal(b.read().length, 3);
});

test('未经授权的来源、工作与候选数据、已撤销会话及删除正文均隔离', async (t) => {
  const a = device(t, 'A', (db, scope) => {
      const key = hash(scope),
        raw = JSON.stringify(scope),
        date = new Date().toISOString();
      db.prepare('INSERT INTO extraction_jobs VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
        'job',
        key,
        raw,
        'msg',
        'ungranted',
        '2026-12-02',
        'completed',
        date,
        date,
        null,
        1
      );
      db.prepare('INSERT INTO extraction_candidates VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
        'candidate',
        key,
        raw,
        'job',
        '{}',
        '仅候选_合成样本',
        'fact',
        null,
        date,
        1,
        'pending',
        null
      );
      const work = grantScope('A', { ...scope, kind: 'work' });
      db.prepare(
        `INSERT INTO memories (id,scope_key,scope_json,source_id,source_json,text,kind,pinned,recorded_at,revision,status,content_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        'work-id',
        hash(work),
        JSON.stringify(work),
        'work-source',
        '{}',
        '仅工作_合成样本',
        'fact',
        0,
        date,
        1,
        'active',
        'test'
      );
      db.prepare('INSERT INTO memory_meta VALUES (?,?)').run('unrelated-credential-test', '仅凭证_合成样本');
    }),
    b = device(t, 'B');
  a.confirm('新增记忆 饮食偏好 绿茶');
  a.confirm('新增记忆 兴趣爱好 摄影', a.other);
  const original = await a.backup();
  assert.doesNotMatch(
    JSON.stringify((await unseal(Buffer.from(original, 'base64'), password)).parts),
    /仅(?:候选|工作|凭证)_合成样本/
  );
  a.allowed.delete(a.other);
  assert.deepEqual(
    (await clear(await a.backup())).records.map((r) => r.value),
    ['绿茶']
  );
  a.revoke(a.other);
  a.allowed.add(a.other);
  assert.deepEqual(
    (await clear(await a.backup())).records.map((r) => r.value),
    ['绿茶']
  );
  const denied = await a.api('preview', { data: original, mode: 'overwrite' });
  assert.equal(denied.counts.withheld, 1);
  assert.ok(!JSON.stringify(denied).includes('摄影'));
  await b.import(original);
  const forgotten = b.read().find((r) => r.value === '摄影');
  assert.equal(b.prefs.forget(b.scope, b.home, forgotten.id), 1);
  const deleted = await clear(await b.backup());
  assert.equal(deleted.deleted.length, 1);
  assert.deepEqual(Object.keys(deleted.deleted[0]).sort(), ['deletedAt', 'id', 'version']);
  assert.ok(!JSON.stringify(deleted).includes('摄影'));
  assert.equal((await b.import(original)).counts.protected, 1);
  assert.deepEqual(
    b.read().map((r) => r.value),
    ['绿茶']
  );
});

test('并发修改由本人选择，预览后发生变化必须重新校验；跨设备删除优先', async (t) => {
  const a = device(t, 'A'),
    b = device(t, 'B');
  const id = a.confirm('新增记忆 兴趣爱好 摄影');
  await b.import(await a.backup());
  a.confirm('修改记忆 ' + id + ' 兴趣爱好 阅读', a.home, a.read());
  b.confirm('修改记忆 ' + id + ' 兴趣爱好 烘焙', b.home, b.read());
  const data = await a.backup(),
    preview = await b.api('preview', { data, mode: 'merge' });
  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.conflicts[0].id, id);
  assert.equal(preview.conflicts[0].incoming.version, 2);
  assert.equal(preview.conflicts[0].local.version, 2);
  await assert.rejects(
    b.api('restore', { data, mode: 'merge', ticket: preview.ticket, confirm: true, decisions: {} }),
    /逐条/
  );
  b.confirm('新增记忆 饮食偏好 苹果');
  await assert.rejects(
    b.api('restore', { data, mode: 'merge', ticket: preview.ticket, confirm: true, decisions: { [id]: 'incoming' } }),
    /重新预览/
  );
  await b.import(data, 'merge', { [id]: 'local' });
  assert.ok(b.read().some((r) => r.value === '烘焙'));
  await b.import(data, 'merge', { [id]: 'incoming' });
  assert.ok(b.read().some((r) => r.value === '阅读'));
  a.prefs.forget(a.scope, a.home, a.read()[0].id);
  await b.import(await a.backup());
  assert.deepEqual(
    b.read().map((r) => r.value),
    ['苹果']
  );
});

test('错误密码、破损、未知文件版本、校验破坏与伪造证据在写入前被拒绝；v1 迁移', async (t) => {
  const a = device(t, 'A'),
    b = device(t, 'B');
  a.confirm('新增记忆 兴趣爱好 阅读');
  const data = await a.backup(),
    bytes = Buffer.from(data, 'base64');
  const input = { data, mode: 'full' };
  await assert.rejects(b.api('preview', { ...input, password: '错误密码' }), /密码/);
  const damaged = Buffer.from(bytes);
  damaged[damaged.length - 18] ^= 1;
  await assert.rejects(b.api('preview', { ...input, data: damaged.toString('base64') }), /损坏/);
  const { parts, recipient } = await unseal(bytes, password);
  const make = (edit, fix = true) => {
    const n = structuredClone(parts);
    edit(n);
    if (fix) for (const k of Object.keys(n['integrity.json'])) n['integrity.json'][k] = sha(canonical(n[k]));
    return seal(n, recipient).toString('base64');
  };
  const bad = make((n) => {
    n['memory/memories.json'][0].value = '摄影';
  }, false);
  await assert.rejects(b.api('preview', { ...input, data: bad }), /分项校验/);
  await assert.rejects(
    b.api('preview', {
      ...input,
      data: make((n) => {
        n['memory/sources.json'][0].confirmation = 'different';
      }),
    }),
    /证据/
  );
  await assert.rejects(
    b.api('preview', {
      ...input,
      data: make((n) => {
        n['manifest.json'].version = 99;
      }),
    }),
    /版本/
  );
  assert.deepEqual(b.read(), []);
  const old = make((n) => {
    n['manifest.json'].version = 1;
    delete n['manifest.json'].instanceId;
    for (const r of n['memory/memories.json']) {
      r.category = r.kind;
      delete r.kind;
      delete r.updatedAt;
    }
  });
  await b.import(old, 'full');
  const row = (await clear(await b.backup())).records[0];
  assert.equal(row.value, '阅读');
  assert.equal(row.updatedAt, null);
  assert.equal(row.kind, 'hobby');
});

test('覆盖前产生可独立恢复的加密回滚文件，事务中途失败保留已有数据', async (t) => {
  const a = device(t, 'A'),
    b = device(t, 'B');
  a.confirm('新增记忆 兴趣爱好 摄影');
  a.confirm('新增记忆 饮食偏好 绿茶');
  b.confirm('新增记忆 生活习惯 早起');
  const data = await a.backup(),
    before = await clear(await b.backup());
  const db = new DatabaseSync(b.file);
  t.after(() => db.close());
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON fish_backup_imported WHEN (SELECT count(*) FROM fish_backup_imported)>0
    BEGIN SELECT RAISE(ABORT,'synthetic failure halfway'); END;`);
  await assert.rejects(b.import(data, 'overwrite'), /synthetic failure/);
  assert.deepEqual((await clear(await b.backup())).records, before.records);
  db.exec('DROP TRIGGER fail_second');
  const result = await b.import(data, 'overwrite');
  assert.ok(result.rollback.id);
  const restoreFile = { historyId: result.rollback.id, mode: 'overwrite' };
  const prev = await b.api('preview', restoreFile);
  await b.api('restore', { ...restoreFile, ticket: prev.ticket, confirm: true, decisions: {} });
  assert.deepEqual((await clear(await b.backup())).records, before.records);
});

test('服务重启后自动向同步目录备份，按天或周到期，仅轮换本空间自动文件', async (t) => {
  const a = device(t, 'A'),
    sync = path.join(a.dir, '同步目录');
  fs.mkdirSync(sync);
  const settings = { enabled: true, frequency: 'daily', keep: 7, directory: sync };
  a.confirm('新增记忆 兴趣爱好 园艺');
  await a.api('settings', { settings });
  const manual = await a.api('export');
  fs.writeFileSync(path.join(sync, '别的设备.fishmemory'), 'keep');
  a.restart();
  for (let i = 0; i < 9; i++) {
    await a.service.tick();
    await a.service.tick();
    a.advance(1);
  }
  let history = (await a.api('status')).history;
  assert.equal(history.filter((r) => r.kind === 'auto').length, 7);
  assert.ok(history.some((r) => r.id === manual.id));
  assert.equal(fs.readdirSync(sync).length, 9);
  const auto = history.find((r) => r.kind === 'auto');
  const file = fs.readFileSync(path.join(sync, auto.name));
  assert.equal((await unseal(file, password)).parts['memory/memories.json'].length, 1);
  const db = new DatabaseSync(a.file, { readOnly: true });
  const stored = db.prepare('SELECT recipient FROM fish_backup_settings').get().recipient;
  db.close();
  assert.ok(!stored.includes(password));
  await a.api('settings', { settings: { ...settings, frequency: 'weekly' }, password: '' });
  await a.service.tick();
  assert.equal((await a.api('status')).history[0].id, history[0].id);
  a.advance(7);
  await a.service.tick();
  history = (await a.api('status')).history;
  assert.notEqual(history[0].id, auto.id);
  const peer = openCompanionPreferences(a.file, a.scope.profile);
  try {
    const created = '2100-01-01T00:00:00.000Z';
    const writers = [a.prefs.backup.history, peer.backup.history];
    const options = { created, schedule: writers[0].due(a.space, Date.parse(created)), guard: () => {} };
    const saved = await Promise.all(writers.map((writer) => writer.save(a.space, 'auto', file, options)));
    assert.equal(saved.filter(Boolean).length, 1);
    writers[0].prune(a.space);
    assert.equal(fs.readdirSync(sync).length, 9);
  } finally {
    peer.close();
  }
  fs.appendFileSync(path.join(sync, manual.name), 'damage');
  await assert.rejects(a.api('inspect', { historyId: manual.id }), /文件已变化/);
  await a.api('delete', { historyId: manual.id, confirm: true });
  assert.ok(!fs.existsSync(path.join(sync, manual.name)));
  assert.ok(fs.existsSync(path.join(sync, '别的设备.fishmemory')));
});

test('旧确认记录的未知时间保留为空，覆盖可恢复同一来源后来重新保存过的偏好', async (t) => {
  const a = device(t, 'A');
  const old = a.confirm('新增记忆 饮食偏好 绿茶');
  // Model the table as it exists on a v0.16.1 installation before the metadata backfill.
  const db = new DatabaseSync(a.file);
  db.prepare('DELETE FROM fish_backup_native WHERE head=?').run(old);
  db.close();
  a.restart();
  const data = await a.backup(),
    row = (await clear(data)).records[0];
  assert.equal(row.createdAt, null);
  assert.equal(row.updatedAt, null);
  a.prefs.forget(a.scope, a.home, old);
  const newer = a.confirm('新增记忆 饮食偏好 绿茶');
  assert.notEqual(newer, old);
  await a.import(data, 'overwrite');
  assert.deepEqual(
    a.read().map((r) => r.id),
    [old]
  );
  const again = await clear(await a.backup());
  assert.deepEqual(again.records, [row]);
  assert.ok(again.deleted.some((t) => t.id === newer));
});

test('SQLite 一致性读可以跨越另一个连接提交，下一次预览立即使用撤销后的权限', async (t) => {
  const a = device(t, 'A');
  a.confirm('新增记忆 兴趣爱好 摄影', a.other);
  const archive = await clear(await a.backup()),
    source = archive.records[0].source;
  a.prefs.backup.withSnapshot(a.scope, a.home, a.allowed, false, (state) => {
    assert.equal(state.permits(source), true);
    a.revoke(a.other);
    assert.equal(state.permits(source), true);
  });
  assert.equal((await clear(await a.backup())).records.length, 0);
});
