import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { policyReadable } from './session-policy.js';
import { approvedValue, confirmedId, parseConfirmation } from './companion-evidence.js';
import { qualifiedAutomaticItems } from './companion-candidates.js';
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
    CREATE TABLE IF NOT EXISTS companion_automatic_preferences (
      id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, writer TEXT NOT NULL, epoch INTEGER NOT NULL,
      workspace TEXT NOT NULL, grant_since INTEGER NOT NULL, source TEXT NOT NULL, submitted INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('hobby','habit','food','communication')), value TEXT NOT NULL,
      quote TEXT NOT NULL, offset INTEGER NOT NULL CHECK(offset>=0),
      UNIQUE(scope_key,writer,epoch,workspace,grant_since,kind,value));
    CREATE INDEX IF NOT EXISTS companion_auto_by_scope ON companion_automatic_preferences(scope_key,kind);
    CREATE TABLE IF NOT EXISTS companion_auto_revisions (
      scope_key TEXT PRIMARY KEY, edits INTEGER NOT NULL, removals INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS companion_edit_revisions (scope_key TEXT PRIMARY KEY,revision INTEGER NOT NULL);`);
  if (!db.prepare('PRAGMA table_info(companion_automatic_preferences)').all().some(col=>col.name==='confirmation')) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare('PRAGMA table_info(companion_automatic_preferences)').all().some(col=>col.name==='confirmation'))
        db.exec('ALTER TABLE companion_automatic_preferences ADD COLUMN confirmation TEXT');
      db.exec('COMMIT');
    } catch(error) {db.exec('ROLLBACK');db.close();throw error;}
  }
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
    for (const verb of ['INSERT','UPDATE','DELETE']) {
      const row=verb==='DELETE'?'OLD':'NEW', removed=verb==='INSERT'?0:1;
      db.exec(`CREATE TRIGGER IF NOT EXISTS fish_auto_guard_${verb} BEFORE ${verb} ON companion_automatic_preferences
        WHEN mvp1_explicit_write() IS NOT 1 BEGIN SELECT RAISE(ABORT,'workspace consent required'); END;
        CREATE TRIGGER IF NOT EXISTS fish_auto_revision_${verb} AFTER ${verb} ON companion_automatic_preferences BEGIN
          INSERT INTO companion_auto_revisions VALUES (${row}.scope_key,1,${removed})
          ON CONFLICT(scope_key) DO UPDATE SET edits=edits+1,removals=removals+${removed}; END;`);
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
  function revisions(scope) {
    const key=scopeKey(scope);
    return db.prepare(`SELECT
      COALESCE((SELECT revision FROM companion_edit_revisions WHERE scope_key=?),0) AS manual,
      COALESCE((SELECT edits FROM companion_auto_revisions WHERE scope_key=?),0) AS edits,
      COALESCE((SELECT removals FROM companion_auto_revisions WHERE scope_key=?),0) AS removals`).get(key,key,key);
  }
  const forgotten=(key,kind,value)=>digest(['automatic-forgotten',key,kind,value]);
  const service={
    backup,
    eligible(scope,sid){return binding(scope,sid);},
    editRevision(scope){const r=revisions(scope);return r.manual+r.edits;},
    intakeRevision(scope){const r=revisions(scope);return r.manual+r.removals;},
    commitAutomatic(scope,writer,job,items,confirmed=null) {
      if (!items.length) return 0;
      if (!job.source || !Number.isSafeInteger(job.submitted) || (confirmed && (!confirmed.message || confirmed.message===job.source))) return 0;
      const qualified=qualifiedAutomaticItems(job.text,items,!!confirmed);
      if (!qualified.length) return 0;
      return transaction(()=>{
        const epoch=binding(scope,writer), key=scopeKey(scope);
        if (epoch!==job.epoch || service.intakeRevision(scope)!==job.revision) return 0;
        const state=JSON.parse(db.prepare('SELECT value FROM memory_meta WHERE key=?').get('session-policy:'+profile).value);
        const grant=state.config.workspaceGrants?.find(g=>g.workspace===job.workspace && g.principalId===scope.principalId &&
          g.roleId===scope.roleId && g.spaceId===scope.spaceId && g.since===job.grantSince && g.autoSaveSince===job.autoSaveSince);
        const floor=Number(db.prepare('SELECT value FROM memory_meta WHERE key=?').get('workspace-intake-since:'+profile)?.value??0);
        if (!grant?.autoSaveSince || job.submitted<=Math.max(floor,grant.autoSaveSince)) return 0;
        const operation=digest([confirmed?'confirmed-source':'automatic-source',key,writer,epoch,job.source]);
        if (!db.prepare('INSERT OR IGNORE INTO companion_operations VALUES (?)').run(operation).changes) return 0;
        if (confirmed && confirmed.version!==service.editRevision(scope)) throw new Error('待确认的偏好已经变化');
        const replacements=new Map();
        for (const item of qualified.filter(i=>i.previous)) {
          const targets=service.read(scope,writer,item.kind).filter(row=>row.value===item.previous);
          if (targets.length!==1 || targets[0].id!==confirmed?.targets?.[item.previous]) throw new Error('无法唯一确认原偏好');
          replacements.set(targets[0].id,targets[0]);
        }
        for (const target of replacements.values()) deleteRow(key,scope.principalId,target);
        let saved=0;
        for (const item of qualified) {
          const value=item.value;
          if (!confirmed && db.prepare('SELECT 1 FROM companion_operations WHERE id=?').get(forgotten(key,item.kind,value))) continue;
          const id=digest(['companion-preference-v2',key,writer,epoch,grant.workspace,grant.since,job.source,item.offset,item.kind,value]);
          saved+=db.prepare(`INSERT INTO companion_automatic_preferences
            (id,scope_key,writer,epoch,workspace,grant_since,source,submitted,kind,value,quote,offset,confirmation)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
            .run(id,key,writer,epoch,grant.workspace,grant.since,job.source,job.submitted,item.kind,value,item.quote,item.offset,confirmed?.message??null).changes;
        }
        if (replacements.size && saved!==qualified.length) throw new Error('未完成更正，原记录已保留');
        return saved;
      });
    },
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
        const previous = action.op === 'replace' && !targets[0].workspaceIntake ? backup.lineage({...targets[0],key}) : null;
        for(const target of targets)deleteRow(key,user,target);
        const ids=[];
        for(const item of action.items){
          const prior=service.read(scope,writer,item.kind).find(row=>row.writer===writer&&row.value===item.value);
          if(prior && !prior.workspaceIntake){
            if(action.op==='replace')throw new Error('偏好已存在');
            ids.push(prior.id);continue;
          }
          if(prior)deleteRow(key,user,prior);
          const id=confirmedId(key,user,writer,epoch,draft.source,confirmation,item,draft.proof);
          // A fresh confirmation after reauthorization gets its own evidence and ID.
          db.prepare(`DELETE FROM companion_confirmed_preferences
            WHERE user_id=? AND scope_key=? AND writer=? AND value=? AND epoch<>?`).run(user,key,writer,item.value,epoch);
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
    read(scope,sid,kind='all',id=null,limit=-1){
      binding(scope,sid);
      if(kind!=='all'&&!['hobby','food','communication','habit'].includes(kind))return [];
      if(id!==null&&(typeof id!=='string'||!/^[a-f0-9]{64}$/u.test(id)))return [];
      if (!Number.isSafeInteger(limit) || limit < -1) throw new Error('偏好读取数量无效');
      const rows=readConfirmed(scope,sid,kind,id,false,limit).concat(backup.readImported(scope,sid,kind,id,limit),readAutomatic(scope,sid,kind,id,limit));
      return rows.sort((a,b)=>a.kind.localeCompare(b.kind) || a.value.localeCompare(b.value) || a.id.localeCompare(b.id));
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
    db.prepare('INSERT OR IGNORE INTO companion_operations VALUES (?)').run(forgotten(key,row.kind,row.value));
    if (row.workspaceIntake) return db.prepare('DELETE FROM companion_automatic_preferences WHERE scope_key=? AND id=?').run(key,row.id);
    if (row.portableId) return backup.deleteImported(key,row.id);
    return db.prepare('DELETE FROM companion_confirmed_preferences WHERE user_id=? AND scope_key=? AND id=?').run(user,key,row.id);
  }
  function readAutomatic(scope,sid,kind,id,limit) {
    return db.prepare(`SELECT p.id,p.writer,p.epoch,p.kind,p.value,p.source,p.quote,p.confirmation,1 AS workspaceIntake,
      CASE WHEN p.confirmation IS NULL THEN 'automatic' ELSE 'confirmed' END AS mode
      FROM companion_automatic_preferences p JOIN session_bindings b ON b.scope_key=p.scope_key AND b.session_id=p.writer
      JOIN session_authorization_revisions a USING(profile,session_id)
      WHERE b.profile=? AND p.scope_key=? AND b.blocked=0 AND p.epoch=a.revision AND ${enabled} AND ${audience}
      AND EXISTS (SELECT 1 FROM memory_meta cfg,json_each(cfg.value,'$.config.workspaceGrants') g
        WHERE cfg.key='session-policy:'||b.profile AND json_extract(g.value,'$.workspace')=p.workspace
        AND json_extract(g.value,'$.since')=p.grant_since AND json_extract(g.value,'$.principalId')=?
        AND json_extract(g.value,'$.roleId')=? AND json_extract(g.value,'$.spaceId')=?)
      AND (? IS NULL OR p.id=?) AND (?='all' OR p.kind=?) ORDER BY p.submitted DESC,p.id LIMIT ?`)
      .all(profile,scopeKey(scope),scope.principalId,sid,scope.principalId,scope.roleId,scope.spaceId,id,id,kind,kind,limit);
  }
  function readConfirmed(scope,sid,kind,id,evidence=false,limit=-1){
    return db.prepare(`SELECT p.id,p.writer,p.epoch,p.kind,p.value,p.source,p.quote,p.confirmation,'confirmed' AS mode
      ${evidence ? ',p.offset,p.proof' : ''}
      FROM companion_confirmed_preferences p JOIN session_bindings b ON b.scope_key=p.scope_key AND b.session_id=p.writer
      JOIN session_authorization_revisions a USING(profile,session_id)
      WHERE p.user_id=? AND p.scope_key=? AND b.profile=? AND b.blocked=0 AND p.state='active'
      AND p.epoch=a.revision AND ${enabled} AND ${audience} AND p.kind IN ('communication','food','hobby','habit')
      AND (? IS NULL OR p.id=?) AND (?='all' OR p.kind=?) AND cm1_approved_value(p.id,p.scope_key,p.user_id,p.writer,p.epoch,p.source,p.confirmation,p.kind,p.value,p.quote,p.offset,p.proof)=1
      ORDER BY p.kind,p.value,p.id LIMIT ?`).all(scope.principalId,scopeKey(scope),profile,scope.principalId,sid,id,id,kind,kind,limit);
  }
  return service;
}
