import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  .replace('  function Section() {', '  globalThis.MemoryPageForTest = MemoryPage;\n  function Section() {');
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const clone = value => structuredClone(value);
const record = (id, text) => ({ id, text, kind: 'preference', pinned: false, revision: 1,
  recordedAt: '2026-11-09T01:00:00.000Z', occurredAt: null,
  source: { kind: 'manual', sessionId: 'synthetic-session', eventId: 'synthetic-event', excerpt: '这是一条测试来源' } });
const proposal = (id, text) => ({ id, text, kind: 'preference', occurredAt: null, createdAt: '2026-11-10T03:00:00Z', revision: 1, status: 'pending',
  source: { sessionId: 'synthetic-session', eventId: 'user-' + id, kind: 'user', excerpt: '原话证据：' + text } });

function harness() {
  const server = {
    config: { version: 1, enabled: false, bindings: [{ sessionId: 'companion-session', kind: 'companion', roleId: 'role', principalId: 'owner', spaceId: '陪伴空间', workspace: '/synthetic' }] },
    revision: 1, requests: [], records: { 'companion-id': [record('tea', '陪伴偏好：桂花乌龙茶')], 'work-id': [record('port', '项目发布端口：7431')] },
    proposals: { 'companion-id': [], 'work-id': [] },
    spaces: [
      { id: 'companion-id', kind: 'companion', roleId: 'role', roleLabel: '测试鱼', principalId: 'owner', spaceId: '陪伴空间', sessionIds: ['companion-session'] },
      { id: 'work-id', kind: 'work', roleId: 'role', roleLabel: '测试鱼', principalId: 'owner', spaceId: '工作空间', sessionIds: ['work-session'] },
    ],
    candidates: [
      { sessionId: 'companion-session', title: '陪伴会话', roleId: 'role', roleLabel: '测试鱼', workspace: '/synthetic', companionEligible: true, workEligible: true },
      { sessionId: 'work-session', title: '工作会话', roleId: 'role', roleLabel: '测试鱼', workspace: '/synthetic', companionEligible: false, workEligible: true, reason: '未配置本人私聊' },
    ],
    gate: null, candidateGate: null, historyGate: null, previewGate: null, previews: new Map(), histories: {}, mutationGate: null, fail: null,
  };
  const overview = () => ({ ok: true, protocolVersion: 1, config: clone(server.config), baseRevision: String(server.revision), status: { enabled: server.config.enabled, state: 'ready', error: null, extraction: { enabled: server.config.extraction?.enabled || false, queued: 0, running: 0, completed: 0, failed: 0, skipped: 0, lastError: null } }, spaces: clone(server.spaces), candidates: clone(server.candidates) });
  const response = (value, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(value) });
  const fetch = async (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : undefined;
    server.requests.push({ url, body });
    if (url === '/fish-console/memory') return response(overview());
    const operation = url.split('/').at(-1);
    if (operation === 'preview') {
      const records = JSON.parse(body.payload).map(row => ({ ...row, externalId: row.id, kind: row.kind || 'fact' }));
      const value = { ok: true, previewId: 'preview-' + server.previews.size, sourceKey: body.sourceKey, records, count: records.length, warnings: ['请核对合成导入来源'], baseRevision: String(server.revision) };
      server.previews.set(value.previewId, { ...clone(value), space: body.space });
      if (server.previewGate) { const gate = server.previewGate; server.previewGate = null; await gate.promise; }
      return response(value);
    }
    if (operation === 'history') {
      const row = server.records[body.space].find(row => row.id === body.id);
      const value = { ok: true, history: clone([...(server.histories[body.id] || []), ...(row ? [row] : [])]), baseRevision: String(server.revision) };
      if (server.historyGate) { const gate = server.historyGate; server.historyGate = null; await gate.promise; }
      return response(value);
    }
    if (operation === 'candidates') {
      const rows = clone(server.proposals[body.space] || []).filter(row => row.status === 'pending');
      const value = { ok: true, candidates: rows.slice(body.offset, body.offset + body.limit), total: rows.length, offset: body.offset, limit: body.limit, baseRevision: String(server.revision) };
      if (server.candidateGate) { const gate = server.candidateGate; server.candidateGate = null; await gate.promise; }
      return response(value);
    }
    if (operation === 'records') {
      const rows = clone(server.records[body.space] || []).filter(row => (!body.query || row.text.includes(body.query)) && (!body.kind || row.kind === body.kind) && (!body.taskStatus || row.taskStatus === body.taskStatus) && (!body.occurredFrom || row.occurredAt && row.occurredAt >= body.occurredFrom) && (!body.occurredTo || row.occurredAt && row.occurredAt <= body.occurredTo));
      const result = { ok: true, records: rows.slice(body.offset, body.offset + body.limit), total: rows.length, offset: body.offset, limit: body.limit, baseRevision: String(server.revision) };
      if (server.gate) { const gate = server.gate; server.gate = null; await gate.promise; }
      return response(result);
    }
    if (server.mutationGate) { const gate = server.mutationGate; server.mutationGate = null; await gate.promise; }
    if (server.fail) return response({ ok: false, error: server.fail.message }, server.fail.status);
    if (body.baseRevision !== String(server.revision)) return response({ ok: false, error: '设置已变化' }, 409);
    if (operation === 'config') { server.config = clone(body.config); server.revision++; return response(overview()); }
    if (operation === 'index') return response({ ok: true, indexed: 2, skipped: 1, failed: 0 });
    if (operation === 'rebuild') return response({ ok: true, records: server.records[body.space].length });
    if (operation === 'commit') {
      const preview = server.previews.get(body.previewId);
      if (!preview || preview.space !== body.space || preview.baseRevision !== String(server.revision)) return response({ ok: false, error: '预览已失效' }, 409);
      let imported = 0, duplicates = 0;
      for (const value of preview.records) {
        if (server.records[body.space].some(row => row.id === value.externalId)) duplicates++;
        else { server.records[body.space].push({ ...record(value.externalId, value.text), kind: value.kind }); imported++; }
      }
      return response({ ok: true, imported, duplicates });
    }
    if (operation === 'review') {
      const candidate = server.proposals[body.space]?.find(row => row.id === body.id);
      if (!candidate || candidate.status !== 'pending' || candidate.revision !== body.expectedRevision) return response({ ok: false, error: '候选已被审核或更新' }, 409);
      candidate.revision++; candidate.status = body.decision === 'accept' ? 'accepted' : 'dismissed';
      let memory;
      if (body.decision === 'accept') {
        memory = { ...record('accepted-' + candidate.id, candidate.text), kind: candidate.kind, source: clone(candidate.source), occurredAt: candidate.occurredAt };
        server.records[body.space].push(memory);
      }
      return response({ ok: true, candidate: clone(candidate), ...(memory ? { memory } : {}) });
    }
    const rows = server.records[body.space];
    if (operation === 'remember') {
      const memory = { ...record(body.requestId, body.text), kind: body.kind, pinned: body.pinned, occurredAt: body.occurredAt };
      if (!rows.some(row => row.id === body.requestId)) rows.push(memory);
      return response({ ok: true, memory });
    }
    const row = rows.find(row => row.id === body.id);
    if (!row || row.revision !== body.expectedRevision) return response({ ok: false, error: '记录已更新' }, 409);
    if (operation === 'revise') {
      (server.histories[row.id] ||= []).push(clone(row));
      Object.assign(row, { text: body.text, kind: body.kind, occurredAt: body.occurredAt, taskStatus: body.taskStatus, revision: row.revision + 1 });
      return response({ ok: true, memory: clone(row) });
    }
    if (operation === 'pin') { row.pinned = body.pinned; row.revision++; return response({ ok: true, memory: clone(row) }); }
    if (operation === 'forget') { server.records[body.space] = rows.filter(row => row.id !== body.id); return response({ ok: true, result: { id: body.id, deleted: true } }); }
    throw new Error('Unexpected route: ' + url);
  };
  let cursor = 0, tree, props = { active: true };
  const state = [], effects = [], pending = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) { const index = cursor++; if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial; return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }]; },
    useRef(initial) { const index = cursor++; if (!(index in state)) state[index] = { current: initial }; return state[index]; },
    useEffect(effect, dependencies) { const index = cursor++, old = effects[index]; if (!old || dependencies.some((value, i) => value !== old.dependencies[i])) pending.push(() => { old?.cleanup?.(); effects[index] = { dependencies, cleanup: effect() }; }); },
  };
  const sandbox = { window: { __ModuleLoader__: { load: value => value.factory(() => React) } }, fetch, structuredClone, crypto: webcrypto };
  vm.runInNewContext(source, sandbox);
  const render = () => { cursor = 0; tree = sandbox.MemoryPageForTest(props); pending.splice(0).forEach(effect => effect()); return tree; };
  const flush = async () => { for (let i = 0; i < 4; i++) { await tick(); render(); } };
  const nodes = () => { const result = []; const visit = value => { if (Array.isArray(value)) value.forEach(visit); else if (value && typeof value === 'object') { result.push(value); visit(value.children); } }; visit(tree); return result; };
  const text = value => value == null || value === false ? '' : Array.isArray(value) ? value.map(text).join('') : typeof value === 'object' ? text(value.children) : String(value);
  const button = label => nodes().find(node => node.type === 'button' && text(node) === label);
  const field = label => { const node = nodes().find(node => node.type === 'label' && node.children[0] === label); return node?.children.find(child => child && ['input', 'select', 'textarea'].includes(child.type)); };
  const ui = { server, render, flush, nodes, button, field, text: () => text(tree),
    async mount() { render(); await flush(); return ui; },
    async click(label) { const node = button(label); assert.ok(node, label); assert.ok(!node.props.disabled, label + ' is disabled'); node.props.onClick(); render(); await flush(); },
    change(label, value) { const node = field(label); assert.ok(node, label); node.props.onChange({ target: { value } }); render(); },
    async active(active) { props = { active }; render(); await flush(); },
    unmount() { effects.forEach(effect => effect?.cleanup?.()); },
  };
  return ui;
}

