import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { chooseQuestion, dayKey, topics } from './topics.js';

export const IDLE = 30 * 60000;
export const LEASE = 90000;
const DAY = 86400000;
const blank = () => ({
  enabled: false,
  sessionId: '',
  stamp: '',
  start: '09:00',
  end: '21:30',
  topics: ['fish'],
  revision: 0,
  lastActive: 0,
});
export const fault = (message, httpStatus = 400) => Object.assign(new Error(message), { httpStatus });

export function openOutreach(file) {
  let db,
    closed = false;
  function open(create = false) {
    if (closed) throw fault('主动提问已关闭', 503);
    if (db || (!create && !fs.existsSync(file))) return db;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=4000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    db.exec(
      'CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS companion_home (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS questions (id TEXT PRIMARY KEY, sid TEXT NOT NULL, stamp TEXT NOT NULL, kind TEXT NOT NULL,' +
        " due INTEGER NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', seed TEXT NOT NULL, wording TEXT NOT NULL DEFAULT ''," +
        " day TEXT NOT NULL DEFAULT '', lease INTEGER NOT NULL DEFAULT 0, turn INTEGER, mid TEXT, sent INTEGER, answered_by TEXT);" +
        'CREATE INDEX IF NOT EXISTS questions_due ON questions(sid,stamp,status,due);' +
        "CREATE UNIQUE INDEX IF NOT EXISTS daily_question ON questions(sid,stamp,day) WHERE kind IN ('casual','trial') AND status != 'cancelled';",
    );
    return db;
  }
  function config() {
    const row = open()?.prepare('SELECT value FROM config WHERE id=1').get();
    return row ? JSON.parse(row.value) : blank();
  }
  function write(c) {
    db.prepare('INSERT OR REPLACE INTO config VALUES(1,?)').run(JSON.stringify(c));
  }
  function transact(fn) {
    open(true).exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function writeSettings(value, stamp, now) {
      const c = config();
      if (c.revision !== value.revision) throw fault('设置已变化，请刷新后再保存。', 409);
      const changed = !value.enabled || c.sessionId !== value.sessionId || c.stamp !== stamp;
      if (changed)
        db.prepare(
          "UPDATE questions SET status='cancelled',seed='',wording='' WHERE status IN ('pending','queued','rendering','sent')",
        ).run();
      if (!changed && c.topics.join(',') !== value.topics.join(',')) {
        db.prepare(
          "UPDATE questions SET status='cancelled',seed='',wording='' WHERE kind IN ('casual','trial') AND status IN ('pending','queued','rendering')",
        ).run();
      }
      const next = {
        ...blank(),
        enabled: value.enabled,
        sessionId: value.sessionId,
        stamp,
        topics: value.topics,
        start: value.start,
        end: value.end,
        revision: c.revision + 1,
        lastActive: changed ? now : c.lastActive,
      };
      write(next);
      return next;
  }
  function configure(value, stamp, now) {
    return transact(() => writeSettings(value, stamp, now));
  }
  function home() {
    const row = open()?.prepare('SELECT value FROM companion_home WHERE id=1').get();
    if (!row) return { revision: 0, active: '', rooms: [] };
    const value = JSON.parse(row.value);
    if (!Number.isSafeInteger(value?.revision) || value.revision < 1 || !Array.isArray(value.rooms) ||
        typeof value.active !== 'string' || value.rooms.some(r => !r || typeof r.key !== 'string') ||
        (value.active && (!value.grant || !value.rooms.some(r => r.key === value.active)))) {
      throw fault('陪伴工作区设置无法读取。', 503);
    }
    return value;
  }
  // Switching or pausing the home also fences jobs already queued for the old recipient.
  function saveHome(previous, next, now = Date.now()) {
    return transact(() => {
      if (home().revision !== previous.revision) throw fault('陪伴工作区已变化，请刷新后重试。', 409);
      next = { ...next, revision: previous.revision + 1 };
      db.prepare('INSERT OR REPLACE INTO companion_home VALUES(1,?)').run(JSON.stringify(next));
      const room = next.rooms.find(r => r.key === next.active && r.ready);
      const c = config();
      const sessionId = room?.sessionId || '', stamp = room && c.enabled ? next.grant : '';
      writeSettings({ ...c, sessionId }, stamp, now);
      return next;
    });
  }
  function add(sid, stamp, kind, due, seed, id, now = Date.now()) {
    return transact(() => {
      const c = config();
      if (!c.enabled || !sid || !stamp || sid !== c.sessionId || stamp !== c.stamp)
        throw fault('主动提问的接收会话或授权已变化', 403);
      const existing = db.prepare('SELECT * FROM questions WHERE id=?').get(id);
      if (existing) return existing;
      if (kind === 'reminder') {
        const count = db
          .prepare(
            "SELECT count(*) n FROM questions WHERE sid=? AND stamp=? AND kind='reminder' AND status IN ('pending','queued','rendering')",
          )
          .get(sid, stamp).n;
        if (count >= 50) throw fault('已有 50 条待回访，请先取消一条。');
      } else {
        const day = dayKey(due);
        if (
          db
            .prepare(
              "SELECT 1 FROM questions WHERE kind IN ('trial','casual') AND ((sid=? AND stamp=? AND status!='cancelled' AND day=?) OR (sent IS NOT NULL AND date(sent/1000,'unixepoch','localtime')=?))",
            )
            .get(sid, stamp, day, day)
        )
          return null;
        if (
          db
            .prepare(
              "SELECT 1 FROM questions WHERE sid=? AND stamp=? AND status IN ('queued','rendering','sent')",
            )
            .get(sid, stamp)
        )
          return null;
        const history = db
          .prepare('SELECT seed, max(sent) t FROM questions WHERE sid=? AND sent IS NOT NULL GROUP BY seed')
          .all(sid);
        seed = chooseQuestion(c.topics, new Map(history.map((v) => [v.seed, v.t])));
      }
      const expires =
        kind === 'reminder'
          ? due + DAY
          : kind === 'trial'
            ? due + 10 * 60000
            : new Date(new Date(due).setHours(23, 59, 59, 999)).getTime();
      db.prepare('INSERT INTO questions(id,sid,stamp,kind,due,expires,seed,day) VALUES(?,?,?,?,?,?,?,?)').run(
        id,
        sid,
        stamp,
        kind,
        due,
        expires,
        seed,
        dayKey(due),
      );
      db.prepare(
        "DELETE FROM questions WHERE coalesce(sent,expires)<? AND status IN ('answered','expired','cancelled')",
      ).run(now - 30 * DAY);
      return get(id);
    });
  }
  const get = (id) => open()?.prepare('SELECT * FROM questions WHERE id=?').get(id);
  const current = (row) => {
    if (!row?.sid || !row.stamp) return false;
    const c = config();
    return c.enabled && c.sessionId === row.sid && c.stamp === row.stamp;
  };
  function due(c, now) {
    if (!open()) return;
    db.prepare("UPDATE questions SET status='expired' WHERE expires<? AND status='pending'").run(now);
    return db
      .prepare(
        "SELECT * FROM questions WHERE sid=? AND stamp=? AND (status IN ('queued','rendering') OR (status='pending' AND due<=?)) " +
          "ORDER BY CASE WHEN status IN ('queued','rendering') THEN 0 WHEN kind='reminder' THEN 1 ELSE 2 END,due,id LIMIT 1",
      )
      .get(c.sessionId, c.stamp, now);
  }
  const updates = {
    queue: "UPDATE questions SET status='queued',lease=? WHERE id=? AND status='pending'",
    render: "UPDATE questions SET status='rendering',turn=?,wording=?,lease=? WHERE id=? AND status='queued'",
    settle: "UPDATE questions SET status='sent',mid=?,sent=?,lease=0 WHERE id=? AND status='rendering'",
    retry:
      "UPDATE questions SET status='pending',turn=NULL,lease=0 WHERE id=? AND status IN ('queued','rendering')",
    cancel:
      "UPDATE questions SET status='cancelled',seed='',wording='' WHERE id=? AND status IN ('queued','pending','rendering','sent')",
  };
  function change(action, ...args) {
    return db.prepare(updates[action]).run(...args).changes === 1;
  }
  function noteActivity(sid, now) {
    if (!sid || !open()) return;
    transact(() => {
      const c = config();
      if (c.enabled && c.sessionId === sid && now > c.lastActive) write({ ...c, lastActive: now });
    });
  }
  function waiting(sid, stamp) {
    return open()
      ?.prepare(
        "SELECT * FROM questions WHERE sid=? AND stamp=? AND status='sent' ORDER BY sent DESC,rowid DESC LIMIT 1",
      )
      .get(sid, stamp);
  }
  function answered(sid, stamp, uid) {
    if (!open()) return;
    db.prepare(
      "UPDATE questions SET status='answered',answered_by=? WHERE sid=? AND stamp=? AND status='sent'",
    ).run(uid, sid, stamp);
  }
  function list(sid, stamp) {
    return (
      open()
        ?.prepare(
          "SELECT id,kind,seed,due,status FROM questions WHERE sid=? AND stamp=? AND status IN ('pending','queued','rendering','sent') ORDER BY due,id LIMIT 60",
        )
        .all(sid, stamp) || []
    );
  }
  function recentWording(sid, stamp, text, now) {
    return !!open()
      ?.prepare('SELECT 1 FROM questions WHERE sid=? AND stamp=? AND wording=? AND sent>? LIMIT 1')
      .get(sid, stamp, text, now - 7 * DAY);
  }
  return {
    config,
    configure,
    home,
    saveHome,
    get,
    current,
    add,
    due,
    change,
    noteActivity,
    waiting,
    answered,
    list,
    recentWording,
    casual(c, now) {
      return add(c.sessionId, c.stamp, 'casual', now, '', randomUUID(), now);
    },
    close() {
      closed = true;
      db?.close();
      db = null;
    },
  };
}
export function validatedConfig(body) {
  if (
    typeof body.enabled !== 'boolean' ||
    !Number.isSafeInteger(body.revision) ||
    typeof body.sessionId !== 'string' ||
    body.sessionId.length > 255
  )
    throw fault('请选择接收私聊');
  if (![body.start, body.end].every((t) => typeof t === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(t)))
    throw fault('请填写有效的可打扰时段');
  if (
    !Array.isArray(body.topics) ||
    !body.topics.length ||
    body.topics.length > Object.keys(topics).length ||
    body.topics.some((k) => typeof k !== 'string' || !Object.hasOwn(topics, k))
  )
    throw fault('请至少选择一个可聊话题');
  return {
    enabled: body.enabled,
    sessionId: body.sessionId,
    start: body.start,
    end: body.end,
    topics: [...new Set(body.topics)],
    revision: body.revision,
  };
}
