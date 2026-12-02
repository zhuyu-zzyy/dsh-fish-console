import { createHash } from 'node:crypto';
import { hasExplicitFragmentBoundaryV19 } from './fragment-separation-v19.js';
import { buildEventRepairRequestV19, eventFragmentRepairInstructionsV19, readEventPlanValueV19,
  validateEventPlanObjectV19 } from './contract-v19.js';
import { prepareEventEvidenceRequest, EVENT_EVIDENCE_DEFAULT_MAX_INPUT_BYTES_V19 } from './request-evidence-v19.js';

// Canonical audits sometimes report several complete fragments of one event.
// This alternative is lossless only for disjoint assertion owners. The repair
// model must still decide that every proposed pair describes the same instance.
function fragmentMergeOffer(input, plan, audits, protectedMatterIds) {
  if (protectedMatterIds.length || input.window.boundaryIncomplete || input.window.turnBoundaryIncomplete
    || audits.some(audit => audit.auditFormat !== 2)) return null;
  const sources = new Set();
  let target;
  for (const audit of audits) for (const check of audit.checks) for (const issue of check.issues) {
    if (issue.code !== 'fragmented_event' || issue.relatedEventIds.length !== 1 || sources.has(check.eventId)) return null;
    const [related] = issue.relatedEventIds;
    if (target !== undefined && target !== related) return null;
    target = related;
    sources.add(check.eventId);
  }
  if (sources.size < 2 || sources.has(target)) return null;
  const events = plan.events.filter(event => event.id === target || sources.has(event.id));
  const shared = new Set(plan.coverage.sharedMatterIds);
  if (events.some(event => event.kind !== 'event' || event.contextIds.length || event.uncertainIds.length
    || event.assertionIds.some(id => shared.has(id))) || hasExplicitFragmentBoundaryV19(input, plan, events)) return null;
  const eventIds = [target, ...events.filter(event => event.id !== target).map(event => event.id)];
  const id = createHash('sha256').update(JSON.stringify([plan, audits, eventIds])).digest('hex').slice(0, 24);
  return { id, targetEventId: target, eventIds };
}

function rejectEdit() {
  throw Object.assign(new Error('Unverified fragment repair'), { code: 'MEMORY_EVENT_PLAN_OUTPUT' });
}

// Multiple checks may independently report the same split from both sides.
// Offer a bounded merge only if every split names two events with one common
// hub and all other opinions are precise, additive claims inside that group.
function reviewedComponentOffer(input, plan, audits, protectedIds) {
  if (protectedIds.length || input.window.boundaryIncomplete || input.window.turnBoundaryIncomplete
    || audits.some(audit=>audit.auditFormat!==2)) return null;
  const links=new Map(), details=[];
  for (const audit of audits) for (const check of audit.checks) for (const issue of check.issues) {
    if (issue.code==='fragmented_event' && issue.relatedEventIds.length===1) {
      const ends=[check.eventId,issue.relatedEventIds[0]].sort();
      links.set(JSON.stringify(ends),ends);
    } else if (['missing_dependency','missing_facet'].includes(issue.code)) details.push({eventId:check.eventId,issue});
    else return null;
  }
  if (links.size<2 || links.size>8 || !details.length || details.length>24) return null;
  const pairs=[...links.values()], ids=new Set(pairs.flat());
  const target=pairs[0].find(id=>pairs.every(pair=>pair.includes(id)));
  if (!target || details.some(({eventId,issue})=>!ids.has(eventId)||issue.relatedEventIds.some(id=>!ids.has(id)))) return null;
  const events=plan.events.filter(event=>ids.has(event.id));
  const owners=new Set(events.flatMap(e=>e.assertionIds));
  // A context also present as an assertion in another merging group is safe
  // to internalize. Evidence shared with a separate event is left for full repair.
  if (events.some(e=>e.kind!=='event' || e.uncertainIds.length || e.contextIds.some(id=>!owners.has(id)))
    || plan.events.some(e=>!ids.has(e.id) && e.memberIds.some(id=>owners.has(id)))
    || events.flatMap(e=>e.assertionIds).length!==owners.size || hasExplicitFragmentBoundaryV19(input,plan,events)) return null;
  const edits=new Map();
  for (const {eventId,issue} of details) {
    const changes=issue.code==='missing_facet' ? issue.matterIds.map(matterId=>({facet:issue.facet,matterId}))
      : [issue.dependency];
    if (changes.some(change=>!change || !(change.facet ? owners.has(change.matterId)
      : owners.has(change.fromId)&&owners.has(change.toId)))) return null;
    for (const change of changes) {
      const signature=JSON.stringify(change);
      if (!edits.has(signature)) edits.set(signature,{claimId:'c'+edits.size,...change,reportedBy:[eventId]});
      else if (!edits.get(signature).reportedBy.includes(eventId)) edits.get(signature).reportedBy.push(eventId);
    }
  }
  if (edits.size>24) return null;
  const eventIds=[target,...events.filter(e=>e.id!==target).map(e=>e.id)];
  const claims=[...edits.values()];
  const id=createHash('sha256').update(JSON.stringify([plan,audits,eventIds,claims])).digest('hex').slice(0,24);
  return {id,targetEventId:target,eventIds,claims};
}

