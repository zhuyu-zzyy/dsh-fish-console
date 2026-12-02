import { createHash } from 'node:crypto';
import { tokenize, matchQuery } from '../tokenizer.js';
import { optedOutMatters } from './excluded-source-v3.js';

const schema = {
  event_passage_grants: `CREATE TABLE event_passage_grants (
    candidate TEXT PRIMARY KEY REFERENCES event_candidates(id), scope_key TEXT NOT NULL, writer TEXT NOT NULL,
    grant_revision INTEGER NOT NULL, candidate_revision INTEGER NOT NULL, independent INTEGER NOT NULL,
    batch TEXT NOT NULL REFERENCES event_review_batches(id), refs TEXT NOT NULL)`,
  event_passage_terms: `CREATE TABLE event_passage_terms (
    scope_key TEXT NOT NULL, term TEXT NOT NULL, candidate TEXT NOT NULL REFERENCES event_passage_grants(candidate) ON DELETE CASCADE,
    weight INTEGER NOT NULL, PRIMARY KEY(scope_key,term,candidate)) WITHOUT ROWID`,
  event_passage_by_candidate: 'CREATE INDEX event_passage_by_candidate ON event_passage_terms(candidate)',
};
const itemTable='event_item_reviews';
const itemDDL=`CREATE TABLE event_item_reviews (
  candidate TEXT PRIMARY KEY REFERENCES event_candidates(id), scope_key TEXT NOT NULL, review_json TEXT NOT NULL)`;
export function preparePassageSchema(db, migrate, migrateItems=migrate) {
  const stored=db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(itemTable);
  if(!stored && migrateItems) db.exec(itemDDL);
  else if(stored?.sql!==itemDDL) throw Object.assign(new Error('Unsupported item review schema'),{code:'MEMORY_SCHEMA_VERSION'});
  for (const [name, ddl] of Object.entries({...schema,event_passage_evidence:'CREATE TABLE event_passage_evidence (candidate TEXT NOT NULL REFERENCES event_passage_grants(candidate) ON DELETE CASCADE,scope_key TEXT NOT NULL,clause TEXT NOT NULL REFERENCES event_clauses(clause_id),PRIMARY KEY(candidate,clause))',event_passage_evidence_clause:'CREATE INDEX event_passage_evidence_clause ON event_passage_evidence(scope_key,clause,candidate)'})) {
    const existing = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name);
    if (!existing && (Object.hasOwn(schema,name)?migrate:migrateItems)) db.exec(ddl);
    else if (existing?.sql !== ddl) throw Object.assign(new Error('Unsupported source passage schema'), {code:'MEMORY_SCHEMA_VERSION'});
  }
}
const digest = (scope,token) => createHash('sha256').update(JSON.stringify([scope,token])).digest('hex');
const terms = s => tokenize(s,{query:true}).filter(t=>t.length>1);
// When the only hold is an explicitly enumerated uncertain purpose, a clean
// ownership review can still attest independent literal passages. Only named
// messages participate. Both uncertain evidence and anything relying on it
// are excluded. This path grants no structured fact and cannot approve an event.
export function namedUncontestedMatters(checked,event,name,unavailable=new Set()) {
  const review=checked.batch.eventReview.find(r=>r.eventId===event.id);
  if(review?.verdict!=='complete' || !review.quarantined || !review.candidate || review.issueCodes.length ||
      review.reasons.length!==1 || review.reasons[0]!=='purpose_uncertain' || !event.uncertainIds.length ||
      event.contextIds.length || event.dependencies.some(e=>e.kind==='adoption')) return [];
  const uncertain=new Set(event.uncertainIds);
  const denied=new Set([...checked.batch.protectedMatterIds,...uncertain,...unavailable]);
  for(const c of checked.purpose.checks) if(uncertain.has(c.matterId)) for(const id of c.supportIds) denied.add(id);
  let previous;
  do {
    previous=denied.size;
    for(const edge of event.dependencies) if(denied.has(edge.toId)) denied.add(edge.fromId);
  } while(previous!==denied.size);
  const asserted=new Set(event.assertionIds.filter(id=>!denied.has(id)));
  if(!asserted.has(name.anchor)) return [];
  const input=checked.input,segments=new Map(input.segments.map(s=>[s.id,s]));
  const namedMessages=new Set();
  const owned=input.matters.filter(m=>asserted.has(m.id));
  for(const m of owned) for(const key of m.segmentIds) {
    const s=segments.get(key);
    if(s.quote.includes(name.literalName)) namedMessages.add(s.sourceId);
  }
  return owned.filter(m=>m.segmentIds.every(k=>namedMessages.has(segments.get(k).sourceId))).map(m=>m.id);
}

