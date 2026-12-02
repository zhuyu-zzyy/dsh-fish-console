import { optedOutMatters } from './excluded-source-v3.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseModelJson } from '../model-json.js';
import { EVENT_DEPENDENCY_KINDS_V19, EVENT_FACETS_V19, EVENT_LIMITS_V19, parseEventAuditV19, sealEventBatchV19 } from './contract-v19.js';
import { draftPage, evidenceIds, evidenceRows, factPrompt, labelPrompt, citedFactPrompt, citedLabelPrompt, matterId } from './statement-draft-v19.js';
import { buildInstanceRequest, parseInstanceGroups, parseInstanceDetails, checkInstanceOutline, validateInstanceGroups } from './instance-planning-v19.js';
import { bindSourceStatements, referenceImpact, partitionExplicitScope, sharedPreferenceSources, resolveUncertainScopes } from './statement-bindings-v3.js';
import {independentScope,reviewedItems} from './independent-claims.js';
import {eventSchedule,scheduleConstraint} from './schedule-semantics.js';
import { citedAudit, decideClauseOwner, proposeSourceLabels, verifyStandaloneScope, confirmBookingObjects, supplementPrompt, decodeSupplement, mergeCitedFacts, linkAdmission, resolvePartialLabels } from './statement-citations-v19.js';

const invalid = code => Object.assign(new Error('Invalid source-bound statement receipt'), { code });
const planError = 'MEMORY_EVENT_PLAN_OUTPUT', reviewError = 'MEMORY_EVENT_AUDIT_OUTPUT';
const exact = (object, keys) => object && typeof object === 'object' && !Array.isArray(object)
  && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
const plainText = (text, limit) => typeof text === 'string' && text.trim().length > 0 && text.length <= limit;
const request = (content, data) => ({ messages: [{ role: 'system', content }, { role: 'user', content: JSON.stringify(data) }], maxTokens: 4096 });
const digest = request => createHash('sha256').update(JSON.stringify(request)).digest('hex');
const maximum = stage => stage === 'audit' || stage === 'repair_audit' ? EVENT_LIMITS_V19.auditMaxChars : EVENT_LIMITS_V19.planMaxChars;

function decoded(text, stage) {
  const code = stage === 'audit' || stage === 'repair_audit' ? reviewError : planError;
  if (!plainText(text, maximum(stage))) throw invalid(code);
  try { return parseModelJson(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/iu, '$1')); }
  catch (error) { throw invalid(error.code === 'MEMORY_MODEL_DUPLICATE_KEY' ? 'MEMORY_EVENT_AUDIT_AMBIGUOUS_JSON' : code); }
}

// Keep independent items on the same page when small. An individual item's
// evidence is never cut into fragments to meet a page limit.
function groupPages(outline, purpose) {
  const pages = [];
  for (const [index, group] of outline.groups.entries()) {
    const asserted = group.members.filter(id => purpose.assertedMatterIds.includes(id) && !group.ambiguous.includes(id));
    const entry = { id: 'e' + index, ...group, asserted };
    let page = pages.at(-1);
    if (!page || page.length === 12 || page.reduce((n,g) => n + g.members.length, 0) + group.members.length > 24) {
      page = []; pages.push(page);
    }
    page.push(entry);
  }
  return pages;
}

const reviewInstruction = '独立读原话，逐条检查 proposed 的结论和标注。每个编号都是一个待核说法。对照引文、具体对象和时间。'
  + '每行返回一个单独 JSON 数组。对每个整数序号写 [序号,"支持",证据编号数组] 或 [序号,"质疑",证据编号数组,"具体理由"]。支持须核过本行所列各引文及关系两端。'
  + '再检查整件事是否完整。若有两项启动前提，要能分别找到每项、当前状态及其指向。需要等待确认才办理的子动作应指向实际办理的对象。只在原话明确时要求一条关系。'
  + '遗漏事实写 [组号,"遗漏事实",涉及的原句编号数组,"具体理由"]，缺字段或关系写 [组号,"遗漏关系",涉及的原句编号数组,"具体理由"]。归错事项或把上下文当现实事实写 [组号,"归属",原句编号数组,"具体理由"]。'
  + '不从记录日期补活动日期，不从已知情补同意，不从已获授权补已启动。每个受审组最后写 [组号,"核毕",[本组的锚点编号]]。无需另列已报告的关系。';
const repairInstruction = ' 这是本作业唯一一轮局部修订。只补 disputed 或 omissions 指定的内容。retained 由程序保留，已充分覆盖的重复摘要可以删除。只返回 replacements 所需的新行，协议同初稿。';

function project(pages, rows, context, outline) {
  const events = pages.flat().map(group => {
    const fields = Object.fromEntries(EVENT_FACETS_V19.map(key => [key, new Set()]));
    const edges = new Map();
    for (const [owner,, ,facets,links] of rows) {
      if (owner !== group.id) continue;
      for (const [key,values] of Object.entries(facets)) for (const id of values) fields[key].add(id);
      for (const link of links) { edges.set(JSON.stringify(link), link); fields.references.add(link[0]); }
    }
    return { id: group.id, facets: Object.fromEntries(Object.entries(fields).map(([k,v]) => [k,[...v]])), links: [...edges.values()] };
  });
  const plan = parseInstanceDetails(JSON.stringify({ events }), context, outline);
  checkInstanceOutline(outline, plan, context);
  return plan;
}

