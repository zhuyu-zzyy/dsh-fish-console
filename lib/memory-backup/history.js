import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonical, fault, fields, MAX_FILE, sha, uuid } from './format.js';

const cadence = { daily: 86400000, weekly: 604800000 };
export function openBackupHistory(db, databaseFile) {
  const defaultDirectory = path.join(path.dirname(databaseFile), 'memory-backups');
  db.exec(`CREATE TABLE IF NOT EXISTS fish_backup_history (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, created TEXT NOT NULL,
      directory TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL, size INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS fish_backup_settings (
      scope TEXT PRIMARY KEY, enabled INTEGER NOT NULL, frequency TEXT NOT NULL, keep_count INTEGER NOT NULL,
      directory TEXT NOT NULL, recipient TEXT, last_auto TEXT);`);
  function settings(scope, privateFields = false) {
    const r = db.prepare('SELECT * FROM fish_backup_settings WHERE scope=?').get(scope);
    return {
      enabled: !!r?.enabled,
      frequency: r?.frequency ?? 'daily',
      keep: r?.keep_count ?? 7,
      directory: r?.directory || defaultDirectory,
      lastAuto: r?.last_auto ?? null,
      ...(privateFields ? { recipient: r?.recipient && JSON.parse(r.recipient) } : {}),
    };
  }
  function directoryFor(value) {
    if (value === defaultDirectory) fs.mkdirSync(value, { recursive: true, mode: 0o700 });
    if (typeof value !== 'string' || !path.isAbsolute(value) || value.length > 4096)
      throw fault('请选择已有的绝对目录。');
    let dir;
    try {
      dir = fs.realpathSync(value);
      if (!fs.statSync(dir).isDirectory()) throw Error();
      fs.accessSync(dir, fs.constants.W_OK);
    } catch {
      throw fault('备份目录不可用，请确认目录已挂载并允许写入。');
    }
    return dir;
  }
  function configure(scope, options, recipient) {
    if (
      !fields(options, ['enabled', 'frequency', 'keep', 'directory']) ||
      typeof options.directory !== 'string' ||
      typeof options.enabled !== 'boolean' ||
      !Object.hasOwn(cadence, options.frequency) ||
      !Number.isInteger(options.keep) ||
      options.keep < 1 ||
      options.keep > 100
    )
      throw fault('自动备份设置无效。');
    const dir = directoryFor(options.directory || defaultDirectory),
      old = settings(scope, true);
    const key = options.enabled ? recipient || old.recipient : null;
    if (options.enabled && !key) throw fault('首次启用自动备份需要设置备份密码。');
    db.prepare(
      `INSERT INTO fish_backup_settings VALUES (?,?,?,?,?,?,NULL)
      ON CONFLICT(scope) DO UPDATE SET enabled=excluded.enabled,frequency=excluded.frequency,keep_count=excluded.keep_count,
        directory=excluded.directory,recipient=excluded.recipient`
    ).run(scope, Number(options.enabled), options.frequency, options.keep, dir, key ? JSON.stringify(key) : null);
  }
  const list = (scope) =>
    db
      .prepare(
        `SELECT id,kind,created,name,size FROM fish_backup_history WHERE scope=?
    ORDER BY created DESC,rowid DESC`
      )
      .all(scope);
  function entry(scope, id) {
    if (!uuid(id)) throw fault('备份编号无效。');
    const r = db.prepare('SELECT * FROM fish_backup_history WHERE scope=? AND id=?').get(scope, id);
    if (!r) throw fault('历史备份不存在。', 404);
    return r;
  }
  function location(r) {
    if (
      path.basename(r.name) !== r.name ||
      !r.name.endsWith(r.id + '.fishmemory') ||
      fs.realpathSync(r.directory) !== r.directory
    )
      throw fault('历史备份路径已变化。', 409);
    return path.join(r.directory, r.name);
  }
  function read(r) {
    const fd = fs.openSync(location(r), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size !== r.size || st.size > MAX_FILE) throw fault('历史备份文件已变化。', 409);
      const bytes = fs.readFileSync(fd);
      if (sha(bytes) !== r.digest) throw fault('历史备份完整性校验失败。');
      return bytes;
    } finally {
      fs.closeSync(fd);
    }
  }
  function remove(scope, id) {
    const r = entry(scope, id);
    const file = location(r);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) throw fault('历史备份已被替换，请检查目录。', 409);
      fs.unlinkSync(file);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    db.prepare('DELETE FROM fish_backup_history WHERE scope=? AND id=?').run(scope, id);
  }
  function due(scope, now) {
    const current = settings(scope, true);
    return current.enabled && (!current.lastAuto || now - Date.parse(current.lastAuto) >= cadence[current.frequency])
      ? current
      : null;
  }
  async function save(scope, kind, bytes, { created = new Date().toISOString(), schedule, guard } = {}) {
    const id = randomUUID(),
      dir = directoryFor(schedule?.directory ?? settings(scope).directory);
    const stamp = created.slice(0, 19).replace(/[-:]/gu, '').replace('T', '_');
    const name = '小肥鱼_' + stamp + '_' + id + '.fishmemory';
    const temp = path.join(dir, '.' + id + '.tmp'),
      final = path.join(dir, name);
    const digest = sha(bytes);
    const fd = await fs.promises.open(temp, 'wx', 0o600);
    let published = false,
      inTransaction = false;
    try {
      try {
        await fd.writeFile(bytes);
        await fd.sync();
      } finally {
        await fd.close();
      }
      await guard();
      await fs.promises.rename(temp, final);
      published = true;
      const parent = await fs.promises.open(dir, 'r');
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
      await guard();
      // No SQLite transaction spans filesystem or route I/O. Only one host claims a due schedule.
      db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      if (schedule && canonical(due(scope, Date.parse(created))) !== canonical(schedule)) {
        db.exec('ROLLBACK');
        inTransaction = false;
        await fs.promises.unlink(final);
        return null;
      }
      db.prepare('INSERT INTO fish_backup_history VALUES (?,?,?,?,?,?,?,?)').run(
        id,
        scope,
        kind,
        created,
        dir,
        name,
        digest,
        bytes.length
      );
      if (schedule) db.prepare('UPDATE fish_backup_settings SET last_auto=? WHERE scope=?').run(created, scope);
      db.exec('COMMIT');
      inTransaction = false;
      return { id, name };
    } catch (error) {
      if (inTransaction) db.exec('ROLLBACK');
      if (published) await fs.promises.rm(final, { force: true });
      throw error;
    } finally {
      await fs.promises.rm(temp, { force: true });
    }
  }
  function prune(scope) {
    const keep = settings(scope).keep;
    for (const row of list(scope)
      .filter((r) => r.kind === 'auto')
      .slice(keep)) {
      try {
        remove(scope, row.id);
      } catch (e) {
        if (e.httpStatus !== 404) throw e;
      }
    }
  }
  function detached(connected) {
    // The local console can erase files it created even after a space's last grant was revoked.
    return db
      .prepare('SELECT scope,id,kind,created,name,size FROM fish_backup_history ORDER BY created DESC,rowid DESC')
      .all()
      .filter((row) => !connected.has(row.scope))
      .map(({ scope, ...file }) => file);
  }
  function removeDetached(id, connected) {
    if (!uuid(id)) throw fault('备份编号无效。');
    const row = db.prepare('SELECT scope FROM fish_backup_history WHERE id=?').get(id);
    if (!row || connected.has(row.scope)) throw fault('备份列表已变化，请刷新。', 409);
    remove(row.scope, id);
  }
  return {
    settings,
    configure,
    list,
    save,
    remove,
    detached,
    removeDetached,
    prune,
    load: (scope, id) => read(entry(scope, id)),
    due,
  };
}
