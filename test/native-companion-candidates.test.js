import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createTools, loadDsh } from './dsh-runtime.js';
import { defaultConfig } from '../lib/roles.js';
import { memoryPaths } from '../lib/memory/config.js';

test('DSH 私聊后台候选、工具续调、跨会话隔离与在途撤权', { skip: !process.env.FISH_CONSOLE_DSH_MODULES, timeout: 45000 }, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-preview-')));
  const original = { home: process.env.DSH_HOME, profile: process.env.DSH_PROFILE };
  process.env.DSH_HOME = dir;
  process.env.DSH_PROFILE = 'preview-test';
  t.after(() => {
    for (const [key, value] of [['DSH_HOME', original.home], ['DSH_PROFILE', original.profile]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ids = ['writer','reader','outside'];
  const config = defaultConfig();
  config.bindings.workspaces = [{ workspace:dir,roleId:'role-default' }];
  config.roles[0].privateChat.enabled = true;
  config.roles[0].privateChat.persona = '仅用于本机工作区私聊的测试称呼';
  fs.mkdirSync(path.join(dir, 'fish-console'));
  fs.writeFileSync(path.join(dir,'fish-console/config.json'),JSON.stringify(config));
  const [{ Context, Service }, { AgentRegistry }, { SessionStore }, { SessionProjectionRegistry },
    { SystemPrompt }, { ToolRuntime, defineTool }, { LlmRuntime, LlmAdapter }, { AgentLoop }] =
    await Promise.all(['cordis','dsh-agent','dsh-session','dsh-session-projection','dsh-system-prompt',
      'dsh-tools','dsh-llm','dsh-agent-loop'].map(loadDsh));
  const ctx = new Context(), agents = new AgentRegistry(ctx), routes = new Map();
  try {
    new SessionStore(ctx); new SessionProjectionRegistry(ctx); new SystemPrompt(ctx, {}); new LlmRuntime(ctx);
    const tools = await createTools(ctx, ToolRuntime);
    const loop = new AgentLoop(ctx, AgentLoop.Config({ agents:[], maxParallelToolCalls:1 }));
    await agents[Service.init]?.(); await loop[Service.init]?.();
    ctx.provide('workspaceRegistry', { list: () => [{ path:dir, sessionIds:ids.map(id => 'session-'+id) }] });
    ctx.provide('webServer', { register(route) { routes.set(route.path,route.handler); return () => routes.delete(route.path); } });
    const plugin = await import('../lib/host.js');
    let pluginFork;
    function mount() {
      return new Promise((resolve,reject) => {
        pluginFork=ctx.plugin({ name:'preview-native-test',inject:plugin.inject,
          apply(child) { try { plugin.apply(child); resolve(); } catch(e) { reject(e); } } });
      });
    }
    await mount();
    let toolCount = 0, useTool = false, hold, liveClassifier, liveReceipt, called = [], answers = [];
    let chatReply = '收到。';
    tools.register(defineTool({ name:'pet_test_wave',description:'测试桌宠挥手',parameters:{},
      output:{ schema:{type:'string'}, render:(_a,v)=>[{type:'text',text:v}] },execute:async()=>{ toolCount++; return '挥手了'; } }));
    class Local extends LlmAdapter {
      async resolveModel(provider,model) {
        return {provider,id:model,name:model,reasoning:{efforts:[{id:'off',name:'Off'}]}};
      }
      async *stream(options) {
        let text = chatReply;
        if (!options.sessionId) {
          assert.equal(ctx.agents.currentInitiator(), undefined);
          assert.equal(options.tools?.length || 0, 0);
          const submitted = JSON.parse(options.messages.at(-1).content[0].text);
          called.push(submitted);
          if (hold) await hold.promise;
          if (liveClassifier) {
            for await (const event of liveClassifier.stream({provider:'deepseek-account',model:'deepseek-flash',messages:options.messages,
              maxTokens:600,reasoningEffort:'off',signal:options.signal})) {
              if(event.type==='block-end' && event.block?.type==='text') liveReceipt.text=event.block.text;
              if(event.type==='finish') liveReceipt.finish=event.reason?.kind;
              yield event;
            }
            return;
          }
          text = JSON.stringify({items:submitted.map(({line})=>({line,kind:'hobby',subject:'self',duration:'ongoing'}))});
        } else {
          answers.push({session:options.sessionId, messages:JSON.stringify(options.messages)});
          if (useTool) {
            useTool = false;
            const block = {type:'tool-call',id:'wave',name:'pet_test_wave',arguments:'{}'};
            yield {type:'block-start',index:0,blockType:'tool-call'};
            yield {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:'{}'};
            yield {type:'block-end',index:0,block};
            yield {type:'finish',reason:{kind:'tool-calls'}};
            return;
          }
        }
        yield {type:'block-start',index:0,blockType:'text'};
        yield {type:'text-delta',index:0,text};
        yield {type:'block-end',index:0,block:{type:'text',text}};
        yield {type:'finish',reason:{kind:'stop'}};
      }
    }
    ctx.llm.registerAdapter(['deepseek-account'],new Local());
    const actors = await Promise.all(ids.map(id => loop.create('session-'+id,
      {provider:'deepseek-account',model:'deepseek-flash'},{cwd:dir})));
    const [writer,reader,outside] = actors;
    async function api(suffix, body, expectedStatus=200) {
      const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
      req.method = body ? 'POST' : 'GET'; req.socket = {remoteAddress:'127.0.0.1'};
      req.headers = {host:'localhost:1',origin:'http://localhost:1','content-type':'application/json'};
      let status, data;
      await routes.get('/fish-console/memory'+suffix)(req,{writeHead(s){ status=s; },end(s){ data=JSON.parse(s); }});
      assert.equal(status,expectedStatus,JSON.stringify(data)); return data;
    }
    async function settings(fields) {
      const view = await api('');
      return api('/config',{baseRevision:view.baseRevision,config:{...view.config,...fields}});
    }
    async function say(agent, text) {
      agent.followup({id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text}]});
      await agent.whenIdle();
      assert.equal(agent.session.log.findLast(e=>e.type==='turn/end')?.data.reason.kind,'completed');
      return agent.session.log.findLast(e=>e.type==='assistant/message')?.data.message.content[0].text;
    }
    async function waitFor(check, timeout=2000) {
      const deadline=Date.now()+timeout;
      while (Date.now()<deadline) { const info=(await api('/status')).candidatePreview; if(check(info))return info; await delay(10); }
      throw Error('后台候选状态超时：'+JSON.stringify((await api('/status')).candidatePreview));
    }
    const bindings = ids.slice(0,2).map(sessionId=>({sessionId,workspace:dir,kind:'companion',
      roleId:'role-default',spaceId:'space',principalId:'owner'}));
    await settings({enabled:true,companionEnabled:true,bindings});
    await say(writer,'我一直喜欢自己配香囊。');
    assert.match(answers.at(-1).messages,/仅用于本机工作区私聊的测试称呼/);
    assert.equal(called.length,0);
    await settings({candidatePreview:true});
    await say(outside,'我一直喜欢组装微型温室。');
    assert.match(answers.at(-1).messages,/仅用于本机工作区私聊的测试称呼/);
    assert.equal(called.length,0);
    await say(writer,'我喜欢给项目验收表描边。');
    await say(writer,'我习惯保留两份副本。');
    await say(writer,'接下来我转述朋友的自我介绍。');
    await say(writer,'我一直喜欢写剧评。');
    await say(writer,'回到我自己的情况。');
    const hobby='我平时爱收藏古桥的拓片。';
    useTool = true; hold = Promise.withResolvers();
    assert.equal(await say(writer,hobby),'收到。');
    await waitFor(()=>called.length===1);
    assert.equal(toolCount,1);
    assert.deepEqual(called[0],[{line:1,text:hobby}]);
    hold.resolve(); hold = null;
    await waitFor(info=>info.completed===1 && info.candidates===1);
    assert.match(await say(reader,'我的全局记忆'),/没有可用/);
    await say(reader,'咱们随便聊两句吧。');
    assert.ok(answers.filter(r=>r.session.endsWith('reader')).every(r=>!r.messages.includes(hobby)));
    hold = Promise.withResolvers();
    await say(writer,'我常在闲时自制木笛。');
    await waitFor(()=>called.length===2);
    await settings({bindings:bindings.slice(1)});
    hold.resolve(); hold = null;
    assert.equal((await waitFor(info=>info.pending===0)).candidates,1);
    const db = new DatabaseSync(memoryPaths(dir,'preview-test').databaseFile,{readOnly:true});
    try { assert.equal(db.prepare('SELECT count(*) n FROM companion_confirmed_preferences').get().n,0); }
    finally { db.close(); }
    await say(reader,'这次对话都不要记住。');
    await say(reader,'回到现实。');
    await say(reader,'我业余时间爱做纸鸢。');
    assert.equal((await waitFor(info=>info.pending===0)).requests,2);
    await settings({candidatePreview:false});
    await say(reader,'我一直喜欢做布面书。');
    assert.equal(called.length,2);
    const manual = await say(reader,'新增记忆 兴趣爱好 绘制彩铅小动物');
    const confirm = manual.match(/确认保存 [\da-f-]{36}/u)?.[0];
    assert.ok(confirm, manual);
    assert.match(await say(reader,confirm),/已保存至全局记忆/);
    assert.match(await say(reader,'我的全局记忆'),/绘制彩铅小动物/);
    assert.match(await say(outside,'我的全局记忆'),/当前会话无法访问全局记忆/);

    // This input was durably queued before the workspace was authorized.
    const deferred='我一直喜欢缝制天文布贴。';
    outside.inbox.append('next-turn',{id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text:deferred}]});
    const group={workspace:dir,roleId:'role-default',principalId:'owner',spaceId:'space'};
    const before=await api('');
    await api('/config',{baseRevision:before.baseRevision,config:{...before.config,workspaceGrants:[{...group,since:1}]}},400);
    const enabled=await settings({workspaceGrants:[group],candidatePreview:true});
    assert.ok(enabled.config.workspaceGrants[0].since>=Date.now()-3000);
    assert.equal(enabled.candidates.find(c=>c.sessionId==='outside').workspaceAuthorized,true);
    assert.equal(enabled.candidates.find(c=>c.sessionId==='writer').workspaceAuthorized,false);
    assert.deepEqual(enabled.config.bindings,bindings.slice(1));
    assert.match(await say(outside,'我的全局记忆'),/绘制彩铅小动物/);
    assert.equal(called.length,2);
    const fresh='我业余时间爱绘制星座图。';
    await say(outside,fresh);
    await waitFor(info=>info.pending===0&&info.requests===3);
    assert.deepEqual(called.at(-1),[{line:1,text:fresh}]);
    const pending=await say(outside,'新增记忆 兴趣爱好 绘制彩铅小动物');
    await say(outside,pending.match(/确认保存 [\da-f-]{36}/u)[0]);
    ids.push('future');
    const future=await loop.create('session-future',{provider:'deepseek-account',model:'deepseek-flash'},{cwd:dir});
    assert.match(await say(future,'我的全局记忆'),/绘制彩铅小动物/);
    assert.match(await say(writer,'我的全局记忆'),/当前会话无法访问全局记忆/);
    const otherDir=path.join(dir,'other'); fs.mkdirSync(otherDir);
    const other=await loop.create('session-other',{provider:'deepseek-account',model:'deepseek-flash'},{cwd:otherDir});
    assert.match(await say(other,'我的全局记忆'),/当前会话无法访问全局记忆/);
    ids.push('bridge');
    fs.writeFileSync(path.join(dir,'qq-bridge-config.json'),JSON.stringify({绑定:[{类型:'群',号码:'234567',会话:'session-bridge'}]}));
    const bridge=await loop.create('session-bridge',{provider:'deepseek-account',model:'deepseek-flash'},{cwd:dir});
    assert.match(await say(bridge,'我的全局记忆'),/当前会话无法访问全局记忆/);
    assert.equal((await api('')).candidates.find(c=>c.sessionId==='bridge').workspaceAuthorized,false);
    await pluginFork.dispose();
    await mount();
    let now=await api('');
    assert.deepEqual(now.config.workspaceGrants,enabled.config.workspaceGrants);
    assert.match(await say(future,'我的全局记忆'),/绘制彩铅小动物/);
    const list=()=>api('/records',{space:now.spaces[0].id,baseRevision:now.baseRevision});
    const beforeRevoke=await list();
    assert.equal(beforeRevoke.total,2);
    now=await settings({workspaceGrants:[]});
    assert.equal((await list()).total,1);
    assert.match(await say(future,'我的全局记忆'),/当前会话无法访问全局记忆/);
    now=await settings({workspaceGrants:[group]});
    assert.ok(now.config.workspaceGrants[0].since>enabled.config.workspaceGrants[0].since);
    assert.match(await say(future,'我的全局记忆'),/绘制彩铅小动物/);
    assert.match(await say(writer,'我的全局记忆'),/当前会话无法访问全局记忆/);
    assert.equal((await list()).total,1);
    const replacement=await say(outside,'新增记忆 兴趣爱好 绘制彩铅小动物');
    assert.match(await say(outside,replacement.match(/确认保存 [\da-f-]{36}/u)[0]),/已保存至全局记忆/);
    const afterNewConfirmation=await list();
    assert.equal(afterNewConfirmation.total,2);
    assert.equal(afterNewConfirmation.records.filter(a=>beforeRevoke.records.some(b=>b.id===a.id)).length,1);
    assert.ok(!JSON.stringify(called).includes(deferred));

    await t.test('新会话用日常问法读取自动保存的兴趣，支持删除、停用与重载',async()=>{
      assert.match(await say(future,'我的兴趣爱好'),/绘制彩铅小动物/);
      const old='我平时喜欢装订植物标本册。';
      outside.inbox.append('next-turn',{id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text:old}]});
      now=await settings({candidatePreview:false,workspaceGrants:[{...group,autoSave:true}]});
      assert.ok(now.config.workspaceGrants[0].autoSaveSince>=now.config.workspaceGrants[0].since);
      const stated='我平时喜欢收藏沿海灯塔的纪念戳。';
      await say(outside,'我的兴趣爱好');
      assert.doesNotMatch(await say(future,'我的兴趣爱好'),/标本册/);
      await say(outside,stated);
      const result=await say(future,'我的兴趣爱好');
      assert.match(result,/收藏沿海灯塔的纪念戳/);
      assert.doesNotMatch(result,/记忆编号/);
      assert.doesNotMatch(await say(bridge,'我的兴趣爱好'),/纪念戳/);
      assert.doesNotMatch(await say(other,'我的兴趣爱好'),/纪念戳/);
      assert.doesNotMatch(await say(writer,'我的兴趣爱好'),/纪念戳/);
      await say(future,'聊点别的吧。');
      assert.doesNotMatch(answers.at(-1).messages,/收藏沿海灯塔的纪念戳/);
      await say(outside,stated);
      await say(future,'我有哪些兴趣爱好？');
      const auto=(await list()).records.filter(r=>r.mode==='automatic');
      assert.equal(auto.length,1);
      const evidence=await api('/records',{space:now.spaces[0].id,id:auto[0].id});
      assert.equal(evidence.records[0].source.quote,stated);
      assert.equal(evidence.records[0].source.confirmationId,undefined);
      await pluginFork.dispose(); await mount(); now=await api('');
      assert.match(await say(future,'你还记得我的爱好吗？'),/收藏沿海灯塔的纪念戳/);
      await api('/forget',{space:now.spaces[0].id,baseRevision:now.baseRevision,id:auto[0].id});
      await say(outside,stated);
      assert.doesNotMatch(await say(future,'我的兴趣爱好'),/纪念戳/);
      await say(outside,'我喜欢做钩针饰品。那是代别人说的。');
      assert.doesNotMatch(await say(future,'我的兴趣爱好'),/钩针/);
      await say(outside,'我平时喜欢做纸灯，这段不要保存。');
      assert.doesNotMatch(await say(future,'我的兴趣爱好'),/纸灯/);
      hold=Promise.withResolvers();
      await say(outside,'我一直喜欢编织小鱼挂件。');
      await waitFor(info=>info.pending>0);
      now=await settings({workspaceGrants:[{...group,autoSave:false}]});
      hold.resolve();hold=null;
      await waitFor(info=>info.pending===0);
      assert.doesNotMatch(await say(future,'我的兴趣爱好'),/小鱼挂件/);
      await say(outside,'我一直喜欢制作手工玻璃珠。');
      assert.doesNotMatch(await say(future,'我的兴趣爱好'),/玻璃珠/);
      now=await settings({workspaceGrants:[{...group,autoSave:true}]});
      await say(future,'我一直喜欢手缝旅行绘本。');
      assert.match(await say(outside,'我的兴趣爱好'),/手缝旅行绘本/);
      now=await settings({workspaceGrants:[{...group,autoSave:false}]});
      assert.match(await say(outside,'我的兴趣爱好'),/手缝旅行绘本/);
      now=await settings({workspaceGrants:[]});
      assert.equal((await list()).records.filter(r=>r.mode==='automatic').length,0);
      now=await settings({workspaceGrants:[group]});
      assert.doesNotMatch(await say(outside,'我的兴趣爱好'),/手缝旅行绘本/);
      now=await settings({workspaceGrants:[{...group,autoSave:true}]});
      await delay(2);
      hold=Promise.withResolvers();
      await say(outside,'我平时喜欢绘制海风风向图。');
      await waitFor(()=>called.at(-1)?.[0]?.text.includes('海风风向图'));
      const pendingRead=say(future,'我的兴趣爱好');
      const sql=new DatabaseSync(memoryPaths(dir,'preview-test').databaseFile,{readOnly:true});
      try {
        const enrolled=sql.prepare('SELECT blocked FROM session_bindings WHERE profile=? AND session_id=?');
        for (let i=0;i<100 && enrolled.get('preview-test','future')?.blocked!==0;i++) await delay(10);
        assert.equal(enrolled.get('preview-test','future')?.blocked,0);
      } finally { sql.close();hold.resolve();hold=null; }
      assert.match(await pendingRead,/海风风向图/);
    });
    const leisureQuestion='好这是一个测试，小鱼你知道我平时喜欢干什么吗';
    await t.test('甲私聊列出两类兴趣，乙用口语询问，查询不触发模型或文件工具',async()=>{
      const declaration='我平时喜欢玩桌游，例如花火、CATAN，UNO等等。我也喜欢摄影、拼图、音乐等等';
      const statements=declaration.match(/[^。]+。?/gu);
      const before=called.length;
      chatReply='你说的这些我全都记下啦～\n最常玩哪一种？';
      try {
        const reply=await say(outside,declaration);
        assert.doesNotMatch(reply,/全都记下/);
        assert.match(reply,/最常玩哪一种/);
      } finally { chatReply='收到。'; }
      const modelTurns=answers.length,toolsBefore=toolCount;
      const reply=await say(future,leisureQuestion);
      assert.match(reply,/玩桌游，例如花火、CATAN，UNO/);
      assert.match(reply,/摄影、拼图、音乐/);
      assert.equal(called.length,before+1);
      assert.equal(answers.length,modelTurns);
      assert.equal(toolCount,toolsBefore);
      const saved=(await list()).records.filter(r=>r.mode==='automatic' && /CATAN|摄影、拼图/u.test(r.text));
      assert.equal(saved.length,2);
      const origins=[];
      for (const row of saved) {
        const detail=await api('/records',{space:now.spaces[0].id,id:row.id});
        origins.push(detail.records[0].source);
      }
      assert.deepEqual(origins.map(s=>s.quote).sort(),statements.sort());
      assert.ok(origins[0].messageId);
      assert.equal(origins[0].sessionId,'outside');
      assert.equal(origins[1].sessionId,'outside');
      assert.equal(origins[0].messageId,origins[1].messageId);
      await pluginFork.dispose();await mount();now=await api('');
      assert.match(await say(future,leisureQuestion),/CATAN/);
      assert.doesNotMatch(await say(bridge,leisureQuestion),/CATAN|拼图/);
    });
    if (process.env.FISH_CONSOLE_LIVE_CANDIDATE_ADAPTER) await t.test('真实 Flash 提取合成兴趣，另一间原生私聊按原问法读回',async live=>{
      const {openSyntheticAnswerModel}=await import(pathToFileURL(path.resolve(process.env.FISH_CONSOLE_LIVE_CANDIDATE_ADAPTER)));
      const modelCtx=new Context(), account=await openSyntheticAnswerModel(2,{timeoutMs:20000});
      try {
        new LlmRuntime(modelCtx); await account.model.configure(modelCtx); liveClassifier=modelCtx.llm; liveReceipt={};
        now=await settings({workspaceGrants:[{...group,autoSave:true}]});
        await delay(Math.max(1,now.config.workspaceGrants[0].autoSaveSince+1-Date.now()));
        await say(outside,'我的兴趣爱好是制作航标灯的微缩模型。');
        let answer=await say(future,'我的兴趣爱好');
        if (!answer.includes('制作航标灯的微缩模型')) {
          const stats=(await api('/status')).candidatePreview;
          assert.match(answer,/正在整理/,JSON.stringify({answer,calls:account.calls(),stats,receipt:liveReceipt}));
          for (let i=0;i<65 && (await api('/status')).candidatePreview.pending;i++) await delay(250);
          answer=await say(future,'我的兴趣爱好');
        }
        assert.match(answer,/制作航标灯的微缩模型/);
        assert.equal((await list()).records.filter(r=>r.mode==='automatic'&&r.text==='制作航标灯的微缩模型').length,1);
        assert.equal(account.calls(),1);
        await say(outside,'我平时喜欢玩棋类游戏，例如象棋、围棋，跳棋等等。我也喜欢摄影、编曲、剪纸等等');
        await waitFor(info=>info.pending===0,20000);
        const modelTurns=answers.length;
        const natural=await say(future,leisureQuestion);
        assert.match(natural,/象棋、围棋，跳棋/);
        assert.match(natural,/摄影、编曲、剪纸/);
        assert.equal(answers.length,modelTurns);
        assert.equal(account.calls(),2);
        live.diagnostic('两次真实账号分类请求，列举兴趣按原话保存；跨会话查询不调用模型。');
      } finally {liveClassifier=null;account.close();await modelCtx.fiber.dispose();}
    });
  } finally { await ctx.fiber.dispose(); }
});
