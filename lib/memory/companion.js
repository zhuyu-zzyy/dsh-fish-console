import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { policyReadable } from './session-policy.js';
import { approvedValue, confirmedId, parseConfirmation } from './companion-evidence.js';
import { openPortableRecords } from '../memory-backup/records.js';
export { parseConfirmation };
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function openCompanionPreferences(file, profile, {currentHome} = {}) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=1500;
    CREATE TABLE IF NOT EXISTS companion_preferences (
      id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, writer TEXT NOT NULL, epoch INTEGER NOT NULL,
      kind TEXT NOT NULL, value TEXT NOT NULL, quote TEXT NOT NULL, source TEXT NOT NULL, offset INTEGER NOT NULL,
      opening TEXT NOT NULL, opening_offset INTEGER NOT NULL,
      UNIQUE(scope_key,writer,value));
    CREATE TABLE IF NOT EXISTS companion_operations (id TEXT PRIMARY KEY);
    CREATE INDEX IF NOT EXISTS companion_by_scope ON companion_preferences(scope_key,kind);
    CREATE TABLE IF NOT EXISTS companion_confirmed_preferences (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, scope_key TEXT NOT NULL, writer TEXT NOT NULL, epoch INTEGER NOT NULL,
      source TEXT NOT NULL, confirmation TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('communication','food','hobby','habit','preference')),
      value TEXT NOT NULL, quote TEXT NOT NULL, offset INTEGER NOT NULL CHECK(offset>=0), proof TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state='active'), UNIQUE(user_id,scope_key,writer,value));
    CREATE INDEX IF NOT EXISTS companion_confirmed_by_user ON companion_confirmed_preferences(user_id,scope_key,kind);
    CREATE TABLE IF NOT EXISTS companion_edit_revisions (scope_key TEXT PRIMARY KEY,revision INTEGER NOT NULL);`);
  // A delete in another connection must also invalidate an older in-flight preview.
  for(const table of ['companion_preferences','companion_confirmed_preferences']){
    for(const event of ['INSERT','UPDATE','DELETE']){
      const row=event==='DELETE'?'OLD':'NEW';
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_cm1_${event} AFTER ${event} ON ${table} BEGIN
        INSERT INTO companion_edit_revisions VALUES (${row}.scope_key,1)
        ON CONFLICT(scope_key) DO UPDATE SET revision=revision+1; END;`);
    }
  }
  db.function('cm1_approved_value',{deterministic:true},approvedValue);
  // This persisted fence also applies to a job or an RC1 connection opened before activation.
  // Only the local confirmation service can mutate the confirmed table.
  let explicitWrite=false;
  db.function('mvp1_explicit_write',()=>Number(explicitWrite));
  const legacy=db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
    .map(r=>r.name).filter(name=>/^(?:companion_preferences|memories|memory_revisions|memory_embeddings|extraction_(?:jobs|candidates)|semantic_(?:attempts|decisions)|events|event_(?:jobs|sources|candidates|revisions|clauses)|v2_(?:sources|jobs|facts|support|support_only|heads|members|source_relations))$/u.test(name));
  db.exec('BEGIN IMMEDIATE');
  try{
    for(const name of [...legacy,'companion_confirmed_preferences']){
      for(const verb of ['INSERT','UPDATE','DELETE']){
        const condition=name==='companion_confirmed_preferences'?' WHEN mvp1_explicit_write() IS NOT 1':'';
        db.exec('CREATE TRIGGER IF NOT EXISTS mvp1_'+name+'_'+verb+' BEFORE '+verb+' ON '+name+condition+
          " BEGIN SELECT RAISE(ABORT,'confirmed companion operations only'); END");
      }
    }
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');db.close();throw error;}
  const scopeKey = scope => digest(scope);
  const enabled = `EXISTS (SELECT 1 FROM memory_meta p WHERE p.key='session-policy:'||b.profile
    AND json_extract(p.value,'$.config.companionEnabled') IS 1) AND ${policyReadable}`;
  // Reader and writer predicates run in the same SQL snapshot as the candidate SELECT.
  const audience = `json_extract(b.scope_json,'$.principalId')=? AND json_extract(b.scope_json,'$.kind')='companion'
    AND json_extract(b.scope_json,'$.audience')='private' AND EXISTS (SELECT 1 FROM session_bindings reader
      WHERE reader.profile=b.profile AND reader.scope_key=p.scope_key AND reader.session_id=? AND reader.blocked=0)`;
  const guard = scope => { if (scope?.profile !== profile || scope.kind !== 'companion' || scope.audience !== 'private') throw new Error('陪伴空间无效'); };
  const binding = (scope, sid) => {
    guard(scope);
    const b = db.prepare(`SELECT a.revision FROM session_bindings b JOIN session_authorization_revisions a USING(profile,session_id)
      WHERE b.profile=? AND b.session_id=? AND b.scope_key=? AND b.blocked=0 AND ${enabled}`).get(profile,sid,scopeKey(scope));
    if (!b) throw new Error('陪伴授权无效');
    return b.revision;
  };
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    explicitWrite=true;
    try { const result=action(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    finally {explicitWrite=false;}
  }
  const backup = openPortableRecords({db,file,profile,scopeKey,binding,nativeRows:readConfirmed,transaction,currentHome});
  const service={
    backup,
    eligible(scope,sid){return binding(scope,sid);},
    editRevision(scope){return db.prepare('SELECT revision FROM companion_edit_revisions WHERE scope_key=?').get(scopeKey(scope))?.revision??0;},
    commitConfirmation(scope,writer,draft,sourceText,confirmation,expectedIds){
      const action=parseConfirmation(sourceText);
      if(!action||JSON.stringify(action)!==JSON.stringify(draft.action)||digest(sourceText)!==draft.proof||
          !confirmation||confirmation===draft.source)throw new Error('原话无法核实');
      return transaction(()=>{
        const epoch=binding(scope,writer),key=scopeKey(scope),user=scope.principalId;
        if(draft.writer!==writer||draft.epoch!==epoch||draft.key!==key||draft.editRevision!==service.editRevision(scope))throw new Error('授权或记忆已变化');
        const targets=expectedIds.map(id=>service.read(scope,writer,'all',id)[0]);
        if(targets.some(row=>!row)|| (action.op!=='add' && (targets.length!==1||targets[0].value!==draft.target)))
          throw new Error('目标记录已变化');
        const operation=digest(['mvp1',key,writer,epoch,draft.token,draft.source]);
        if(!db.prepare('INSERT OR IGNORE INTO companion_operations VALUES (?)').run(operation).changes)throw new Error('这个请求已经处理');
        const previous = action.op === 'replace' ? backup.lineage({...targets[0],key}) : null;
        for(const target of targets)deleteRow(key,user,target);
        const ids=[];
        for(const item of action.items){
          const prior=service.read(scope,writer,item.kind).find(row=>row.writer===writer&&row.value===item.value);
          if(prior){
            if(action.op==='replace')throw new Error('偏好已存在');
            ids.push(prior.id);continue;
          }
          const id=confirmedId(key,user,writer,epoch,draft.source,confirmation,item,draft.proof);
          // A second independent writer retains its own source authorization.
          db.prepare(`INSERT INTO companion_confirmed_preferences
            (id,user_id,scope_key,writer,epoch,source,confirmation,kind,value,quote,offset,proof,state)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'active')`)
            .run(id,user,key,writer,epoch,draft.source,confirmation,item.kind,item.value,item.quote,item.offset,draft.proof);
          if (previous) backup.revise(id,previous,key);
          ids.push(id);
        }
        return {operation:action.op,status:'committed',ids:ids.length?ids:expectedIds};
      });
    },
    ingest(){return false;}, // Compatibility with an already queued callback.
    read(scope,sid,kind='all',id=null){
      binding(scope,sid);
      if(kind!=='all'&&!['hobby','food','communication','habit'].includes(kind))return [];
      if(id!==null&&(typeof id!=='string'||!/^[a-f0-9]{64}$/u.test(id)))return [];
      const rows = readConfirmed(scope,sid,kind,id), imported = backup.readImported(scope,sid,kind,id);
      return imported.length ? rows.concat(imported).sort((a,b) => a.kind.localeCompare(b.kind) ||
        a.value.localeCompare(b.value) || a.id.localeCompare(b.id)) : rows;
    },
    forget(scope,sid,id){
      return transaction(()=>{
        const [row]=service.read(scope,sid,'all',id);
        return row?Number(deleteRow(scopeKey(scope),scope.principalId,row).changes):0;
      });
    },
    close:()=>db.close(),
  };
  function deleteRow(key,user,row){
    if (row.portableId) return backup.deleteImported(key,row.id);
    return db.prepare('DELETE FROM companion_confirmed_preferences WHERE user_id=? AND scope_key=? AND id=?').run(user,key,row.id);
  }
  function readConfirmed(scope,sid,kind,id,evidence=false){
    return db.prepare(`SELECT p.id,p.writer,p.epoch,p.kind,p.value,p.source,p.quote,p.confirmation,'confirmed' AS mode
      ${evidence ? ',p.offset,p.proof' : ''}
      FROM companion_confirmed_preferences p JOIN session_bindings b ON b.scope_key=p.scope_key AND b.session_id=p.writer
      JOIN session_authorization_revisions a USING(profile,session_id)
      WHERE p.user_id=? AND p.scope_key=? AND b.profile=? AND b.blocked=0 AND p.state='active'
      AND p.epoch=a.revision AND ${enabled} AND ${audience} AND p.kind IN ('communication','food','hobby','habit')
      AND (? IS NULL OR p.id=?) AND (?='all' OR p.kind=?) AND cm1_approved_value(p.id,p.scope_key,p.user_id,p.writer,p.epoch,p.source,p.confirmation,p.kind,p.value,p.quote,p.offset,p.proof)=1
      ORDER BY p.kind,p.value,p.id`).all(scope.principalId,scopeKey(scope),profile,scope.principalId,sid,id,id,kind,kind);
  }
  return service;
}
