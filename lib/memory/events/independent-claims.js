import {classifySchedule} from './schedule-semantics.js';

// A held aggregate stays held. Only uncontested source membership can supply
// evidence for another independent, per-claim review.
export function independentScope(batch,group,identity,reviews,hard,input) {
  const review=batch.eventReview.find(r=>r.eventId===group.id),anchor=identity?.anchor;
  if(!review?.quarantined || !review.candidate || !anchor || group.kind!=='event' || group.ambiguous.length ||
    input.window.boundaryIncomplete || input.window.turnBoundaryIncomplete || input.window.sequenceGaps?.length ||
    review.reasons.some(r=>!['audit_issue','owns_affected_evidence'].includes(r)) ||
    batch.events.some(other=>other.id!==group.id && other.memberIds.some(id=>group.asserted.includes(id)))) return null;
  const objections=[...hard.filter(o=>o.kind!=='遗漏' && !o.rejectedLabel),...reviews.flatMap(r=>r.omissions).filter(o=>o.kind==='归属')].filter(o=>o.group===group.id);
  if(objections.length) return null;
  const objectionsBySource=reviews.flatMap(r=>r.disputed).filter(d=>d.fact[0]===group.id);
  // Rejecting an interpretation of a clause does not reject its literal text.
  // Store the exact relationship or attribute that cannot establish another claim.
  const denied=new Set(objectionsBySource.filter(({fact})=>fact[5]!=='label').flatMap(({fact})=>fact[2]));
  const withheldClaims=[...objectionsBySource.filter(({fact})=>fact[5]==='label').map(({fact})=>({sources:fact[2],fields:fact[3],links:fact[4]})),
    ...hard.filter(o=>o.group===group.id && o.rejectedLabel).map(o=>o.rejectedLabel)];
  if(denied.has(anchor)) return null;
  const sources=group.asserted.filter(id=>!denied.has(id));
  if(!sources.includes(anchor) || !sources.length) return null;
  return {event:group.id,anchor,sources,withheld:[...denied],withheldClaims};
}

