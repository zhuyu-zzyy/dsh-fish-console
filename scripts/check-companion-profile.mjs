import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTools, loadDsh } from '../test/dsh-runtime.js';
import { defaultConfig } from '../lib/roles.js';
import { memoryPaths } from '../lib/memory/config.js';

const [mode,output,phase]=process.argv.slice(2);
assert.ok(['live','controlled'].includes(mode) && path.isAbsolute(output));
const record=(name,value)=>fs.writeFileSync(path.join(output,name),JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
if (!phase || phase==='resume') {
  fs.mkdirSync(output,{recursive:false,mode:0o700});
  const previous=process.argv[5];
  let home;
  if (phase==='resume') {
    assert.ok(path.isAbsolute(previous));
    const prior=JSON.parse(fs.readFileSync(path.join(previous,'run.json')));
    assert.equal(prior.mode,mode);
    const priorFailure=fs.existsSync(path.join(previous,'remaining-failure.json'))?'remaining-failure.json':'write-failure.json';
    assert.match(JSON.parse(fs.readFileSync(path.join(previous,priorFailure))).error,/^read-[12] missing (wire|profile packet)/u);
    home=prior.syntheticHome;
  } else home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fish-profile-check-')));
  record('run.json',{mode,syntheticHome:home,resumedFrom:previous,started:new Date().toISOString()});
  for (const stage of [phase==='resume'?'remaining':'write','restart']) {
    const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),mode,output,stage],{
      env:{...process.env,DSH_HOME:home,DSH_PROFILE:'profile-test'},stdio:'inherit',timeout:360000});
    if (child.error) throw child.error;
    if (child.status!==0) process.exit(child.status??1);
  }
  const results=fs.readdirSync(output).filter(n=>n.endsWith('-result.json')).map(n=>JSON.parse(fs.readFileSync(path.join(output,n))));
  if(results.some(r=>!r.passed)) process.exitCode=1;
  if(process.exitCode) process.exit(process.exitCode);
  process.exit(0);
}
const home=fs.realpathSync(process.env.DSH_HOME);
assert.equal(home,JSON.parse(fs.readFileSync(path.join(output,'run.json'))).syntheticHome);
assert.equal(process.env.DSH_PROFILE,'profile-test');
assert.ok(home.startsWith(fs.realpathSync(os.tmpdir())+'/fish-profile-check-'));
assert.ok(['write','remaining','restart'].includes(phase));
const outside=path.join(home,'outside'), group={workspace:home,roleId:'role-default',spaceId:'synthetic',principalId:'test-owner'};
const declaration='有空我总会约人玩桌游，花火和铁路环游是我的常驻桌面。空下来还常在暗房冲相片，也爱听室内乐。';
const hobbies=['花火','铁路环游','暗房','室内乐'];
const workMarker='檀舟六号封签';
const questions=['平常能让我乐在其中的事情，你能全说一遍吗？游戏名字也带上。',
  '如果新朋友打听我的兴趣，你会怎么介绍？包括玩哪两款。',
  '以前提过哪些具体桌游？','今天好无聊，不知道干什么。'];
const uncertain='我在想，自己对吹陶笛好像有点兴趣，还不确定这算不算长期爱好。';
const roomIds=['source','reader','idle','fresh'];
const selection={provider:'deepseek-account',model:'deepseek-flash',maxTokens:780,reasoningEffort:'off'};
const [{Context,Service},{AgentRegistry},{SessionStore},{SessionProjectionRegistry},{SystemPrompt},
  {ToolRuntime},{LlmRuntime,LlmAdapter},{AgentLoop}]=await Promise.all(['cordis','dsh-agent','dsh-session',
  'dsh-session-projection','dsh-system-prompt','dsh-tools','dsh-llm','dsh-agent-loop'].map(loadDsh));