// Only separately approved fields and edges can accompany the literal evidence.
export function projectReviewedParts(review,parts) {
  if(review.entityStatus!=='approved') return null;
  const quotes=[],ids=[],byMatter=new Map();
  for(const p of parts) {
    if(!review.raw.includes(p.matter)) continue;
    if(!byMatter.has(p.matter)) {byMatter.set(p.matter,quotes.length);quotes.push('');ids.push(p.matter);}
    quotes[byMatter.get(p.matter)]+=p.text;
  }
  if(!byMatter.has(review.anchor) || !quotes.length) return null;
  const compact = rows=>rows.filter(i=>i.status==='approved' && i.attribute!=='original' && byMatter.has(i.at) &&
      (!i.to || byMatter.has(i.to)) && i.supports.some(s=>s.every(id=>byMatter.has(id))))
    .map(i=>i.to?[i.attribute,byMatter.get(i.at),byMatter.get(i.to)]:[i.attribute,byMatter.get(i.at)]);
  return {aggregateStatus:'partially_approved',quotes,items:{facts:compact(review.facts),relations:compact(review.relations)},
    readinessComplete:false};
}

export function removeItemEvidence(review,removed) {
  const denied=new Set([...review.withheld,...removed]);
  for(const edge of review.relations) if(edge.edge==='correction' && removed.has(edge.at)) denied.add(edge.to);
  const direct=new Set(review.facts.filter(f=>f.attribute!=='original' && f.status==='approved' && f.supports.some(s=>!s.length)).map(f=>f.at));
  let size;
  do {
    size=denied.size;
    for(const edge of review.relations) if(edge.status==='approved' && denied.has(edge.to) && !direct.has(edge.at)) denied.add(edge.at);
  } while(size!==denied.size);
  const remaining=i=>i.status==='approved' && !denied.has(i.at) && (!i.to || !denied.has(i.to)) && i.supports.some(s=>s.every(id=>!denied.has(id)));
  const update=items=>items.map(i=>remaining(i)?i:{...i,status:'disputed'});
  const facts=update(review.facts),relations=update(review.relations);
  const entityStatus=denied.has(review.anchor)?'disputed':review.entityStatus;
  const sources=review.sources.filter(id=>!denied.has(id)),raw=review.raw.filter(id=>!denied.has(id));
  const valid=entityStatus==='approved' && facts.some(f=>f.attribute!=='original' && f.status==='approved' && raw.includes(f.at));
  return {...review,entityStatus,aggregateStatus:valid?'partially_approved':'quarantined',sources,raw,
    withheld:[...denied],facts,relations,readinessComplete:false};
}
export function createSourcePassages({db,validClause,sessionPermits}) {
  const reviewRow=db.prepare('SELECT review_json FROM event_item_reviews WHERE candidate=? AND scope_key=?');
  const saveReview=db.prepare('INSERT INTO event_item_reviews VALUES (?,?,?) ON CONFLICT(candidate) DO UPDATE SET review_json=excluded.review_json');
  const review=(key,candidate)=>{const row=reviewRow.get(candidate,key);return row?JSON.parse(row.review_json):null;};
  const binding=db.prepare('SELECT revision FROM session_authorization_revisions WHERE profile=? AND session_id=?');
  const position=db.prepare('SELECT role,sequence FROM event_source_positions WHERE scope_key=? AND session_id=? AND source_id=?');
  const refer=db.prepare('INSERT INTO event_passage_evidence VALUES (?,?,?)');
  function bindEvidence(id,key,refs) {
    db.prepare('DELETE FROM event_passage_evidence WHERE candidate=?').run(id);
    for(const [clause] of refs) refer.run(id,key,clause);
  }
  const addTerm=db.prepare('INSERT INTO event_passage_terms VALUES (?,?,?,?)');
  const remove=db.prepare('DELETE FROM event_passage_grants WHERE candidate=?');
  const getGrant=db.prepare(`SELECT g.*,j.review_json FROM event_passage_grants g
    LEFT JOIN event_item_reviews j ON j.candidate=g.candidate AND j.scope_key=g.scope_key
    JOIN event_candidates c ON c.id=g.candidate AND c.scope_key=g.scope_key
    JOIN event_candidate_reviews r ON r.candidate_id=c.id AND r.scope_key=g.scope_key AND r.batch_id=g.batch
    JOIN event_review_batches b ON b.id=g.batch AND b.scope_key=g.scope_key AND (b.state='active' OR g.independent=2)
    JOIN session_bindings w ON w.scope_key=g.scope_key AND w.session_id=g.writer AND w.profile=? AND w.blocked=0
    JOIN session_authorization_revisions a ON a.profile=w.profile AND a.session_id=w.session_id AND a.revision=g.grant_revision
    LEFT JOIN events e ON e.id=c.event_id AND e.scope_key=g.scope_key
    WHERE g.scope_key=? AND g.candidate=? AND (
      (g.independent=1 AND c.status='quarantined' AND c.revision=g.candidate_revision) OR
      (g.independent=2 AND c.status IN ('quarantined','invalidated','accepted') AND c.revision=g.candidate_revision) OR
      (g.independent IN (0,1) AND c.status='accepted' AND c.revision=g.candidate_revision+1 AND e.status='active' AND e.revision=1))`);
  // A common term with a truncated posting list cannot establish a unique owner.
  const hits=db.prepare('SELECT candidate,weight FROM event_passage_terms WHERE scope_key=? AND term=? LIMIT 33');
  function stage({info,checked,event,id,safe,byMatter,writer,batch,duplicate=false,itemReview}) {
    const previous=duplicate && db.prepare('SELECT * FROM event_passage_grants WHERE candidate=?').get(id);
    if(duplicate && !previous) return;
    if(!duplicate) {
      const fence=binding.get(info.scope.profile,writer)?.revision;
      if(fence) saveReview.run(id,info.key,JSON.stringify({...itemReview,writer,grantRevision:fence}));
    }
    const withdraw=()=>{ if(previous) { remove.run(id); const prior=review(info.key,id); if(prior?.facts) saveReview.run(id,info.key,JSON.stringify({...prior,aggregateStatus:'quarantined',sources:[],raw:[]})); } };
    const origin=checked.input,sem=checked.statementReview?.semantics;
    const name=sem?.names?.find(n=>n.event===event.id);
    if (!name || event.kind!=='event' || origin.window.boundaryIncomplete || origin.window.turnBoundaryIncomplete ||
        origin.window.omittedCount || origin.window.sequenceGaps.length) return withdraw();
    const independent=sem.independentScopes?.find(g=>g.event===event.id);
    const excluded=optedOutMatters(origin),asserted=new Set(checked.purpose.assertedMatterIds);
    const shared=new Set(checked.batch.events.filter(e=>e.id!==event.id).flatMap(e=>e.memberIds));
    const partial=itemReview?.aggregateStatus==='partially_approved';
    if(itemReview && (itemReview.entityStatus!=='approved' || itemReview.aggregateStatus==='quarantined')) return withdraw();
    const eligible=new Set(partial ? itemReview.sources : safe ? event.assertionIds : independent?.sources ?? namedUncontestedMatters(checked,event,name,new Set([...excluded,...shared])));
    if(!eligible.size) return withdraw();
    const refs=[],index=new Map();
    let anchor=false;
    for(const m of origin.matters) {
      if(!eligible.has(m.id) || !asserted.has(m.id) || excluded.has(m.id) || shared.has(m.id)) continue;
      for(const clauseId of byMatter.get(m.id)) {
        const {source,clause}=validClause(info,clauseId,true);
        const pos=position.get(info.key,writer,source.source_id);
        if(source.session_id!==writer || !source.speaker || pos?.role!=='user') return withdraw();
        refs.push(itemReview ? [clauseId,clause.revision,source.revision,m.id] : [clauseId,clause.revision,source.revision]);
        if(m.id===name.anchor && clause.text.includes(name.literalName)) anchor=true;
        for (const t of terms(clause.text)) index.set(t,1);
      }
    }
    if(!anchor || !refs.length || refs.length>64) return withdraw();
    for(const t of terms(name.literalName)) index.set(t,5);
    const epoch=binding.get(info.scope.profile,writer)?.revision;
    if(!epoch) return withdraw();
    if(previous) {
      const prior=review(info.key,id);
      if(previous.grant_revision!==epoch || !prior?.facts || !itemReview) {
        if(previous.grant_revision!==epoch || previous.refs!==JSON.stringify(refs) || previous.batch!==batch) withdraw();
        return;
      }
      if(prior.anchor!==itemReview.anchor || prior.entityStatus!=='approved' || itemReview.entityStatus!=='approved') return withdraw();
      const old=JSON.parse(previous.refs),present=new Set(refs.map(x=>JSON.stringify(x)));
      const missing=new Set(old.filter(x=>!present.has(JSON.stringify(x))).map(x=>x[3]));
      const next=removeItemEvidence(prior,missing);
      const comparable=i=>JSON.stringify([i.attribute,i.at,i.to??null]);
      for(const field of ['facts','relations']) {
        const kept=new Set(itemReview[field].filter(i=>i.status==='approved').map(comparable));
        next[field]=next[field].map(i=>kept.has(comparable(i))?i:{...i,status:'disputed'});
      }
      next.raw=next.raw.filter(m=>itemReview.raw.includes(m));
      next.withheldClaims=[...new Map([...prior.withheldClaims,...itemReview.withheldClaims].map(c=>[JSON.stringify(c),c])).values()];
      if(!missing.size && previous.refs===JSON.stringify(refs) && previous.batch===batch &&
          prior.aggregateStatus===itemReview.aggregateStatus && JSON.stringify(prior.facts)===JSON.stringify(itemReview.facts) &&
          JSON.stringify(prior.relations)===JSON.stringify(itemReview.relations) && JSON.stringify(prior.raw)===JSON.stringify(itemReview.raw)) return;
      if(!next.raw.includes(next.anchor) || !next.facts.some(f=>f.attribute!=='original' && f.status==='approved')) return withdraw();
      const current=db.prepare('SELECT revision,status FROM event_candidates WHERE id=?').get(id);
      const revision=current.status==='accepted'?current.revision-1:current.revision;
      saveReview.run(id,info.key,JSON.stringify(next));
      bindEvidence(id,info.key,old.filter(x=>next.sources.includes(x[3])));
      db.prepare('UPDATE event_passage_grants SET refs=?,independent=1,candidate_revision=?,batch=? WHERE candidate=?')
        .run(JSON.stringify(old.filter(x=>next.sources.includes(x[3]))),revision,batch,id);
      return;
    }
    db.prepare('INSERT INTO event_passage_grants VALUES (?,?,?,?,1,?,?,?)')
      .run(id,info.key,writer,epoch,Number(partial || !safe),batch,JSON.stringify(refs));
    if(itemReview) bindEvidence(id,info.key,refs);
    for(const [token,weight] of index) addTerm.run(info.key,digest(info.key,token),id,weight);
  }
  function read(info,reader,query) {
    if(!reader || !sessionPermits(info.scope,info.key,reader) || typeof query!=='string' || !matchQuery(query)) return [];
    const words=terms(query),ranks=new Map();
    for(const token of new Set([...words.slice(0,24),...words.slice(-24)])) {
      const rows=hits.all(info.key,digest(info.key,token)); if(rows.length>32) continue;
      for(const {candidate,weight} of rows) ranks.set(candidate,(ranks.get(candidate)??0)+weight);
    }
    const passages=[];
    for(const [candidate,score] of [...ranks].sort((a,b)=>b[1]-a[1] || a[0].localeCompare(b[0])).slice(0,12)) {
      if(score<2) break;
      const row=getGrant.get(info.scope.profile,info.key,candidate); if(!row) continue;
      const parts=[],refs=JSON.parse(row.refs);
      const decision=row.review_json?JSON.parse(row.review_json):null;
      const partial=decision?.aggregateStatus==='partially_approved';
      for(const [id,cr,sr,matter] of refs) {
        try {
          const {source,clause}=validClause(info,id,true);
          const p=position.get(info.key,row.writer,source.source_id);
          if(!source.speaker || source.session_id!==row.writer || p?.role!=='user' || cr!==clause.revision || sr!==source.revision) break;
          parts.push({matter,speaker:source.speaker,sequence:p.sequence,start:clause.start,end:clause.end,text:clause.text});
        } catch(error) {
          if(!['MEMORY_EVENT_AUTHORIZATION','MEMORY_EVENT_SOURCE_DELETED','MEMORY_NOT_FOUND'].includes(error.code)) throw error;
          break;
        }
      }
      // Suppress the entire passage if revocation removed a correction or qualifier.
      if(!parts.length || parts.length!==refs.length) continue;
      parts.sort((a,b)=>a.sequence-b.sequence || a.start-b.start);
      if(parts.some(p=>p.speaker!==parts[0].speaker)) continue;
      if(partial) {
        const projection=projectReviewedParts(decision,parts);
        if(!projection) continue;
        passages.push({candidate,speaker:parts[0].speaker,...projection});
        if(passages.length===2) break;
        continue;
      }
      const quotes=[];
      let last;
      for(const p of parts) {
        if(last && last.sequence===p.sequence && last.end===p.start) quotes[quotes.length-1]+=p.text;
        else quotes.push(p.text);
        last=p;
      }
      passages.push({candidate,speaker:parts[0].speaker,quotes});
      if(passages.length===2) break;
    }
    return passages;
  }
  function beforeRemoval(info,plan) {
    const saved=[];
    const affected=new Set([...plan.candidates,...plan.reviewCandidates].map(c=>c.id));
    for(const {id} of plan.clauses) for(const {candidate} of db.prepare('SELECT candidate FROM event_passage_evidence WHERE scope_key=? AND clause=?').all(info.key,id)) affected.add(candidate);
    for(const c of affected) {
      const row=getGrant.get(info.scope.profile,info.key,c);
      if(row?.review_json && JSON.parse(row.review_json).facts) saved.push(row);
    }
    return saved;
  }
  function afterRemoval(info,rows,plan) {
    const removedClauses=new Set(plan.clauses.map(c=>c.id));
    for(const row of rows) {
      const old=JSON.parse(row.review_json),refs=JSON.parse(row.refs);
      const changed=new Set(refs.filter(([id])=>removedClauses.has(id)).map(r=>r[3]));
      const revised=removeItemEvidence(old,changed);
      saveReview.run(row.candidate,info.key,JSON.stringify(revised));
      if(revised.aggregateStatus!=='partially_approved') {remove.run(row.candidate);continue;}
      const next=[],tokens=new Map();
      for(const [id,cr,,m] of refs) {
        if(!revised.sources.includes(m)) continue;
        const {clause,source}=validClause(info,id,true);
        if(clause.revision!==cr) throw new Error('Source evidence revision changed');
        next.push([id,cr,source.revision,m]);
        for(const t of terms(clause.text)) tokens.set(t,Math.max(tokens.get(t)??0,m===revised.anchor?5:1));
      }
      const candidate=db.prepare('SELECT revision FROM event_candidates WHERE id=? AND scope_key=?').get(row.candidate,info.key);
      db.prepare('UPDATE event_passage_grants SET refs=?,independent=2,candidate_revision=? WHERE candidate=?')
        .run(JSON.stringify(next),candidate.revision,row.candidate);
      bindEvidence(row.candidate,info.key,next);
      db.prepare('DELETE FROM event_passage_terms WHERE candidate=?').run(row.candidate);
      for(const [t,weight] of tokens) addTerm.run(info.key,digest(info.key,t),row.candidate,weight);
    }
  }
  return {stage,read,review,beforeRemoval,afterRemoval,
    retains:(info,source)=>!!db.prepare('SELECT 1 FROM event_clauses c JOIN event_passage_evidence x ON x.scope_key=c.scope_key AND x.clause=c.clause_id WHERE c.scope_key=? AND c.source_id=? LIMIT 1').get(info.key,source),
    drop:id=>{remove.run(id);db.prepare('DELETE FROM event_item_reviews WHERE candidate=?').run(id);},
    visibleWhole(info,candidate) {
      const r=review(info.key,candidate);
      if(r?.writer && (!sessionPermits(info.scope,info.key,r.writer) || binding.get(info.scope.profile,r.writer)?.revision!==r.grantRevision)) return false;
      if(r?.aggregateStatus && r.aggregateStatus!=='approved') return false;
      const g=db.prepare('SELECT writer,grant_revision FROM event_passage_grants WHERE candidate=? AND scope_key=?').get(candidate,info.key);
      return (!g && !r?.facts) || !!g && sessionPermits(info.scope,info.key,g.writer) && binding.get(info.scope.profile,g.writer)?.revision===g.grant_revision;
    },
  };
}