function checkPage(rows, groups, facts, known, literal = new Set(), alternate) {
  if (!Array.isArray(rows) || rows.length > 512 || rows.some(row => !Array.isArray(row))) throw invalid(reviewError);
  const judgments = new Map(), omissions = [], checkedGroups = new Set();
  // These rows are reconstructed from checked source spans. Semantic
  // proposals still need an explicit model verdict with every citation.
  facts.forEach((fact,i)=>{ if (literal.has(fact)) judgments.set(i,{fact,supported:true,evidence:fact[2]}); });
  for (const row of rows.filter(row => typeof row[0] === 'number')) {
    if (!Array.isArray(row) || (row.length !== 4 && !(row.length === 3 && row[1] === '支持'))) throw invalid(reviewError);
    const [i,verdict,citations,reason] = row, fact = facts[i];
    if (!Number.isSafeInteger(i) || !fact || judgments.has(i) || !['支持','质疑'].includes(verdict)
      || (row.length === 4 && !plainText(reason,1024))) throw invalid(reviewError);
    const evidence = evidenceIds(citations, known, reviewError);
    const matches=(id,cited)=>id===cited || alternate?.(fact[0],id,cited)===true;
    if (verdict === '支持' && !evidence.some(id=>fact[2].some(required=>matches(required,id)))) throw invalid(reviewError);
    const required = [...fact[2], ...fact[4].flatMap(edge => edge.slice(0,2))];
    const missing = required.filter(id => !evidence.some(cited=>matches(id,cited)));
    judgments.set(i, { fact, verdict, supported: verdict === '支持' && !missing.length, evidence,
      reason: verdict === '支持' && missing.length ? '审核尚未逐一证实引文或关系端点 ' + [...new Set(missing)].join('、') : reason });
  }
  if (judgments.size !== facts.length) throw invalid(reviewError);
  for (const [owner,kind,rawIds,reason,...rest] of rows.filter(row => typeof row[0] !== 'number')) {
    const group = groups.find(g => g.id === owner);
    if (!group || rest.length || !Array.isArray(rawIds) || !rawIds.length) throw invalid(reviewError);
    const ids = evidenceIds(rawIds,known,reviewError);
    if (!ids.some(id => group.members.includes(id))) throw invalid(reviewError);
    if (kind === '核毕') {
      if (checkedGroups.has(owner) || reason !== undefined || !ids.some(id => group.anchors.includes(id))) throw invalid(reviewError);
      checkedGroups.add(owner); continue;
    }
    if (!['遗漏事实','遗漏关系','归属'].includes(kind) || !plainText(reason,1024)) throw invalid(reviewError);
    omissions.push({ group:owner,kind:kind === '归属' ? '归属' : '遗漏',type:kind === '遗漏关系' ? 'label' : 'fact',ids,reason });
  }
  if (checkedGroups.size !== groups.length) throw invalid(reviewError);
  for (const group of groups) {
    const covered = new Set(facts.filter(f => f[0] === group.id && f[5] === 'fact').flatMap(f => f[2]));
    const missing = group.asserted.filter(id => !covered.has(id));
    if (missing.length) omissions.push({ group: group.id, kind: '遗漏', type:'fact', ids: missing, reason: '原话中的陈述尚未得到逐条覆盖。' });
    if (group.ambiguous.length) omissions.push({ group: group.id, kind: '归属', ids: group.ambiguous, reason: '这部分原话的事项归属待核实。' });
  }
  const retained = [], disputed = [];
  for (let i=0; i<facts.length; i++) {
    const judgment = judgments.get(i);
    if (judgment.supported) retained.push(facts[i]); else disputed.push(judgment);
  }
  return { retained, disputed, omissions };
}

function seal(context, plan, pages, reviews, hard) {
  const issues = new Map(pages.flat().map(g => [g.id, new Map()]));
  function hold(group, citations, reason) {
    const issue = { code: 'unresolved_reference', facet: null, matterIds: [...new Set(citations)], relatedEventIds: [], reason };
    issues.get(group).set(JSON.stringify(issue), issue);
  }
  for (const finding of [...hard, ...reviews.flatMap(r => r.omissions)]) hold(finding.group, finding.ids, finding.reason);
  for (const { fact, evidence, reason } of reviews.flatMap(r => r.disputed)) hold(fact[0], [...fact[2], ...evidence], reason);
  const audits = [];
  for (let start=0; start<plan.events.length; start+=EVENT_LIMITS_V19.auditBatchSize) {
    const focusEventIds = plan.events.slice(start,start+EVENT_LIMITS_V19.auditBatchSize).map(e => e.id);
    const checks = focusEventIds.map(eventId => ({ eventId, issues: [...issues.get(eventId).values()] }));
    audits.push(parseEventAuditV19(JSON.stringify({ auditFormat: 2, checks }), { ...context, plan, focusEventIds, auditFormat: 2 }));
  }
  return sealEventBatchV19({ ...context, eventPlan: plan, audits });
}