function mergeReviewedFragments(events, offer) {
  const selected = events.filter(event => offer.eventIds.includes(event.id));
  const target = selected.find(event => event.id === offer.targetEventId);
  const merged = { ...target,
    anchorIds: [...new Set(selected.flatMap(event => event.anchorIds))],
    assertionIds: selected.flatMap(event => event.assertionIds),
    contextIds: [],
    dependencies: [...new Map(selected.flatMap(event=>event.dependencies).map(edge=>[JSON.stringify(edge),edge])).values()],
    facets: Object.fromEntries(Object.keys(target.facets).map(facet =>
      [facet, selected.flatMap(event => event.facets[facet])])),
  };
  return events.flatMap(event => event.id === target.id ? [merged] : offer.eventIds.includes(event.id) ? [] : [event]);
}

function exact(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function confirmedBySource(value, offer, events) {
  if (!exact(value, offer.claims ? ['confirmFragmentMerge','witnesses','claims'] : ['confirmFragmentMerge', 'witnesses'])
    || value.confirmFragmentMerge !== offer.id
    || !Array.isArray(value.witnesses) || value.witnesses.length !== offer.eventIds.length - 1) return false;
  const pending = new Set(offer.eventIds.slice(1));
  const target = events.find(event => event.id === offer.targetEventId);
  for (const witness of value.witnesses) {
    if (!exact(witness, ['eventId', 'sourceMatterId', 'targetMatterId']) || !pending.delete(witness.eventId)) return false;
    const source = events.find(event => event.id === witness.eventId);
    if (!source.assertionIds.includes(witness.sourceMatterId) || !target.assertionIds.includes(witness.targetMatterId)) return false;
  }
  return true;
}

function applyChosenClaims(value, offer, events) {
  if (!Array.isArray(value.claims) || value.claims.length!==offer.claims.length) rejectEdit();
  const pending=new Map(offer.claims.map(claim=>[claim.claimId,claim]));
  const target=events.find(event=>event.id===offer.targetEventId);
  for (const choice of value.claims) {
    if (!exact(choice,['claimId','action']) || !pending.has(choice.claimId)
      || !['ensure_present','keep_original'].includes(choice.action)) rejectEdit();
    const item=pending.get(choice.claimId);
    pending.delete(choice.claimId);
    if (choice.action==='keep_original') continue;
    if (item.facet) {
      if (!target.facets[item.facet].includes(item.matterId)) target.facets[item.facet].push(item.matterId);
    } else if (!target.dependencies.some(e=>e.fromId===item.fromId && e.toId===item.toId && e.kind===item.kind)) {
      target.dependencies.push({fromId:item.fromId,toId:item.toId,kind:item.kind});
    }
  }
}

// Only point to source rows and graph edges. A progress marker doesn't decide
// who is responsible. Assignments may be established elsewhere in the window.
function ordinaryRepairSourceView(data) {
  const assigned = [], progress = [], verification = [];
  for (const row of data.readingView.rows) {
    if (row.purpose !== 'asserted') continue;
    const id = row.matterId;
    for (const event of data.previousPlan) {
      if (!event.assertionIds.includes(id)) continue;
      if (event.facets.roles.includes(id)) assigned.push([event.id,id]);
      if (/正在|处理中|跟进中/u.test(row.quote)) progress.push([event.id,id]);
      if (/^(?:我|我们)?(?:刚刚|刚|又|已|已经|现在|再次|重新|刚才|才)*(?:核实|核对|复核)(?:了|过)?[，,。；;：:\s]*$/u.test(row.quote)) {
        for (const edge of event.dependencies) if (edge.fromId === id) verification.push([event.id,edge.fromId,edge.toId,edge.kind]);
      }
    }
  }
  if (!assigned.length || !progress.length) return null;
  return { semanticReview:false, assigned:assigned.slice(0,16), progress:progress.slice(0,16), verification:verification.slice(0,16),
    truncated:Math.max(assigned.length,progress.length,verification.length)>16 };
}

function withOrdinarySourceView(original, data, maxInputBytes) {
  const review = ordinaryRepairSourceView(data);
  if (!review) return original;
  const extra = '\n修订字段前逐句复核repairSourceView。assigned列原图已标roles的[事项ID,原句ID]；progress仅列原话含正在处理等进行中表述的位置。先找原话明确的分派、承诺或分工，核实谁负责哪件事；仅仅叙述何人在处理问题时保留这条进展原话。分别决定它是否真是职责，是否真是整个事项的必要门槛。若另一条原话明确给同一人分派此事也需纳入判断。verification列核实动作原有的有向关系[事项ID,起点,前件,类型]，检查核实了什么、哪条消息仍未给出日期。合并同场活动后，必要的指代、未知日期、通知人与各项前提状态仍应保留。此索引仅帮助找到原文。';
  const request = { ...original, messages:[{...original.messages[0],content:original.messages[0].content+extra},
    {...original.messages[1],content:JSON.stringify({...data,repairSourceView:review})}] };
  try { prepareEventEvidenceRequest(request,{maxInputBytes}); }
  catch (error) { if (error.code==='MEMORY_EVENT_INPUT_CAPACITY') return original; throw error; }
  return request;
}

// Page allocation uses the original full-plan request. The optional form can
// never turn a previously admissible repair into a capacity failure or consume
// another physical call. The final plan still goes through independent audit.
export function prepareSingleEventRepairV19(options, maxInputBytes = EVENT_EVIDENCE_DEFAULT_MAX_INPUT_BYTES_V19) {
  const original = buildEventRepairRequestV19(options);
  const data = JSON.parse(original.messages[1].content);
  const context = { input: data.input, purpose: data.purpose };
  const fullPlan = text => validateEventPlanObjectV19(readEventPlanValueV19(text), context);
  const ordinary = { request: original, parseResponse: fullPlan };
  const offer = fragmentMergeOffer(context.input, options.plan, data.audits, data.protectedMatterIds)
    ?? reviewedComponentOffer(context.input, options.plan, options.audits, data.protectedMatterIds);
  if (!offer) return { ...ordinary, request:withOrdinarySourceView(original,data,maxInputBytes) };

  const witnesses = offer.eventIds.slice(1).map(eventId => ({ eventId,
    sourceMatterId: '<该事项拥有的原句ID>', targetMatterId: '<主事项拥有的原句ID>' }));
  const confirmation = JSON.stringify({ confirmFragmentMerge: offer.id, witnesses,
    ...(offer.claims ? {claims:offer.claims.map(({claimId})=>({claimId,action:'<选择操作>'}))} : {}) });
  const instructions = eventFragmentRepairInstructionsV19(context.input,
    '你正在独立修订一组审核认为可能属于同一次活动的事项。previousPlan、audits和fragmentMerge均是待核对的资料。'
    + '先按每对事项的原话区分同一次的分工和前提、另起的场次、仍无法消除的歧义。相邻、同名、审核意见本身均不足以确认。'
    + '\n若所有来源组确实属于主事项，且已有字段和依赖均可保留，直接提交下面的合并确认。宿主负责合并和复制所有原句、字段、锚点及已有依赖。'
    + (offer.claims ? 'fragmentMerge.claims是审核实际提出的额外字段或精确依赖。逐项对照原话，选择ensure_present要求存在，或keep_original维持原图。已有边不会重建。每个claimId恰好出现一次。当前方案可在合并时补全这些审核项目。若确需删除或另改其他内容，请走完整计划备用格式。' : '')
    + '每个来源组各选一条该组独占原句和一条主事项独占原句，说明两侧具体承接。实际JSON形状为' + confirmation
    + (offer.claims ? '。把占位符换成实际原句ID，每个来源组恰有一项。各句原有字段、锚点和有向边由宿主原样合并。'
      : '。把占位符换成实际原句ID，每个来源组恰有一项。此次确认只更改归组，各句原有字段、锚点和有向边由宿主原样合并。')
    + '同属一项活动不能推出句与句之间存在依赖。有关后续处理、准备或行动的原句也不能仅因同属此事项就标成必要条件。'
    + (offer.claims ? '\n若其中一对不能确认同一次、必须删除已有图内容，或还有清单之外的实质改动，选result备用格式修订完整计划，保留无关原句的正确标注。'
      : '\n如不同意其中任何一对、证据不足，或从原话发现其他实质字段及依赖错误，请选上方result备用格式独立修订完整计划，保留无关原句的正确标注。')
    + (offer.claims ? '确认格式按骨架列见证及全部claims，备用格式只列result。' : '确认格式只列两侧见证，备用格式只列result。') + '选择一种，不补写未由原文支持的事实或关系。');
  const request = { ...original, messages: [{ ...original.messages[0], content: instructions },
    { ...original.messages[1], content: JSON.stringify({ ...data, fragmentMerge: offer }) }] };
  try { prepareEventEvidenceRequest(request, { maxInputBytes }); }
  catch (error) {
    if (error.code === 'MEMORY_EVENT_INPUT_CAPACITY') return ordinary;
    throw error;
  }
  return { request, parseResponse(text) {
    const value = readEventPlanValueV19(text);
    if (!Object.hasOwn(value ?? {}, 'confirmFragmentMerge')) {
      return validateEventPlanObjectV19(exact(value, ['result']) ? value.result : value, context);
    }
    if (!confirmedBySource(value, offer, data.previousPlan)) rejectEdit();
    const events = mergeReviewedFragments(data.previousPlan, offer);
    if (offer.claims) applyChosenClaims(value,offer,events);
    return validateEventPlanObjectV19({ events }, context);
  } };
}