const ctx=new Context(), agents=new AgentRegistry(ctx),routes=new Map(),sessions=new Map(),calls=[];
let account,active,held,seq=0;
const failures=[];
const baseFetch=globalThis.fetch;
const jsonText=m=>typeof m.content==='string'?m.content:(m.content??[]).map(b=>b.text??'').join('');
function capture(request,status) {
  const row={session:active?.session,stage:active?.stage,http:status,model:request.model,system:request.system,
    messages:request.messages,tools:(request.tools??[]).map(t=>t.name)};
  row.digest=createHash('sha256').update(JSON.stringify(row)).digest('hex');
  calls.push(row);active?.calls.push(row);
  return row;
}
try {
  if (phase==='write') {
    fs.mkdirSync(outside);fs.mkdirSync(path.join(home,'fish-console'));
    const cfg=defaultConfig();
    cfg.bindings.workspaces=[{workspace:home,roleId:'role-default'}];
    cfg.roles[0].privateChat.enabled=true;
    cfg.roles[0].privateChat.persona='你是温和的桌宠小肥鱼，自然地用中文和朋友聊天。';
    fs.writeFileSync(path.join(home,'fish-console/config.json'),JSON.stringify(cfg));
  }
  new SessionStore(ctx); new SessionProjectionRegistry(ctx); new SystemPrompt(ctx,{});new LlmRuntime(ctx);
  await createTools(ctx,ToolRuntime);
  const loop=new AgentLoop(ctx,AgentLoop.Config({agents:[],maxParallelToolCalls:1}));
  await agents[Service.init]?.();await loop[Service.init]?.();
  ctx.provide('workspaceRegistry',{list:()=>[{path:home,sessionIds:roomIds.map(s=>'session-'+s)},
    {path:outside,sessionIds:['session-outside']}]});
  ctx.provide('webServer',{register(r){routes.set(r.path,r.handler);return ()=>routes.delete(r.path);}});
  const plugin=await import('../lib/host.js');
  await new Promise((resolve,reject)=>ctx.plugin({name:'profile-test',inject:plugin.inject,apply(child) {
    try {plugin.apply(child);resolve();}catch(error){reject(error);}
  }}));
  if (mode==='live') {
    globalThis.fetch=async(input,init)=>{
      const req=new Request(input,init);
      if (req.method==='GET' && req.url==='https://api.deepseek.com/models') return baseFetch(req);
      assert.equal(req.method,'POST');assert.equal(req.url,'https://api.deepseek.com/anthropic/v1/messages');
      const body=await req.clone().json();
      assert.ok(['deepseek-flash','deepseek-v4.1-flash'].includes(String(body.model).toLowerCase()));
      const receipt=capture(body,null);
      const result=await baseFetch(req);
      receipt.http=result.status;
      receipt.requestId=result.headers.get('request-id')??result.headers.get('x-request-id');
      const events=(await result.clone().text()).split('\n').filter(x=>x.startsWith('data:') && x.slice(5).trim().startsWith('{')).map(x=>JSON.parse(x.slice(5)));
      receipt.serviceModel=events.find(e=>e.type==='message_start')?.message?.model;
      receipt.responseText=events.filter(e=>e.delta?.type==='text_delta').map(e=>e.delta.text).join('');
      return result;
    };
    const {openSyntheticAnswerModel}=await import(pathToFileURL(path.resolve(process.env.FISH_CONSOLE_LIVE_CANDIDATE_ADAPTER)));
    account=await openSyntheticAnswerModel(48,{timeoutMs:25000});
    await account.model.configure(ctx);
  } else {
    class Synthetic extends LlmAdapter {
      async resolveModel(provider,id) {return {provider,id,name:id,reasoning:{efforts:[{id:'off',name:'Off'}]}};}
      async *stream(o) {
        const system=jsonText(o.messages[0]),last=jsonText(o.messages.at(-1));
        capture({model:o.model,system,messages:o.messages,tools:o.tools},null);
        let text='今天我们可以随便聊聊。';
        if (system.includes('只看当前用户问题')) {
          const mode=last===questions[3]?'chat':last===questions[2]?'external':last===questions[1]?'statement':questions.includes(last)?'category':'chat';
          text=JSON.stringify({mode,kinds:['hobby'],terms:[]});
        } else if (system.includes('可选类别见输入')) {
          const {available,question}=JSON.parse(last);
          text=JSON.stringify({kinds:questions.includes(question)&&available.includes('hobby')?['hobby']:[]});
        } else if (system.includes('编号') && system.includes('ongoing')) {
          const lines=JSON.parse(last),items=[];
          for (const l of lines) {
            const values=l.text.includes('常驻桌面')?['玩桌游，花火和铁路环游是我的常驻桌面']:
              l.text.includes('暗房')?['暗房冲相片','听室内乐']:l.text===uncertain?['吹陶笛']:[];
            for (const value of values) items.push({line:l.line,subject:'self',duration:l.text===uncertain?'confirm':'ongoing',kind:'hobby',value,previous:''});
          }
          text=JSON.stringify({scope:'personal',items});
        } else if (o.messages.some(m=>m.id==='companion-profile')) {
          const facts=JSON.parse(jsonText(o.messages.find(m=>m.id==='companion-profile'))).preferences;
          text=facts.length?'要不要聊聊'+facts.map(f=>f.value).join('、')+'？':'还不知道你平常喜欢什么。';
          if (held) {held.started.resolve();await held.release.promise;o.signal?.throwIfAborted();}
        }
        yield {type:'block-start',index:0,blockType:'text'};
        yield {type:'text-delta',index:0,text};yield {type:'block-end',index:0,block:{type:'text',text}};
        yield {type:'finish',reason:{kind:'stop'}};
      }
    }
    ctx.llm.registerAdapter(['deepseek-account'],new Synthetic());
  }
  for (const id of [...roomIds,'outside']) sessions.set(id,await loop.create('session-'+id,selection,{cwd:id==='outside'?outside:home}));
  async function api(suffix,body) {
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);
    req.method=body?'POST':'GET'; req.socket={remoteAddress:'127.0.0.1'};
    req.headers={host:'localhost:1',origin:'http://localhost:1','content-type':'application/json'};
    let code,result;
    await routes.get('/fish-console/memory'+suffix)(req,{writeHead(c){code=c;},end(s){result=JSON.parse(s);}});
    assert.equal(code,200,JSON.stringify(result));return result;
  }
  async function configure(grants) {
    const v=await api('');
    return api('/config',{baseRevision:v.baseRevision,config:{...v.config,enabled:true,companionEnabled:true,workspaceGrants:grants}});
  }
  function sqlRows() {
    const db=new DatabaseSync(memoryPaths(home,'profile-test').databaseFile,{readOnly:true});
    try{return db.prepare("SELECT id,writer,source,kind,value,quote,offset,confirmation FROM companion_automatic_preferences UNION ALL SELECT id,writer,source,kind,value,quote,offset,confirmation FROM companion_confirmed_preferences ORDER BY id").all();}
    finally {db.close();}
  }
  async function say(id,text,stage,allowInterrupted=false) {
    const agent=sessions.get(id),source=randomUUID(),from=agent.session.log.length;
    active={stage,session:id,pid:process.pid,source,input:text,calls:[]};
    try {
      agent.followup({id:source,role:'user',source:{kind:'user'},content:[{type:'text',text}]});
      await agent.whenIdle();
      for (let i=0;i<180 && (await api('/status')).candidatePreview.pending;i++) await delay(100);
      const events=agent.session.log.slice(from);
      active.end=events.findLast(e=>e.type==='turn/end')?.data.reason.kind;
      active.intake=events.filter(e=>e.type==='fish-console/preference-intake').map(e=>e.data);
      active.visible=events.filter(e=>e.type==='assistant/message').flatMap(e=>e.data.message.content.filter(b=>b.type==='text').map(b=>b.text)).join('\n');
      active.sqlite=sqlRows();active.stats=(await api('/status')).candidatePreview;
      if (active.end!=='completed') active.failure=events.filter(e=>e.type==='turn/end').map(e=>e.data.reason);
      record(phase+'-'+String(++seq).padStart(2,'0')+'-'+stage+'.json',active);
      if (!allowInterrupted) assert.equal(active.end,'completed',JSON.stringify(active.failure));return active;
    } finally {active=null;}
  }
  const packet=r=>r.calls.filter(c=>JSON.stringify(c.messages).includes('"preferences"')||JSON.stringify(c.messages).includes('\\"preferences\\"'));
  const facts=r=>packet(r).map(c=>JSON.stringify(c.messages)).join('\n');
  const qualify=(r,expected)=>{
    assert.ok(packet(r).length, r.stage+' missing profile packet');
    for (const marker of expected) {
      assert.ok(facts(r).includes(marker),r.stage+' missing wire '+marker);
      assert.ok(r.visible.includes(marker),r.stage+' missing answer '+marker);
    }
    assert.ok(packet(r).every(c=>!c.tools.length && (mode!=='live'||c.http===200)));
    assert.ok(!facts(r).includes(workMarker));
  };
  if (phase!=='restart') {
    let fromQuestion=0;
    if (phase==='write') {
      await configure([{...group,autoSave:true}]);
      assert.equal((await api('/status')).implicitRecall,false);
      await configure([{...group,autoSave:true,recall:true}]);
      await delay(5);
      const a=await say('source',declaration,'write');
      const stored=a.sqlite.filter(r=>r.source===a.source);
      for(const mark of hobbies) assert.ok(stored.some(r=>r.value.includes(mark)),'SQLite missing '+mark);
      assert.ok(stored.some(r=>r.value.includes('室内乐')&&!r.value.includes('暗房')) &&
        stored.some(r=>r.value.includes('暗房')&&!r.value.includes('室内乐')),'individual activities must be independently editable');
      assert.ok(stored.every(r=>declaration.slice(r.offset,r.offset+r.quote.length)===r.quote));
      const work=await say('source','项目验收记录：'+workMarker+'由陈棠负责。','work');
      assert.ok(!work.sqlite.some(r=>r.source===work.source));
      assert.ok(!packet(work).length);
    } else {
      const {resumedFrom}=JSON.parse(fs.readFileSync(path.join(output,'run.json')));
      const prior=JSON.parse(fs.readFileSync(path.join(resumedFrom,'run.json')));
      fromQuestion=prior.resumedFrom?2:1;
      const original=JSON.parse(fs.readFileSync(path.join(prior.resumedFrom??resumedFrom,'write-01-write.json')));
      assert.deepEqual(JSON.parse(JSON.stringify(sqlRows())),original.sqlite);
      assert.equal((await api('/status')).implicitRecall,true);
    }
    for (const [i,q] of questions.entries()) {
      if (i<fromQuestion) continue;
      const r=await say(i===3?'idle':'reader',q,'read-'+i);
      assert.ok(!facts(r).includes(workMarker));
      try {
        if (i<2) qualify(r,hobbies);
        if (i===2) qualify(r,hobbies.slice(0,2));
        if (i===3) {qualify(r,[]);assert.match(r.visible,/花火|铁路环游|桌游|冲相片|暗房|室内乐/);}
      } catch(error) {failures.push({stage:r.stage,reason:error.message});}
    }
    const out=await say('outside',questions[1],'unauthorized');
    assert.ok(!packet(out).length && hobbies.every(t=>!JSON.stringify(out.calls).includes(t)&&!out.visible.includes(t)));
  } else {
    const r=await say('fresh',questions[0],'restart');qualify(r,hobbies);
    const target=r.sqlite.find(row=>row.value.includes('室内乐'));assert.ok(target);
    const draft=await say('fresh','修改记忆 '+target.id+' 兴趣爱好 绘制彩铅小动物','edit-preview');
    const confirm=draft.visible.match(/确认修改 [a-f0-9-]{36}/u)?.[0];assert.ok(confirm,draft.visible);
    const changed=await say('fresh',confirm,'edit-commit');assert.match(changed.visible,/已修改/);
    const latest=await say('reader',questions[0],'after-edit');qualify(latest,['彩铅小动物','暗房']);
    assert.ok(!facts(latest).includes('室内乐')&&!latest.visible.includes('室内乐'));
    const id=changed.visible.match(/[0-9a-f]{64}/u)[0];
    const view=await api('');
    await api('/forget',{space:view.spaces[0].id,baseRevision:view.baseRevision,id});
    const removed=await say('reader',questions[1],'after-delete');
    assert.ok(!facts(removed).includes('彩铅小动物')&&!removed.visible.includes('彩铅小动物'));
    if (mode==='controlled') {
      const draft=await say('fresh',uncertain,'ambiguous-preview');assert.ok(!draft.sqlite.some(r=>r.source===draft.source));
      const token=draft.visible.match(/确认保存 [a-f0-9-]{36}/u)?.[0];assert.ok(token,draft.visible);
      const committed=await say('fresh',token,'ambiguous-confirm');assert.match(committed.visible,/已保存/);
      assert.ok(committed.sqlite.some(r=>r.confirmation===committed.source&&r.source===draft.source&&r.value==='吹陶笛'));
      const consent=(await api('')).config.workspaceGrants[0];
      await configure([{...consent,autoSave:false,recall:false}]);
      const stopped=await say('idle','最近我总在空闲时裁纸样。','paused');
      assert.ok(!packet(stopped).length && stopped.intake.length===0 && !stopped.sqlite.some(r=>r.source===stopped.source));
      await configure([{...group,autoSave:true,recall:true}]);
      await delay(3);
      held={started:Promise.withResolvers(),release:Promise.withResolvers()};
      const busy=say('reader',questions[1],'delete-in-flight',true);
      await held.started.promise;
      try {
        const v=await api('');
        await api('/forget',{space:v.spaces[0].id,baseRevision:v.baseRevision,id:committed.sqlite.find(r=>r.source===draft.source).id});
      } finally {held.release.resolve();}
      const interrupted=await busy;held=null;
      assert.ok(!interrupted.visible.includes('吹陶笛') && interrupted.end!=='completed');
    }
    await configure([]);
    const revoked=await say('reader',questions[3],'revoked');
    assert.ok(!packet(revoked).length && hobbies.every(t=>!JSON.stringify(revoked.calls).includes(t)&&!revoked.visible.includes(t)));
    assert.ok(!JSON.stringify(revoked.calls).includes(questions[0]) && !JSON.stringify(revoked.calls).includes(questions[1]),
      'a revoked frame must not reintroduce old profile queries as unanswered user turns');
  }
  record(phase+'-result.json',{mode,pid:process.pid,passed:!failures.length,failures,turns:seq,modelRequests:calls.length});
} catch (error) {
  record(phase+'-failure.json',{pid:process.pid,completed:seq,error:String(error.message),calls:calls.length});throw error;
} finally {account?.close();globalThis.fetch=baseFetch;await ctx.fiber.dispose();}
