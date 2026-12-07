import { randomUUID } from 'node:crypto';
import { policyReadable } from '../memory/session-policy.js';
import { canonical, fault, sha } from './format.js';
import { openBackupHistory } from './history.js';

const nowSQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const tombUpdate = `ON CONFLICT(scope_key,id) DO UPDATE SET version=excluded.version,deleted_at=excluded.deleted_at,
  writer=excluded.writer,epoch=excluded.epoch
  WHERE excluded.version>=fish_backup_deleted.version`;
function install(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS fish_backup_native (
      head TEXT PRIMARY KEY, scope_key TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, created TEXT, updated TEXT,
      UNIQUE(scope_key,id));
    CREATE TABLE IF NOT EXISTS fish_backup_imported (
      scope_key TEXT NOT NULL, id TEXT NOT NULL, head TEXT NOT NULL, writer TEXT NOT NULL, epoch INTEGER NOT NULL,
      record TEXT NOT NULL, PRIMARY KEY(scope_key,id), UNIQUE(scope_key,head));
    CREATE TABLE IF NOT EXISTS fish_backup_deleted (
      scope_key TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, deleted_at TEXT NOT NULL,
      writer TEXT NOT NULL, epoch INTEGER NOT NULL, PRIMARY KEY(scope_key,id));
    CREATE TRIGGER IF NOT EXISTS fish_backup_native_add AFTER INSERT ON companion_confirmed_preferences BEGIN
      INSERT INTO fish_backup_native VALUES (NEW.id,NEW.scope_key,NEW.id,1,${nowSQL},${nowSQL}); END;
    CREATE TRIGGER IF NOT EXISTS fish_backup_native_remove AFTER DELETE ON companion_confirmed_preferences BEGIN
      INSERT INTO fish_backup_deleted SELECT scope_key,id,version+1,${nowSQL},OLD.writer,OLD.epoch FROM fish_backup_native WHERE head=OLD.id
      ${tombUpdate};
      DELETE FROM fish_backup_native WHERE head=OLD.id; END;
    INSERT INTO fish_backup_native SELECT p.id,p.scope_key,p.id,1,NULL,NULL FROM companion_confirmed_preferences p
      WHERE NOT EXISTS (SELECT 1 FROM fish_backup_native n WHERE n.head=p.id);
    CREATE TRIGGER IF NOT EXISTS fish_backup_import_remove AFTER DELETE ON fish_backup_imported BEGIN
      INSERT INTO fish_backup_deleted VALUES (OLD.scope_key,OLD.id,json_extract(OLD.record,'$.version')+1,${nowSQL},OLD.writer,OLD.epoch)
      ${tombUpdate}; END;`);
  for (const verb of ['INSERT', 'UPDATE', 'DELETE']) {
    const row = verb === 'DELETE' ? 'OLD' : 'NEW';
    db.exec(`CREATE TRIGGER IF NOT EXISTS fish_backup_import_guard_${verb} BEFORE ${verb} ON fish_backup_imported
      WHEN mvp1_explicit_write() IS NOT 1 BEGIN SELECT RAISE(ABORT,'confirmed restore required'); END;
      CREATE TRIGGER IF NOT EXISTS fish_backup_import_revision_${verb} AFTER ${verb} ON fish_backup_imported BEGIN
      INSERT INTO companion_edit_revisions VALUES (${row}.scope_key,1) ON CONFLICT(scope_key) DO UPDATE SET revision=revision+1; END;`);
  }
}
export function openPortableRecords({ db, file, profile, scopeKey, binding, nativeRows, transaction, currentHome }) {
  const { device, history } = transaction(() => {
    install(db);
    db.prepare("INSERT OR IGNORE INTO memory_meta VALUES ('fish-backup-device',?)").run(randomUUID());
    return {
      device: db.prepare("SELECT value FROM memory_meta WHERE key='fish-backup-device'").get().value,
      history: openBackupHistory(db, file),
    };
  });
  const meta = db.prepare('SELECT * FROM fish_backup_native WHERE head=?');
  const delNative = db.prepare('DELETE FROM companion_confirmed_preferences WHERE scope_key=? AND id=?');
  const delImport = db.prepare('DELETE FROM fish_backup_imported WHERE scope_key=? AND head=?');
  const clearTomb = db.prepare('DELETE FROM fish_backup_deleted WHERE scope_key=? AND id=?');
  const setTomb = db.prepare('INSERT INTO fish_backup_deleted VALUES (?,?,?,?,?,?) ' + tombUpdate);
  const importedRows = db.prepare(`SELECT p.record,p.writer,p.epoch
    FROM fish_backup_imported p JOIN session_bindings b ON b.scope_key=p.scope_key AND b.session_id=p.writer
    JOIN session_authorization_revisions a USING(profile,session_id)
    JOIN session_bindings reader ON reader.profile=b.profile AND reader.scope_key=b.scope_key
    WHERE b.profile=? AND b.scope_key=? AND b.blocked=0 AND p.epoch=a.revision AND reader.session_id=? AND reader.blocked=0
      AND (? OR p.writer=reader.session_id) AND (? IS NULL OR p.head=?) AND (?='all' OR json_extract(p.record,'$.kind')=?)
      AND EXISTS (SELECT 1 FROM memory_meta WHERE key='session-policy:'||b.profile AND json_extract(value,'$.config.companionEnabled') IS 1)
      AND ${policyReadable} ORDER BY p.id LIMIT ?`);
  function granted(scope, writer, epoch) {
    try {
      return binding(scope, writer) === epoch;
    } catch {
      return false;
    }
  }
  function imports(scope, sid, kind, id, limit=-1) {
    if (currentHome && currentHome() !== sid) return [];
    // A user-selected new home may read within the same space while the original destination grant remains valid.
    // The reader, the enrolling writer and its authorization epoch are all checked in the record SELECT.
    return importedRows
      .all(profile, scopeKey(scope), sid, Number(!!currentHome), id, id, kind, kind, limit)
      .map((row) => ({ record: JSON.parse(row.record), writer: row.writer, epoch: row.epoch }));
  }
  function readImported(scope, sid, kind, id, limit=-1) {
    return imports(scope, sid, kind, id, limit).map(({ record: r, writer, epoch }) => ({
      id: r.source.id,
      writer,
      epoch,
      kind: r.kind,
      value: r.value,
      source: r.source.message,
      quote: r.source.quote,
      confirmation: r.source.confirmation,
      mode: 'confirmed',
      portableId: r.id,
      sourceWriter: r.source.writer,
      archived: true,
    }));
  }
  function lineage(row) {
    if (row.portableId) {
      const stored = db
        .prepare('SELECT record FROM fish_backup_imported WHERE head=? AND id=? AND scope_key=?')
        .get(row.id, row.portableId, row.key);
      if (stored) return JSON.parse(stored.record);
    } else {
      const r = meta.get(row.id);
      if (r) return { id: r.id, version: r.version, createdAt: r.created };
    }
    throw fault('记忆版本已变化。', 409);
  }
  function revise(head, previous, key) {
    db.prepare('UPDATE fish_backup_native SET id=?, version=?, created=? WHERE head=? AND scope_key=?').run(
      previous.id,
      previous.version + 1,
      previous.createdAt,
      head,
      key
    );
    clearTomb.run(key, previous.id);
  }
  function inspect(scope, sid, allowed) {
    const key = scopeKey(scope);
    binding(scope, sid);
    if (!allowed.has(sid)) throw fault('当前会话没有备份访问权限。', 403);
    const live = new Map(),
      dead = new Map(),
      occupied = new Map();
    for (const r of db
      .prepare(
        `SELECT id,head FROM fish_backup_native WHERE scope_key=?
      UNION ALL SELECT id,head FROM fish_backup_imported WHERE scope_key=?
      UNION ALL SELECT id,id AS head FROM fish_backup_deleted WHERE scope_key=?`
      )
      .all(key, key, key)) {
      occupied.set(r.id, r.id);
      occupied.set(r.head, r.id);
    }
    for (const r of nativeRows(scope, sid, 'all', null, true)) {
      if (!allowed.has(r.writer)) continue;
      const m = meta.get(r.id);
      if (!m) throw fault('记忆版本记录不完整。');
      live.set(m.id, {
        head: r.id,
        writer: r.writer,
        epoch: r.epoch,
        record: {
          id: m.id,
          version: m.version,
          createdAt: m.created,
          updatedAt: m.updated,
          kind: r.kind,
          value: r.value,
          source: {
            id: r.id,
            device,
            profile,
            writer: r.writer,
            epoch: r.epoch,
            message: r.source,
            confirmation: r.confirmation,
            quote: r.quote,
            offset: r.offset,
            proof: r.proof,
          },
        },
      });
    }
    for (const { record: r, writer, epoch } of imports(scope, sid, 'all', null)) {
      if (allowed.has(writer)) live.set(r.id, { head: r.source.id, writer, epoch, imported: true, record: r });
    }
    for (const r of db.prepare('SELECT * FROM fish_backup_deleted WHERE scope_key=?').all(key)) {
      if (!allowed.has(r.writer) || !granted(scope, r.writer, r.epoch)) continue;
      dead.set(r.id, { id: r.id, version: r.version, deletedAt: r.deleted_at });
    }
    const instanceKey = 'fish-backup-instance:' + key;
    const storedInstance = db.prepare('SELECT value FROM memory_meta WHERE key=?').get(instanceKey);
    const instanceId = storedInstance?.value ?? sha(canonical(['fishmemory-instance-v1', device, key]));
    return {
      key,
      instanceId,
      live,
      dead,
      occupied,
      permits(source) {
        return (
          source.device !== device ||
          (source.profile === profile && allowed.has(source.writer) && granted(scope, source.writer, source.epoch))
        );
      },
    };
  }
  function remove(key, row) {
    return (row.imported ? delImport : delNative).run(key, row.head);
  }
  function apply(scope, sid, state, actions) {
    const { key, live } = state,
      epoch = binding(scope, sid);
    // Remove old heads first. Restoring the same confirmed value under an older ID must also obey the native UNIQUE constraint.
    for (const { id } of actions) {
      const prior = live.get(id);
      if (prior) remove(key, prior);
    }
    for (const { id, record, tombstone } of actions) {
      const prior = live.get(id);
      if (record) {
        clearTomb.run(key, id);
        const s = record.source,
          local = s.device === device;
        // Returning a native record to its original installation preserves its writer and sharing rules.
        if (local) {
          db.prepare(
            `INSERT INTO companion_confirmed_preferences
            (id,user_id,scope_key,writer,epoch,source,confirmation,kind,value,quote,offset,proof,state)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'active')`
          ).run(
            s.id,
            scope.principalId,
            key,
            s.writer,
            s.epoch,
            s.message,
            s.confirmation,
            record.kind,
            record.value,
            s.quote,
            s.offset,
            s.proof
          );
          db.prepare('UPDATE fish_backup_native SET id=?,version=?,created=?,updated=? WHERE head=?').run(
            id,
            record.version,
            record.createdAt,
            record.updatedAt,
            s.id
          );
        } else {
          db.prepare('INSERT INTO fish_backup_imported VALUES (?,?,?,?,?,?)').run(
            key,
            id,
            s.id,
            sid,
            epoch,
            canonical(record)
          );
        }
      } else if (tombstone) {
        setTomb.run(key, id, tombstone.version, tombstone.deletedAt, prior?.writer ?? sid, prior?.epoch ?? epoch);
      }
    }
  }
  function withSnapshot(scope, sid, allowed, write, fn) {
    const run = () => {
      const state = inspect(scope, sid, allowed);
      return fn(state, (actions, incomingInstance) => {
        if (!write) throw Error('Restore requires a write transaction');
        apply(scope, sid, state, actions);
        if (!state.occupied.size && incomingInstance && incomingInstance !== state.instanceId)
          db.prepare('INSERT OR REPLACE INTO memory_meta VALUES (?,?)').run(
            'fish-backup-instance:' + state.key,
            incomingInstance
          );
      });
    };
    if (write) return transaction(run);
    db.exec('BEGIN DEFERRED');
    try {
      const value = run();
      db.exec('COMMIT');
      return value;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return {
    history,
    withSnapshot,
    readImported,
    lineage,
    revise,
    deleteImported: (key, head) => delImport.run(key, head),
  };
}