// Replayed locally after the native receipt is verified. These decisions never
// change an extraction request, the whole-event audit, or its signed payload.
export function reviewedItems({batch,group,identity,first,final,holds,input,purpose,quotes}) {
  const review=batch.eventReview.find(r=>r.eventId===group.id);
  if(!review?.candidate || group.kind!=='event' || !identity) return null;
  const anchor=identity.anchor, members=new Set(group.asserted);
  const other=new Set(batch.events.filter(e=>e.id!==group.id).flatMap(e=>e.memberIds));
  const denied=new Set([...(group.ambiguous??[]),...purpose.uncertainMatterIds,...purpose.contextMatterIds,...other]);
  const permitted=new Set(purpose.assertedMatterIds);
  const blockedLabels=[], unbound=[], approved=new Map(), conflicts=new Set(), unsupported=new Set();
  const availability=new Set(['audit_issue','owns_affected_evidence','affected_by_review','purpose_uncertain','shares_quarantined_evidence','unsupported_adoption']);
  const entityBlocked=input.window.boundaryIncomplete || input.window.turnBoundaryIncomplete || input.window.omittedCount ||
    input.window.sequenceGaps?.length || review.reasons.some(r=>!availability.has(r));
  const key=(attribute,ids)=>JSON.stringify([attribute,...ids]);
  function proposals(row) {
    const [,statement,ids,fields,links,kind]=row;
    if(kind==='fact') return ids.length===1 && statement===quotes.get(ids[0]) ? [{kind:'fact',attribute:'original',at:ids[0],needs:[]}] : [];
    const items=[];
    for(const [attribute,selected] of Object.entries(fields)) {
      if(attribute==='references') continue;
      for(const at of selected) items.push({kind:'fact',attribute,at,needs:ids.filter(x=>x!==at)});
    }
    for(const [from,to,type] of links) items.push({kind:'relation',attribute:row.relationCode??type,edge:type,at:from,to,needs:[...new Set([to,...ids.filter(x=>x!==from)])]});
    return items;
  }
  const identityOf=item=>key(item.attribute,item.to?[item.at,item.to]:[item.at]);
  for(const r of final) for(const row of r.retained) if(row[0]===group.id) {
    for(const item of proposals(row)) {
      const k=identityOf(item), prior=approved.get(k);
      if(!prior) approved.set(k,{...item,supports:[item.needs]});
      else if(!prior.supports.some(s=>JSON.stringify(s)===JSON.stringify(item.needs))) prior.supports.push(item.needs);
    }
  }
  function labelHold(ids,fields,links) {
    blockedLabels.push({sources:ids,fields,links});
    for(const [,selected] of Object.entries(fields)) for(const id of selected) if(!links.length) unsupported.add(id);
    for(const [from] of links) unsupported.add(from);
  }
  const objections=new Set([...first,...final]);
  for(const r of objections) {
    for(const {fact,verdict} of r.disputed) {
      if(fact[0]!==group.id) continue;
      const items=proposals(fact);
      // Missing citations are not opposing semantic evidence. A complete
      // independent witness for the same proposition can still prove it.
      if(verdict==='支持' && items.length && items.every(i=>approved.has(identityOf(i)))) continue;
      if(fact[5]==='fact') for(const id of fact[2]) denied.add(id);
      else {labelHold(fact[2],fact[3],fact[4]);for(const i of items) conflicts.add(identityOf(i));}
    }
  }
  for(const o of [...holds,...[...objections].flatMap(r=>r.omissions)]) {
    if(o.group!==group.id) continue;
    if(o.rejectedLabel) {const x=o.rejectedLabel;labelHold(x.sources,x.fields??{},x.links??[]);continue;}
    if(o.kind==='遗漏' && o.type==='label') {unbound.push(o.ids);continue;}
    for(const id of o.ids??[]) denied.add(id);
  }
  for(const id of batch.protectedMatterIds??[]) denied.add(id);
  for(const id of members) if(!permitted.has(id)) denied.add(id);
  for(const edge of batch.events.find(e=>e.id===group.id)?.dependencies??[]) if(edge.kind==='adoption') denied.add(edge.fromId);
  const entityValid=!entityBlocked && !denied.has(anchor) && members.has(anchor) && approved.has(key('original',[anchor])) &&
    quotes.get(anchor)?.includes(identity.literalName);
  const withheldClaims=[...new Map(blockedLabels.map(x=>[JSON.stringify(x),x])).values()];
  // A missing/disputed connection contributes no premise. A direct quotation
  // may still stand on an independently supported, self-contained field.
  const direct=new Set([...approved.values()].filter(i=>i.kind==='fact' && i.attribute!=='original' && i.supports.some(s=>!s.length) && !conflicts.has(identityOf(i))).map(i=>i.at));
  const edges=[...approved.values()].filter(i=>i.kind==='relation');
  const unresolved=(a,b)=>unbound.some(ids=>ids.includes(a)&&ids.includes(b)) ||
    withheldClaims.some(c=>c.links.some(([x,y])=>x===a&&y===b));
  for(const edge of edges) if(unresolved(edge.at,edge.to)) conflicts.add(identityOf(edge));
  const usable=new Set([...members].filter(id=>entityValid && !denied.has(id) && approved.has(key('original',[id]))));
  let count;
  do {
    count=usable.size;
    for(const edge of edges) if(usable.has(edge.at) && !direct.has(edge.at) &&
      (!usable.has(edge.to) || conflicts.has(identityOf(edge))) && !edge.supports.some(s=>!conflicts.has(identityOf(edge)) && s.every(id=>usable.has(id)))) usable.delete(edge.at);
    for(const id of unsupported) if(!direct.has(id)) usable.delete(id);
  } while(usable.size!==count);
  const raw=new Set([...usable].filter(id=>!unsupported.has(id)));
  const facts=[],relations=[];
  for(const item of approved.values()) {
    const supported=item.supports.some(option=>option.every(id=>usable.has(id)));
    const valid=usable.has(item.at) && supported && !conflicts.has(identityOf(item)) &&
      !withheldClaims.some(c=>c.fields[item.attribute]?.includes(item.at));
    (item.kind==='fact'?facts:relations).push({attribute:item.attribute,at:item.at,...(item.to?{to:item.to,edge:item.edge}:{}),
      supports:item.supports,status:valid?'approved':'disputed'});
  }
  for(const ids of unbound) if(ids.length) relations.push({attribute:'unresolved',at:ids[0],supports:[ids.slice(1)],status:'disputed'});
  const sources=group.asserted.filter(id=>usable.has(id));
  const complete=entityValid && !review.quarantined && facts.every(f=>f.status==='approved') && relations.every(r=>r.status==='approved');
  const partial=entityValid && sources.includes(anchor) && facts.some(f=>f.attribute!=='original' && f.status==='approved' && raw.has(f.at));
  for(const ids of unbound) if(ids.length>1) withheldClaims.push({sources:ids,fields:{},links:ids.slice(1).flatMap(id=>[[ids[0],id,'unresolved'],[id,ids[0],'unresolved']])});
  return {event:group.id,anchor,entityStatus:entityValid?'approved':'disputed',
    aggregateStatus:complete?'approved':partial?'partially_approved':'quarantined',
    sources,raw:group.asserted.filter(id=>raw.has(id)),withheld:group.asserted.filter(id=>!usable.has(id)),withheldClaims,
    facts,relations,readinessComplete:complete};
}

