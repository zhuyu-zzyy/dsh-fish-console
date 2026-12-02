import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openMemoryDatabase } from './store.js';
import { validateRetrievalSchema } from './retrieval.js';
import { MEMORY_APPLICATION_ID, MEMORY_SCHEMA_VERSION } from './schema-version.js';

const fail = (message, code = 'MEMORY_OFFLINE_INPUT') => Object.assign(new Error(message), { code });

function assertStandalone(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { fs.lstatSync(file + suffix); }
    catch (cause) { if (cause.code === 'ENOENT') continue; throw cause; }
    throw fail(`存在 SQLite 旁文件 ${suffix}。退出 DSH 并保留完整目录备份，再从该备份的独立工作副本用 SQLite .backup 生成独立库。`,
      'MEMORY_OFFLINE_SIDECARS');
  }
}

function inspect(file, identity) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino) throw fail('待准备的数据库文件已变化');
  assertStandalone(file);
  // A standalone, closed file can be read without creating WAL sidecars.
  // The writable opener separately rechecks ownership and format under its
  // SQLite transaction and uses a URI mode that cannot create a database.
  const db = new DatabaseSync(`${pathToFileURL(file).href}?mode=ro&immutable=1`, { readOnly: true });
  try {
    const { application_id: app } = db.prepare('PRAGMA application_id').get();
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (app !== MEMORY_APPLICATION_ID) throw fail('需要已有的 fish-console 记忆数据库', 'MEMORY_FOREIGN_DATABASE');
    if (!Number.isInteger(version) || version < 1 || version > MEMORY_SCHEMA_VERSION) {
      throw fail('不支持此记忆数据库版本', 'MEMORY_SCHEMA_VERSION');
    }
    if (db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
      throw fail('数据库完整性或外键检查未通过，请从已核验的备份恢复副本', 'MEMORY_OFFLINE_INTEGRITY');
    }
    if (version !== MEMORY_SCHEMA_VERSION) return { version };
    validateRetrievalSchema(db);
    const { pending } = db.prepare("SELECT count(*) AS pending FROM memory_retrieval_builds WHERE state <> 'ready'").get();
    return { version, retrievalReady: pending === 0 };
  } finally { db.close(); }
}

export function prepareOfflineMemory(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw fail('请传入一个现有数据库的绝对路径');
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.size === 0n) throw fail('请传入一个现有、非空且非符号链接的数据库文件');
  const resolved = fs.realpathSync(file);
  const prior = inspect(resolved, before);
  if (prior.version !== MEMORY_SCHEMA_VERSION) {
    assertStandalone(resolved);
    const db = openMemoryDatabase({ file: resolved, offlineMigration: true, requireExisting: true });
    db.close();
  }
  const persisted = prior.version === MEMORY_SCHEMA_VERSION ? prior : inspect(resolved, before);
  if (persisted.version !== MEMORY_SCHEMA_VERSION) throw fail('持久数据库版本未完成验证', 'MEMORY_SCHEMA_VERSION');
  return { inputSchemaVersion: prior.version, schemaVersion: persisted.version,
    retrievalReady: persisted.retrievalReady, integrity: 'ok', foreignKeyViolations: 0 };
}