test('记忆页等权切换空间，关键词用 POST，来源时间与修订可见', async () => {
  const ui = await harness().mount();
  assert.match(ui.text(), /陪伴偏好：桂花乌龙茶/); assert.match(ui.text(), /来源：手动添加/); assert.match(ui.text(), /发生于 未知/); assert.match(ui.text(), /修订 1/);
  await ui.click('工作记忆 · 1 个空间');
  assert.match(ui.text(), /项目发布端口：7431/); assert.doesNotMatch(ui.text(), /陪伴偏好：桂花乌龙茶/);
  const input = ui.nodes().find(node => node.props['aria-label'] === '搜索记忆'); input.props.onChange({ target: { value: '端口' } }); ui.render();
  ui.nodes().find(node => node.type === 'form').props.onSubmit({ preventDefault() {} }); ui.render(); await ui.flush();
  assert.equal(ui.server.requests.filter(request => request.url.endsWith('/records')).at(-1).body.query, '端口'); assert.ok(ui.server.requests.every(request => !request.url.includes('?'))); ui.unmount();
});

test('迟到查询不能跨空间或隐藏后恢复结果，手动草稿按空间保存', async () => {
  const ui = await harness().mount(); ui.change('记忆正文', '只属于陪伴空间的草稿');
  const gate = deferred(); ui.server.gate = gate;
  ui.button('显示全部').props.onClick(); ui.render(); await tick();
  await ui.click('工作记忆 · 1 个空间');
  assert.equal(ui.field('记忆正文').props.value, '');
  gate.resolve(); await ui.flush(); assert.doesNotMatch(ui.text(), /陪伴偏好：桂花乌龙茶/);
  await ui.click('陪伴记忆 · 1 个空间'); assert.equal(ui.field('记忆正文').props.value, '只属于陪伴空间的草稿');
  const hidden = deferred(); ui.server.gate = hidden; ui.button('显示全部').props.onClick(); ui.render(); await tick();
  await ui.active(false); hidden.resolve(); await ui.flush(); assert.doesNotMatch(ui.text(), /陪伴偏好：桂花乌龙茶/);
  await ui.active(true); assert.match(ui.text(), /陪伴偏好：桂花乌龙茶/); ui.unmount();
});