const end=/[。，、,；;.!！]$/u;
const uncertain=/^(?:假设|假如|如果|比如|例如|是否|听说)|[？?“”「」]/u;
const actions={
  role_fact:/(?:由[^。；，]{1,16}负责|[\p{L}]{1,16}(?:还)?负责[^。；，])/u,
  notice_fact:/(?:通知|告诉|告知|发给|交给|寄给|送达|接到|收到)/u,
  progress_fact:/(?:目前只有|尚缺|还差|仅有|已经|已办好|尚未|仍未|还未|未确认|尚待|仍待|尚未凑齐|已通过|已获批)/u
};
export const literalKinds=Object.freeze([...Object.keys(actions),'rule_fact']);
export function literalRows(scope) {
  const rows=[];
  const rules=new Set(explicitRuleRows(scope).filter(r=>r[0]==='requires').flatMap(r=>r[3]));
  for(const {id,quote} of scope.clauses) {
    const text=quote.replace(end,'');
    if(rules.has(id) && text.length<=100) rows.push(['rule_fact','@',text,[id]]);
    if(text.length<3 || text.length>100 || uncertain.test(text) || /^(?:但|而|不过)?(?:他|她|它)(?:们|只是|已经|还|已|没|仍|也)/u.test(text)) continue;
    for(const [kind,pattern] of Object.entries(actions)) if(pattern.test(text)) {
      rows.push([kind,'@',text,[id]]);
    }
  }
  return rows;
}
export function hasLiteralEvidence(scope,fields,evidence) {
  const [kind,subject,text]=fields;
  return subject==='@' && literalRows(scope).some(([k,,value,[id]])=>k===kind && value===text && evidence.includes(id));
}

