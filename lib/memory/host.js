import { createHash } from 'node:crypto';
import { createBackupService } from '../memory-backup/service.js';
import { existsSync } from 'node:fs';
import { cleanMemoryConfig, loadMemoryConfig, memoryBinding, memoryPaths } from './config.js';
import { createMemoryIdentity } from './identity.js';
import { openMemoryDatabase } from './store.js';
import { grantScope, openSessionPolicy } from './session-policy.js';
import { openCompanionPreferences } from './companion.js';
import { deletionNotice } from './confirmation.js';
import path from 'node:path';
import { makeOutreach } from '../proactive/service.js';
import { registerCompanionHost } from './companion-host.js';
import { resolvePrivateRole } from '../roles.js';
import { workspacePrivateSession } from '../private-profile.js';
import { MEMORY_SCHEMA_VERSION } from './schema-version.js';

const revision = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message, httpStatus = 400) => Object.assign(new Error(message), { httpStatus });
const stale = () => fail('记忆设置或记录已更新，请刷新后再操作。草稿尚未保存。', 409);
const scopeOf = grantScope;
function fields(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) throw fail('记忆请求包含不支持的字段');
}

export function registerConsoleMemory(ctx,{home,profile='desktop',getConfig,getCatalog,refreshCatalog=async()=>{},privateRuntime,getRouteIssues=async()=>[],companion,outreachState}) {
  const paths=memoryPaths(home,profile), initial=loadMemoryConfig(paths.configFile);
  let config=initial.config, configError=initial.error, store, policy, prefs, runtime, disposed=false, saving=false;
  const currentRevision=()=>revision(config);
  const feeds=new Map();
  function recordsChanged(scope, {automatic=false}={}) {
    if (scope && !automatic) runtime?.invalidatePreview(scope);
    if(scope)feeds.get(revision(scope))?.wake();
    else for(const feed of feeds.values())feed.wake();
  }
  function access() {
    if (disposed || saving || configError || !config.enabled || config.companionEnabled!==true || !policy ||
      config.semantic?.enabled || config.extraction?.enabled) return false;
    const disk=loadMemoryConfig(paths.configFile);
    if (disk.error || revision(disk.config)!==currentRevision()) return false;
    try { policy.checkConfig(config); return true; } catch { return false; }
  }
  function ensureStore() {
    if (disposed) throw fail('记忆服务已关闭',503);
    if (!store) {
      try {
        store=openMemoryDatabase({file:paths.databaseFile,deferPostingsOnOpen:true});
        policy=openSessionPolicy(paths.databaseFile,profile,paths.configFile,()=>{
          runtime?.grantsChanged();
          recordsChanged();
        });
        config=policy.refresh();
        prefs=openCompanionPreferences(paths.databaseFile,profile,{currentHome:()=>companion?.current()?.sessionId});
      } catch(e) {
        prefs?.close();policy?.close();store?.close();prefs=policy=store=undefined;throw e;
      }
    }
    return store;
  }
  const archived=nativeId=>!!ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(nativeId);
  const identity=createMemoryIdentity({store:{sessionBinding:args=>ensureStore().sessionBinding(args)},profile,ready:()=>{},
    getMemoryConfig:()=>access()?config:null,getConfig,getCatalog,refreshCatalog,privateRuntime,getRouteIssues,
    isArchived:archived, intakeSince:()=>policy.intakeSince(), enrollWorkspace:row=>access() && policy.enrollWorkspace(row)});
  function enrolledBindings() {
    if (!config.workspaceGrants?.length || !policy) return config.bindings;
    const derived=policy.workspaceMembers().map(m=>memoryBinding(config,m.sessionId,m.workspace)).filter(row=>row?.since);
    return config.bindings.concat(derived);
  }
  function sourceAudience(scope,rows){
    const roles=getConfig(), catalog=getCatalog(), key=revision(scope);
    return !!roles && rows.every(({writer})=>{
      const room=catalog.lookup(writer);
      const b=memoryBinding(config,writer,room?.workspace);
      if(!b || b.kind!=='companion' || revision(scopeOf(profile,b))!==key)return false;
      if(b.since && archived(room?.nativeId))return false;
      const role=room && resolvePrivateRole(roles,room).role;
      return room && !room.ambiguous && !room.parentId && room.origin!=='subagent' && room.workspace===b.workspace
        && (companion?.memorySource(b) ||
          (role?.id===b.roleId && workspacePrivateSession(role,room)));
    });
  }
  async function checkWriterRoutes(rows){
    const writers=[...new Set(rows.map(r=>r.writer))];return !writers.length || !(await getRouteIssues(writers)).length;
  }
  // This adapter exposes the current private-session grant, never preference rows.
  function outreachGrant(sid) {
    if (companion?.managesDelivery()) {
      const room = companion.current();
      return room && room.sessionId === sid ? room.grant : '';
    }
    if (!access()) return '';
    const native=getCatalog().lookup(sid)?.nativeId;
    if (!native || ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(native)) return '';
    const binding=config.bindings.find(b=>b.kind==='companion' && b.sessionId===sid);
    if (!binding) return '';
    const scope=scopeOf(profile,binding);
    try {
      if (!sourceAudience(scope,[{writer:sid}])) return '';
      policy.admit(scope,sid);
      return revision([scope,policy.bindingRevision(scope,sid)]);
    } catch { return ''; }
  }
  function outreachSetup() {
    const roles=getConfig(), catalog=getCatalog();
    if (!roles || configError) return {tab:'memory', message:'当前无法核实设置或会话授权。请到记忆页查看状态。'};
    const bound=[...roles.bindings.workspaces];
    const home=roles.companionHome;
    if (home && !bound.some(binding=>binding.workspace===home.workspace)) bound.push(home);
    if (!bound.length) return {tab:'role', message:companion ? '请在「陪伴工作区」选择工作区，点「在这里启用小肥鱼」。' : '请在「统一角色 → 项目会话角色」选中私聊所在的工作区并保存。'};
    if (!config.enabled || !config.companionEnabled) return {tab:'memory', message:'接收私聊需要陪伴记忆授权。请在记忆页开启「启用全局记忆」和「启用长期个人偏好」，保存后选择要授权的私聊。'};
    if (!access()) return {tab:'memory', message:'陪伴记忆的授权暂时无法核实。请在记忆页检查当前设置。'};
    if (config.bindings.some(b=>b.kind==='companion')) return {tab:'memory', message:'已保存的陪伴授权目前没有可用的接收私聊。请核对该会话的工作区、本人私聊设置和授权状态。'};
    if (memoryCandidates(catalog,roles).some(c=>c.companionEligible)) return {tab:'memory', message:'已有空白的本人私聊可授权。到「记忆 → 授权私聊」填写使用者和空间，勾选这间会话并保存，随后即可在这里选择它。'};
    if (!bound.some(b=>roles.roles.some(r=>r.id===b.roleId && r.privateChat?.enabled))) return {tab:'private', message:'在「与我私聊」启用私聊身份，选好本机工作区并保存。'};
    const where=bound.length===1 ? '「'+path.basename(bound[0].workspace)+'」工作区' : '已绑定角色的工作区';
    return {tab:'memory', message:'请在'+where+'打开一间还没发过消息的新会话，再到「记忆 → 授权私聊」授权。'};
  }
  const outreach=makeOutreach({
    file:path.join(home,'fish-console','proactive',profile,'questions.sqlite'),
    state:outreachState, companion,
    grant:outreachGrant, refresh:refreshCatalog,
    targetSetup: () => companion?.managesDelivery()
      ? { tab:'role', message:'请在「陪伴工作区」恢复主对话。' } : outreachSetup(),
    checkGrant:sid=>checkWriterRoutes([{writer:sid}]),
    async targets(){
      await refreshCatalog();
      if (companion?.managesDelivery()) {
        const room = companion.current();
        return room ? [{ id: room.sessionId, title: '与小肥鱼聊天' }] : [];
      }
      return config.bindings.filter(b=>outreachGrant(b.sessionId)).map(b=>({
        id:b.sessionId,title:getCatalog().lookup(b.sessionId)?.title || b.sessionId,
      }));
    },
    async getAgent(id){
      const native=getCatalog().lookup(id)?.nativeId;
      if (!native) return null;
      const active=ctx.agents.get(native);
      if(active) return active;
      const resolved=await ctx.get?.('sessionController')?.resolveAgent?.(native);
      return resolved?.agent;
    },
  });
  async function verifyOutreachInput(agent) {
    const room = companion?.current();
    if (room?.nativeId === agent.session.id) {
      const config = getConfig(), session = getCatalog(agent).lookup(room.sessionId);
      const role = config && session && resolvePrivateRole(config, session).role;
      const identity = role && await privateRuntime.verify(agent, role);
      return identity?.channel === 'local' && companion.current()?.grant === room.grant;
    }
    const auth = await identity.resolveTurn(agent);
    return auth?.scope?.kind === 'companion' && !!identity.checkTurn(agent);
  }
  const previewEnabled = () => config.candidatePreview === true && access();
  function autoGrant(scope,writer) {
    const workspace=getCatalog().lookup(writer)?.workspace;
    return config.workspaceGrants?.find(g=>g.workspace===workspace &&
      g.roleId===scope.roleId && g.principalId===scope.principalId && g.spaceId===scope.spaceId);
  }
  const autoEnabled=()=>!!config.workspaceGrants?.some(g=>g.autoSaveSince) && access();
  const recallEnabled=()=>!!config.workspaceGrants?.some(g=>g.recallSince) && access();
  runtime=registerCompanionHost(ctx,{identity,access,policy:()=>policy,preferences:()=>prefs,sourceAudience,checkWriterRoutes,recordsChanged,outreach,verifyOutreachInput,previewEnabled,autoGrant,autoEnabled,recallEnabled});
  outreach.start();
  if (existsSync(paths.databaseFile) || (config.enabled && config.companionEnabled===true)) {
    try {ensureStore();} catch {configError='记忆存储或授权无法核实';}
  }
  async function backupContext(space, mainOnly) {
    await refreshCatalog();
    const {scope} = authorize({space});
    const members = enrolledBindings().filter(b => b.kind === 'companion' && revision(scopeOf(profile,b)) === space);
    const live = members.map(b => b.sessionId).filter(writer => sourceAudience(scope,[{writer}]));
    const issues = await getRouteIssues(live);
    if (issues.some(issue => !issue.sessionId)) throw fail('无法核实本机私聊路由。',403);
    const blocked = new Set(issues.map(i => i.sessionId));
    const allowed = new Set(live.filter(id => !blocked.has(id) && sourceAudience(scope,[{writer:id}])));
    const room = companion?.current(), main = !!room && allowed.has(room.sessionId);
    const sid = main ? room.sessionId : [...allowed][0];
    if (!sid || (mainOnly && !main)) throw fail('请先为这个空间选择并授权本机陪伴主对话。',403);
    const base = currentRevision(), stamp = revision([base,space,sid,main && room.grant,prefs.eligible(scope,sid)]);
    const guard = () => {
      if (!access() || currentRevision() !== base || (main && companion?.current()?.grant !== room.grant) ||
          !sourceAudience(scope,[...allowed].map(writer=>({writer})))) throw stale();
      policy.admit(scope,sid);
    };
    guard();
    return {scope,space,sid,main,stamp,allowed,guard,backup:prefs.backup,history:prefs.backup.history,
      revision:()=>prefs.editRevision(scope)};
  }
  const backup = createBackupService({context:backupContext,
    spaces:()=>access() ? spaces().map(({id,roleId,roleLabel,principalId,spaceId}) => ({id,roleId,roleLabel,principalId,spaceId})) : [],
    localHistory:()=>prefs?.backup.history,
    due:space=>!!prefs?.backup.history.due(space,Date.now()),
    changed:scope=>{runtime.invalidate();recordsChanged(scope);} });
  function dispose(){ if(disposed)return;disposed=true;backup.close();outreach.close();for(const feed of feeds.values())feed.shutdown();runtime.dispose();prefs?.close();policy?.close();store?.close(); }
  ctx.effect(()=>dispose);
  function status(){return {enabled:config.enabled,companionEnabled:config.companionEnabled===true,available:access(),
    state:configError?'invalid-config':access()?'ready':'disabled',schemaVersion:MEMORY_SCHEMA_VERSION,error:configError,
    workEnabled:false,preciseAnswer:false,retentionRecovery:false,automaticWrite:autoEnabled(),implicitRecall:access() && !!config.workspaceGrants?.some(g=>g.recallSince),
    candidatePreview:{enabled:previewEnabled(),...runtime.previewStatus()}};}
  function spaces() {
    const result = new Map(), roles = getConfig()?.roles || [];
    for (const row of enrolledBindings().filter(b=>b.kind==='companion')) {
      const scope = scopeOf(profile, row), id = revision(scope);
      if (!result.has(id)) result.set(id, { id, kind: row.kind, roleId: row.roleId,
        roleLabel: roles.find(role => role.id === row.roleId)?.label || row.roleId,
        principalId: row.principalId, spaceId: row.spaceId, sessionIds: [] });
      result.get(id).sessionIds.push(row.sessionId);
    }
    return [...result.values()];
  }

  function assertExpected(body){if(body.baseRevision!==currentRevision())throw stale();}
  function authorize(body){
    if (!access()) throw fail('陪伴记忆当前关闭',403);
    if(body.baseRevision!==undefined)assertExpected(body);
    const members=enrolledBindings().filter(r=>r.kind==='companion' && revision(scopeOf(profile,r))===body.space);
    const active=companion?.current()?.sessionId;
    const row=members.find(r=>r.sessionId===active) || members.find(r=>sourceAudience(scopeOf(profile,r),[{writer:r.sessionId}])) || members[0];
    if (!row)throw fail('空间无效',404);
    return {scope:scopeOf(profile,row),sid:row.sessionId};
  }
  function memoryCandidates(catalog,consoleConfig) {
    const result = [];
    const room = companion?.current();
    for (const session of catalog.sessions || []) {
      const role = consoleConfig && resolvePrivateRole(consoleConfig, session).role;
      const binding = memoryBinding(config,session.id,session.workspace);
      const existing = binding && !binding.since;
      const inherited = binding?.since && role?.id===binding.roleId;
      let reason = '';
      if (!role || !session.workspace || session.ambiguous) reason = '工作区尚未明确绑定角色';
      else if (session.parentId || session.origin === 'subagent') reason = '子代理不能绑定长期记忆';
      else if (inherited && (archived(session.nativeId) || policy?.blockedWorkspaceSession(binding))) reason = '会话已归档、已单独撤权或属于其他记忆空间';
      else if (!existing && !inherited && session.memoryGrantFresh !== true && session.id !== room?.sessionId) reason = '单独授权需要空白新会话，也可以授权整个私聊工作区';
      const companionEligible = !reason && workspacePrivateSession(role, session);
      result.push({ sessionId: session.id, title: session.title || session.id, workspace: session.workspace || '', roleId: role?.id || '', roleLabel: role?.label || '',
        workEligible: false, companionEligible, workspaceAuthorized:!!(inherited && companionEligible),
        reason: reason || (!role?.privateChat?.enabled ? '请先在这个工作区启用与我的私聊身份' : !companionEligible ? '平台专用会话无法授权本机陪伴记忆' : '') });
    }
    return result;
  }
  async function candidates() {
    await refreshCatalog();
    const rows=memoryCandidates(getCatalog(),getConfig());
    const covered=rows.filter(r=>r.workspaceAuthorized);
    if (covered.length) {
      const issues=await getRouteIssues(covered.map(r=>r.sessionId));
      const unknown=issues.some(i=>!i.sessionId), reserved=new Set(issues.map(i=>i.sessionId));
      for (const r of covered) if (unknown || reserved.has(r.sessionId)) {
        r.workspaceAuthorized=false; r.companionEligible=false; r.reason='平台专用会话或当前无法核实本机私聊路由';
      }
    }
    return rows;
  }

  function workspaceOptions() {
    const catalog=getCatalog(), roles=getConfig(), main=companion?.current();
    if (!roles) return [];
    return (catalog.workspaces??[]).flatMap(w=>{
      const roleId=roles.bindings.workspaces.find(b=>b.workspace===w.path)?.roleId ?? (main?.workspace===w.path ? main.roleId : null);
      if (!w.available || !roles.roles.some(r=>r.id===roleId && r.privateChat?.enabled)) return [];
      const bindings=config.bindings.filter(b=>b.kind==='companion' && b.roleId===roleId && b.workspace===w.path);
      const scopes=new Map(bindings.map(b=>[revision(scopeOf(profile,b)),b]));
      const source=main?.roleId===roleId && main.workspace===w.path ? main : scopes.size===1 ? [...scopes.values()][0] : null;
      return [{workspace:w.path,title:w.title,roleId,principalId:source?.principalId,spaceId:source?.spaceId}];
    });
  }

  async function overview({reload=true}={}) {
    if(reload && !saving){
      try{
        const disk=loadMemoryConfig(paths.configFile);
        if (disk.error) throw new Error();
        if (policy)config=policy.refresh();
        else {config=disk.config;if(config.enabled && config.companionEnabled===true)ensureStore();}
        configError=null;
      }catch {configError='记忆配置或授权无法核实';}
    }
    return {protocolVersion:1,config:structuredClone(config),baseRevision:currentRevision(),status:status(),spaces:spaces(),candidates:await candidates(),workspaceOptions:workspaceOptions(),
      ...(companion ? { companion: companion.snapshot() } : {})};
  }
  function homeBinding(settings) {
    const room = companion?.current();
    if (!room || !settings.enabled || !settings.companionEnabled ||
        settings.bindings.some(b => b.sessionId === room.sessionId) || policy?.previouslyBound(room.sessionId)) return null;
    return { sessionId: room.sessionId, kind: 'companion', roleId: room.roleId, principalId: room.principalId, spaceId: room.spaceId, workspace: room.workspace };
  }
  async function save(body) {
    fields(body, ['config', 'baseRevision']); assertExpected(body);
    if (configError) throw fail(configError, 503);
    const started = currentRevision(), previous = config;
    const oldGroups=previous.workspaceGrants??[];
    const requested=body.config?.workspaceGrants===undefined ? oldGroups : body.config.workspaceGrants;
    if (!Array.isArray(requested) || requested.length>100) throw fail('工作区记忆授权格式无效');
    const proposed=requested.map(g=>{
      if (!g || typeof g!=='object') throw fail('工作区记忆授权格式无效');
      const old=oldGroups.find(b=>b.workspace===g.workspace);
      if (g.since!==undefined && g.since!==old?.since) throw fail('授权起点由本机在保存时确定');
      if (old && (old.roleId!==g.roleId || old.principalId!==g.principalId || old.spaceId!==g.spaceId)) throw fail('请先撤销原工作区授权，再选择新的记忆空间');
      const {autoSave,autoSaveSince,recall,recallSince,paused,...scope}=g;
      if (autoSave!==undefined && typeof autoSave!=='boolean') throw fail('自动保存开关无效');
      if (autoSaveSince!==undefined && autoSaveSince!==old?.autoSaveSince) throw fail('自动保存起点由本机在保存时确定');
      if (recall!==undefined && typeof recall!=='boolean') throw fail('聊天使用偏好开关无效');
      if (recallSince!==undefined && recallSince!==old?.recallSince) throw fail('聊天使用偏好的起点由本机在保存时确定');
      const since=old?.since??Date.now();
      const writeOn=autoSave??!!old?.autoSaveSince, readOn=recall??!!old?.recallSince;
      if (paused!==undefined && paused!==old?.paused) throw fail('请使用工作区开关更改暂停状态');
      return {...scope,since,...(writeOn ? {autoSaveSince:old?.autoSaveSince??since} : {}),
        ...(readOn ? {recallSince:old?.recallSince??since} : {}),
        ...(!writeOn && !readOn && (old?.paused || (autoSave===false && recall===false)) ? {paused:true} : {})};
    });
    let next = cleanMemoryConfig({...body.config,workspaceGrants:proposed});
    if (!(previous.enabled && previous.companionEnabled)) {
      const binding = homeBinding(next);
      if (binding) next = cleanMemoryConfig({ ...next, bindings: [...next.bindings, binding] });
    }
    if (next.bindings.some(row=>row.kind!=='companion') || next.semantic?.enabled || next.extraction?.enabled) throw fail('本候选仅开放陪伴偏好');
    const choices = await candidates(), catalog = new Map(choices.map(choice => [choice.sessionId, choice]));
    const old = new Map(previous.bindings.map(row => [row.sessionId, row]));
    for (const row of next.bindings) {
      const changed = revision(row) !== revision(old.get(row.sessionId) || null);
      if (!changed && companion?.memorySource(row)) continue;
      if (changed || (next.enabled && next.companionEnabled && !(previous.enabled && previous.companionEnabled))) {
        const candidate = catalog.get(row.sessionId);
        if (!candidate || !(row.kind === 'companion' ? candidate.companionEligible : candidate.workEligible)
          || candidate.workspace !== row.workspace || candidate.roleId !== row.roleId) throw fail('新绑定必须选择角色、工作区和私聊权限均符合条件的已知会话');
        if ((await getRouteIssues([row.sessionId])).length) throw fail('所选会话连接了平台路由或路由无法确认，请选择独立本机会话');
        if (store) {
          const fence = await store.sessionBinding({ profile, sessionId: row.sessionId });
          if (fence && (fence.blocked || revision(fence.scope) !== revision(scopeOf(profile, row)))) throw fail('这间会话已使用另一归属的记忆或已被隔离，请新建会话后绑定', 409);
        }
      }
    }
    // Validate activation before persisting enabled=true. A failed registration
    // must not leave a closed Worker in use or claim the feature is running.
    ensureStore();
    if (currentRevision() !== started) throw stale();
    // Native inbox enqueues durably in the log before a turn begins. Recheck
    // synchronously after all awaits; persistence and publication are synchronous.
    const currentCatalog = getCatalog(), currentConsole = getConfig();
    const options=workspaceOptions();
    for (const group of next.workspaceGrants??[]) {
      const old=oldGroups.find(g=>g.workspace===group.workspace);
      if (old && (!group.autoSaveSince || old.autoSaveSince===group.autoSaveSince) &&
          (!group.recallSince || old.recallSince===group.recallSince)) continue;
      const available=options.find(w=>w.workspace===group.workspace && w.roleId===group.roleId);
      if (!available || (available.principalId && (available.principalId!==group.principalId || available.spaceId!==group.spaceId)))
        throw fail('请选择已启用本人私聊的工作区及其对应的个人记忆空间');
      const now=Date.now();
      if (!old) group.since=now;
      if (group.autoSaveSince && !old?.autoSaveSince) group.autoSaveSince=now;
      if (group.recallSince && !old?.recallSince) group.recallSince=now;
    }
    for (const row of next.bindings) {
      if (revision(row) === revision(old.get(row.sessionId) || null)) continue;
      const session = currentCatalog.lookup(row.sessionId);
      const role = session && currentConsole && resolvePrivateRole(currentConsole, session).role;
      const managed = companion?.current();
      const homeGrant = managed?.sessionId === row.sessionId && managed.workspace === row.workspace && managed.roleId === row.roleId;
      if (homeGrant && (row.principalId !== managed.principalId || row.spaceId !== managed.spaceId)) throw fail('主对话已在启用时确定了个人记忆空间。',409);
      if (!session || (!homeGrant && (session.live !== true || session.memoryGrantFresh !== true)) || session.ambiguous
        || session.parentId || session.origin === 'subagent' || session.workspace !== row.workspace
        || role?.id !== row.roleId || (row.kind === 'companion' && !workspacePrivateSession(role, session))) {
        throw fail('只可新授权尚未开始对话的新会话；已有绑定不受影响', 409);
      }
      if (policy.workspaceMembers().some(member=>member.sessionId===row.sessionId)) throw fail('这间私聊已由工作区授权，无需重复绑定');
    }
    policy.save(previous,next);
    const persisted = loadMemoryConfig(paths.configFile);
    if (persisted.error || revision(persisted.config) !== revision(next)) throw fail('记忆设置保存后回读不一致，请刷新检查', 409);
    config = persisted.config; configError = null;
  }

  const viewRevision=scope=>revision([currentRevision(),prefs.editRevision(scope)]);
  async function readPanelRows(body){
    fields(body,['space','baseRevision','viewRevision','kind','id']);
    const {scope,sid}=authorize(body);
    const view=viewRevision(scope);
    if(body.viewRevision!==undefined && body.viewRevision!==view)throw stale();
    const kind=body.kind??'all',id=body.id??null;
    if(!['all','hobby','food','communication','habit'].includes(kind)||(id!==null&&!/^[a-f0-9]{64}$/u.test(id)))throw fail('分类或记忆编号无效');
    const reader={writer:sid};
    if(!sourceAudience(scope,[reader]))throw fail('当前会话无法访问全局记忆',403);
    const rows=prefs.read(scope,sid,kind,id).filter(r=>sourceAudience(scope,[r]));
    if(!await checkWriterRoutes([reader,...rows]))throw fail('来源会话的私聊权限无法核实',403);
    authorize(body);
    if(!sourceAudience(scope,[reader])||view!==viewRevision(scope))throw stale();
    const current=new Set(prefs.read(scope,sid,kind,id).map(r=>r.id));
    return {view,rows:rows.filter(r=>current.has(r.id)&&sourceAudience(scope,[r]))};
  }
  // Share a content-free SSE feed per open space. A separate host sees durable
  // grant and edit revisions on the next tick. Only a new revision rereads rows.
  function observe(space,send,end){
    let feed=feeds.get(space);
    if(!feed){
      const clients=new Map();
      let cached=null,running=false,pending=false,closed=false;
      async function publish(){
        if(running||closed)return;
        running=true;
        try{
          do {
            pending=false;
            const until=Date.now()+3500;
            let state;
            try{
              const disk=loadMemoryConfig(paths.configFile);
              if(disk.error)throw stale();
              if(!saving && (configError||revision(disk.config)!==currentRevision())){
                config=policy?policy.refresh():disk.config;configError=null;
              }
              const {scope,sid}=authorize({space});
              const view=viewRevision(scope);
              // Include local private-chat membership in the cached roster.
              const roster=revision(enrolledBindings().filter(b=>revision(scopeOf(profile,b))===space)
                .map(b=>[b.sessionId,sourceAudience(scope,[{writer:b.sessionId}])]));
              if(!cached||cached.view!==view||cached.roster!==roster){
                const read=await readPanelRows({space,viewRevision:view});
                cached={view,roster,ids:read.rows.map(r=>r.id),writers:[...new Set([sid,...read.rows.map(r=>r.writer)])].map(writer=>({writer}))};
              }else if(!sourceAudience(scope,cached.writers)||!await checkWriterRoutes(cached.writers)){
                throw stale();
              }
              authorize({space});
              if(view!==viewRevision(scope)||!sourceAudience(scope,cached.writers)||Date.now()>=until)throw stale();
              state={view,ids:cached.ids,baseRevision:currentRevision(),until};
            }catch{cached=null;state={view:null,baseRevision:currentRevision()};}
            if(!closed&&!pending)for(const [deliver,client] of clients){
              try{
                if(cached && client.snapshot===cached)deliver({view:state.view,baseRevision:state.baseRevision,until:state.until});
                else deliver(state);
                client.snapshot=cached;
              }catch{client.close();}
            }
          }while(pending&&!closed);
        }finally{running=false;}
      }
      function wake(){pending=true;queueMicrotask(publish);}
      const timer=setInterval(publish,1000);timer.unref?.();
      function shutdown(){
        closed=true;clearInterval(timer);feeds.delete(space);cached=null;
        for(const client of clients.values())client.close();
        clients.clear();
      }
      feed={clients,wake,shutdown};feeds.set(space,feed);
    }
    feed.clients.set(send,{close:end,snapshot:null});feed.wake();
    return ()=>{feed.clients.delete(send);if(!feed.clients.size&&feeds.get(space)===feed)feed.shutdown();};
  }
  let enrolling;
  async function enrollHome() {
    if (enrolling) return enrolling;
    if (!config.enabled || !config.companionEnabled) return;
    if (configError) throw fail(configError, 503);
    ensureStore();
    const binding = homeBinding(config);
    if (!binding) return;
    if (saving) throw stale();
    saving = true;
    enrolling = save({ config: { ...config, bindings: [...config.bindings, binding] }, baseRevision: currentRevision() })
      .finally(() => { saving = false; enrolling = undefined; recordsChanged(); });
    return enrolling;
  }
  return {status,dispose,overview,observe,outreach,backup,enrollHome,spaces,claim: payload => runtime?.claim(payload),
    isDialogueRequest: request => runtime?.isDialogueRequest(request),async save(body){
    if(saving)throw stale();saving=true;
    try{await save(body);}finally{saving=false;recordsChanged();}
    return overview({reload:false});
  },async records(body){
    const {view,rows}=await readPanelRows(body);
    const {scope,sid}=authorize(body);
    if(view!==viewRevision(scope)||!sourceAudience(scope,[{writer:sid},...rows]))throw stale();
    const records=rows.map(r=>({
      id:r.id,kind:r.kind,text:r.value,mode:r.mode,...(body.id?{source:{sessionId:r.sourceWriter ?? r.writer,messageId:r.source,...(r.archived ? {archived:true} : {}),
        quote:r.quote,...(r.confirmation ? {confirmationId:r.confirmation} : {})}}:{})
    }));
    return {status:records.length?'found':body.id?'not_found':'empty',records,total:records.length,baseRevision:currentRevision(),viewRevision:view};
  },async forget(body){fields(body,['space','baseRevision','id']);assertExpected(body);const {scope,sid}=authorize(body);
    const [target]=prefs.read(scope,sid,'all',body.id);
    if(!target)throw fail('记录已变化或已删除',409);
    const sources=[{writer:sid},target];
    if(!sourceAudience(scope,sources)||!await checkWriterRoutes(sources))throw fail('来源会话的私聊权限无法核实',403);
    authorize(body);
    if(!sourceAudience(scope,sources)||
        !prefs.forget(scope,sid,body.id))throw fail('记录已变化或已删除',409);
    runtime.invalidate();recordsChanged(scope);
    return {operation:'remove',status:'committed',id:body.id,deleted:true,message:deletionNotice};
  }};
}
