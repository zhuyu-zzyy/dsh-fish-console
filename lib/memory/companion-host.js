import { createHash, randomUUID } from 'node:crypto';
import { wakeId } from '../proactive/service.js';
import { sessionId } from '../paths.js';
import { submissionTimeAfter } from './identity.js';
import { allowsProfile, candidateContext, candidateLines, createCandidatePreview, extractCompanionCandidates, qualifiedAutomaticItems, requestsNoRetention } from './companion-candidates.js';
import { preferenceIntent, profileGuidance, projectPreferences, requestedCategories } from './companion-profile.js';
import { parseConfirmation } from './companion.js';
import {categoryNames,commandType,deletionNotice,draftMessage,queryOf,presentDialogue,conversationGuidance} from './confirmation.js';

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const textOf = m => m?.content?.length === 1 && m.content[0].type === 'text' ? m.content[0].text : '';
const isUser = m => m?.role === 'user' && m.source?.kind === 'user' && typeof m.id === 'string';
const memoryTool = n => /^(fish_memory_|fish_console_memory|fish_event_memory)/u.test(n || '');
const fixed = o => o.provider === 'deepseek-account' && o.model === 'deepseek-flash';
const valid = (agent,frame) => frame && agent?.phase?.kind === 'running' && agent.phase.turn === frame.turn;
const stop = () => new Error('本轮记忆访问条件已经变化');
const plain = (role,kind,text,id) => ({role,source:{kind},id,content:[{type:'text',text}]});
const resetVoice=/^(?:回到我自己的情况|以下是我本人的偏好|退出角色扮演|结束写作练习|回到现实|结束假设|结束转述)[。！!]?$/u;
const borrowedVoice=/转述|代笔|模仿.{0,8}口吻|接下[来去].{0,20}(?:扮演|故事|自述|台词|原话|别记|不保存|不要记|只限)|(?:以下|下面).{0,18}(?:引用|故事|自我介绍|口吻|原话)|主语.{0,10}(?:是|指)|[“「]我[”」].{0,8}指|(?:整个|本次|这段|全程).{0,12}(?:不要记|不保存|仅用于)/u;
function* localReply(text,signal,check){
  const block={type:'text',text};
  for(const chunk of [{type:'block-start',index:0,blockType:'text'},{type:'text-delta',index:0,text},
    {type:'block-end',index:0,block},{type:'finish',reason:{kind:'stop'}}]){
    signal?.throwIfAborted();check?.();yield chunk;
  }
}
function packetFor(options,messages){
  const packet={messages};
  for (const k of ['sessionId','provider','model','signal','maxTokens','temperature','topP','reasoningEffort','thinking'])
    if (Object.hasOwn(options,k)) packet[k]=options[k];
  return packet;
}