test('添加失败重试保留requestId；409保留草稿，刷新后明确重试', async () => {
  const ui = await harness().mount(); ui.change('记忆正文', '记录测试偏好'); ui.server.fail = { status: 500, message: '暂时失败' };
  await ui.click('添加记忆'); const first = ui.server.requests.filter(request => request.url.endsWith('/remember')).at(-1).body;
  assert.equal(ui.field('记忆正文').props.value, '记录测试偏好');
  ui.server.fail = null; ui.server.revision++;
  await ui.click('添加记忆'); assert.match(ui.text(), /保存发生冲突，草稿已保留/);
  assert.equal(ui.server.requests.filter(request => request.url.endsWith('/remember')).at(-1).body.requestId, first.requestId);
  await ui.click('保留草稿并刷新'); assert.equal(ui.field('记忆正文').props.value, '记录测试偏好');
  await ui.click('添加记忆');
  assert.equal(ui.server.requests.filter(request => request.url.endsWith('/remember')).at(-1).body.requestId, first.requestId);
  assert.equal(ui.field('记忆正文').props.value, ''); assert.match(ui.text(), /记忆已添加/); ui.unmount();
});

test('切换空间后迟到的添加成功不能清除当前草稿或显示错空间成功消息', async () => {
  const ui = await harness().mount(); ui.change('记忆正文', '陪伴空间待保存内容');
  const gate = deferred(); ui.server.mutationGate = gate;
  ui.button('添加记忆').props.onClick(); ui.render(); await tick();
  await ui.click('工作记忆 · 1 个空间'); ui.change('记忆正文', '工作空间未提交内容');
  gate.resolve(); await ui.flush();
  assert.equal(ui.field('记忆正文').props.value, '工作空间未提交内容'); assert.doesNotMatch(ui.text(), /记忆已添加/);
  assert.doesNotMatch(ui.text(), /陪伴空间待保存内容/);
  await ui.click('陪伴记忆 · 1 个空间');
  assert.equal(ui.field('记忆正文').props.value, '陪伴空间待保存内容');
  await ui.click('添加记忆');
  assert.equal(ui.server.records['companion-id'].filter(row => row.text === '陪伴空间待保存内容').length, 1, '未知成功状态重试不能重复插入');
  ui.unmount();
});

