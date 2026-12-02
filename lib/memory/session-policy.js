import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { loadMemoryConfig } from './config.js';
import { updateJson } from '../json-store.js';
import path from 'node:path';

const denied = () => Object.assign(new Error('记忆授权状态无法确认，本次访问已关闭'), { code: 'MEMORY_AUTHORIZATION', httpStatus: 503 });
const conflict = () => Object.assign(new Error('授权设置已变化，请刷新后重试'), { code: 'MEMORY_CONFLICT', httpStatus: 409 });
const keyOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const policyKey = profile => 'session-policy:' + profile;
const historyKey = (profile, reader) => 'session-memory-history:' + JSON.stringify([profile, reader]);

export const grantScope = (profile, row) => ({ profile, kind: row.kind, roleId: row.roleId,
  principalId: row.principalId, audience: row.kind === 'companion' ? 'private' : 'project', spaceId: row.spaceId });

// Standalone stores use explicit bindSession grants. Console-managed stores also
// fence the interval between the SQLite commit and publication of its JSON view.
const unsettled = "json_extract(policy.value,'$.pending') IS NOT 0 OR json_extract(policy.value,'$.fault') IS NOT 0";
export const policySettled = `NOT EXISTS (SELECT 1 FROM memory_meta policy WHERE policy.key='session-policy:'||b.profile AND (${unsettled}))`;
export const policyReadable = `NOT EXISTS (SELECT 1 FROM memory_meta policy WHERE policy.key='session-policy:'||b.profile
  AND (${unsettled} OR json_extract(policy.value,'$.config.enabled') IS NOT 1))`;

// Operator-created entries and explicit imports have their own provenance.
// Search postings and vectors never grant access to session-originated rows.
export function legacySourceVisible(row, memory='m') {
  const source=`${row}.source_json`, profile=`json_extract(${memory}.scope_json,'$.profile')`;
  const kind=`json_extract(${source},'$.kind')`, sid=`json_extract(${source},'$.sessionId')`;
  return `NOT EXISTS (SELECT 1 FROM memory_meta policy WHERE policy.key='session-policy:'||${profile}
    AND (${unsettled} OR NOT (COALESCE((${sid}='fish-console' AND ${kind} IN ('manual','manual-revision'))
       OR (${sid} LIKE 'legacy:%' AND ${kind}='legacy-import'),0) OR EXISTS
      (SELECT 1 FROM session_bindings b JOIN session_authorization_revisions a USING(profile,session_id)
       WHERE b.profile=${profile} AND b.scope_key=${memory}.scope_key AND b.blocked=0 AND b.session_id=${sid}))))`;
}

export function revokeSession(db, profile, sid) {
  const changed = db.prepare(`INSERT INTO session_bindings VALUES (?,?,NULL,NULL,1,?)
    ON CONFLICT(profile,session_id) DO UPDATE SET blocked=1 WHERE blocked=0`)
    .run(profile, sid, new Date().toISOString()).changes;
  if (changed) db.prepare(`INSERT INTO session_authorization_revisions VALUES (?,?,1)
    ON CONFLICT(profile,session_id) DO UPDATE SET revision=revision+1`).run(profile, sid);
}