// Both the pipeline and the owning Worker advance this exact protocol. Each
// request is derived from the trusted input and all preceding model receipts.
export function* statementSteps(context, version = 1, semantics = {}, collectItems) {
  const names=version>=4 ? new Map() : undefined;
  if (version>=3) {
    const withheld=optedOutMatters(context.input);
    if ([...context.purpose.assertedMatterIds,...context.purpose.uncertainMatterIds].some(id=>withheld.has(id))) throw invalid(planError);
  }
  const draftPrompt = version >= 2 ? { fact:citedFactPrompt, label:citedLabelPrompt } : { fact:factPrompt, label:labelPrompt };
  const known = new Set(context.input.matters.map(m => m.id));
  const segments = new Map(context.input.segments.map(s => [s.id,s.quote]));
  const quotes = new Map(context.input.matters.map(m => [m.id,m.segmentIds.map(id => segments.get(id)).join('')]));
  function outlineFor(text) {
    const wire = decoded(text,'instances');
    if (!exact(wire,['instances','independent','unresolved']) || ![wire.instances,wire.independent,wire.unresolved].every(Array.isArray)) throw invalid(planError);
    if (wire.independent.length === 1 && !Array.isArray(wire.independent[0])) wire.independent = [wire.independent];
    if (version >= 2) {
      const contextOnly = new Set(context.purpose.checks.filter(c=>c.disposition==='context_only').map(c=>c.matterId));
      const eligibleOnly = values => values.filter(id=>!contextOnly.has(matterId(id))).map(matterId);
      if (wire.independent.some(g=>!Array.isArray(g))) throw invalid(planError);
      // A single redundant list wrapper does not change who owns a clause.
      // Multiple nested lists may mean different items and cannot be flattened.
      wire.independent=wire.independent.map(g=>g.length===1 && Array.isArray(g[0]) ? g[0] : g)
        .map(eligibleOnly).filter(g=>g.length);
      if (version>=3) for (const [left,right,shared] of sharedPreferenceSources(context)) {
        const owners=wire.independent.filter(g=>g.includes(shared));
        if (owners.length===2 && owners.some(g=>g.includes(left)) && owners.some(g=>g.includes(right))) {
          wire.independent=wire.independent.map(g=>g.filter(id=>id!==shared)).filter(g=>g.length);
          wire.independent.push([shared]);
        }
      }
      if (version>=3 && wire.instances.length===1) {
        const event=wire.instances[0];
        if (event?.members==='remaining' && typeof event.label==='string' && event.label.length>=2) {
          const hits=[...quotes].filter(([,quote])=>quote.includes(event.label));
          if (hits.length===1 && context.purpose.assertedMatterIds.includes(hits[0][0]) && hits[0][1].startsWith(event.label)
            && /^(?:只有|必须|安排在|定于|将于|改到)/u.test(hits[0][1].slice(event.label.length))
            && !wire.unresolved.map(matterId).includes(hits[0][0]) && wire.independent.some(ids=>ids.length===1 && ids[0]===hits[0][0])) {
            // The named event is literally the subject of its own rule or date.
            event.anchor=hits[0][0]; wire.independent=wire.independent.filter(ids=>!ids.includes(event.anchor));
          }
        }
      }
      wire.unresolved=eligibleOnly(wire.unresolved);
      for (const group of wire.instances) if (Array.isArray(group?.members)) group.members=eligibleOnly(group.members);
    }
    // A literal anchor explicitly owned here can occur only in this group.
    // Never move an anchor already claimed by another named or independent item.
    for (const group of wire.instances) {
      if (!group || !Array.isArray(group.members)) continue;
      const anchor = matterId(group.anchor);
      if (group.members.map(matterId).includes(anchor) || typeof group.label !== 'string' || !quotes.get(anchor)?.includes(group.label)) continue;
      const claimed = wire.instances.some(other => other !== group && (!Array.isArray(other?.members) || other.members.map(matterId).includes(anchor)))
        || [...wire.independent.flat(),...wire.unresolved].map(matterId).includes(anchor);
      if (!claimed) group.members.push(anchor);
    }
    return parseInstanceGroups(JSON.stringify(wire),context,names);
  }
  function* planStep(stage,index,initial,decode,recover) {
    const text = yield { stage,index,request:initial };
    try { return decode(text); } catch (error) {
      if (error.code !== planError) throw error;
      const messages = initial.messages.map((m,i) => i ? { ...m,content:JSON.stringify({...JSON.parse(m.content), previousResponse:text}) }
        : { ...m, content: m.content + ' previousResponse 是上次未通过格式、归组或引文范围校验的回执。每个应处理的编号必须有正确归属，请完整重交本页。' });
      const retry = yield { stage,index,attempt:1,retryOf:planError,request:{ ...initial, messages } };
      try { return decode(retry); }
      catch (second) {
        if (!recover || second.code!==planError) throw second;
        return yield* recover(retry);
      }
    }
  }
  const original = context.input.matters.map(m => [m.id,quotes.get(m.id)]);
  const initialGroupRequest = buildInstanceRequest(context);
  const groupRequest = request(initialGroupRequest.messages[0].content +
    ' independent 只放具有独立适用范围的事实，每项用一个编号数组。只有一场活动时优先用 members:"remaining"。针对同一事项的时段、启动规则、处置进展和人员分工都随该事项。输出中的编号对照 original。', {
    ...JSON.parse(initialGroupRequest.messages[1].content), original });
  function* resolveCollisions(text) {
    const wire=decoded(text,'instances');
    if (!Array.isArray(wire?.independent) || !wire.independent.every(g=>Array.isArray(g) && g.length && g.every(x=>known.has(matterId(x))))) throw invalid(planError);
    const groups=wire.independent.map(ids=>ids.map(matterId));
    const claims=new Map();
    for (const [i,group] of groups.entries()) for (const id of new Set(group)) {
      if (!claims.has(id)) claims.set(id,[]);
      claims.get(id).push(i);
    }
    const conflicts=[...claims].filter(([,choices])=>choices.length>1).map(([id,choices])=>({id,choices}));
    if (!conflicts.length) throw invalid(planError);
    const prompt='部分独立事项重复认领同一句原话。逐条看 conflicts 和 groups，输出 JSON 数组，每项 [原句编号,所属的小组整数序号]。可自己独立保存的事实选“单列”；真正无法定位选“待核”。共同说明多条原话不能据此合并它们或改写内容。';
    const reply=yield {stage:'instances',index:2000,request:request(prompt,{...context,original,conflicts,groups})};
    const disputed=new Set(conflicts.map(c=>c.id));
    const fixed=groups.map(g=>g.filter(id=>!disputed.has(id)));
    let rows;
    try {
      rows=evidenceRows(reply,planError);
      if (rows.length!==conflicts.length || new Set(rows.map(row=>matterId(row[0]))).size!==rows.length
        || rows.some(([raw,choice,...extra])=>{
          const claim=conflicts.find(c=>c.id===matterId(raw));
          return !claim || extra.length || !(claim.choices.includes(choice) || ['单列','待核'].includes(choice));
        })) throw invalid(planError);
    } catch (error) {
      if (error.code!==planError) throw error;
      rows=[];
      for (const [i,claim] of conflicts.entries()) {
        const choices=claim.choices.map(n=>({id:'g'+n,members:fixed[n]}));
        const [,target]=yield* decideClauseOwner(context,quotes,request,claim.id,choices,2200+i,version);
        rows.push([claim.id,target==='独立' ? '单列' : target==='待核' ? target : Number(target.slice(1))]);
      }
    }
    for (const [raw,choice,...rest] of rows) {
      const id=matterId(raw),claim=conflicts.find(c=>c.id===id);
      if (!claim || rest.length) throw invalid(planError);
      if (choice==='单列') fixed.push([id]);
      else if (choice==='待核' && Array.isArray(wire.unresolved)) wire.unresolved.push(id);
      else if (claim.choices.includes(choice)) fixed[choice].push(id);
      else throw invalid(planError);
    }
    wire.independent=fixed.filter(g=>g.length);
    return outlineFor(JSON.stringify(wire));
  }
  let outline = yield* planStep('instances', null, groupRequest, outlineFor,version>=2 ? resolveCollisions : undefined);
  const initiallyUnresolved = new Set(outline.groups.flatMap(g => g.ambiguous));
  if (context.input.matters.length > 1) {
    const instruction = '逐组核对 proposed 的事项边界。一次活动的改期、通知、办理步骤、启动的规则和各项当前状态、时段和对它的限定都随该活动。单独的长期偏好和实际独立目标才另建组。'
      + '“每次办理这件事”的时段可能反复适用，仍然是该事项自己的时段。明确不同场次、日期、对象时分别处理。不要用同名或相邻推断同一场。'
      + '若每条归属正确，只返回 {"confirmed":true}。若有任何错归，返回 {"revised":完整分组,"evidence":[确实支持调整的原话编号],"reason":"逐句说明区别"}，revised 使用下面的分组协议。' + initialGroupRequest.messages[0].content;
    const scopeCheck = ' 核对 rest.proposed 中每个 standalone 的适用范围。事项中的餐食、某项活动每次占用的时段及其限定都须跟随命名事项。'
      + '个人长期习惯和独立规则才有自己的组；某人一般性的身体状况可以单列，该次路线仍属于该次安排。若独立组其实限定某次或某项活动，请返回 revised 将它归回该活动。';
    const review = request(instruction + (version >= 2 ? scopeCheck : '') +
      (names?.size?' 同时核对 derivedNames 的每个引用片段是否确为同一事项的主体与动作。归纳名称仅作标题，不可作为引文。错误时应修订事项归属。':''),{...context,original,proposed:outline.groups,
        ...(names?.size?{derivedNames:[...names.values()]}:{})});
    function scopedOutline(text) {
      const decision = decoded(text,'instances');
      if (exact(decision,['confirmed']) && decision.confirmed === true) return outline;
      if (version>=2 && exact(decision,['confirmed','revised','evidence','reason']) && decision.confirmed===false) delete decision.confirmed;
      if (!exact(decision,['revised','evidence','reason']) || !plainText(decision.reason,1024)) throw invalid(planError);
      const evidence=evidenceIds(decision.evidence,known,planError);
      if (version>=3 && Array.isArray(decision.revised)) {
        // Some reviewers return the same shape as proposed. Accept only a
        // complete, unambiguous partition, with a citation for every move.
        const revised=validateInstanceGroups({groups:decision.revised},context);
        const members=revised.groups.flatMap(g=>g.members);
        if (new Set(members).size!==members.length) throw invalid(planError);
        const ownerKey=g=>JSON.stringify([g.kind,g.label,g.anchors]);
        for (const group of revised.groups) for (const id of group.members) {
          const previous=outline.groups.find(g=>g.members.includes(id));
          if ((!previous || ownerKey(previous)!==ownerKey(group) || previous.ambiguous.includes(id)!==group.ambiguous.includes(id))
            && !evidence.includes(id)) throw invalid(planError);
        }
        return revised;
      }
      return outlineFor(JSON.stringify(decision.revised));
    }
    function* completeRevision(text) {
      const decision=decoded(text,'instances');
      if (decision?.confirmed===false) delete decision.confirmed;
      if (!exact(decision,['revised','evidence','reason']) || !plainText(decision.reason,1024)) throw invalid(planError);
      evidenceIds(decision.evidence,known,planError);
      const wire=decision.revised;
      if (!exact(wire,['instances','independent','unresolved']) || ![wire.instances,wire.independent,wire.unresolved].every(Array.isArray)
        || !wire.instances.every(g=>Array.isArray(g?.members)) || !wire.independent.every(Array.isArray)) throw invalid(planError);
      const claimed=new Set([...wire.instances.flatMap(g=>g.members),...wire.independent.flat(),...wire.unresolved].map(matterId));
      const missing=context.purpose.checks.filter(c=>c.disposition!=='context_only' && !claimed.has(c.matterId)).map(c=>c.matterId);
      if (!missing.length) throw invalid(planError);
      // Validate the rest of the partition before asking about missing IDs.
      // Neither a free-text reason nor membership in the prior draft assigns them.
      outlineFor(JSON.stringify({...wire,unresolved:[...wire.unresolved,...missing]}));
      const choices=[...wire.instances.map((g,i)=>({id:'event'+i,members:g.members.map(matterId)})),
        ...wire.independent.map((g,i)=>({id:'group'+i,members:g.map(matterId)}))];
      for (const [i,id] of missing.entries()) {
        const [,target]=yield* decideClauseOwner(context,quotes,request,id,choices,2300+i,version);
        if (target==='独立') wire.independent.push([id]);
        else if (target==='待核') wire.unresolved.push(id);
        else if (target.startsWith('event')) wire.instances[Number(target.slice(5))].members.push(id);
        else wire.independent[Number(target.slice(5))].push(id);
      }
      return outlineFor(JSON.stringify(wire));
    }
    outline = version>=2 ? yield* planStep('instances',0,review,scopedOutline,completeRevision) :
      scopedOutline(yield {stage:'instances',index:0,request:review});
  }
  if (version>=3) outline=partitionExplicitScope(outline,context,quotes,wire=>validateInstanceGroups(wire,context));
  if (version>=2) outline=yield* verifyStandaloneScope(outline,context,quotes,request,wire=>validateInstanceGroups(wire,context),planStep,version);
  if (version>=3) {
    const revisited=yield* resolveUncertainScopes(outline,initiallyUnresolved,context,quotes,request,
      text=>evidenceRows(text,planError),wire=>validateInstanceGroups(wire,context));
    outline=revisited.outline;
    for (const id of revisited.cleared) initiallyUnresolved.delete(id);
  }
  const pages = groupPages(outline, context.purpose);
  const layout = pages.flat(), facts = [], excluded = [];
  const data = groups => ({ ...context, groups:groups.map(g => ({ ...g, evidence:g.members.map(id => [id,quotes.get(id)]) })) });
  const skeleton = version>=2 ? project(pages,[],context,outline) : null;
  const bindings=version>=3 ? bindSourceStatements(context,layout,quotes) : undefined;
  if(version>=4) {
    bindings.localFieldHolds=true;
    semantics.names=[];
    semantics.times=[];
    semantics.excluded=[];
    const temporal=new Map();
    for(const group of layout) {
      const name=names.get(group.anchors[0]);
      if(group.kind==='event' && !group.ambiguous.length && group.asserted.includes(group.anchors[0])) {
        if(name && group.label===name.literalName && name.mentions.every(m=>group.asserted.includes(m.matter))) semantics.names.push({event:group.id,...name});
        else if(quotes.get(group.anchors[0])?.includes(group.label)) semantics.names.push({event:group.id,anchor:group.anchors[0],literalName:group.label,nameType:'literal'});
      }
      const cells=eventSchedule(group,quotes,context.input);
      temporal.set(group.id,cells);
      semantics.times.push(...cells.map(cell=>({event:group.id,...cell})));
      for(const cell of cells) {
        const id=cell.evidence.at(-1);
        if(cell.type==='event_date') bindings.rows.push([group.id,'DATE',id]);
        if(['event_window','recurring'].includes(cell.type)) bindings.rows.push([group.id,'TIME',id]);
      }
      const dates=cells.filter(c=>c.type==='event_date');
      if(dates.length===1) for(const cell of cells.filter(c=>c.type==='event_window' && c.status==='known')) {
        const id=cell.evidence.at(-1),date=dates[0].evidence.at(-1);
        if(Number(date.slice(1))<Number(id.slice(1)) && /^(?:当天|当日)/u.test(quotes.get(id))) bindings.rows.push([group.id,'REF',id,date]);
      }
    }
    const admit=bindings.admissible;
    bindings.admissible=row=>{
      const cause=scheduleConstraint(row,temporal.get(row[0]),quotes);
      if(!cause) return admit(row);
      const item={event:row[0],sources:row[2],cause,fields:row[3],links:row[4]};
      if(!semantics.excluded.some(e=>isDeepStrictEqual(e,item))) semantics.excluded.push(item);
      return false;
    };
  }
  const originalAdmission=version>=2 ? linkAdmission(context,skeleton,quotes) : undefined;
  const allowed=bindings ? row=>bindings.admissible(row) && originalAdmission(row) : originalAdmission;
  const allowedInitially=bindings ? row=>allowed(row) && !bindings.deferContext(row) : allowed;
  const needsReview=new Set();
  const standardLabels=version>=2 ? proposeSourceLabels(context,skeleton,layout,quotes,needsReview,version) : [];
  const literalLabels=bindings ? standardLabels.filter(bindings.admissible) : standardLabels;
  if (bindings) {
    literalLabels.push(...draftPage(JSON.stringify(bindings.rows),layout,quotes,'label',3).facts.filter(bindings.admissible));
    bindings.verifiedFields=new Map();
    for (const f of literalLabels.filter(row=>!row[4].length)) {
      if (!bindings.verifiedFields.has(f.relationCode)) bindings.verifiedFields.set(f.relationCode,new Set());
      for (const id of f[2]) bindings.verifiedFields.get(f.relationCode).add(id);
    }
  }
  const labelPromptForPage=supplementPrompt + (bindings ? ' startRule 每个编号只代表明说门槛的原句；各门槛是否完成用 statusOf 指回同一事项的具体门槛。记录写于哪天不填 date。“只告诉某人”仅限这次告知。保留日后会改变答案的引用，两句话各自完整时无需为同场另加 refersTo。' : '');
  const bindingIssues = version>=2 ? yield* confirmBookingObjects(context,skeleton,quotes,needsReview,request,decoded,planStep) : [];
  const alternate=version===4 ? (groupId,id,cited)=>{
    const group=layout.find(g=>g.id===groupId);
    if(!group?.asserted.includes(id) || !group.asserted.includes(cited) || group.ambiguous.length ||
      layout.some(g=>g.id!==groupId && (g.members.includes(id)||g.members.includes(cited)))) return false;
    const a=quotes.get(id),b=quotes.get(cited);
    if(!a || a!==b) return false;
    const matterSource=m=>context.input.segments.find(s=>s.id===context.input.matters.find(x=>x.id===m)?.segmentIds[0]);
    const x=matterSource(id),y=matterSource(cited);
    return x?.speaker===y?.speaker && (x?.sourceId===y?.sourceId || a.includes(group.label));
  } : undefined;
  const sourceFacts = version>=2 ? layout.flatMap(g=>g.asserted.map(id=>[g.id,quotes.get(id),[id],{},[],'fact'])) : [];
  const initial=[...literalLabels,...sourceFacts];
  const literal = new Set(initial.filter(([owner,,,,links])=>!links.some(([a,b])=>needsReview.has(JSON.stringify([owner,a,b])))));
  const otherPageFacts=[], otherPageIssues=[];
  for (const [index, groups] of pages.entries()) {
    const notes = version>=2 ? {facts:[],excluded:[]} :
      yield* planStep('plan',index*2,request(draftPrompt.fact,data(groups)),text => draftPage(text,groups,quotes,'fact',version));
    const base = initial.filter(f=>groups.some(g=>g.id===f[0]));
    function* routeOtherPage(text) { return decodeSupplement(text,layout,quotes,bindings); }
    const labels = version>=2 ? yield* planStep('plan',index*2+1,request(labelPromptForPage,{...data(groups),known:base.filter(f=>f[5]==='label').map(f=>f[1])}),text=>decodeSupplement(text,groups,quotes,bindings),pages.length>1 ? routeOtherPage : undefined)
      : yield* planStep('plan',index*2+1,request(draftPrompt.label,data(groups)),text => draftPage(text,groups,quotes,'label',version));
    if (version>=2) {
      yield* resolvePartialLabels(labels,layout,quotes,context,'plan',1000+index,request,bindings);
      const local=id=>groups.some(g=>g.id===id);
      otherPageFacts.push(...labels.facts.filter(f=>!local(f[0])));
      otherPageIssues.push(...labels.excluded.filter(issue=>!local(issue.group)));
      labels.facts=labels.facts.filter(f=>local(f[0]));
      labels.excluded=labels.excluded.filter(issue=>local(issue.group));
    }
    facts.push(version >= 2 ? mergeCitedFacts(base,labels.facts,allowedInitially) : [...notes.facts,...labels.facts]);
    excluded.push([...notes.excluded,...labels.excluded]);
  }
  if (otherPageFacts.length || otherPageIssues.length) for (const [index,page] of pages.entries()) {
    const owns=id=>page.some(g=>g.id===id);
    facts[index]=mergeCitedFacts(facts[index],otherPageFacts.filter(f=>owns(f[0])),allowedInitially);
    excluded[index].push(...otherPageIssues.filter(issue=>owns(issue.group)));
  }
  const assemble = () => project(pages, facts.flat(), context, outline);
  let plan = assemble();
  function finish(reviews, hard) {
    const unmet=[];
    for (const encoded of needsReview) {
      const [group,from,to]=JSON.parse(encoded), event=plan.events.find(e=>e.id===group);
      if (!event.dependencies.some(edge=>edge.fromId===from && edge.toId===to && edge.kind==='reference')) {
        unmet.push({group,ids:[from,to],reason:'原话中等待的子动作和办理对象仍缺少经过审核的指向。'});
      }
    }
    const holds=[...hard,...unmet,...bindingIssues];
    const batch=seal(context,plan,pages,reviews,holds);
    if(version>=4) semantics.independentScopes=layout.map(group=>independentScope(batch,group,
      semantics.names.find(n=>n.event===group.id),reviews,holds,context.input)).filter(Boolean);
    if(collectItems && version===4) collectItems(layout.map(group=>reviewedItems({batch,group,
      identity:semantics.names.find(n=>n.event===group.id),first,final:reviews,holds,input:context.input,purpose:context.purpose,quotes})).filter(Boolean));
    return batch;
  }
  function* audit(stage) {
    const reviews = [];
    const byPage = pages.map(()=>[]);
    let auditIndex = 0;
    for (const [index,groups] of pages.entries()) {
      if (version >= 2) {
        const rows = yield* citedAudit({stage,groups,facts:facts[index],literal,quotes,context,request,parseObject:decoded,
          ...(version>=3 ? {allGroups:layout,allFacts:facts.flat()} : {}),
          version,maximum:maximum(stage),nextIndex:() => auditIndex++});
        if (version>=3) {
          for (const row of rows) {
            // Local statement indices stay on their own page. An objection
            // belongs to its actual item even when that item is reviewed later.
            const page=typeof row[0]==='number' || row[1]==='核毕' ? index : pages.findIndex(items=>items.some(item=>item.id===row[0]));
            if (page<0) throw invalid(reviewError);
            byPage[page].push(row);
          }
          continue;
        }
        const reviewed = checkPage(rows,groups,facts[index],known,literal,alternate);
        reviewed.omissions.push(...excluded[index]);
        reviews.push(reviewed);
        continue;
      }
      const projection = plan.events.filter(e => groups.some(g => g.id === e.id)).map(e =>
        ({ id:e.id, facets:e.facets, dependencies:e.dependencies }));
      const proposed = facts[index].map(([group,statement,citations,facets,links],i) => ({
        i,group,statement,facets,links,evidence:[...new Set([...citations,...links.flatMap(edge => edge.slice(0,2))])].map(id => [id,quotes.get(id)]),
      }));
      const text = yield { stage, index, request:request(reviewInstruction,{ ...data(groups), proposed, projection }) };
      const reviewed = checkPage(evidenceRows(text,reviewError,maximum(stage)),groups,facts[index],known);
      reviewed.omissions.push(...excluded[index]);
      reviews.push(reviewed);
    }
    if (version>=3) for (const [index,groups] of pages.entries()) {
      const reviewed=checkPage(byPage[index],groups,facts[index],known,literal,alternate);
      reviewed.omissions.push(...excluded[index]);
      reviews.push(reviewed);
    }
    return reviews;
  }
  const first = yield* audit('audit');
  const hard = first.flatMap(r => r.omissions.filter(o => o.kind === '归属'));
  for (const g of layout) {
    const ids = g.members.filter(id => initiallyUnresolved.has(id));
    if (ids.length) hard.push({group:g.id,ids,reason:'初次归组无法确定这些原句的归属。'});
  }
  let revised = false;
  for (const [index,review] of first.entries()) {
    const omissions = review.omissions.filter(o => o.kind === '遗漏');
    if (!review.disputed.length && !omissions.length) continue;
    const groups = pages[index], {retained,disputed} = review;
    const additions = [];
    excluded[index] = [];
    for (const [part,type] of ['fact','label'].entries()) {
      const challenged = disputed.filter(row => row.fact[5] === type);
      const missing = omissions.filter(o => o.type === type);
      if (!challenged.length && !missing.length) continue;
      // This protocol already stores each asserted fact verbatim. An unresolved
      // fact objection holds its owner. Free-text repair cannot prove ownership
      // or create a missing fact by blending statements from different items.
      if (version>=3 && type==='fact') {
        hard.push(...missing,...challenged.map(d=>({group:d.fact[0],ids:d.fact[2],reason:d.reason})));
        continue;
      }
      // All asserted source clauses survive. Removing a rejected optional
      // annotation needs no new guess. The full event is independently read
      // again; genuinely missing fields or links still require a repair.
      if (version>=2 && !missing.length && type==='label') continue;
      const owners = new Set([...challenged.map(d => d.fact[0]), ...missing.map(o => o.group)]);
      const affected = groups.filter(group => owners.has(group.id));
      const supplement = version >= 2 && type === 'label';
      const prompt = (supplement ? labelPromptForPage : draftPrompt[type]) + repairInstruction;
      const input = { ...data(affected), retained:retained.filter(f => f[5] === type && owners.has(f[0])),
        disputed:challenged, omissions:missing };
      const text = yield {stage:'repair', index:index*2+part, request:request(prompt,input)};
      const patch = supplement ? decodeSupplement(text,affected,quotes,bindings) : draftPage(text,affected,quotes,type,version);
      if (supplement) yield* resolvePartialLabels(patch,affected,quotes,context,'repair',1000+index,request,bindings);
      additions.push(...patch.facts); excluded[index].push(...patch.excluded);
    }
    if (retained.length + additions.length > 384) throw invalid(planError);
    const previous = facts[index];
    // Re-submit literal bindings to the independent final reviewer. A partial
    // model repair cannot silently remove the original notice or prerequisite.
    const bound=[...literal].filter(f=>groups.some(g=>g.id===f[0]));
    facts[index] = version >= 2 ? mergeCitedFacts(bound,[...retained,...additions],allowed) : [...retained,...additions];
    revised = true;
    for (const d of disputed) {
      if (additions.some(f=>isDeepStrictEqual(f,d.fact))
        && (version<3 || facts[index].some(f=>isDeepStrictEqual(f,d.fact)))) hard.push({group:d.fact[0],ids:d.fact[2],reason:d.reason,
          ...(version>=4 && d.fact[5]==='label'?{rejectedLabel:{sources:d.fact[2],fields:d.fact[3],links:d.fact[4]}}:{})});
    }
    for (const omission of omissions) {
      const same = facts[index].filter(f => f[0] === omission.group);
      const prior = previous.filter(f => f[0] === omission.group);
      if (same.length === prior.length && same.every(f => prior.some(old => isDeepStrictEqual(f,old)))) hard.push(omission);
    }
  }
  if (!revised) return finish(first,hard);
  plan = assemble();
  const final = yield* audit('repair_audit');
  if (version >= 3) {
    for (const [page,review] of final.entries()) for (const group of pages[page]) {
      const disputed=review.disputed.filter(d=>d.fact[0]===group.id);
      if (!disputed.length || [...hard,...bindingIssues,...review.omissions].some(i=>i.group===group.id)) continue;
      const impacts=disputed.map(d=>referenceImpact(d,group,facts.flat(),quotes));
      if (impacts.some(impact=>!impact)) continue;
      const withheld=new Set(disputed.map(d=>d.fact));
      const remaining=facts[page].filter(f=>!withheld.has(f));
      const projected=project(pages,facts.flatMap((rows,i)=>i===page ? remaining : rows),context,outline);
      const event=projected.events.find(e=>e.id===group.id);
      if (disputed.some(({fact})=>event.dependencies.some(e=>e.fromId===fact[4][0][0] && e.toId===fact[4][0][1]))) continue;
      const incident=[...new Set(impacts.flatMap(impact=>impact.incident))].filter(f=>!withheld.has(f));
      const evidence=[...new Set(disputed.flatMap(({fact})=>fact[4].flatMap(([a,b])=>[a,b])))];
      const prompt='审查移除 disputed 中全部有争议的指代后，剩余原话和关系能否独立保存。逐条读 sourceFacts，核对 withheld 的两端。'
        + '若人物、对象或事件身份需靠被移除的指代确定，必要前提、进度、日期更正或执行条件会遗漏，或仍有任一实质异议，选择待核。只有两端原话各自完整，移除指代后仍能忠实回答有据事实且全部必要关系都有据时选可独立保存。'
        + '返回 {"decision":"可独立保存"或"待核","evidence":["逐一核过的争议端点原句编号"],"reason":"说明剩余原话如何成立或哪里仍缺依据"}。';
      const dependencies=incident.map((f,i)=>({i,statement:f[1],ends:f[4][0].slice(0,2).map(id=>[id,quotes.get(id)])}));
      const dependencyPrompt=incident.length ? ' 另交 dependencies 数组，每项 [i,"独立成立"或"依赖被移除关系",[两端原句编号]]。逐条核对这些保留的关系是否仍然直接有据。' : '';
      const detail={...(incident.length ? {dependencies} : {}),sourceFacts:group.asserted.map(id=>[id,quotes.get(id)]),disputed:disputed.map(d=>({withheld:d.fact[4],statement:d.fact[1],objection:d.reason})),
        retained:remaining.filter(f=>f[0]===group.id && f[5]==='label').map(f=>({statement:f[1],links:f[4]}))};
      const response=yield {stage:'repair_audit',index:3000+Number(group.id.slice(1)),request:request(prompt+dependencyPrompt,{...context,...detail})};
      let result;
      try { result=decoded(response,'repair_audit'); }
      catch (error) { if (error.code===reviewError) continue; throw error; }
      if (!exact(result,['decision','evidence','reason',...(incident.length ? ['dependencies'] : [])]) || !plainText(result.reason,1024) || !['可独立保存','待核'].includes(result.decision)) continue;
      if (result.decision!=='可独立保存' || !Array.isArray(result.evidence) || result.evidence.length!==evidence.length
        || !evidence.every(id=>result.evidence.includes(id))) continue;
      if (incident.length && (!Array.isArray(result.dependencies) || result.dependencies.length!==incident.length
        || !dependencies.every(({i,ends})=>result.dependencies.some(row=>Array.isArray(row) && row.length===3 && row[0]===i
          && row[1]==='独立成立' && Array.isArray(row[2]) && row[2].length===2 && ends.every(([id])=>row[2].includes(id)))))) continue;
      // The raw objection, removed edges, both endpoint citations and the separate
      // decision remain in the replayable receipt. Only the reduced plan is staged.
      facts[page]=remaining;
      review.disputed=review.disputed.filter(d=>!withheld.has(d.fact));
      plan=projected;
    }
    // Citing a separate fact to explain a rejected edge does not itself
    // dispute that fact. Before narrowing the affected evidence, require an
    // independent verdict on the target's entire retained scope and retain
    // the objection against the event that proposed the edge.
    for (const [page,review] of final.entries()) for (const group of pages[page]) {
      const edges=review.disputed.filter(d=>d.fact[0]===group.id && !literal.has(d.fact) &&
        ['REF','LIMIT'].includes(d.fact.relationCode) && d.fact[4].length===1);
      const cross=[];
      for (const dispute of edges) {
        const [[from,to]]=dispute.fact[4];
        if (!group.asserted.includes(from) || group.members.includes(to)) continue;
        const targets=layout.filter(g=>g.members.includes(to));
        if (targets.length!==1) continue;
        const target=targets[0], saved=plan.events.find(e=>e.id===target.id);
        if (target.kind!=='standalone' || target.ambiguous.length || !target.asserted.includes(to)
          || !target.asserted.every(id=>facts.flat().some(f=>f[0]===target.id && f[5]==='fact' && literal.has(f) && f[2].includes(id)))
          || saved.dependencies.some(e=>!target.asserted.includes(e.fromId) || !target.asserted.includes(e.toId))
          || [...hard,...bindingIssues,...final.flatMap(r=>r.omissions)].some(i=>i.group===target.id)
          || final.some(r=>r.disputed.some(d=>d.fact[0]===target.id))) continue;
        cross.push({dispute,from,to,target});
      }
      if (!cross.length) continue;
      const items=cross.map(({dispute,from,to,target},i)=>({i,edge:dispute.fact[1],objection:dispute.reason,
        from:[from,quotes.get(from)],to:[to,quotes.get(to)],targetFacts:target.asserted.map(id=>[id,quotes.get(id)]),
        targetAnnotations:facts.flat().filter(f=>f[0]===target.id && f[5]==='label').map(f=>f[1])}));
      const instruction='被审事项保持隔离。逐项核对其争议连线是否也使 targetFacts 及 targetAnnotations 的独立含义不成立。'
        + '当来源人物、长期与当次范围及目标的所有标注均可从目标原话独立证实，且异议仅涉及该连线时，选“目标独立成立”。涉及目标本身、尚缺必要依赖或无法判定时选“待核”。'
        + '只交数组，每项 [i,"目标独立成立"或"待核",证据编号数组,"依据"]。须引到 from、to 及本项每条 targetFacts。';
      const response=yield {stage:'repair_audit',index:4000+Number(group.id.slice(1)),request:request(instruction,{...context,items})};
      let decisions;
      try {decisions=evidenceRows(response,reviewError,maximum('repair_audit'));}
      catch(error) {if (error.code===reviewError) continue;throw error;}
      if (decisions.length!==cross.length || new Set(decisions.map(d=>d[0])).size!==cross.length) continue;
      for (const [i,{dispute,from,to,target}] of cross.entries()) {
        const row=decisions.find(d=>d[0]===i),required=new Set([from,to,...target.asserted]);
        if (!row || row.length!==4 || row[1]!=='目标独立成立' || !plainText(row[3],1024) || !Array.isArray(row[2])) continue;
        const allowed=new Set(required);
        for (const [left,right,scope] of sharedPreferenceSources(context)) {
          if (target.asserted.includes(scope) && (to===left || to===right)) allowed.add(to===left ? right : left);
        }
        const proof=row[2].map(raw=>{
          if (known.has(matterId(raw))) return matterId(raw);
          const matches=context.input.matters.filter(m=>m.segmentIds.length===1 && m.segmentIds[0]===raw);
          return matches.length===1 ? matches[0].id : null;
        });
        if (proof.some(id=>!allowed.has(id)) || ![...required].every(id=>proof.includes(id))) continue;
        const remaining=facts[page].filter(f=>f!==dispute.fact);
        const candidate=project(pages,facts.flatMap((rows,i)=>i===page ? remaining : rows),context,outline);
        if (candidate.events.find(e=>e.id===group.id).dependencies.some(e=>e.fromId===from && e.toId===to)) continue;
        facts[page]=remaining;plan=candidate;
        review.disputed=review.disputed.filter(d=>d!==dispute);
        hard.push({group:group.id,ids:[from],reason:dispute.reason});
      }
    }
  }
  return finish(final,hard);
}