test('核心更新带revision；删除必须经内联确认，取消不发送请求', async () => {
  const ui = await harness().mount(); await ui.click('设为核心');
  const pin = ui.server.requests.find(request => request.url.endsWith('/pin')).body;
  assert.equal(pin.expectedRevision, 1); assert.equal(pin.pinned, true); assert.match(ui.text(), /修订 2/);
  await ui.click('删除'); assert.equal(ui.server.requests.some(request => request.url.endsWith('/forget')), false);
  await ui.click('取消删除'); assert.equal(ui.server.requests.some(request => request.url.endsWith('/forget')), false);
  await ui.click('删除'); await ui.click('确认删除');
  assert.equal(ui.server.requests.find(request => request.url.endsWith('/forget')).body.expectedRevision, 2);
  assert.doesNotMatch(ui.text(), /陪伴偏好：桂花乌龙茶/); ui.unmount();
});

test('开启与会话绑定仅显式保存，角色及工作区来自候选；配置冲突保留编辑', async () => {
  const ui = await harness().mount();
  const master = ui.nodes().find(node => node.type === 'input' && node.props.type === 'checkbox');
  master.props.onChange({ target: { checked: true } }); ui.render();
  ui.change('绑定类型', 'work'); ui.change('已知本机会话', 'work-session'); ui.change('使用者标识', 'owner-2'); ui.change('空间标识', 'demo-project');
  await ui.click('加入绑定草稿');
  assert.equal(ui.server.requests.some(request => request.url.endsWith('/config')), false);
  ui.server.revision++; await ui.click('保存记忆设置'); assert.match(ui.text(), /保存发生冲突/);
  await ui.click('保留草稿并刷新'); assert.match(ui.text(), /demo-project/);
  await ui.click('保存记忆设置');
  assert.equal(ui.server.config.enabled, true);
  assert.deepEqual(ui.server.config.bindings.at(-1), { sessionId: 'work-session', kind: 'work', principalId: 'owner-2', spaceId: 'demo-project', roleId: 'role', workspace: '/synthetic' });
  ui.unmount();
});