export function registerCompanionHost(ctx, { identity, access, policy, preferences, sourceAudience, checkWriterRoutes, recordsChanged, outreach, verifyOutreachInput, previewEnabled = () => false, autoEnabled = () => false, recallEnabled = () => false, autoGrant = () => null }) {
  const frames=new Map(), clean=new WeakMap(), owned=new WeakSet(), disposers=[];
  const dialogueRequests = new WeakSet();
  let grantVersion=0;
  let automaticallySaved=0, automaticallyApproved=0, modelDeliveries=0;
  function internalStream(request) {
    return (async function* () {
      owned.add(request);
      try { yield* ctx.llm.stream(request); }
      finally { owned.delete(request); }
    })();
  }
  const preview = createCandidatePreview({
    extract: (lines, signal) => ctx.agents.withoutInitiator(() =>
      extractCompanionCandidates(lines, internalStream, signal))
  });
  function preparePreview(agent, frame, input) {
    if (!input || frame.previewChecked || frame.enrolled !== grantVersion || !(previewEnabled() || autoEnabled())) return;
    frame.previewChecked = true;
    const state = watch(agent);
    if (state.restricted || state.confirmRestricted || state.previewRestricted) return;
    try {
      const grant = identity.capturePrivateSource(agent);
      if (!grant) return;
      const { scope, sessionId: writer } = grant;
      const version = grantVersion, policyAtSource = policy(), prefs = preferences();
      const epoch = policyAtSource.bindingRevision(scope, writer);
      policyAtSource.admit(scope, writer);
      const source = input.id, original = hash(input);
      const group=autoGrant(scope,writer);
      if (group?.paused) return;
      const submitted=group?.autoSaveSince && submissionTimeAfter(agent.session,input,Math.max(group.autoSaveSince,policyAtSource.intakeSince()));
      if (!submitted && !previewEnabled()) return;
      const lines=candidateLines(textOf(input),{open:!!submitted});
      if (!lines.length) return;
      const edit = prefs.intakeRevision(scope);
      const current = () => {
        if (version!==grantVersion || !access() || !sourceAudience(scope,[{writer}])) return false;
        if (!previewEnabled() && !(submitted && autoGrant(scope,writer)?.autoSaveSince===group.autoSaveSince)) return false;
        // Only this writer supplied the quoted input. Another reader joining
        // the workspace can change the shared read generation during inference.
        policyAtSource.admit(scope,writer);
        return policyAtSource.bindingRevision(scope,writer)===epoch && prefs.intakeRevision(scope)===edit;
      };
      frame.preview = { scope, writer, source, lines, current, async verify() {
        if (!await identity.verifyExtraction(agent, grant) || ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(agent.session.id)) return false;
        const matches = agent.session.deriveMessages().filter(m => m.id === source);
        return matches.length === 1 && isUser(matches[0]) && hash(matches[0]) === original;
      } };
      if (submitted) frame.preview.commit=items=>{
        const job={source,text:textOf(input),epoch,revision:edit,submitted,
          workspace:group.workspace,grantSince:group.since,autoSaveSince:group.autoSaveSince};
        const approved=qualifiedAutomaticItems(job.text,items);
        automaticallyApproved+=approved.length;
        const count=prefs.commitAutomatic(scope,writer,job,approved.length?items:[]);
        if (count) { automaticallySaved+=count; recordsChanged(scope,{automatic:true}); }
        const pending=qualifiedAutomaticItems(job.text,items,true);
        agent.session.append('fish-console/preference-intake',{source,candidates:items.length,approved:approved.length,
          awaitingConfirmation:pending.length,inserted:count});
        if (!pending.length || frames.get(agent)!==frame || !current()) return;
        const targets=Object.create(null);
        for(const item of pending.filter(i=>i.previous)) {
          const rows=prefs.read(scope,writer,item.kind).filter(r=>r.value===item.previous && sourceAudience(scope,[r]));
          if (rows.length!==1) {
            frame.previewNotice='暂时无法唯一确定要替换的旧偏好。可以查看现有偏好，并按记忆编号修改。';
            return;
          }
          targets[item.previous]=rows[0].id;
        }
        const token=randomUUID(), action={op:'add',items:pending};
        const draft={token,action,source,proof:hash(job.text),key:hash(scope),epoch,writer,stamp:policyAtSource.admit(scope,writer),
          editRevision:prefs.editRevision(scope),expected:Object.values(targets),expires:Date.now()+600000,job,targets};
        drafts.set(agent,draft);
        frame.previewNotice=pending.map(i=>(i.previous?'原偏好「'+i.previous+'」改为':'')+categoryNames[i.kind]+' · '+i.value).join('\n')+
          '\n尚未保存。若这是你的长期偏好，可回复“确认保存 '+token+'”，或回复“取消”。';
      };
    } catch { /* A missing grant or store prevents the preview; chat can still complete. */ }
  }
  let drafts=new WeakMap(),handled=new WeakMap();
  const on=(...args)=>disposers.push(ctx.on(...args));
  function watch(agent) {
    if (!clean.has(agent)) clean.set(agent,{messages:new Set(),calls:new Map(),users:new Set(),profileInputs:new Set(),personalSources:new Set(),cursor:0,restricted:false});
    return clean.get(agent);
  }
  // Drafts and generated profile payloads are local to an authorized turn.
  function invalidate(){ drafts=new WeakMap(); }
  function verifyFrame(agent,frame){
    if(!valid(agent,frame)||frames.get(agent)!==frame||
        (frame.enrolled!==null&&(grantVersion!==frame.enrolled||!access())))throw stop();
  }
  async function recallFor(agent,frame,input,options,natural) {
    if (!input || !fixed(options) || !recallEnabled() || !allowsProfile(textOf(input)) ||
        frame.enrolled!==grantVersion || watch(agent).restricted || watch(agent).confirmRestricted ||
        ['attributed','no_retention'].includes(watch(agent).previewRestricted)) return null;
    const auth=await identity.resolveTurn(agent);
    if (!auth || !identity.checkTurn(agent)) return null;
    const {scope,sessionId:reader}=auth, group=autoGrant(scope,reader);
    if (!group?.recallSince || !submissionTimeAfter(agent.session,input,Math.max(group.recallSince,policy().intakeSince()))) return null;
    const readerRow={writer:reader};
    const checkGrant=()=>{
      verifyFrame(agent,frame);
      if (!identity.checkTurn(agent) || autoGrant(scope,reader)?.recallSince!==group.recallSince ||
          !sourceAudience(scope,[readerRow])) throw stop();
      policy().admit(scope,reader);
    };
    checkGrant();
    if (!await checkWriterRoutes([readerRow])) throw stop();
    checkGrant();
    const signal=AbortSignal.any([options.signal,AbortSignal.timeout(12000)].filter(Boolean));
    let plan=natural ? {mode:'category',kinds:[natural.kind],terms:[]} :
      await ctx.agents.withoutInitiator(()=>preferenceIntent(textOf(input),internalStream,signal));
    checkGrant();
    if (plan.mode==='restricted') return null;
    if (plan.mode==='external') {
      // No records go to either routing call. Only an actual personal recall
      // request can expand a turn initially judged to need no private context.
      if (watch(agent).previewRestricted) return null;
      const kinds=await ctx.agents.withoutInitiator(()=>requestedCategories(textOf(input),
        ['hobby','habit','food','communication'],internalStream,signal));
      checkGrant();
      if (!kinds.length) return null;
      plan={mode:'category',kinds,terms:[]};
    }
    if (watch(agent).previewRestricted==='work' && !['category','detail'].includes(plan.mode)) return null;
    const settled=await preview.waitForWrites(scope,options.signal);
    checkGrant();
    const prefs=preferences(), revision=prefs.intakeRevision(scope);
    const categories=plan.mode==='category'?plan.kinds:['communication','hobby','habit','food'];
    const permitted=row=>sourceAudience(scope,[row]) && autoGrant(scope,row.writer)?.recallSince;
    const legal=categories.flatMap(kind=>{
      const full=plan.kinds.includes(kind) && ['category','detail'].includes(plan.mode);
      return prefs.read(scope,reader,kind,null,full?-1:10);
    }).filter(permitted);
    let rows=projectPreferences(legal,plan);
    const represented=new Set(rows.map(r=>JSON.stringify([r.kind,r.value])));
    const partial=[...new Set(legal.filter(r=>!represented.has(JSON.stringify([r.kind,r.value]))).map(r=>r.kind))];
    if (plan.mode!=='category' && partial.length) {
      const more=await ctx.agents.withoutInitiator(()=>requestedCategories(textOf(input),partial,internalStream,signal));
      checkGrant();
      if (more.length) {
        for (const row of more.flatMap(k=>prefs.read(scope,reader,k)).filter(permitted)) {
          const key=JSON.stringify([row.kind,row.value]);
          if (!represented.has(key)) {represented.add(key);rows.push(row);}
        }
      }
    }
    // Use a fresh snapshot for every request. The generation covers source
    // revocation; the intake revision covers edits/deletes in any connection.
    const stamp=policy().admit(scope,reader);
    const check=()=>{
      checkGrant();
      policy().admit(scope,reader,stamp);
      if (prefs.intakeRevision(scope)!==revision || !sourceAudience(scope,rows)) throw stop();
    };
    const checkRoutes=async()=>{
      if (!await checkWriterRoutes([readerRow,...rows])) throw stop();
      check();
    };
    await checkRoutes();
    return {scope,plan,rows,check,checkRoutes,settled,stamp,revision,recallSince:group.recallSince};
  }
  function claim(payload) {
    const {agent,message,turn}=payload;
    identity.claim(payload);
    let frame=frames.get(agent);
    if (!frame || frame.turn!==turn) { frame={turn,inputs:[],enrolled:access()?grantVersion:null};frames.set(agent,frame); }
    const wake=wakeId(message);
    if(wake) frame.outreach=wake;
    if(isUser(message)) outreach?.activity(agent.session.id);
    if (isUser(message) && requestsNoRetention(textOf(message)) && (previewEnabled() || autoEnabled())) {
      delete frame.preview;
      preview.cancel(job => job.writer === sessionId(agent));
    }
    if (message.source?.kind!=='runtime-context') frame.inputs.push(message);
    if (message.source?.kind!=='runtime-context' && drafts.has(agent)) {
      const operation=isUser(message) ? commandType(textOf(message)) : null;
      if (operation!=='confirm' && operation!=='cancel' && operation!=='review') drafts.delete(agent);
    }
  }
  on('agent/disposed',({agent})=>{drafts.delete(agent);handled.delete(agent);frames.delete(agent);
    preview.cancel(job => job.writer === sessionId(agent));});
  // Render exclusively from the current assembled configuration. Old runtime,
  // summary, developer and tool-history snapshots are never copied wholesale.
  on('system-prompt/assemble',async (_,context,next)=>{
    const a=await next(), agent=context?.agent, frame=frames.get(agent);
    if (valid(agent,frame)) {
      const render=rows=>(rows??[]).filter(s=>!/(?:memory|记忆)/iu.test(s.name)).map(s=>
        s.interpolate===false?s.text:s.text.replace(/\{\{([\w.-]+)\}\}/gu,(_,k)=>a.variables?.[k]??'')).filter(Boolean).join('\n\n');
      frame.system=render(a?.sections);
      // Only console-owned non-memory context is eligible for reconstruction.
      frame.context=render(a?.contexts?.filter(s=>['fish-console.private','fish-console.avatar'].includes(s.name)));
      frame.assembled=true;
    }
    return a;
  },true);
  on('session/event',(session,e)=>{
    const agent=[...frames.keys()].find(a=>a.session===session);
    if (!agent) return;
    const frame=frames.get(agent);
    if (e.data?.turn!==frame.turn) return;
    if (e.type==='turn/end'){
      if (frame.clean && !frame.management && frame.inputs.length === 1 && frame.preview && e.data.reason?.kind === 'completed') {
        preview.enqueue(frame.preview);
      }
      delete frame.preview;
      frame.clean=false;return;
    }
    if (frame.outreach && e.type==='assistant/message') outreach?.settled(agent,frame.outreach,e);
    if(frame.management||!valid(agent,frame))return;
    if (frame.profileTurn) {
      const message=e.data.message;
      if (e.type==='assistant/message' && frame.historyProof && !frame.previewNotice && message?.content?.every(b=>b.type==='text')) {
        watch(agent).lastProfile={...frame.historyProof,answer:hash(message)};
      }
      return;
    }
    const state=frame.clean && watch(agent), m=e.data.message;
    if (!state) return;
    if (e.type==='assistant/message' && m?.role==='assistant') {
      const requested=(m.content??[]).filter(b=>b.type==='tool-call');
      if(requested.some(b=>!frame.tools?.has(b.name)))return;
      state.messages.add(hash(m));
      for (const b of m.content??[]) if (b.type==='tool-call' && frame.tools?.has(b.name))
        state.calls.set(b.id,{turn:e.data.turn,step:e.data.step});
    } else if (e.type==='tool/result' && m?.role==='tool') {
      const call=state.calls.get(m.source?.callId);
      if (call && call.turn===e.data.turn && call.step===e.data.step && m.toolCallId===m.source.callId) {
        state.messages.add(hash(m));state.calls.delete(m.toolCallId);
      }
    }
  });
  function projection(agent,frame,options) {
    const state=watch(agent);
    // Require inbox provenance and the same content in the actual native
    // surface. A compacted or copied user-looking snapshot alone is insufficient.
    for (const e of agent.session.log.slice(state.cursor)) {
      if (agent.session.isOwnSeq?.(e.seq)!==true) continue;
      if (e.type==='fish-console/preference-context') state.profileInputs.add(e.data.source);
      if (e.type==='fish-console/preference-intake' && e.data?.approved>0) state.personalSources.add(e.data.source);
      if (e.type==='agent/inbox/spliced')
        for(const m of e.data.inserted??[]) if(isUser(m)) state.users.add(hash(m));
      if (e.type==='user/message' && isUser(e.data) && state.users.has(hash(e.data))) {
        const t=textOf(e.data);
        if (/^(?:退出角色扮演|结束写作练习|回到现实|结束假设)[。！!]?$/u.test(t)) state.restricted=false;
        else if (/角色扮演|写作练习|以下是(?:虚构|假设)|接下[来去].*(?:不要记|别保存)|本(?:次|场)对话.*(?:不要记|不保存)/u.test(t)) state.restricted=true;
        if(resetVoice.test(t))state.confirmRestricted=false;
        else if(!commandType(t)&&borrowedVoice.test(t))state.confirmRestricted=true;
        state.previewRestricted = candidateContext(state.previewRestricted, t);
      }
    }
    state.cursor=agent.session.log.length;
    const platform=new Set(frame.inputs.filter(m=>m.role==='user' && ['qq','bili-duty-scan'].includes(m.source?.kind)).map(hash));
    const currentUsers=new Set(frame.inputs.filter(isUser).map(hash));
    const messages=options.messages.filter(m=>{
      const key=hash(m);
      if(isUser(m)&&state.users.has(key)){
        if(currentUsers.has(key))return true;
        return (!state.profileInputs.has(m.id) || state.personalSources.has(m.id)) && !commandType(textOf(m));
      }
      return ['assistant','tool'].includes(m.role)&&state.messages.has(key);
    })
      .map(m=>m.role==='assistant' ? {...m,source:{kind:'model',provider:m.source.provider,model:m.source.model}} : m);
    for(const m of options.messages) if(platform.has(hash(m)))messages.push(m);
    // A complete prompt or suppressed section chosen by the host wins. Only
    // carry the system message when the current native surface confirms it.
    if (frame.system && options.messages.some(m=>m.role==='system' && textOf(m)===frame.system))
      messages.unshift(plain('system','system-prompt',frame.system,'c1-current-system'));
    if (frame.context) messages.push(plain('user','runtime-context',frame.context,'c1-current-context'));
    return messages;
  }
  async function management(agent,frame,input,type,options){
    frame.management=true;
    const text=textOf(input).trim(),prior=drafts.get(agent);
    if(type==='not_queried')return {text:'这次尚未查询全局记忆。可发送“我的全局记忆”或“查看生活习惯”。'};
    if(type==='cancel'){drafts.delete(agent);return {text:'已取消，本次未保存。'};}
    const unavailable={text:'当前会话无法访问全局记忆。'};
    if(!input||!fixed(options)||frame.enrolled!==grantVersion||!access())return unavailable;
    if(watch(agent).restricted||watch(agent).confirmRestricted){
      drafts.delete(agent);return {text:'这段对话的内容不符合个人记忆来源要求，本次没有执行记忆操作。'};
    }
    const auth=await identity.resolveTurn(agent);
    if(auth?.scope?.kind!=='companion'||!identity.checkTurn(agent)||!access())return unavailable;
    const {scope,sessionId}=auth,store=preferences(),stamp=policy().admit(scope,sessionId);
    const check=()=>{
      verifyFrame(agent,frame);
      if(!identity.checkTurn(agent)||!sourceAudience(scope,[{writer:sessionId}]))throw stop();
      policy().admit(scope,sessionId,stamp);
    };
    if(!await checkWriterRoutes([{writer:sessionId}]))return unavailable;
    check();
    const key=hash(scope),epoch=store.eligible(scope,sessionId);
    if (type==='review') {
      if (!prior?.job || prior.key!==key || prior.writer!==sessionId || prior.epoch!==epoch || prior.stamp!==stamp ||
          prior.editRevision!==store.editRevision(scope) || Date.now()>=prior.expires) return {text:'当前没有待确认的偏好。',check};
      return {text:draftMessage(prior.action,prior.token),check};
    }
    if(type==='query'){
      const q=queryOf(text);
      if(q.invalid)return {text:'记忆编号格式无效。'};
      const settled=await preview.waitForWrites(scope,options.signal);
      check();
      const read=()=>store.read(scope,sessionId,q.kind,q.id??null).filter(r=>sourceAudience(scope,[r]));
      const rows=read();
      if(!await checkWriterRoutes(rows))return unavailable;
      const checkRows=()=>{
        check();if(hash(read())!==hash(rows))throw stop();
      };
      checkRows();
      if(q.natural){
        const values=[...new Set(rows.map(r=>r.value))];
        const answer=values.length ? '你提过的'+categoryNames[q.kind]+'有'+values.join('、')+'。'
          : '当前可用的全局记忆里还没有你的'+categoryNames[q.kind]+'记录。';
        return {text:answer+(settled?'':'还有新消息正在整理，稍后再问可以看到最新结果。'),check:checkRows};
      }
      const lines=rows.map(r=>categoryNames[r.kind]+' · '+r.value+'\n记忆编号 '+r.id+
        (q.source?'\n'+(r.archived?'备份来源（原会话在本机不可用） ':'来源会话 ')+(r.sourceWriter ?? r.writer)+' · 消息 '+r.source+
          (r.mode==='automatic'?' · 自动保存':' · 确认消息 '+r.confirmation)+'\n原文片段 '+r.quote:''));
      return {text:(lines.join('\n\n')||(q.id?'当前授权范围未找到该编号。':q.kind==='all'?'当前授权范围没有可用记忆。':'当前类别没有可用记忆。'))+
        (settled?'':'\n还有新消息正在整理。'),check:checkRows};
    }
    if(type==='request'){
      drafts.delete(agent);
      const action=parseConfirmation(textOf(input));
      if(!action||action.items.some(i=>i.kind==='preference'))return {text:'无法核实为所选类别的本人长期偏好。没有保存。'};
      let rows=[];
      if(action.op!=='add'){
        rows=action.id?store.read(scope,sessionId,'all',action.id):store.read(scope,sessionId,'all').filter(r=>r.value===action.old||r.value===action.alias);
        if(rows.length!==1)return {text:'当前授权范围未找到唯一的目标记录。请按记忆编号操作。'};
        if(!sourceAudience(scope,rows)||!await checkWriterRoutes(rows))return unavailable;
      }
      check();
      const token=randomUUID(),target=rows[0]?.value;
      drafts.set(agent,{token,action,source:input.id,proof:hash(textOf(input)),key,epoch,stamp,writer:sessionId,target,
        editRevision:store.editRevision(scope),expected:rows.map(r=>r.id),expires:Date.now()+600000});
      return {text:draftMessage(action,token,target),check};
    }
    const command=/^确认(保存|修改|删除)\s+([0-9a-f-]{36})[。！!]?$/u.exec(text);
    if(!command)return {text:'请使用预览中的确认命令和草稿编号。当前未提交。'};
    const [,verb,token]=command;
    if(handled.get(agent)===token)return {text:'这份草稿已处理，无需重复提交。',check};
    if(prior&&Date.now()>=prior.expires)drafts.delete(agent);
    if(!prior||token!==prior.token||prior.key!==key||prior.epoch!==epoch||prior.stamp!==stamp||
        prior.writer!==sessionId||Date.now()>=prior.expires)return {text:'当前没有此编号的有效草稿。请重新创建并确认，本次没有提交。'};
    if(verb!=={add:'保存',replace:'修改',remove:'删除'}[prior.action.op])return {text:'确认操作与预览不一致。'};
    const originals=options.messages.filter(m=>m.id===prior.source&&isUser(m)&&watch(agent).users.has(hash(m)));
    if(originals.length!==1||hash(textOf(originals[0]))!==prior.proof)return unavailable;
    if(prior.expected.length){
      const rows=prior.expected.flatMap(id=>store.read(scope,sessionId,'all',id));
      if(rows.length!==prior.expected.length||!sourceAudience(scope,rows)||!await checkWriterRoutes(rows))return unavailable;
    }
    check();
    if(prior.job) {
      drafts.delete(agent);
      const count=store.commitAutomatic(scope,sessionId,prior.job,prior.action.items,{message:input.id,version:prior.editRevision,targets:prior.targets});
      handled.set(agent,token);
      if (count) recordsChanged(scope);
      return {text:count?'已保存至全局记忆，共 '+count+' 条。':'本次没有新增记录。',check};
    }
    const result=store.commitConfirmation(scope,sessionId,prior,textOf(originals[0]),input.id,prior.expected);
    drafts.delete(agent);handled.set(agent,token);
    recordsChanged(scope);
    const status={add:'已保存至全局记忆。',replace:'已修改全局记忆。',remove:deletionNotice};
    return {text:status[result.operation]+'\n记忆编号 '+result.ids.join('、'),check};
  }
  on('llm/stream',(options,next)=>{
    if (owned.has(options)) {
      return next();
    }
    // Auxiliary requests may use provably native local user messages only.
    // New wrappers, hidden cache state and compaction of derived history lack that proof.
    if (!options.sessionId) throw stop();
    const matches=ctx.agents.list().filter(a=>a.session?.id===options.sessionId);
    const agent=matches.length===1?matches[0]:null, frame=frames.get(agent);
    if(!Object.hasOwn(options,'toolHistory')){
      const users=agent && clean.get(agent)?.users;
      if(!valid(agent,frame) || !fixed(options) || !users || !options.messages?.length ||
        !options.messages.every(m=>isUser(m) && !commandType(textOf(m)) && users.has(hash(m)) && frame.inputs.some(i=>hash(i)===hash(m))))throw stop();
      const plainRequest=packetFor(options,options.messages);
      return (async function*(){
        verifyFrame(agent,frame);owned.add(plainRequest);
        try{yield* ctx.llm.stream(plainRequest);}finally{owned.delete(plainRequest);}
      })();
    }
    if (!valid(agent,frame) || !frame.assembled) throw stop();
    const native=agent.session.deriveMessages();
    if (!Object.isFrozen(options) || options.toolHistory!==agent.session.toolHistory() ||
      native.length!==options.messages?.length || !native.every((m,i)=>m===options.messages[i]))throw stop();
    return (async function*(){
      verifyFrame(agent,frame);
      if(frame.outreach && frame.inputs.length===0) {
        frame.management=true;
        const generate=async seed=>{
          const signal=AbortSignal.any([options.signal,AbortSignal.timeout(8000)].filter(Boolean));
          const prompt=[
            plain('system','system-prompt','你是桌宠小肥鱼。根据给出的话题写一句轻松自然的中文问句，一次只问一件事。不要虚构与对方的往事，不加称呼前缀、引号或解释。','outreach-style'),
            plain('user','runtime-context',seed,'outreach-topic'),
          ];
          const request={sessionId:options.sessionId,provider:options.provider,model:options.model,signal,maxTokens:160,messages:prompt};
          owned.add(request);
          try {
            let text='';
            for await(const chunk of ctx.llm.stream(request)) {
              signal.throwIfAborted();
              if(chunk.type==='text-delta') text+=chunk.text;
              if(text.length>160) break;
            }
            return text;
          } finally {owned.delete(request);}
        };
        const question=await outreach?.prepare(agent,frame.outreach,generate);
        if(question) yield* localReply(question.text,options.signal,()=>{verifyFrame(agent,frame);question.check();});
        else yield {type:'finish',reason:{kind:'stop'}};
        return;
      }
      const messages=projection(agent,frame,options);
      const claimed=frame.inputs[0];
      const input=frame.inputs.length===1 && isUser(claimed) && messages.some(m=>m.id===claimed.id && hash(m)===hash(claimed)) ? claimed : null;
      const instruction=input&&commandType(textOf(input));
      if(!input&&frame.inputs.some(m=>isUser(m)&&commandType(textOf(m)))){
        frame.management=true;drafts.delete(agent);
        yield* localReply('请在一条独立消息中提出本人的记忆要求。',options.signal);return;
      }
      const natural=instruction==='query' && queryOf(textOf(input));
      let profile;
      if ((!instruction || natural?.natural || instruction==='not_queried') && !frame.outreach && !frame.profileSkipped) {
        try {
          profile=await recallFor(agent,frame,input,options,natural?.natural && natural);
          if (!profile) frame.profileSkipped=true;
        }
        catch {
          frame.management=true;
          yield* localReply('这次无法核实可用的个人偏好，稍后可以再问。',options.signal);return;
        }
      }
      if(instruction && !profile){
        let result;
        try{result=await management(agent,frame,input,instruction,options);}
        catch{drafts.delete(agent);result={text:instruction==='query'?'暂时无法查询全局记忆。':'本次操作未提交成功。请重新预览后再试。'};}
        yield* localReply(result.text,options.signal,result.check);return;
      }
      if(input && outreach && !frame.outreachInputChecked) {
        frame.outreachInputChecked=true;
        frame.outreachInput=await outreach.input(agent,input,()=>verifyOutreachInput(agent));
      }
      if(frame.outreachInput?.response) {
        frame.management=true;
        yield* localReply(frame.outreachInput.response,options.signal,()=>verifyFrame(agent,frame));return;
      }
      if(frame.outreachInput?.context && frame.outreachInput.check()) {
        const preceding=frame.outreachInput.context;
        const position=messages.findIndex(m=>m.id===input?.id);
        if(position>=0 && !messages.some(m=>m.id===preceding.id)) messages.splice(position,0,preceding);
      }
      frame.clean=true;
      if (fixed(options)) preparePreview(agent,frame,input);
      if (profile) {
        frame.profileTurn=true;
        frame.profileScope=hash(profile.scope);
        agent.session.append('fish-console/preference-context',{source:input.id,use:profile.plan.mode,count:profile.rows.length,turn:frame.turn});
        frame.tools=new Set();
        const job=frame.preview;
        // Start intake alongside the conversation. The reply can discuss the
        // input immediately; any draft notice comes from the completed job.
        const pending=job?.commit && preview.enqueue(job);
        if (pending) delete frame.preview;
        const facts=profile.rows.map(r=>({category:categoryNames[r.kind],value:r.value}));
        const data=JSON.stringify({use:profile.plan.mode,preferences:facts,pendingWrites:!profile.settled});
        if (data.length>18000) {
          yield* localReply('这次查询的完整结果如下。\n'+facts.map(r=>r.category+' · '+r.value).join('\n'),options.signal,profile.check);
          return;
        }
        const system=profileGuidance+(frame.context?'\n以下是小肥鱼自己的角色设定。\n'+frame.context:'');
        const proof={scope:frame.profileScope,stamp:profile.stamp,revision:profile.revision,since:profile.recallSince,
          ids:profile.rows.map(r=>r.id),user:hash(input),turn:frame.turn};
        const prior=watch(agent).lastProfile, recent=[];
        if (profile.plan.mode!=='category' && prior && prior.turn+1===frame.turn && prior.scope===proof.scope &&
            prior.stamp===proof.stamp && prior.revision===proof.revision && prior.since===proof.since &&
            prior.ids.every(id=>proof.ids.includes(id))) {
          const user=options.messages.find(m=>isUser(m) && hash(m)===prior.user);
          const answer=options.messages.find(m=>m.role==='assistant' && hash(m)===prior.answer);
          if (user && answer) recent.push(user,answer);
        }
        frame.historyProof=proof;
        const packet=packetFor(options,[plain('system','system-prompt',system,'companion-style'),
          plain('user','runtime-context',data,'companion-profile'),...recent,input]);
        // Do not give a provider a session continuation/cache key, old
        // assistant echoes, filesystem tools, or a tool result with the profile.
        delete packet.sessionId;
        if (profile.plan.mode==='category') packet.maxTokens=Math.max(packet.maxTokens??0,Math.min(8192,320+data.length*2));
        const present=presentDialogue();
        await profile.checkRoutes();
        let lastIndex=0;
        for await (const chunk of internalStream(packet)) {
          options.signal?.throwIfAborted();profile.check();
          if (chunk.blockType==='tool-call' || chunk.type==='tool-call-delta' || chunk.block?.type==='tool-call' ||
              chunk.reason?.kind==='tool-calls') throw stop();
          if (Number.isSafeInteger(chunk.index)) lastIndex=Math.max(lastIndex,chunk.index);
          if (chunk.type==='finish') {
            if (chunk.reason?.kind==='stop') modelDeliveries++;
            if (pending) await pending;
            await profile.checkRoutes();
            if (frame.previewNotice) {
              const text='\n\n'+frame.previewNotice;
              yield {type:'block-start',index:lastIndex+1,blockType:'text'};
              yield {type:'text-delta',index:lastIndex+1,text};
              yield {type:'block-end',index:lastIndex+1,block:{type:'text',text}};
            }
          }
          for (const part of present(chunk)) {
            if (part.type==='text-delta' || part.type==='block-end') await profile.checkRoutes();
            yield part;
          }
        }
        return;
      }
      frame.tools=new Set((options.tools??[]).map(t=>t.name).filter(n=>!memoryTool(n)));
      const system=messages[0]?.role==='system'?messages.shift().content[0].text+'\n\n':'';
      messages.unshift(plain('system','system-prompt',system+conversationGuidance,'mvp1-chat-system'));
      // Copy only supported transport controls. Old tool definitions, cache
      // handles, continuation/replay tokens and request metadata are excluded.
      const packet=packetFor(options,messages);
      if (options.tools) packet.tools=options.tools.filter(t=>frame.tools.has(t.name));
      owned.add(packet);
      dialogueRequests.add(packet);
      const present=presentDialogue();
      try {
        options.signal?.throwIfAborted();
        for await (const chunk of ctx.llm.stream(packet)) {
          options.signal?.throwIfAborted();
          verifyFrame(agent,frame);
          for(const part of present(chunk))yield part;
        }
      } finally { owned.delete(packet); dialogueRequests.delete(packet); }
    })();
  },true);
  disposers.push(ctx.tools.guard(exec=>frames.get(exec.agent)?.profileTurn?'使用个人偏好的回答只生成正文':
    memoryTool(exec.name)?'陪伴候选未开放全库记忆工具':undefined));
  return {claim,invalidate,isDialogueRequest: request => dialogueRequests.has(request), previewStatus: () => ({...preview.status(),approved:automaticallyApproved,saved:automaticallySaved,profileRequestsCompleted:modelDeliveries}),
    invalidatePreview(scope) {
      preview.cancel(job => !scope || hash(job.scope) === hash(scope));
      for (const [agent,frame] of frames)
        if (frame.profileTurn && (!scope || frame.profileScope===hash(scope)) && valid(agent,frame)) agent.cancel?.({kind:'user'},{keepInbox:true});
    },
    grantsChanged(){
    grantVersion++;invalidate();handled=new WeakMap();preview.cancel(() => true);
    for(const [agent,frame] of frames)if(frame.enrolled!==null&&valid(agent,frame))agent.cancel?.({kind:'user'},{keepInbox:true});
  },dispose(){
    for (const off of disposers.splice(0).reverse()) if (typeof off === 'function') off();
    frames.clear();invalidate();preview.close();
  }};
}