// The small authorization records live in the existing SQLite metadata store.
// A pending change is durable and unreadable, including to other connections.
export function openSessionPolicy(file, profile, configFile, onChange = () => {}) {
  const db = new DatabaseSync(pathToFileURL(file).href + '?mode=rw');
  db.exec('PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
  const load = key => {
    const row = db.prepare('SELECT value FROM memory_meta WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : null;
  };
  const put = (key, value) => db.prepare('INSERT OR REPLACE INTO memory_meta(key,value) VALUES(?,?)').run(key, JSON.stringify(value));
  const pk = policyKey(profile);
  const binding = sid => db.prepare(`SELECT b.scope_key,b.blocked,a.revision FROM session_bindings b
    JOIN session_authorization_revisions a USING(profile,session_id) WHERE b.profile=? AND b.session_id=?`).get(profile,sid);
  const generation = scopeKey => db.prepare('SELECT count(*) AS n FROM session_bindings WHERE profile=? AND scope_key=? AND blocked=1').get(profile,scopeKey).n;
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = action(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function fence(config, previous, bootstrap) {
    const desired = new Map(config.bindings.map(row => [row.sessionId, keyOf(grantScope(profile,row))]));
    const existing = db.prepare('SELECT session_id,scope_key FROM session_bindings WHERE profile=? AND blocked=0').all(profile);
    for (const {session_id:sid,scope_key:scope} of existing) {
      // Older versions never recorded which earlier assistant/tool messages
      // depended on which writer. Do not forward that history across a revoke.
      if (bootstrap) put(historyKey(profile,sid), {scope, floor:0, writers:[]});
      if (desired.get(sid) !== scope) revokeSession(db,profile,sid);
    }
    for (const {sessionId:sid} of previous?.bindings ?? []) if (!desired.has(sid)) revokeSession(db,profile,sid);
    for (const row of config.bindings) {
      const old = binding(row.sessionId), scope = grantScope(profile,row);
      if (old) {
        if (old.blocked || old.scope_key !== desired.get(row.sessionId)) throw conflict();
        continue;
      }
      db.prepare('INSERT INTO session_bindings VALUES (?,?,?,?,0,?)').run(profile,row.sessionId,keyOf(scope),JSON.stringify(scope),new Date().toISOString());
      db.prepare('INSERT INTO session_authorization_revisions VALUES (?,?,1)').run(profile,row.sessionId);
    }
  }
  function publish() {
    return transaction(() => {
      const state = load(pk);
      if (!state || (state.fault && !state.pending)) throw denied();
      if (state.pending) {
        updateJson(configFile, raw => {
          const disk = Object.keys(raw).length ? loadMemoryConfig(configFile) : {config:{version:1,enabled:false,bindings:[]}};
          if (disk.error || (!equal(disk.config,state.previous) && !equal(disk.config,state.config))) throw conflict();
          return state.config;
        }, path.join(path.dirname(configFile),'backups'), 'memory-config');
        const disk = loadMemoryConfig(configFile);
        if (disk.error || !equal(disk.config,state.config)) throw denied();
        put(pk,{config:state.config,pending:false,fault:false});
      }
      return state.config;
    });
  }
  function stage(previous, next) {
    transaction(() => {
      const state = load(pk);
      if (!state || state.pending || state.fault || !equal(state.config,previous)) throw conflict();
      if (equal(previous,next)) return;
      fence(next,previous,false);
      put(pk,{config:next,previous,pending:true,fault:false});
    });
  }
  function refresh() {
    const disk = loadMemoryConfig(configFile);
    const state = load(pk);
    if (disk.error) {
      transaction(() => {
        const s = load(pk) ?? {config:{version:1,enabled:false,bindings:[]},pending:false,bootstrap:true};
        put(pk,{...s,fault:true});
      });
      onChange(); throw denied();
    }
    if (state?.pending) { try { return publish(); } finally { onChange(); } }
    const effective = {...disk.config, bindings:disk.config.bindings.filter(row => {
      const current = binding(row.sessionId);
      return current ? !current.blocked && current.scope_key===keyOf(grantScope(profile,row)) : !state || state.bootstrap===true;
    })};
    if (!state || state.fault || !equal(state.config,effective) || !equal(disk.config,effective)) {
      // File edits may narrow grants. Widening an established enrollment
      // requires a validated console save, never an implicit lazy bind.
      transaction(() => {
        const s = load(pk);
        if (!equal(s,state)) throw conflict();
        fence(effective,state?.config,!state || state.bootstrap===true);
        put(pk,{config:effective,previous:disk.config,pending:true,fault:false});
      });
      try { return publish(); } finally { onChange(); }
    }
    return state.config;
  }
  function authority(scope,sid) {
    const state = load(pk), b = binding(sid);
    if (state?.pending !== false || state.fault !== false || state.config.enabled !== true
        || !b || b.blocked || b.scope_key !== keyOf(grantScope(profile,scope)) ||
        scope.profile !== profile || !['companion','work'].includes(scope.kind) ||
        scope.audience !== (scope.kind === 'companion' ? 'private' : 'project')) throw denied();
    return b;
  }
  function admit(scope,sid,stamp,exposure) {
    const verify = () => {
      const b = authority(scope,sid), current = generation(b.scope_key);
      if (stamp !== undefined && current !== stamp) throw denied();
      const key = historyKey(profile,sid), prior = load(key);
      if (prior && (prior.scope !== b.scope_key || (prior.floor !== null && prior.floor !== current)
          || prior.writers.some(([id,rev]) => { const w=binding(id); return !w || w.blocked || w.scope_key!==b.scope_key || w.revision!==rev; })))
        throw Object.assign(new Error('本会话历史使用过已失效的记忆来源。请在新授权会话中继续。'), {code:'MEMORY_HISTORY_REVOKED'});
      if (exposure) {
        const history = {scope:b.scope_key, floor:prior?.floor ?? null, writers:[...(prior?.writers ?? [])]};
        if (exposure.writers === null) history.floor = current;
        else for (const {writer,epoch} of exposure.writers) {
          const w = binding(writer);
          if (!w || w.blocked || w.scope_key !== b.scope_key || w.revision !== epoch) throw denied();
          if (!history.writers.some(([id]) => id===writer)) history.writers.push([writer,epoch]);
        }
        if (!equal(history,prior)) put(key,history);
      }
      return current;
    };
    return exposure ? transaction(verify) : verify();
  }
  return {refresh, admit, previouslyBound:sid=>!!binding(sid) || !!load(historyKey(profile,sid)),
    checkConfig(expected) {
      const state=load(pk);
      if (!state || state.pending!==false || state.fault!==false || !equal(state.config,expected)) throw denied();
    },
    bindingRevision(scope,sid) {return authority(scope,sid).revision;},
    generation(scope,sid) {return generation(authority(scope,sid).scope_key);},
    save(previous,next) {
      const disk=loadMemoryConfig(configFile);
      if (disk.error || !equal(disk.config,previous)) throw conflict();
      stage(previous,next);
      try { return publish(); } finally { if (!equal(previous,next)) onChange(); }
    },
    close:()=>db.close()};
}