test('刷新采用外部的新设置，只保留真正修改过的配置草稿', async () => {
  const ui = await harness().mount();
  await ui.active(false); ui.server.config.enabled = true; ui.server.revision++; await ui.active(true);
  const master = () => ui.nodes().find(node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(master().props.checked, true); assert.doesNotMatch(ui.text(), /有未保存修改/);
  master().props.onChange({ target: { checked: false } }); ui.render();
  ui.server.config.bindings[0].spaceId = 'external-space'; ui.server.revision++;
  await ui.click('刷新设置（保留草稿）');
  assert.equal(master().props.checked, false); assert.match(ui.text(), /有未保存修改/);
  assert.match(ui.text(), /空间 陪伴空间/); assert.doesNotMatch(ui.text(), /空间 external-space/);
  ui.unmount();
});

test('列表分页不会重复首页，切换搜索重置页码', async () => {
  const ui = harness(); ui.server.records['companion-id'] = Array.from({ length: 23 }, (_, index) => record('record-' + index, '分页测试内容 ' + index));
  await ui.mount(); assert.match(ui.text(), /分页测试内容 19/); assert.doesNotMatch(ui.text(), /分页测试内容 20/);
  await ui.click('下一页'); assert.match(ui.text(), /第 2 页/); assert.match(ui.text(), /分页测试内容 22/); assert.doesNotMatch(ui.text(), /分页测试内容 0/);
  await ui.click('显示全部'); assert.match(ui.text(), /第 1 页/); ui.unmount();
});

test('候选展示原话与来源，确认后进入正式列表，忽略不入库', async () => {
  const ui = harness();
  ui.server.proposals['companion-id'] = [proposal('candidate-1', '喜欢茉莉花茶'), proposal('candidate-2', '周末可能会去跑步')];
  await ui.mount();
  assert.match(ui.text(), /原话证据：喜欢茉莉花茶/); assert.match(ui.text(), /user-candidate-1/); assert.match(ui.text(), /候选尚未成为正式记忆/);
  assert.equal(ui.nodes().filter(node => node.props['data-memory-id']).length, 1, '待审核候选不能自动混入正式记录');
  await ui.click('确认入库');
  const accepted = ui.server.requests.find(request => request.url.endsWith('/candidates/review')).body;
  assert.deepEqual(accepted, { space: 'companion-id', baseRevision: '1', id: 'candidate-1', expectedRevision: 1, decision: 'accept' });
  assert.equal(ui.nodes().filter(node => node.props['data-memory-id']).length, 2);
  assert.equal(ui.nodes().filter(node => node.props['data-candidate-id']).length, 1);
  await ui.click('忽略候选');
  assert.equal(ui.server.records['companion-id'].length, 2); assert.equal(ui.nodes().filter(node => node.props['data-candidate-id']).length, 0);
  assert.equal(ui.server.requests.filter(request => request.url.endsWith('/candidates/review')).at(-1).body.decision, 'dismiss');
  assert.equal(ui.server.requests.some(request => request.url.endsWith('/forget')), false);
  ui.unmount();
});

test('候选迟到响应不能跨空间或隐藏恢复，审核冲突需刷新后显式重试', async () => {
  const ui = harness();
  ui.server.proposals['companion-id'] = [proposal('companion-candidate', '仅陪伴待确认内容')];
  ui.server.proposals['work-id'] = [proposal('work-candidate', '仅工作待确认内容')];
  await ui.mount();
  const gate = deferred(); ui.server.candidateGate = gate;
  ui.button('刷新候选').props.onClick(); ui.render(); await tick();
  await ui.click('工作记忆 · 1 个空间'); gate.resolve(); await ui.flush();
  assert.match(ui.text(), /仅工作待确认内容/); assert.doesNotMatch(ui.text(), /仅陪伴待确认内容/);
  const hidden = deferred(); ui.server.candidateGate = hidden;
  ui.button('刷新候选').props.onClick(); ui.render(); await tick(); await ui.active(false); hidden.resolve(); await ui.flush();
  assert.doesNotMatch(ui.text(), /仅工作待确认内容/); await ui.active(true);
  ui.change('记忆正文', '不要丢弃的工作草稿'); ui.server.proposals['work-id'][0].revision++;
  await ui.click('确认入库'); assert.match(ui.text(), /保存发生冲突/); assert.equal(ui.server.records['work-id'].length, 1);
  assert.equal(ui.field('记忆正文').props.value, '不要丢弃的工作草稿');
  await ui.click('保留草稿并刷新'); await ui.click('确认入库');
  assert.equal(ui.server.requests.filter(request => request.url.endsWith('/candidates/review')).at(-1).body.expectedRevision, 2);
  assert.equal(ui.server.records['work-id'].length, 2); ui.unmount();
});

test('自动提取默认关闭且不制造旧配置草稿，显式保存开关与有效限额', async () => {
  const ui = await harness().mount();
  const automatic = () => ui.nodes().find(node => node.type === 'label' && node.children.includes('自动提取待确认候选')).children.find(node => node?.type === 'input');
  assert.equal(automatic().props.checked, false); assert.equal(ui.button('保存记忆设置').props.disabled, true);
  assert.equal(ui.server.config.extraction, undefined); assert.match(ui.text(), /额外使用该会话的模型/); assert.match(ui.text(), /之后新提交的本机用户消息/);
  automatic().props.onChange({ target: { checked: true } }); ui.render();
  ui.change('每轮最多候选数', '6'); assert.equal(ui.button('保存记忆设置').props.disabled, true);
  ui.change('每轮最多候选数', '2'); ui.change('每天最多提取次数', '101'); assert.equal(ui.button('保存记忆设置').props.disabled, true);
  ui.change('每天最多提取次数', '8'); await ui.click('保存记忆设置');
  assert.deepEqual(ui.server.config.extraction, { enabled: true, maxPerTurn: 2, maxPerDay: 8 });
  assert.equal(ui.server.config.enabled, false, '不能因启用提取而自动开启会话记忆');
  ui.unmount();
});

test('候选独立分页，末页审核完成后回到仍有内容的一页', async () => {
  const ui = harness(); ui.server.proposals['companion-id'] = Array.from({ length: 21 }, (_, i) => proposal('candidate-' + i, '候选分页内容 ' + i));
  await ui.mount(); assert.equal(ui.nodes().filter(node => node.props['data-candidate-id']).length, 20);
  await ui.click('候选下一页'); assert.equal(ui.nodes().filter(node => node.props['data-candidate-id']).length, 1);
  assert.match(ui.text(), /候选第 2 页/); await ui.click('忽略候选');
  assert.match(ui.text(), /候选第 1 页/); assert.equal(ui.nodes().filter(node => node.props['data-candidate-id']).length, 20); ui.unmount();
});

test('正式记忆可修订为任务并管理状态，历史独立按空间读取', async () => {
  const ui = await harness().mount();
  await ui.click('编辑记忆'); ui.change('修订正文', '下周整理部署步骤'); ui.change('修订内容类型', 'task');
  assert.equal(ui.field('任务状态').props.value, 'open');
  ui.change('任务状态', 'done'); ui.change('修订发生日期', '2026-11-12'); await ui.click('保存修订');
  const saved = ui.server.requests.find(request => request.url.endsWith('/revise')).body;
  assert.deepEqual(saved, { space: 'companion-id', baseRevision: '1', id: 'tea', expectedRevision: 1, text: '下周整理部署步骤', kind: 'task', occurredAt: '2026-11-12', taskStatus: 'done' });
  assert.match(ui.text(), /已完成/); assert.match(ui.text(), /修订 2/);
  await ui.click('查看修订历史'); assert.match(ui.text(), /陪伴偏好：桂花乌龙茶/); assert.match(ui.text(), /下周整理部署步骤/);
  assert.deepEqual(ui.server.requests.filter(request => request.url.endsWith('/history')).at(-1).body, { space: 'companion-id', id: 'tea' });
  await ui.click('关闭历史'); await ui.click('编辑记忆'); ui.change('修订内容类型', 'fact'); await ui.click('保存修订');
  assert.equal(ui.server.records['companion-id'][0].taskStatus, null); ui.unmount();
});

test('修订 CAS 冲突保留草稿；刷新不静默改写旧 revision，需要核对后继续', async () => {
  const ui = await harness().mount(); await ui.click('编辑记忆'); ui.change('修订正文', '我的修订草稿');
  Object.assign(ui.server.records['companion-id'][0], { text: '其他页面刚更新的正文', revision: 2 });
  await ui.click('保存修订'); assert.match(ui.text(), /保存发生冲突/); assert.equal(ui.field('修订正文').props.value, '我的修订草稿');
  await ui.click('保留草稿并刷新'); assert.match(ui.text(), /其他页面刚更新的正文/); assert.equal(ui.button('保存修订').props.disabled, true);
  await ui.click('以最新修订继续编辑'); await ui.click('保存修订');
  assert.equal(ui.server.requests.filter(request => request.url.endsWith('/revise')).at(-1).body.expectedRevision, 2);
  assert.equal(ui.server.records['companion-id'][0].revision, 3); ui.unmount();
});

test('迟到历史与修订不能跨空间显示或清除别的空间草稿', async () => {
  const ui = await harness().mount(); const gate = deferred(); ui.server.historyGate = gate;
  ui.button('查看修订历史').props.onClick(); ui.render(); await tick(); await ui.click('工作记忆 · 1 个空间'); gate.resolve(); await ui.flush();
  assert.equal(ui.nodes().some(node => node.props['data-memory-history']), false); assert.doesNotMatch(ui.text(), /桂花乌龙茶/);
  await ui.click('陪伴记忆 · 1 个空间'); await ui.click('编辑记忆'); ui.change('修订正文', '陪伴修订草稿');
  const saving = deferred(); ui.server.mutationGate = saving; ui.button('保存修订').props.onClick(); ui.render(); await tick();
  await ui.click('工作记忆 · 1 个空间'); await ui.click('编辑记忆'); ui.change('修订正文', '工作修订草稿');
  saving.resolve(); await ui.flush(); assert.equal(ui.field('修订正文').props.value, '工作修订草稿'); assert.doesNotMatch(ui.text(), /记忆已修订/);
  const hidden = deferred(); ui.server.historyGate = hidden; ui.button('查看修订历史').props.onClick(); ui.render(); await tick(); await ui.active(false); hidden.resolve(); await ui.flush();
  assert.equal(ui.nodes().some(node => node.props['data-memory-history']), false); ui.unmount();
});

test('日期、内容类型与任务状态筛选走 POST，重置及换空间清除过滤条件', async () => {
  const ui = await harness().mount();
  ui.change('发生日期起', '2026-11-01'); ui.change('发生日期止', '2026-11-30'); ui.change('筛选内容类型', 'task'); ui.change('筛选任务状态', 'open');
  ui.nodes().find(node => node.type === 'form').props.onSubmit({ preventDefault() {} }); ui.render(); await ui.flush();
  const body = ui.server.requests.filter(request => request.url.endsWith('/records')).at(-1).body;
  assert.deepEqual(body, { space: 'companion-id', query: '', offset: 0, limit: 20, occurredFrom: '2026-11-01', occurredTo: '2026-11-30', kind: 'task', taskStatus: 'open' });
  await ui.click('工作记忆 · 1 个空间');
  assert.equal(ui.field('发生日期起').props.value, ''); assert.equal(ui.server.requests.filter(request => request.url.endsWith('/records')).at(-1).body.kind, undefined);
  ui.change('发生日期起', '2026-12-01'); ui.change('发生日期止', '2026-11-01'); assert.equal(ui.button('搜索').props.disabled, true);
  await ui.click('显示全部'); assert.equal(ui.button('搜索').props.disabled, false); ui.unmount();
});

test('导入必须经过预览确认，发送 JSON 文本不含文件路径，输入或设置改变使预览失效', async () => {
  const ui = await harness().mount(); const initial = ui.server.records['companion-id'].length;
  assert.equal(ui.button('确认导入到当前空间'), undefined);
  ui.change('导入来源标识', '稳定的旧版来源');
  const file = ui.field('读取本地 JSON 文件');
  file.props.onChange({ target: { files: [{ size: 90, name: '合成.json', text: async () => '[{"id":"old-1","text":"旧版中文记忆"}]' }], value: '/never-send-this-path.json' } }); ui.render(); await ui.flush();
  await ui.click('预览导入'); assert.equal(ui.server.records['companion-id'].length, initial); assert.match(ui.text(), /请核对合成导入来源/);
  const request = ui.server.requests.filter(request => request.url.endsWith('/import/preview')).at(-1).body;
  assert.deepEqual(request, { space: 'companion-id', sourceKey: '稳定的旧版来源', payload: '[{"id":"old-1","text":"旧版中文记忆"}]' });
  await ui.click('确认导入到当前空间'); assert.match(ui.text(), /导入完成：新增 1 条，重复 0 条/);
  await ui.click('预览导入'); await ui.click('确认导入到当前空间'); assert.match(ui.text(), /新增 0 条，重复 1 条/);
  await ui.click('预览导入'); ui.change('导入来源标识', '新来源'); assert.equal(ui.button('确认导入到当前空间'), undefined);
  await ui.click('预览导入'); ui.server.revision++; await ui.click('刷新设置（保留草稿）'); assert.equal(ui.button('确认导入到当前空间'), undefined);
  ui.change('导入 JSON 内容', '{broken'); const before = ui.server.requests.length; await ui.click('预览导入'); assert.match(ui.text(), /不是有效的 JSON/); assert.equal(ui.server.requests.length, before); ui.unmount();
});

test('迟到的导入预览、文件读取与提交不能跨空间或隐藏后恢复', async () => {
  const ui = await harness().mount(); ui.change('导入来源标识', 'companions'); ui.change('导入 JSON 内容', '[{"id":"old","text":"陪伴导入内容"}]');
  const gate = deferred(); ui.server.previewGate = gate; ui.button('预览导入').props.onClick(); ui.render(); await tick();
  await ui.click('工作记忆 · 1 个空间'); gate.resolve(); await ui.flush(); assert.equal(ui.button('确认导入到当前空间'), undefined); assert.doesNotMatch(ui.text(), /陪伴导入内容/);
  const reading = deferred(); ui.field('读取本地 JSON 文件').props.onChange({ target: { files: [{ size: 40, text: () => reading.promise }], value: '' } }); ui.render(); await tick();
  await ui.click('陪伴记忆 · 1 个空间'); reading.resolve('[{"id":"work","text":"工作文件正文"}]'); await ui.flush(); assert.doesNotMatch(ui.field('导入 JSON 内容').props.value, /工作文件正文/);
  await ui.click('预览导入'); const submitting = deferred(); ui.server.mutationGate = submitting; ui.button('确认导入到当前空间').props.onClick(); ui.render(); await tick();
  await ui.click('工作记忆 · 1 个空间'); ui.change('导入 JSON 内容', '工作导入草稿'); submitting.resolve(); await ui.flush(); assert.equal(ui.field('导入 JSON 内容').props.value, '工作导入草稿'); assert.doesNotMatch(ui.text(), /导入完成/);
  await ui.click('陪伴记忆 · 1 个空间'); const hidden = deferred(); ui.server.previewGate = hidden; ui.button('预览导入').props.onClick(); ui.render(); await tick(); await ui.active(false); hidden.resolve(); await ui.flush(); assert.equal(ui.button('确认导入到当前空间'), undefined); ui.unmount();
});

test('语义检索默认关闭不制造草稿，保存需模型，保留隐藏配置且索引只能显式发起', async () => {
  const ui = await harness().mount();
  const semantic = () => ui.nodes().find(node => node.type === 'label' && node.children.includes('启用语义检索')).children.find(node => node?.type === 'input');
  const remote = () => ui.nodes().find(node => node.type === 'label' && node.children.includes('允许远程嵌入服务')).children.find(node => node?.type === 'input');
  assert.equal(semantic().props.checked, false); assert.equal(remote().props.checked, false); assert.equal(ui.button('保存记忆设置').props.disabled, true);
  semantic().props.onChange({ target: { checked: true } }); ui.render(); assert.equal(ui.button('保存记忆设置').props.disabled, true);
  ui.change('嵌入模型名称', 'synthetic-model'); await ui.click('保存记忆设置');
  assert.deepEqual(ui.server.config.semantic, { enabled: true, endpoint: 'http://127.0.0.1:11434', model: 'synthetic-model', allowRemote: false });
  assert.equal(ui.server.requests.some(request => request.url.endsWith('/semantic/index')), false);
  assert.equal(ui.button('补建语义索引').props.disabled, true, '总开关关闭时不能调用嵌入服务');
  ui.nodes().find(node => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: true } }); ui.render(); await ui.click('保存记忆设置');
  await ui.click('补建语义索引'); assert.match(ui.text(), /成功 2 条，跳过 1 条，失败 0 条/);
  assert.deepEqual(ui.server.requests.find(request => request.url.endsWith('/semantic/index')).body, { space: 'companion-id', baseRevision: '3' });
  ui.server.config.semantic.minScore = 0.61; await ui.click('刷新设置（保留草稿）');
  ui.change('嵌入模型名称', 'second-model'); remote().props.onChange({ target: { checked: true } }); ui.render();
  assert.equal(ui.button('补建语义索引').props.disabled, true); await ui.click('保存记忆设置'); assert.equal(ui.server.config.semantic.minScore, 0.61); assert.equal(ui.server.config.semantic.allowRemote, true); ui.unmount();
});

test('索引重建需要内联确认，只提交当前空间且取消不会请求', async () => {
  const ui = await harness().mount(); await ui.click('重建当前空间索引');
  assert.equal(ui.server.requests.some(request => request.url.endsWith('/indexes/rebuild')), false);
  await ui.click('取消重建'); assert.equal(ui.server.requests.some(request => request.url.endsWith('/indexes/rebuild')), false);
  await ui.click('重建当前空间索引'); await ui.click('工作记忆 · 1 个空间'); assert.equal(ui.button('确认重建索引'), undefined);
  await ui.click('重建当前空间索引'); await ui.click('确认重建索引');
  assert.deepEqual(ui.server.requests.find(request => request.url.endsWith('/indexes/rebuild')).body, { space: 'work-id', baseRevision: '1' });
  assert.match(ui.text(), /记忆正文和修订历史已保留/); assert.equal(ui.server.records['work-id'].length, 1); ui.unmount();
});