export async function runStatementReview(context, call, policy, traces, version = 2) {
  const receipts = [],semantics={}, steps = statementSteps(context,version,semantics);
  let next = steps.next();
  while (!next.done) {
    const {stage,index,request,attempt = 0,retryOf} = next.value;
    if (retryOf) Object.assign(traces.at(-1), { errorCode:retryOf, retryScheduled:true });
    const timeout = stage === 'repair' ? policy.repairTimeoutMs : ['instances','plan'].includes(stage) ? policy.planTimeoutMs : policy.auditTimeoutMs;
    const {text} = await call(stage,request,attempt,index,timeout);
    if (!plainText(text,maximum(stage))) throw invalid(['audit','repair_audit'].includes(stage) ? reviewError : planError);
    receipts.push({ requestHash:digest(request), text });
    try { next = steps.next(text); }
    catch (error) { traces.at(-1).errorCode = error.code ?? planError; throw error; }
  }
  return { batch:next.value, proof:{ version, receipts,...(version>=4?{semantics}:{}) } };
}

export function verifyStatementReview(output, input, batch, traces, collectItems) {
  const fail = () => invalid('MEMORY_EVENT_COMPLETION_V19');
  try {
    const proof = output.statementReview;
    if (!exact(proof,['version','receipts',...(proof?.version===4?['semantics']:[])]) || ![1,2,3,4].includes(proof.version) || !Array.isArray(proof.receipts)
      || proof.receipts.length !== traces.length || Object.hasOwn(output,'instancePlanning') || Object.hasOwn(output,'repairPagination')) throw fail();
    let items;
    const semantics={},steps = statementSteps({input,purpose:output.purpose},proof.version,semantics,collectItems ? value=>{items=value;} : undefined);
    let next = steps.next();
    for (const [i,r] of proof.receipts.entries()) {
      const trace = traces[i];
      if (next.done || !exact(r,['requestHash','text']) || next.value.stage !== trace.stage || next.value.index !== trace.batchIndex
        || trace.attempt !== (next.value.attempt ?? 0) || r.requestHash !== digest(next.value.request)
        || !plainText(r.text,maximum(trace.stage))) throw fail();
      next = steps.next(r.text);
      const retryOf = next.done ? undefined : next.value.retryOf;
      if (trace.errorCode !== retryOf || trace.retryScheduled !== (retryOf ? true : undefined)) throw fail();
    }
    if (!next.done || !isDeepStrictEqual(next.value,batch) || proof.version===4 && !isDeepStrictEqual(proof.semantics,semantics)) throw fail();
    if(items) collectItems(items);
  } catch { throw fail(); }
}