// These shapes carry explicit conjunction. A disjunction or example does not
// yield individually necessary conditions. Proposals still require entailment.
export function explicitRuleRows(scope) {
  const result=[];
  for(const {id,quote} of scope.clauses) {
    let terms;
    if(/^(?:假设|如果|例如|据说|听说)|转述|引用|举例|并非|并不要求|不是说|[？?]/u.test(quote)) continue;
    const quoted=/只有[“「]([^”」]{1,42})[”」](?:和|及|与)[“「]([^”」]{1,42})[”」][^。；]{0,16}(?:都|同时)[^。；]{0,12}才/u.exec(quote);
    const list=/必须同时(?:成立|满足|具备)的(?:前提|条件)[：:]([^；。！？]{3,96})/u.exec(quote);
    if(quoted) terms=quoted.slice(1);
    else if(list) terms=list[1].split(/[、，,]/u);
    if(!terms || terms.length<2 || terms.some(t=>!t || /或|任一|例如|可以/u.test(t))) continue;
    for(const condition of terms) {
      result.push(['requires','@',condition,[id]]);
      for(const source of scope.clauses) {
        const m=/^(?:目前|当前|但是|不过|但)?([^，；。]+?)(尚未|还未|仍未|还没|没有|未|已经|已)([^，；。]+)[，；。]?$/u.exec(source.quote);
        if(m && m[1]+m[3]===condition) result.push(['has_state',condition,['已','已经'].includes(m[2])?'met':'unmet',[id,source.id]]);
      }
    }
  }
  return result;
}


// A verifier, their dated confirmation and the earlier schedule must all be
// cited. The second half of the same utterance names the date being retained.
export function confirmationRows(scope) {
  const result=[];
  for(const [i,c] of scope.clauses.entries()) {
    const who=/^([\p{L}·]{2,18}?)(?:已经|已)核实(?:过)?[，,]$/u.exec(c.quote);
    const next=scope.clauses[i+1];
    if(!who || !next || next.messageId!==c.messageId || Number(next.id.slice(1))!==Number(c.id.slice(1))+1) continue;
    const kept=/^([\p{L}]{2,24})(?:的)?日期沿用(?:前条|之前|先前|原先)的安排[。，；,;]?$/u.exec(next.quote);
    if(!kept || !scope.ownerName.includes(kept[1].replace(/的$/u,''))) continue;
    const earlier=scope.clauses.slice(0,i).filter(s=>classifySchedule(s.quote,scope.ownerName,s.id)?.type==='event_date');
    if(earlier.length!==1) continue;
    const day=classifySchedule(earlier[0].quote,scope.ownerName,earlier[0].id);
    result.push(['confirms_date',who[1],day.value,[earlier[0].id,c.id,next.id]]);
  }
  return result;
}

export function independentAdmission(owner,grant,schedule) {
  const rules=explicitRuleRows(owner).filter(([kind])=>kind==='requires');
  return ({claim,decision})=>{
    const [k,s,v,state,value]=claim.fields;
    if(claim.boundFrom || s!=='@' && !['has_state','time','confirms_date'].includes(k) ||
      [...decision.evidence,...(decision.nameEvidence??[])].some(id=>!grant.sources.includes(id))) return false;
    const blocked=grant.withheldClaims?.some(({sources,fields,links})=>{
      const relevant={role_fact:'roles',notice_fact:'notification',requires:'conditions',time:['start_date','end_date','milestone_date'].includes(v)?'date':'time'}[k];
      if(relevant && fields[relevant]?.some(id=>decision.evidence.includes(id))) {
        // General event-time labels have no authority over resource availability.
        if(k!=='time' || s==='@') return true;
      }
      return ['requires','has_state','confirms_date'].includes(k) &&
        links.some(([a,b])=>sources.includes(a) && decision.evidence.includes(a) && decision.evidence.includes(b));
    });
    if(blocked) return false;
    if(literalKinds.includes(k)) return (!grant.raw || decision.evidence.every(id=>grant.raw.includes(id))) && hasLiteralEvidence(owner,claim.fields,decision.evidence);
    if(k==='confirms_date') return confirmationRows(owner).some(([,a,b,ids])=>s===a && v===b && ids.every(id=>decision.evidence.includes(id)));
    if(k==='requires') return rules.some(([,a,b,[id]])=>a===s && b===v && decision.evidence.includes(id));
    if(k==='has_state') return rules.some(([,,b])=>b===s);
    return k==='time' && schedule.some(c=>c.event===grant.event && c.owner===s && c.slot===v && c.status===state &&
      c.value===value && c.evidence.every(id=>grant.sources.includes(id)) && decision.evidence.includes(c.evidence.at(-1)));
  };
}
