window.__ModuleLoader__.load({ id: 'dsh-fish-console', factory: require => {
  const React = require('react'), h = React.createElement;
  // The host owns the theme. Keep all console styles scoped, including the lazy desktop panel.
  const control = { boxSizing: 'border-box' };
  const muted = { color: 'var(--fc-muted)', fontSize: 12, lineHeight: 1.7 };
  const card = { border: '1px solid var(--fc-border)', borderRadius: 12, padding: 16, margin: '16px 0', minWidth: 0, background: 'var(--fc-card)' };
  const tabs = [['role', '统一角色'], ['private', '与我私聊'], ['coverage', '覆盖检查'], ['memory', '记忆'], ['screen', '屏幕感知'], ['desktop', '桌宠'], ['proactive', '主动提问']];
  const memoryTabs = [['memory', '记忆管理'], ['backup', '备份与恢复']];
  const consoleStyles = `
    .fish-console {
      --fc-text: var(--dsw-alias-label-primary, light-dark(#24262b, #f2f2f3));
      --fc-muted: var(--dsw-alias-label-secondary, light-dark(#626772, #b3b5bd));
      --fc-border: var(--dsw-alias-border-l2, light-dark(#dedfe5, #45464d));
      --fc-surface: var(--dsw-alias-bg-layer-2, light-dark(#fff, #2c2c2e));
      --fc-card: color-mix(in srgb, var(--fc-text) 2%, var(--fc-surface));
      --fc-hover: var(--dsw-alias-interactive-bg-hover, light-dark(#f0f1f5, #393a42));
      --fc-accent: var(--dsw-alias-brand-primary, light-dark(#5645d9, #a69aff));
      --fc-danger: var(--dsw-alias-label-error, light-dark(#bc3040, #ff9aa4));
      --fc-success: var(--dsw-alias-state-success-primary, light-dark(#217b50, #85cda8));
      --fc-warn: var(--dsw-alias-state-warn-label, light-dark(#8b5b0c, #e9be74));
      container: fish-console / inline-size;
      color: var(--fc-text); font: 14px/1.65 var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
      width: 100%; max-width: 960px; min-width: 0; margin-inline: auto; padding: 16px 16px 32px;
      overflow-wrap: anywhere; box-sizing: border-box;
    }
    .fish-console *, .fish-console *::before, .fish-console *::after { box-sizing: border-box; }
    .fish-console [hidden] { display: none !important; }
    .fish-console h2 { font-size: 22px; line-height: 1.4; letter-spacing: -.3px; margin: 0 0 8px; font-weight: 650; }
    .fish-console h3 { font-size: 15px; line-height: 1.5; margin: 24px 0 10px; font-weight: 650; }
    .fish-console p { margin: 8px 0 12px; }
    .fish-console strong { font-weight: 600; }
    .fish-console button, .fish-console select, .fish-console textarea,
    .fish-console input:not([type=checkbox]):not([type=range]) {
      font: inherit; font-size: 13px; line-height: 1.5; color: var(--fc-text); background: var(--fc-surface);
      border: 1px solid var(--fc-border); border-radius: 8px; padding: 8px 11px; min-height: 36px; max-width: 100%;
      transition: background .15s ease, border-color .15s ease, box-shadow .15s ease;
    }
    .fish-console button { cursor: pointer; font-weight: 500; text-align: center; }
    .fish-console button:not(:disabled):hover { background: var(--fc-hover); border-color: color-mix(in srgb, var(--fc-text) 30%, var(--fc-border)); }
    .fish-console button:not(:disabled):active { background: color-mix(in srgb, var(--fc-text) 12%, var(--fc-surface)); }
    .fish-console :is(button, input, textarea, select, summary):focus-visible {
      outline: 2px solid var(--fc-accent); outline-offset: 3px;
    }
    .fish-console :is(input, textarea, select):focus { border-color: var(--fc-accent); }
    .fish-console :is(button, input, textarea, select):disabled { opacity: .45; cursor: not-allowed; }
    .fish-console :is(input, textarea)::placeholder { color: var(--fc-muted); opacity: .8; }
    .fish-console textarea { display: block; width: 100%; min-height: 180px; resize: vertical; }
    .fish-console input[type=checkbox] { width: 16px; height: 16px; margin: 0 7px 0 0; vertical-align: -3px; accent-color: var(--fc-accent); cursor: pointer; }
    .fish-console input[type=range] { accent-color: var(--fc-accent); min-width: 100px; max-width: 100%; }
    .fish-console select { cursor: pointer; text-overflow: ellipsis; }
    .fish-console option { color: var(--fc-text); background: var(--fc-surface); }
    .fish-console .fc-primary { background: var(--dsw-alias-button-primary-fill, #6754e8); color: var(--dsw-alias-label-primary-foreground, #fff); border-color: transparent; }
    .fish-console .fc-primary:not(:disabled):hover { background: var(--dsw-alias-button-primary-hover, #7563eb); border-color: transparent; }
    .fish-console .fc-danger:not(:disabled) { color: var(--fc-danger); }
    .fish-console .fc-danger:not(:disabled):hover { background: color-mix(in srgb, var(--fc-danger) 10%, var(--fc-surface)); border-color: var(--fc-danger); }
    .fish-console .fc-header { margin-bottom: 20px; }
    .fish-console .fc-toolbar { position: sticky; top: 0; z-index: 3; background: var(--fc-surface); padding: 12px; border: 1px solid var(--fc-border); border-radius: 10px; margin: 0 0 16px; }
    .fish-console .fc-toolbar-line, .fish-console .fc-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .fish-console .fc-save-state { margin-left: auto; font-size: 12px; color: var(--fc-muted); }
    .fish-console .fc-save-state[data-dirty=true] { color: var(--fc-warn); }
    .fish-console .fc-toolbar-note { font-size: 12px; color: var(--fc-muted); margin: 8px 0 0; }
    .fish-console .fc-role-picker { display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: end; margin: 0 0 16px; }
    .fish-console .fc-role-picker .fc-field { flex: 1 1 200px; }
    .fish-console .fc-tabs { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px; border: 1px solid var(--fc-border); border-radius: 10px; background: var(--fc-card); margin: 0 0 20px; }
    .fish-console .fc-tabs button { flex: 1 0 auto; border-color: transparent; background: transparent; padding: 8px; min-width: 0; border-radius: 6px; white-space: normal; color: var(--fc-muted); }
    .fish-console .fc-tabs button[aria-selected=true] { color: var(--fc-text); background: var(--fc-surface); border-color: var(--fc-border); font-weight: 650; box-shadow: inset 0 -2px var(--fc-accent); }
    .fish-console .fc-memory-nav { display: flex; gap: 4px; margin: 0 0 16px; border-bottom: 1px solid var(--fc-border); }
    .fish-console .fc-memory-nav button { padding: 6px 12px; color: var(--fc-muted); background: transparent; border: 0; border-bottom: 2px solid transparent; border-radius: 0; }
    .fish-console .fc-memory-nav button[aria-selected=true] { color: var(--fc-accent); border-bottom-color: var(--fc-accent); font-weight: 650; }
    @container fish-console (max-width: 42em) {
      .fish-console .fc-tabs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }
    @container fish-console (max-width: 26em) {
      .fish-console .fc-tabs { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .fish-console .fc-card { background: var(--fc-card); border: 1px solid var(--fc-border); border-radius: 12px; padding: 16px; margin: 0 0 16px; min-width: 0; }
    .fish-console .fc-card > h3:first-child { margin-top: 0; }
    .fish-console .fc-card > :last-child { margin-bottom: 0; }
    .fish-console .fc-field { display: flex; flex-direction: column; gap: 7px; min-width: 0; font-size: 13px; font-weight: 500; margin: 0; }
    .fish-console .fc-field :is(input, select, textarea) { width: 100%; font-weight: 400; }
    .fish-console .fc-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
    .fish-console .fc-fields > .fc-wide { grid-column: 1 / -1; }
    .fish-console .fc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 12px; margin-top: 12px; }
    .fish-console .fc-grid > .fc-card { margin: 0; }
    .fish-console .fc-card-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .fish-console .fc-badge { display: inline-block; font-size: 11px; font-weight: 500; padding: 2px 8px; border-radius: 6px; color: var(--fc-muted); background: var(--fc-hover); }
    .fish-console .fc-badge[data-tone=success] { color: var(--fc-success); background: color-mix(in srgb, var(--fc-success) 10%, var(--fc-surface)); }
    .fish-console .fc-badge[data-tone=warning] { color: var(--fc-warn); background: color-mix(in srgb, var(--fc-warn) 10%, var(--fc-surface)); }
    .fish-console [role=alert], .fish-console .fc-feedback { padding: 10px 12px; border: 1px solid var(--fc-border); border-radius: 8px; font-size: 13px; background: var(--fc-card); }
    .fish-console [role=alert] { color: var(--fc-danger); border-color: color-mix(in srgb, var(--fc-danger) 45%, var(--fc-border)); }
    .fish-console .fc-feedback[data-tone=success] { color: var(--fc-success); }
    .fish-console .fc-choice { display: block; border: 1px solid var(--fc-border); border-radius: 8px; padding: 12px; margin: 8px 0; cursor: pointer; }
    .fish-console .fc-choice:has(input:checked) { border-color: color-mix(in srgb, var(--fc-accent) 50%, var(--fc-border)); background: color-mix(in srgb, var(--fc-accent) 5%, var(--fc-surface)); }
    .fish-console .fc-choice:has(input:disabled) { cursor: default; }
    .fish-console .fc-choice:not(:has(input:disabled)):hover { background: var(--fc-hover); }
    .fish-console .fc-choice > div { margin-top: 4px; }
    .fish-console details { border: 1px solid var(--fc-border); border-radius: 10px; padding: 12px 14px; margin: 16px 0; }
    .fish-console summary { cursor: pointer; font-size: 13px; font-weight: 500; }
    .fish-console details[open] > summary { margin-bottom: 12px; }
    .fish-console .fc-empty { padding: 20px; border: 1px dashed var(--fc-border); border-radius: 10px; color: var(--fc-muted); font-size: 13px; }
    .fish-console .fc-desktop-row { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin: 12px 0; }
    .fish-console .fc-scale input { flex: 1; }
    .fish-console .fc-scale output { width: 44px; text-align: right; font-variant-numeric: tabular-nums; }
    .fish-console .fc-guide { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .fish-console .fc-memory-kinds { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 16px 0; }
    .fish-console .fc-memory-kinds button[aria-pressed=true] { color: var(--fc-accent); border-color: var(--fc-accent); background: color-mix(in srgb, var(--fc-accent) 6%, var(--fc-surface)); }
    .fish-console .fc-memory-text { white-space: pre-wrap; margin: 10px 0; }
    .fish-console .fc-memory-meta { color: var(--fc-muted); font-size: 12px; line-height: 1.8; }
    .fish-console .fc-memory-search { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0; }
    .fish-console .fc-memory-search input { flex: 1 1 180px; min-width: 0; }
    .fish-console .fc-memory-form textarea { min-height: 96px; }
    .fish-console .fc-memory-confirm { border-top: 1px solid var(--fc-border); margin-top: 12px; padding-top: 12px; }
    .fish-console .fc-memory-evidence { margin: 8px 0 12px; border-left: 3px solid var(--fc-border); padding: 8px 12px; background: var(--fc-surface); white-space: pre-wrap; font-size: 13px; }
    .fish-console .fc-memory-switches { display: flex; flex-wrap: wrap; gap: 8px 20px; margin-bottom: 16px; }
    .fish-console .fc-memory-switches label { display: inline-flex; align-items: center; gap: 8px; }
    .fish-console .fc-memory-switches input[type=checkbox] { margin: 0; }
    .fish-console .fc-memory-grants .fc-fields { margin: 12px 0 16px; }
    .fish-console .fc-memory-grants .fc-actions { margin-top: 12px; }
    .fish-console .fc-grant-choice { display: grid; grid-template-columns: 16px minmax(0, 1fr); align-items: start; gap: 10px; }
    .fish-console .fc-grant-choice input[type=checkbox] { margin: 3px 0 0; }
    .fish-console .fc-grant-text { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
    .fish-console .fc-unavailable-sessions { margin: 0; padding: 0; list-style: none; }
    .fish-console .fc-unavailable-sessions li { padding-block: 8px; }
    .fish-console .fc-unavailable-sessions li + li { border-top: 1px solid var(--fc-border); }
    .fish-console .fc-event-audit-issue { border-top: 1px solid var(--fc-border); margin-top: 12px; padding-top: 12px; }
    .fish-console .fc-event-audit-reason { white-space: pre-wrap; }
    .fish-console .fc-manual-member { border-top: 1px solid var(--fc-border); padding: 12px 0; }
    .fish-console [data-manual-editor] .fc-field { margin: 8px 0; }
    .fish-console [data-manual-editor] .fc-actions > label { padding: 4px 0; }
    @container fish-console (max-width: 460px) {
      .fish-console .fc-fields { grid-template-columns: 1fr; }
      .fish-console .fc-role-picker { align-items: stretch; }
      .fish-console .fc-role-picker .fc-field { flex-basis: 100%; }
      .fish-console .fc-save-state { flex-basis: 100%; margin-left: 0; }
    }
    @media (prefers-reduced-motion: reduce) { .fish-console * { transition: none !important; } }
  `;
  const categoryNames = { conversation: '常规会话', subagent: '子代理', memory: '记忆内部调用', mood: '心情内部调用', bili: 'B站内部调用', other: '其他调用' };
  const statusNames = { covered: '确认携带', uncovered: '未携带当前人设', unbound: '未绑定角色', unknown: '归属不明' };
  const sourceNames = { workspace: '项目会话角色', companion: '陪伴主对话', companionWorkspace: '陪伴工作区私聊' };
  const syncPluginNames = { mood: '鱼的心情', bili: '刷B站' };
  const extractionFailureNames = {
    MEMORY_EVENT_INPUT_CAPACITY: '本次内容或修订超过处理容量，原文已保留且未自动采纳。',
    CAPACITY_EXCEEDED: '本次内容或修订超过处理容量，原文已保留且未自动采纳。',
    CALL_LIMIT_EXCEEDED: '本次任务剩余调用次数不足以完成处理，原文已保留且未自动采纳。',
    MEMORY_EVENT_CALL_BUDGET: '本次任务剩余调用次数不足以完成处理，原文已保留且未自动采纳。',
    MODEL_CALL_BUDGET: '本次任务剩余调用次数不足以完成处理，原文已保留且未自动采纳。',
    MODEL_AUTHORIZATION: '提取模型未获授权，请检查 DSH 模型凭据。',
    MODEL_RATE_LIMIT: '提取模型请求受限，请稍后再试。',
    MODEL_SERVER_ERROR: '提取模型服务暂不可用，请稍后再试。',
    MEMORY_EVENT_MODEL_REASONING_UNSUPPORTED: '所选 DSH 模型未声明支持关闭思考，请更换模型或改为跟随模型设置。',
    MEMORY_EVENT_MODEL_CONTROL_UNAVAILABLE: '当前 DSH 未提供所需的模型控制能力，请更新 DSH 后重试。',
  };
  const extractionFailureText = code => Object.hasOwn(extractionFailureNames, code) ? extractionFailureNames[code] : '';
  const syncNames = { synced: '已同步', partial: '部分同步', failed: '未确认', conflict: '存在冲突', unsupported: '版本未适配', not_bound: '无对应绑定', not_configured: '未配置' };
  const runtimeUpgradeMessage = '应用后端尚未载入此功能，请完整退出并重新打开 DeepSeek Harness；只刷新设置页不够。';
  const serviceError = (message, code = 'invalid_service_response') => Object.assign(new Error(message), { code });
  let guideState = { active: false, returnScreen: false, draft: null }, navigateSettings, navigateHome, stopHighlight;
  const guideListeners = new Set();
  function updateGuide(value) { guideState = value; for (const listener of guideListeners) listener(value); }
  function endGuide() { stopHighlight?.(); stopHighlight = undefined; updateGuide({ active: false, returnScreen: false, draft: null }); }
  function locateBiliTarget(instruction) {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {};
    let target, note, previousOutline, previousOffset, timer;
    const find = () => {
      const panel = document.querySelector('[data-shortcut-modal="settings"]');
      const section = [...(panel?.querySelectorAll('[data-bd-sec][data-bd-in="daily"]') || [])]
        .find(node => node.querySelector('[data-bd-h]')?.textContent.trim() === '自动刷在哪个会话');
      const select = section?.querySelector('select[data-bd-input]');
      if (!select) return;
      target = section; previousOutline = section.style.outline; previousOffset = section.style.outlineOffset;
      section.style.outline = '2px solid #8ab4f8'; section.style.outlineOffset = '6px';
      if (instruction) {
        note = document.createElement('p');
        note.textContent = instruction;
        note.setAttribute('role', 'note');
        note.style.fontWeight = '600';
        select.before(note);
      }
      section.scrollIntoView({ block: 'center', behavior: 'smooth' }); select.focus({ preventScroll: true });
      observer.disconnect(); clearTimeout(timer);
    };
    const observer = new MutationObserver(find);
    observer.observe(document.body, { childList: true, subtree: true });
    timer = setTimeout(() => observer.disconnect(), 5000); find();
    return () => { observer.disconnect(); clearTimeout(timer); note?.remove(); if (target) { target.style.outline = previousOutline; target.style.outlineOffset = previousOffset; } };
  }
  function GuideActions() {
    const [guide, setGuide] = React.useState(guideState), [error, setError] = React.useState('');
    React.useEffect(() => { guideListeners.add(setGuide); return () => guideListeners.delete(setGuide); }, []);
    if (!guide.active) return null;
    return h('div', { className: 'fish-console', style: { maxWidth: 550, padding: 0 } }, h('style', null, consoleStyles), h('div', { className: 'fc-guide' },
      h('span', { style: muted }, guide.instruction, ' 看到“自动刷会话：已保存”后返回。'),
      h('button', { style: control, onClick: () => {
        try { updateGuide({ ...guideState, returnScreen: true }); stopHighlight?.(); navigateSettings?.('fish-console'); setError(''); }
        catch { setError('请点击左侧“大肥鱼工作区”，再打开“屏幕感知”继续。'); }
      } }, '返回屏幕感知'),
      h('button', { style: control, onClick: endGuide }, '结束引导'),
      error && h('span', { role: 'alert' }, error)));
  }
  async function json(url, body, signal) {
    const response = await fetch(url, {cache:'no-store',signal,...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})});
    const text = await response.text();
    if (url === '/fish-console/screen/open-permissions' && [404, 405].includes(response.status)) throw serviceError(runtimeUpgradeMessage, 'runtime_upgrade_required');
    if (!text.trim()) throw serviceError('控制台服务没有返回有效结果，请完整退出并重新打开 DeepSeek Harness 后重试。');
    let value;
    try { value = JSON.parse(text); }
    catch { throw serviceError('控制台服务返回了非预期响应，请完整退出并重新打开 DeepSeek Harness 后重试。'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.ok !== 'boolean') throw serviceError('控制台服务返回了非预期响应，请完整退出并重新打开 DeepSeek Harness 后重试。');
    if (!response.ok || !value.ok) {
      const error = new Error(value.error || '请求失败');
      error.status = response.status; error.code = value.code;
      if (Array.isArray(value.screenIssues)) error.screenIssues = value.screenIssues;
      throw error;
    }
    return value;
  }
  function ScreenPage({ active, sessions, companion }) {
    const [data, setData] = React.useState(null), [editor, setEditor] = React.useState(guideState.returnScreen && guideState.draft ? structuredClone(guideState.draft) : null);
    const [action, setAction] = React.useState(''), [error, setError] = React.useState(''), [message, setMessage] = React.useState('');
    const [saveIssues, setSaveIssues] = React.useState(null);
    const [preview, setPreview] = React.useState(null);
    const generation = React.useRef(0), pending = React.useRef(false);
    const accept = (value, replaceDraft = false) => {
      setData(value);
      if (replaceDraft) setSaveIssues(null);
      else if (Array.isArray(value.screenIssues)) setSaveIssues(previous => {
        const ids = value.config?.sessions || [];
        return previous && previous.ids.length === ids.length && previous.ids.every(id => ids.includes(id)) ? null : previous;
      });
      if (value.config?.enabled === false) setPreview(null);
      if (value.protocolVersion !== 1 || !value.config) return;
      setEditor(previous => !previous || replaceDraft || JSON.stringify(previous.config) === JSON.stringify(previous.savedConfig)
        ? { config: structuredClone(value.config), savedConfig: structuredClone(value.config), baseRevision: value.baseRevision }
        : previous);
    };
    React.useEffect(() => {
      if (!active) return;
      let live = true;
      const load = async () => {
        if (pending.current) return;
        const started = generation.current;
        try { const value = await json('/fish-console/screen'); if (live && started === generation.current) accept(value); }
        catch (e) { if (live && started === generation.current) setError('屏幕感知接口暂不可用：' + e.message); }
      };
      void load();
      const timer = setInterval(load, 8000);
      return () => { live = false; clearInterval(timer); };
    }, [active]);
    const reload = async () => {
      const current = ++generation.current;
      pending.current = true; setAction('reload'); setError('');
      try { const value = await json('/fish-console/screen'); if (current === generation.current) { accept(value, true); endGuide(); setMessage('已读取保存的屏幕设置。'); } }
      catch (e) { if (current === generation.current) setError(e.message); }
      finally { if (current === generation.current) { generation.current++; pending.current = false; setAction(''); } }
    };
    const request = async (kind, nextEditor = editor) => {
      if (pending.current && kind !== 'pause') return;
      const current = ++generation.current;
      pending.current = true; setAction(kind); setError(''); setMessage('');
      try {
        const value = await json('/fish-console/screen/' + kind, kind === 'config'
          ? { config: nextEditor.config, baseRevision: nextEditor.baseRevision }
          : kind === 'capture' ? { baseRevision: data.baseRevision } : {});
        if (current !== generation.current) return;
        accept(value, kind !== 'capture');
        if (kind === 'pause') { endGuide(); setPreview(null); setMessage('屏幕感知已暂停，设置草稿已按保存值刷新。'); }
        else if (kind === 'capture') { setPreview(value.config?.enabled ? value.preview || null : null); setMessage('已生成本机预览，本次预览没有发送给模型。'); }
        else { endGuide(); setMessage(value.config?.enabled ? '屏幕设置已即时保存并启用；在授权会话中新发一条本机消息后生效。' : '屏幕设置已即时保存，当前保持暂停。'); }
      } catch (e) {
        if (current === generation.current) {
          if (kind === 'config') setSaveIssues(e.screenIssues ? { ids: nextEditor.config.sessions, issues: e.screenIssues } : null);
          setError((kind === 'config' ? '屏幕设置未保存：' : '') + e.message);
        }
      }
      finally { if (current === generation.current) { generation.current++; pending.current = false; setAction(''); } }
    };
    const showPreview = async () => {
      const current = ++generation.current;
      pending.current = true; setAction('preview'); setError('');
      try { const value = await json('/fish-console/screen/preview'); if (current === generation.current) { setPreview(value.preview || null); setMessage(value.preview ? '正在显示最近一次截图。' : '暂时没有可查看的截图。'); } }
      catch (e) { if (current === generation.current) setError(e.message); }
      finally { if (current === generation.current) { generation.current++; pending.current = false; setAction(''); } }
    };
    const dirty = !!editor && JSON.stringify(editor.config) !== JSON.stringify(editor.savedConfig);
    const conflict = !!editor && !!data && editor.baseRevision !== data.baseRevision;
    const edit = patch => {
      if (pending.current || dirty || conflict) return;
      const next = { ...editor, config: { ...editor.config, ...patch } };
      setEditor(next); setMessage('');
      void request('config', next);
    };
    const sessionMap = new Map(sessions.map(session => [session.id, session]));
    for (const id of editor?.config.sessions || []) if (!sessionMap.has(id)) sessionMap.set(id, { id, title: '当前名单中不可用的会话', available: false });
    const status = data?.status || {}, compatible = data?.protocolVersion === 1 && !!editor;
    const permissionsAvailable = data?.capabilities?.openPermissions === true;
    const capture = status.lastCapture;
    const chosen = editor?.config.sessions || [];
    const issues = (saveIssues?.issues ?? data?.screenIssues ?? []).filter(item => !item.sessionId || chosen.includes(item.sessionId));
    const targetIssue = issues.find(item => item.kind === 'bili-target');
    const legacyRouting = !saveIssues && !Array.isArray(data?.screenIssues);
    const automatic = issues.some(item => item.kind === 'bili-automatic') || (legacyRouting && error.includes('B站正在自动选择会话'));
    const biliBlocked = !!targetIssue || automatic || (legacyRouting && error.includes('已连接 B站任务'));
    const suggested = sessions.filter(s => s.title === '刷B站内容' && !chosen.includes(s.id) && !s.parentId && s.origin !== 'subagent' && !s.ambiguous && s.available !== false);
    const destination = suggested.length === 1 ? '「' + suggested[0].title + '」' : '一间没有勾选屏幕权限的 B站专用会话';
    let instruction = '在“自动刷在哪个会话”选择' + destination + '。';
    if (targetIssue) {
      const name = sessionMap.get(targetIssue.sessionId)?.title || targetIssue.sessionId;
      instruction = '把“自动刷在哪个会话”从「' + name + '」改为' + destination + '。';
    } else if (automatic) {
      instruction = '把“自动刷在哪个会话”从“（不选 = 自动挑最近聊过的）”改为' + destination + '。';
    }
    const retryEnable = () => {
      const next = { ...editor, config: { ...editor.config, enabled: true } };
      setEditor(next);
      return request('config', next);
    };
    const startBiliGuide = () => {
      try {
        if (typeof navigateSettings !== 'function') throw new Error('navigation unavailable');
        updateGuide({ active: true, returnScreen: false, draft: structuredClone(editor), instruction });
        navigateSettings('bili-scroll'); stopHighlight?.(); stopHighlight = locateBiliTarget(instruction);
      } catch { endGuide(); setError('暂时无法自动跳转。请点击左侧“刷B站” → “日常”。' + instruction + ' 等“自动刷会话：已保存”后返回这里重试。'); }
    };
    const openPermissions = async () => {
      if (pending.current) return;
      if (!permissionsAvailable) { setError(runtimeUpgradeMessage); return; }
      const current = ++generation.current; pending.current = true; setAction('permissions'); setError('');
      try { const value = await json('/fish-console/screen/open-permissions', {}); if (current === generation.current) setMessage(value.message); }
      catch (e) { if (current === generation.current) setError(e.code === 'runtime_upgrade_required' || e.code === 'invalid_service_response' ? e.message : '无法打开系统设置：' + e.message + '。请手动打开 macOS“系统设置 → 隐私与安全性 → 屏幕录制”。'); }
      finally { if (current === generation.current) { generation.current++; pending.current = false; setAction(''); } }
    };
    return h('div', { hidden: !active },
      h('p', null, '按需查看 Mac 主显示器。在授权会话中说“看看我现在的屏幕”，小肥鱼就可以获取当时的画面；本版不在后台定时采集。'),
      h('p', { style: muted }, '屏幕开关和会话勾选会即时保存。看到保存成功后即可关闭设置，无需点击上方“保存控制台设置”。'),
      error && h('p', { role: 'alert' }, error),
      ...issues.filter(item => ['bili-dynamic', 'qq', 'unavailable'].includes(item.kind)).map(item =>
        h('p', { key: item.kind + (item.sessionId || ''), role: 'status' },
          item.sessionId ? '「' + (sessionMap.get(item.sessionId)?.title || item.sessionId) + '」' : '', item.message)),
      compatible && (biliBlocked || (guideState.active && guideState.returnScreen)) && h('div', { style: { ...card, borderColor: '#8ab4f8' } },
        h('strong', null, biliBlocked ? (targetIssue ? 'B站自动刷和屏幕感知选中了同一间会话' : '为 B站自动刷选择专用会话') : '返回后检查并启用屏幕感知'),
        biliBlocked && h('ol', null,
          h('li', null, '打开“刷B站 → 日常”。', instruction),
          h('li', null, '等待顶部显示“自动刷会话：已保存”，再点“返回屏幕感知”。')),
        h('p', { style: muted }, '已勾选 ' + chosen.length + ' 间屏幕会话。点击“检查并继续启用”会重新核对 B站实际使用的目标。'),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          biliBlocked && h('button', { style: control, disabled: !!action, onClick: startBiliGuide }, '带我设置 B站目标会话'),
          h('button', { style: control, disabled: !!action || conflict || !chosen.length, onClick: retryEnable }, '我已设置好，检查并继续启用'))),
      message && h('p', { className: 'fc-feedback', role: 'status' }, message),
      !compatible && h('div', null, h('p', null, data ? '屏幕感知接口版本不匹配，请重新加载插件并刷新设置页。' : error ? '请重新加载插件后重试。' : '正在读取屏幕设置…'), h('button', { style: control, disabled: !!action, onClick: reload }, '重新读取屏幕设置')),
      compatible && h('div', null,
        h('div', { style: card },
          h('strong', null, action === 'config' ? '正在保存屏幕设置…' : data.config.enabled ? '屏幕感知已启用' : '屏幕感知已暂停'),
          !biliBlocked && !data.config.enabled && data.config.sessions.length > 0 && h('p', { role: 'status' }, '已选择会话，总开关仍关闭。勾选“启用按需屏幕感知”后会立即保存；保存成功后 AI 才能调用截图工具。'),
          h('p', { style: muted }, '采集范围：Mac 主显示器（包含该屏幕上可见的窗口）。'),
          status.message && h('p', null, status.message),
          status.supported === false && h('p', { role: 'alert' }, '当前系统暂不支持本版屏幕采集。'),
          status.supported !== false && status.available === false && h('p', { role: 'alert' }, 'AI 查看屏幕的工具能力暂不可用；本机预览仍可使用。是否支持图片会在实际调用时按所选会话的模型检查。'),
          h('label', { className: 'fc-choice' }, h('input', { type: 'checkbox', checked: data.config.enabled, disabled: !!action || dirty || conflict || status.supported === false, onChange: e => edit({ enabled: e.target.checked }) }), ' 启用按需屏幕感知'),
          h('p', { style: muted }, companion?.status === 'active' ? '首次截图需要 macOS 的屏幕录制权限。可以直接为陪伴主对话开启按需查看。' : '首次截图需要在 macOS 系统设置中授予屏幕录制权限。启用后可选择允许访问的会话。'),
          status.supported && !permissionsAvailable && h('p', { role: 'status' }, runtimeUpgradeMessage),
          status.supported && h('button', { style: control, disabled: !!action || !permissionsAvailable, onClick: openPermissions }, action === 'permissions' ? '正在打开系统设置…' : '打开 Mac 屏幕录制设置')),
        companion?.status === 'active' && h('label', { className: 'fc-choice' },
          h('input', { type: 'checkbox', checked: !!status.homeScope && data.config.companionScope === status.homeScope,
            disabled: !status.homeScope || status.supported === false || !!action || dirty || conflict, onChange: e => edit(e.target.checked
              ? { enabled: data.config.enabled || !data.config.sessions.length, companionScope: status.homeScope } : { companionScope: '' }) }), '允许小肥鱼在主对话中按需查看屏幕'),
        h('h3', null, companion?.status === 'active' ? '其他单独授权的会话' : '允许查看屏幕的会话'),
        h('p', { style: muted }, '建议选择专用本机会话。仅允许明确勾选的会话在本机用户发起的当前轮次查看；B站、QQ、后台任务和子代理不继承此权限。启用时和每次截图前后会核对平台路由，已绑定 QQ 或 B站任务的会话不能使用屏幕感知。'),
        !sessionMap.size && h('p', null, '暂时没有可选择的会话，请先在 DSH 中创建会话。'),
        ...[...sessionMap.values()].filter(s => s.nativeId !== companion?.nativeId || !s.nativeId || data.config.sessions.includes(s.id)).map(session => h('label', { key: session.id, className: 'fc-choice' },
          h('input', { type: 'checkbox', checked: data.config.sessions.includes(session.id), disabled: !!action || dirty || conflict || (!!session.ambiguous || !!session.parentId || session.origin === 'subagent' || session.available === false) && !data.config.sessions.includes(session.id),
            onChange: e => edit({ sessions: e.target.checked ? [...editor.config.sessions, session.id] : editor.config.sessions.filter(id => id !== session.id) }) }), ' ', session.title || session.id,
          h('div', { style: { ...muted, marginLeft: 22 } }, session.workspace || '未分组', ' · ', session.id, session.parentId || session.origin === 'subagent' ? ' · 子代理会话不能使用屏幕工具' : ''))),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, margin: '16px 0' } },
          dirty && h('button', { style: control, disabled: !!action || conflict, onClick: () => request('config') }, action === 'config' ? '正在保存…' : '重试保存屏幕设置'),
          h('button', { style: control, disabled: !!action, onClick: reload }, dirty ? '放弃屏幕草稿并重新读取' : '刷新屏幕设置'),
          h('button', { style: control, className: 'fc-danger', disabled: action === 'pause', onClick: () => request('pause') }, action === 'pause' ? '正在暂停…' : '立即暂停')),
        dirty && h('p', { style: muted }, action === 'config' ? '正在即时保存，请等待成功提示。开关和会话勾选显示当前已保存的状态。' : '上次修改尚未保存，开关和会话勾选显示当前已保存的状态。请重试保存，或放弃修改并重新读取；立即暂停仍可使用。'),
        conflict && h('p', { role: 'alert' }, '屏幕设置已在其他页面更新。你的草稿已保留，请重新读取后核对再保存。'),
        h('h3', null, '截图预览'),
        h('p', { style: muted }, '这里的预览只显示在本机，不调用模型。AI 在授权会话中查看时，截图会发送到该会话选择的模型服务，并可能作为 DSH 会话附件保留。日后把该会话接到 QQ 或 B站前，请先清理会话历史。本功能不主动调用长期记忆写入；其他记忆插件是否处理会话历史，取决于其设置。'),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
          h('button', { style: control, className: 'fc-primary', disabled: !!action || !!status.busy || dirty || !data.config.enabled || !status.supported, onClick: () => request('capture') }, action === 'capture' || status.busy ? '正在采集…' : '立即截图预览'),
          h('button', { style: control, disabled: !!action || !capture, onClick: showPreview }, '查看最近截图'),
          preview && h('button', { style: control, onClick: () => setPreview(null) }, '隐藏预览')),
        status.lastError && h('p', { role: 'alert' }, '最近采集失败：' + status.lastError),
        capture && h('p', { style: muted }, '最近采集：' + new Date(capture.capturedAt).toLocaleString(), ' · ', capture.width, ' × ', capture.height, ' · ', Math.ceil(capture.bytes / 1024), ' KB · ', capture.delivery === 'model' ? '已生成模型图片附件' : '仅本机预览', capture.sessionId ? ' · ' + (sessionMap.get(capture.sessionId)?.title || capture.sessionId) : ''),
        preview?.dataUrl && h('img', { src: preview.dataUrl, alt: '最近一次屏幕截图预览', style: { display: 'block', maxWidth: '100%', maxHeight: 600, objectFit: 'contain', marginTop: 12, borderRadius: 8, border: card.border } })));
  }
  // A display guard, not an authorization boundary: the store independently
  // rechecks the payload, review status and revisions on every mutation.
  function eventMemoryReviewState(row) {
    const payload = row?.payload, invalid = { valid: false, version: payload?.version ?? null, unsafe: true, roles: new Map(), dependencies: [] };
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return invalid;
    const v19 = payload.version === 19;
    if (Object.hasOwn(payload, 'version') && !v19) return invalid;
    const facetNames = ['date', 'time', 'notification', 'conditions', 'roles', 'references'];
    const edgeKinds = ['reference', 'qualification', 'correction', 'adoption'];
    const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
    const ids = (value, allowed, nonempty = false) => Array.isArray(value) && value.length <= 64
      && (!nonempty || value.length > 0) && new Set(value).size === value.length
      && [...value].every(id => typeof id === 'string' && allowed.has(id));
    const keys = ['kind', 'anchorIds', 'memberIds', 'facets'];
    if (v19) keys.push('version', 'assertionIds', 'contextIds', 'uncertainIds', 'dependencies');
    if (!exact(payload, keys) || !['event', 'standalone'].includes(payload.kind) || payload.kind !== row.kind
      || !Array.isArray(row.clauses) || !row.clauses.length || row.clauses.length > 64) return invalid;
    const clauses = new Map();
    for (const clause of row.clauses) {
      if (!clause || typeof clause.id !== 'string' || clauses.has(clause.id) || typeof clause.quote !== 'string' || !clause.quote
        || (v19 && !/^ec_[a-f0-9]{64}$/u.test(clause.id))) return invalid;
      clauses.set(clause.id, clause);
    }
    if (!ids(payload.memberIds, clauses, true) || payload.memberIds.length !== clauses.size
      || !ids(payload.anchorIds, clauses, true) || !exact(payload.facets, facetNames)) return invalid;
    if (!v19) return facetNames.every(name => ids(payload.facets[name], clauses))
      ? { valid: true, version: 18, unsafe: false, roles: new Map(), dependencies: [] } : invalid;
    if (![payload.assertionIds, payload.contextIds, payload.uncertainIds].every(value => ids(value, clauses))) return invalid;
    const union = [...payload.assertionIds, ...payload.contextIds, ...payload.uncertainIds], roots = new Set([...payload.assertionIds, ...payload.uncertainIds]);
    const assertions = new Set(payload.assertionIds);
    if (!roots.size || union.length !== clauses.size || new Set(union).size !== clauses.size
      || !ids(payload.anchorIds, roots, true) || !facetNames.every(name => ids(payload.facets[name], assertions))
      || !Array.isArray(payload.dependencies) || payload.dependencies.length > 128) return invalid;
    const seen = new Set(), outgoing = new Map();
    for (const edge of payload.dependencies) {
      if (!exact(edge, ['fromId', 'toId', 'kind']) || !clauses.has(edge.fromId) || !clauses.has(edge.toId)
        || edge.fromId === edge.toId || !edgeKinds.includes(edge.kind)) return invalid;
      const key = JSON.stringify([edge.fromId, edge.toId, edge.kind]);
      if (seen.has(key)) return invalid;
      seen.add(key); if (!outgoing.has(edge.fromId)) outgoing.set(edge.fromId, []);
      outgoing.get(edge.fromId).push(edge.toId);
    }
    const reached = new Set(roots), queue = [...roots];
    for (let i = 0; i < queue.length; i++) for (const id of outgoing.get(queue[i]) || []) {
      if (!reached.has(id)) { reached.add(id); queue.push(id); }
    }
    if (payload.contextIds.some(id => !reached.has(id))) return invalid;
    return { valid: true, version: 19,
      unsafe: payload.uncertainIds.length > 0 || payload.dependencies.some(edge => edge.kind === 'adoption'),
      roles: new Map([...payload.assertionIds.map(id => [id, '用户陈述']), ...payload.contextIds.map(id => [id, '关联上下文']),
        ...payload.uncertainIds.map(id => [id, '待核实'])]), dependencies: payload.dependencies };
  }
  function eventCandidateAcceptable(row) {
    const review = eventMemoryReviewState(row);
    return row.status === 'pending' && review.valid && !review.unsafe && (review.version === 18 || row.auditCode === 'COMPLETE');
  }
  const manualFacets = { date: '日期', time: '活动时间', notification: '通知与提醒', conditions: '必要条件及状态', roles: '人员职责', references: '引用与范围限定' };
  const manualPurposes = { asserted: '确认的陈述', context_only: '参考内容', uncertain: '待核实', legacy_unclassified: '旧版未分区原话，仅供替代目标核对' };
  const manualEdges = { reference: '指代', qualification: '限定范围', correction: '更正', adoption: '采用引文（保持保护）' };
  const manualExclusions = { unrelated: '与本次事项无关', duplicate: '重复', incorrect: '不正确', superseded: '该状态已被后来原话更新', retain_separately: '在明确保留的原事件中单独保留' };
  const manualStatuses = { draft: '尚未完成归组', ready: '待人工批准', quarantined: '受保护，不能批准', approved: '已批准', dismissed: '已放弃', invalidated: '来源已失效' };
  const manualClone = value => structuredClone(value);
  const manualBlankPlan = draft => ({ outputs: [], exclusions: [],
    eventActions: draft.inputs.filter(row => row.type === 'event').map(row => ({ id: row.id, expectedRevision: row.revision, mode: '', outputKeys: [] })),
    candidateActions: draft.inputs.filter(row => row.type === 'candidate').map(row => ({ id: row.id, expectedRevision: row.revision, mode: '' })) });
  function manualUnassigned(draft, plan) {
    const owners = new Set(), members = new Set(), excluded = new Set(plan.exclusions.map(row => row.clauseId));
    for (const output of plan.outputs) {
      output.payload.memberIds.forEach(id => members.add(id));
      [...output.payload.assertionIds, ...output.payload.uncertainIds].forEach(id => owners.add(id));
    }
    for (const action of plan.eventActions.filter(row => row.mode === 'retain')) {
      const payload = draft.inputs.find(row => row.type === 'event' && row.id === action.id)?.payload;
      if (payload?.version !== 19) continue;
      payload.memberIds.forEach(id => members.add(id));
      [...payload.assertionIds, ...payload.uncertainIds].forEach(id => owners.add(id));
    }
    return draft.evidence.filter(row => row.purpose !== 'legacy_unclassified' && !excluded.has(row.id)
      && !(row.purpose === 'context_only' ? members : owners).has(row.id));
  }
  function manualPlanProblem(draft, plan) {
    if (!plan.outputs.length || plan.outputs.length > 8) return '请建立 1–8 个输出，并逐一选择原话归属。';
    for (const output of plan.outputs) {
      if (![null, 'open', 'done', 'cancelled'].includes(output.taskStatus) || output.payload.kind === 'standalone' && output.taskStatus !== null) return '请明确选择每个输出的类型与任务状态；独立事实不设任务状态。';
      const clauses = draft.evidence.filter(row => output.payload.memberIds.includes(row.id));
      if (!eventMemoryReviewState({ kind: output.payload.kind, payload: output.payload, clauses }).valid) return '请补齐主体原话、字段和依赖；关联上下文须能从所属陈述沿关系到达。';
      if (output.payload.assertionIds.some(id => draft.evidence.find(row => row.id === id)?.purpose !== 'asserted')
        || output.payload.uncertainIds.some(id => draft.evidence.find(row => row.id === id)?.purpose !== 'uncertain')
        || output.payload.contextIds.some(id => !['asserted', 'context_only'].includes(draft.evidence.find(row => row.id === id)?.purpose))) return '原话用途不可改变。';
    }
    for (const action of plan.eventActions) {
      const targets = plan.outputs.filter(row => row.targetEventId === action.id), keys = action.outputKeys;
      const legacy = draft.inputs.find(row => row.id === action.id)?.payload?.version !== 19;
      if (!['retain', 'revise', 'replace'].includes(action.mode) || legacy && action.mode !== 'replace'
        || keys.some(key => !plan.outputs.some(output => output.key === key))
        || action.mode === 'retain' && (keys.length || targets.length)
        || action.mode === 'revise' && (keys.length !== 1 || targets.length !== 1 || targets[0].key !== keys[0])
        || action.mode === 'replace' && (!keys.length || targets.length)) return '请明确每个原事件的保留、修订或替代关系，并核对对应输出。';
    }
    if (plan.candidateActions.some(row => !['retain', 'dismiss'].includes(row.mode))) return '请选择每个候选保留或忽略；引用候选不会自动批准它。';
    for (const exclusion of plan.exclusions) {
      const owned = plan.outputs.some(row => [...row.payload.assertionIds, ...row.payload.uncertainIds].includes(exclusion.clauseId));
      const assigned = plan.outputs.some(row => row.payload.memberIds.includes(exclusion.clauseId));
      const retained = plan.eventActions.some(action => action.mode === 'retain' && (() => {
        const payload = draft.inputs.find(row => row.id === action.id)?.payload;
        return [...(payload?.assertionIds || []), ...(payload?.uncertainIds || [])].includes(exclusion.clauseId);
      })());
      if (!manualExclusions[exclusion.reason] || (exclusion.reason === 'retain_separately' ? !retained || owned : assigned)) return '排除原话与输出归属冲突，请核对排除原因。';
    }
    return manualUnassigned(draft, plan).length ? '仍有原话未归属或明确排除，不能预览。' : '';
  }
  function ManualEventEditPanel({ active, spaceId, baseRevision, disabled, sessions = [], candidates = [], events = [], onChanged }) {
    const [expanded, setExpanded] = React.useState(false), [creating, setCreating] = React.useState(false);
    const [selected, setSelected] = React.useState([]), [sources, setSources] = React.useState([]);
    const [listing, setListing] = React.useState(null), [offset, setOffset] = React.useState(0), [status, setStatus] = React.useState('all');
    const [draft, setDraft] = React.useState(null), [plan, setPlan] = React.useState(null), [preview, setPreview] = React.useState(null);
    const [busy, setBusy] = React.useState(false), [error, setError] = React.useState(''), [message, setMessage] = React.useState('');
    const [conflict, setConflict] = React.useState(false), [conflictCopy, setConflictCopy] = React.useState(null);
    const [discard, setDiscard] = React.useState(false), [refresh, setRefresh] = React.useState(0);
    const alive = React.useRef(true), generation = React.useRef(0), inFlight = React.useRef(false), requestId = React.useRef(null), configVersion = React.useRef(baseRevision);
    React.useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; }; }, []);
    const current = token => alive.current && token === generation.current;
    const request = (path, body = {}) => json('/fish-console/memory/events/edits/' + path, { space: spaceId, baseRevision, ...body });
    React.useEffect(() => {
      generation.current++; setPreview(null);
      return () => { generation.current++; };
    }, [active, spaceId, baseRevision]);
    React.useEffect(() => {
      setDraft(null); setPlan(null); setListing(null); setSelected([]); setSources([]); setCreating(false); setConflict(false); setConflictCopy(null); setError(''); requestId.current = null;
    }, [spaceId]);
    React.useEffect(() => {
      if (configVersion.current !== baseRevision) { configVersion.current = baseRevision; if (draft) setConflict(true); }
    }, [baseRevision]);
    React.useEffect(() => {
      if (!active || !expanded) return;
      const token = generation.current; let stopped = false;
      request('list', { status, limit: 10, offset }).then(value => {
        if (stopped || !current(token)) return;
        if (!Array.isArray(value.drafts) || !Number.isSafeInteger(value.total) || value.baseRevision !== baseRevision) throw serviceError('人工草案列表响应无效。');
        if (!value.drafts.length && offset && offset >= value.total) { setOffset(Math.max(0, Math.floor((value.total - 1) / 10) * 10)); return; }
        setListing(value);
      }).catch(e => { if (!stopped && current(token)) setError(e.message); });
      return () => { stopped = true; };
    }, [active, expanded, spaceId, baseRevision, status, offset, refresh]);
    const editable = draft && ['draft', 'ready', 'quarantined'].includes(draft.status);
    const locked = disabled || busy || !active, frozen = locked || conflict || !editable;
    const dirty = !!draft && !!plan && JSON.stringify(plan) !== JSON.stringify(draft.plan || manualBlankPlan(draft));
    const guards = draft?.initialGuards || [], guarded = guards.length > 0 || draft?.status === 'quarantined';
    const problem = draft && plan ? manualPlanProblem(draft, plan) : '';
    const quote = id => draft?.evidence.find(row => row.id === id)?.quote || id;
    const outputName = key => '输出 ' + (plan.outputs.findIndex(row => row.key === key) + 1);
    const select = (label, value, options, change, isDisabled = frozen, displayLabel = label) => h('label', { className: 'fc-field' }, displayLabel,
      h('select', { 'aria-label': label, value: value ?? '', disabled: isDisabled, onChange: e => change(e.target.value) },
        ...options.map(([value, label]) => h('option', { key: value, value }, label))));
    function acceptDraft(value, preserveConflict = false) {
      const next = value.draft;
      if (value.baseRevision !== baseRevision || !next || typeof next.id !== 'string' || !Number.isSafeInteger(next.revision)
        || !Array.isArray(next.inputs) || !Array.isArray(next.evidence) || !Array.isArray(next.initialGuards)
        || !Object.hasOwn(manualStatuses, next.status)) throw serviceError('人工草案响应无效，请重新读取核对。');
      if (preserveConflict && plan) setConflictCopy({ evidence: manualClone(draft.evidence), plan: manualClone(plan) });
      const ordered = { ...next, evidence: [...next.evidence].sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt)) || String(a.sourceId).localeCompare(String(b.sourceId)) || a.start - b.start) };
      setDraft(ordered); setPlan(manualClone(next.plan || manualBlankPlan(next))); setPreview(null); setConflict(false); setDiscard(false);
    }
    async function act(path, body, receive) {
      if (locked || inFlight.current || !expanded) return;
      const token = generation.current; inFlight.current = true; setBusy(true); setError(''); setMessage('');
      try {
        const value = await request(path, body);
        if (!current(token)) return;
        if (value.draft && body.id && (value.draft.id !== body.id
          || path === 'revise' && ![body.expectedRevision, body.expectedRevision + 1].includes(value.draft.revision)
          || path === 'review' && (value.draft.revision !== body.expectedRevision + 1 || value.draft.status !== (body.decision === 'approve' ? 'approved' : 'dismissed')))) {
          throw Object.assign(serviceError('返回的草案身份或版本不一致，请重新读取核对。'), { status: 409 });
        }
        receive(value); setRefresh(value => value + 1);
      } catch (e) {
        if (current(token)) {
          setError(e.message || '人工草案操作未完成。'); setPreview(null);
          if ([403, 404, 409].includes(e.status) && draft) setConflict(true);
        }
      } finally { inFlight.current = false; if (alive.current) setBusy(false); }
    }
    function edit(change) {
      if (frozen || inFlight.current) return;
      setPlan(previous => change(manualClone(previous))); setPreview(null); setDiscard(false);
    }
    function updateOutput(key, change) { edit(value => { const index = value.outputs.findIndex(row => row.key === key); value.outputs[index] = change(value.outputs[index]); return value; }); }
    function membership(key, clause, mode) {
      updateOutput(key, output => {
        const payload = output.payload, id = clause.id;
        if (mode === 'owner' && !['asserted', 'uncertain'].includes(clause.purpose) || mode === 'context' && !['asserted', 'context_only'].includes(clause.purpose)) return output;
        for (const field of ['memberIds', 'assertionIds', 'contextIds', 'uncertainIds', 'anchorIds']) payload[field] = payload[field].filter(value => value !== id);
        for (const field of Object.keys(manualFacets)) payload.facets[field] = payload.facets[field].filter(value => value !== id);
        if (mode) {
          payload.memberIds.push(id); payload[mode === 'context' ? 'contextIds' : clause.purpose === 'uncertain' ? 'uncertainIds' : 'assertionIds'].push(id);
        } else payload.dependencies = payload.dependencies.filter(edge => edge.fromId !== id && edge.toId !== id);
        return output;
      });
    }
    const toggleId = (key, field, id, checked, facet = false) => updateOutput(key, output => {
      const target = facet ? output.payload.facets : output.payload;
      target[field] = checked ? [...new Set([...target[field], id])] : target[field].filter(value => value !== id); return output;
    });
    const evidence = clause => h('div', { key: clause.id, 'data-manual-evidence': clause.id },
      h('span', { className: 'fc-badge' }, manualPurposes[clause.purpose] || '用途不可用'),
      h('blockquote', { className: 'fc-memory-evidence' }, clause.quote),
      h('p', { className: 'fc-memory-meta' }, clause.origin === 'manual' ? '人工录入' : '原生会话', ' · ', clause.speaker, ' · 会话 ', clause.sessionId,
        ' · ', clause.origin === 'manual' ? '录入时间 ' : '记录时间 ', clause.enteredAt || clause.recordedAt,
        ' · 来源 ', clause.sourceId, ' / ', clause.sourceMessageId, ' · 来源版本 ', clause.sourceRevision, ' · 原话版本 ', clause.revision,
        ' · 范围 ', clause.start, '–', clause.end, ' · 原话 ', clause.id));
    const inputRows = [...candidates.filter(row => ['pending', 'quarantined'].includes(row.status)).map(row => ({ ...row, type: 'candidate' })),
      ...events.filter(row => row.status === 'active').map(row => ({ ...row, type: 'event' }))];
    const sourceSize = sources.reduce((sum, row) => sum + row.text.length, 0);
    const canStart = (selected.length || sources.length) && selected.length <= 8 && sourceSize <= 6000
      && sources.every(row => row.text.trim() && ['statement', 'reference', 'uncertain'].includes(row.disposition) && sessions.some(session => session.id === row.sessionId));
    const resetStartKey = () => { requestId.current = null; };
    function start() {
      if (!canStart || locked) return;
      requestId.current ||= 'manual_' + crypto.randomUUID();
      act('start', { requestId: requestId.current, inputs: selected.map(({ type, id, revision }) => ({ type, id, expectedRevision: revision })), newSources: sources }, value => {
        acceptDraft(value); setCreating(false); setSelected([]); setSources([]); resetStartKey(); setMessage('人工草案已保存，尚未参与召回。');
      });
    }
    function previewDraft() {
      if (frozen || dirty || problem) return;
      setPreview(null);
      act('preview', { id: draft.id, expectedRevision: draft.revision }, value => {
        const next = value.preview, effects = next?.effects;
        const same = (left, right) => JSON.stringify([...left].sort((a, b) => a.id.localeCompare(b.id))) === JSON.stringify([...right].sort((a, b) => a.id.localeCompare(b.id)));
        if (value.baseRevision !== baseRevision || next?.id !== draft.id || next?.revision !== draft.revision || next.status !== draft.status
          || !/^[a-f0-9]{64}$/u.test(next.impactHash) || !Array.isArray(next.guards) || guards.some(guard => !next.guards.includes(guard))
          || !Array.isArray(effects?.outputs) || effects.outputs.length !== plan.outputs.length || new Set(effects.outputs.map(row => row.key)).size !== plan.outputs.length
          || effects.outputs.some(row => { const wanted = plan.outputs.find(output => output.key === row.key); return !wanted || typeof row.eventId !== 'string'
            || row.kind !== wanted.payload.kind || row.taskStatus !== wanted.taskStatus || !Number.isSafeInteger(row.revision) || row.revision < 1
            || wanted.targetEventId && row.eventId !== wanted.targetEventId; })
          || !Array.isArray(effects.events) || !Array.isArray(effects.candidates) || !same(effects.events, plan.eventActions) || !same(effects.candidates, plan.candidateActions)) throw serviceError('影响预览与草案不一致，请重新读取核对。');
        setPreview({ ...next, token: generation.current });
      });
    }
    function review(decision) {
      if (frozen || decision === 'dismiss' && !discard || decision === 'approve' && (guarded || dirty || problem || !preview || !current(preview.token) || preview.status !== 'ready' || preview.guards.length)) return;
      const body = { id: draft.id, expectedRevision: draft.revision, decision, ...(decision === 'approve' ? { impactHash: preview.impactHash } : {}) };
      setPreview(null);
      act('review', body, value => { acceptDraft(value); onChanged?.(); setMessage(decision === 'approve' ? '草案已明确批准，正式事件已更新。' : '草案已放弃，没有新增正式记忆。'); });
    }
    const summaryOf = (value, clauses) => h('div', null, ...value.outputs.map((output, index) => h('div', { key: output.key, className: 'fc-card' },
      h('strong', null, '输出 ', index + 1, ' · ', output.payload.kind === 'standalone' ? '独立事实' : '事件', ' · ', output.targetEventId ? '修订 ' + output.targetEventId : '新建'),
      h('p', null, '任务状态：', ({ open: '未完成', done: '已完成', cancelled: '已取消' })[output.taskStatus] || '不设任务状态'),
      ...clauses.filter(clause => output.payload.memberIds.includes(clause.id)).map(clause => h('div', { key: clause.id },
        h('span', { className: 'fc-badge' }, output.payload.contextIds.includes(clause.id) ? '关联上下文' : output.payload.uncertainIds.includes(clause.id) ? '待核实' : '所属陈述', output.payload.anchorIds.includes(clause.id) ? ' · 主体' : '', clause.origin === 'manual' ? ' · 人工录入' : ' · 会话原话'),
        h('blockquote', { className: 'fc-memory-evidence' }, clause.quote))))));
    if (!active) return null;
    return h('details', { open: expanded, 'data-manual-edits': true, onToggle: e => {
      if (e.target !== e.currentTarget) return;
      if (!e.target.open) { generation.current++; setPreview(null); } setExpanded(e.target.open);
    } }, h('summary', null, '人工记忆与证据归组'),
      h('p', { style: muted }, '人工来源和既有原话共同归组。保存草案不参与召回；完整预览后明确批准才生效。原话用途与初始保护创建后不可修改。'),
      error && h('p', { role: 'alert' }, error), message && h('p', { role: 'status' }, message),
      h('div', { className: 'fc-actions' },
        h('button', { disabled: locked || !!draft, onClick: () => { setCreating(true); setError(''); } }, '新增人工记忆 / 引用证据重新归组'),
        h('button', { disabled: locked, onClick: () => setRefresh(value => value + 1) }, '刷新人工草案列表')),
      creating && h('div', { className: 'fc-card', 'data-manual-create': true }, h('h4', null, '选择来源'),
        h('p', { style: muted }, '可引用当前页候选和生效事件；其他页可在外层翻页后继续选择，最多 8 个输入。只提交稳定引用，不复制候选摘要。'),
        ...inputRows.map(row => h('label', { key: row.type + row.id, className: 'fc-choice' },
          h('input', { type: 'checkbox', 'aria-label': '引用 ' + row.type + ' ' + row.id, disabled: locked,
            checked: selected.some(item => item.type === row.type && item.id === row.id), onChange: e => {
              resetStartKey(); setSelected(previous => e.target.checked ? [...previous.filter(item => item.type !== row.type || item.id !== row.id), row] : previous.filter(item => item.type !== row.type || item.id !== row.id));
            } }), row.type === 'event' ? '正式事件' : '候选', ' · ', row.clauses?.[0]?.quote || row.id, ' · 版本 ', row.revision)),
        selected.length > 0 && h('div', null, h('p', null, '已选 ', selected.length, ' / 8 个输入'), ...selected.map(row => h('div', { key: row.type + row.id, className: 'fc-actions' },
          h('span', null, row.type === 'event' ? '事件 ' : '候选 ', row.id, ' · 版本 ', row.revision),
          h('button', { disabled: locked, onClick: () => { resetStartKey(); setSelected(value => value.filter(item => item.id !== row.id || item.type !== row.type)); } }, '移除引用 ' + row.id)))),
        ...sources.map((source, index) => h('div', { key: source.clientKey, className: 'fc-card' }, h('h4', null, '人工文本 ', index + 1),
          select('文本 ' + (index + 1) + ' 授权会话', source.sessionId, [['', '请选择当前空间会话'], ...sessions.map(row => [row.id, row.title || row.id])], value => { resetStartKey(); setSources(rows => rows.map(row => row.clientKey === source.clientKey ? { ...row, sessionId: value } : row)); }, locked),
          select('文本 ' + (index + 1) + ' 用途', source.disposition, [['', '请明确选择用途'], ['statement', '人工确认的事实'], ['reference', '参考内容'], ['uncertain', '待核实']], value => { resetStartKey(); setSources(rows => rows.map(row => row.clientKey === source.clientKey ? { ...row, disposition: value } : row)); }, locked),
          h('label', { className: 'fc-field' }, '完整原话', h('textarea', { 'aria-label': '文本 ' + (index + 1) + ' 完整原话', value: source.text, disabled: locked, maxLength: 6000,
            onChange: e => { resetStartKey(); setSources(rows => rows.map(row => row.clientKey === source.clientKey ? { ...row, text: e.target.value } : row)); } })),
          h('button', { disabled: locked, onClick: () => { resetStartKey(); setSources(rows => rows.filter(row => row.clientKey !== source.clientKey)); } }, '移除文本 ' + (index + 1)))),
        h('p', { style: muted }, '新增全文 ', sourceSize, ' / 6000 字符；证据总数最多 64 段。超限须明确分批。时间字段仅表示录入时间，发生时间请写在原话中。'),
        !sessions.length && h('p', { role: 'status' }, '当前空间没有可用于人工录入的授权会话。仍可引用已有证据。'),
        h('div', { className: 'fc-actions' },
          h('button', { disabled: locked || sources.length >= 8 || !sessions.length, onClick: () => { resetStartKey(); setSources(rows => [...rows, { clientKey: 'text_' + crypto.randomUUID().replaceAll('-', '').slice(0, 20), sessionId: '', text: '', disposition: '' }]); } }, '添加人工文本'),
          h('button', { className: 'fc-primary', disabled: locked || !canStart, onClick: start }, '创建未批准草案'),
          h('button', { disabled: locked, onClick: () => setCreating(false) }, '收起来源选择'))),
      h('h4', null, '已保存的人工草案'),
      select('人工草案状态', status, [['all', '全部状态'], ...Object.entries(manualStatuses)], value => { setStatus(value); setOffset(0); }, locked),
      listing && !listing.total && h('p', { className: 'fc-empty' }, '当前空间没有人工草案。'),
      ...(listing?.drafts || []).map(row => h('div', { key: row.id, className: 'fc-card', 'data-manual-draft-row': row.id },
        h('strong', null, manualStatuses[row.status] || row.status), h('p', { className: 'fc-memory-meta', title: row.id }, '草案 ', row.id.slice(0, 15), '… · 版本 ', row.revision, ' · ', row.updatedAt),
        h('button', { 'aria-label': '打开草案 ' + row.id, disabled: locked || dirty, onClick: () => act('get', { id: row.id }, value => { acceptDraft(value); setCreating(false); }) }, '打开草案'))),
      listing && h('div', { className: 'fc-actions' },
        h('button', { disabled: locked || !offset, onClick: () => setOffset(value => Math.max(0, value - 10)) }, '人工草案上一页'),
        h('span', null, '共 ', listing.total, ' 条'), h('button', { disabled: locked || offset + listing.drafts.length >= listing.total, onClick: () => setOffset(value => value + 10) }, '人工草案下一页')),
      draft && plan && h('section', { className: 'fc-card', 'data-manual-editor': draft.id },
        h('h4', null, '草案归组 · ', manualStatuses[draft.status]), h('p', { className: 'fc-memory-meta', title: draft.id }, '草案 ', draft.id.slice(0, 15), '… · 版本 ', draft.revision, dirty ? ' · 有未保存的结构修改' : ' · 已读取持久版本'),
        guarded && h('div', { role: 'status', 'data-manual-guards': true }, '初始保护持续生效：只能编辑归组或放弃，不能在这里解除。', h('ul', null, ...guards.map(reason => h('li', { key: reason }, reason)))),
        conflict && h('p', { role: 'alert' }, '版本、来源或权限已变化。本地结构保留，批准已锁定；重新读取后核对，本地副本将保留在下方。'),
        h('div', { className: 'fc-actions' },
          h('button', { disabled: locked || dirty && !conflict, onClick: () => act('get', { id: draft.id }, value => acceptDraft(value, conflict)) }, '重新读取草案并核对'),
          h('button', { disabled: locked || dirty, onClick: () => { setDraft(null); setPlan(null); setPreview(null); setConflictCopy(null); } }, '关闭当前草案')),
        conflictCopy && h('details', null, h('summary', null, '冲突前的本地结构（仅供核对）'), summaryOf(conflictCopy.plan, conflictCopy.evidence)),
        h('details', null, h('summary', null, '完整证据与固定用途 · ' + draft.evidence.length + ' 段'), ...draft.evidence.map(evidence)),
        ...draft.inputs.map(input => h('div', { key: input.type + input.id, className: 'fc-card' },
          h('strong', null, input.type === 'event' ? '原事件处置' : '原候选处置'), h('p', { className: 'fc-memory-meta' }, input.id, ' · 输入版本 ', input.revision, input.stale ? ' · 已变化' : ''),
          input.type === 'event' ? (() => { const action = plan.eventActions.find(row => row.id === input.id); if (!action) return null;
            return h('div', null, select('事件 ' + input.id + ' 处置', action.mode, [['', '请选择处置'], ...(input.payload?.version === 19 ? [['retain', '保留原事件'], ['revise', '以一个输出修订原事件']] : []), ['replace', '由所选输出替代原事件']], mode => edit(value => { const row = value.eventActions.find(row => row.id === input.id); row.mode = mode; row.outputKeys = []; return value; })),
              action.mode && action.mode !== 'retain' && h('div', null, h('p', { style: muted }, '明确选择目标输出。修订还须在对应输出选择同一原事件；替代可选择多个输出。'),
                ...plan.outputs.map(output => h('label', { key: output.key, className: 'fc-choice' }, h('input', { type: 'checkbox', 'aria-label': '事件 ' + input.id + ' 对应 ' + outputName(output.key), disabled: frozen, checked: action.outputKeys.includes(output.key), onChange: e => edit(value => { const row = value.eventActions.find(row => row.id === input.id); row.outputKeys = e.target.checked ? [...row.outputKeys, output.key] : row.outputKeys.filter(key => key !== output.key); return value; }) }), outputName(output.key)))));
          })() : h('div', null,
            input.retainOriginalCandidate && h('p', { style: muted }, '人工纠错会保留原隔离候选和审核意见。'),
            select('候选 ' + input.id + ' 处置', plan.candidateActions.find(row => row.id === input.id)?.mode || '',
              [['', '请选择处置'], ['retain', input.retainOriginalCandidate ? '保留原隔离候选' : '保留待审候选'],
                ...(input.retainOriginalCandidate ? [] : [['dismiss', '批准草案时忽略此候选']])],
              mode => edit(value => { value.candidateActions.find(row => row.id === input.id).mode = mode; return value; }))))),
        ...plan.outputs.map((output, index) => h('div', { key: output.key, className: 'fc-card', 'data-manual-output': output.key },
          h('h4', null, '输出 ', index + 1),
          h('div', { className: 'fc-fields' },
            select('输出 ' + (index + 1) + ' 类型', output.payload.kind, [['', '请选择结构类型'], ['event', '事件'], ['standalone', '独立事实']], kind => updateOutput(output.key, row => ({ ...row, payload: { ...row.payload, kind } }))),
            select('输出 ' + (index + 1) + ' 任务状态', output.taskStatus === null ? 'none' : output.taskStatus, [['', '请选择任务状态'], ['none', '不设任务状态'], ...(output.payload.kind === 'standalone' ? [] : [['open', '未完成'], ['done', '已完成'], ['cancelled', '已取消']])], status => updateOutput(output.key, row => ({ ...row, taskStatus: status === 'none' ? null : status }))),
            select('输出 ' + (index + 1) + ' 写入目标', output.targetEventId || '', [['', '新建独立输出'], ...draft.inputs.filter(row => row.type === 'event' && row.payload?.version === 19).map(row => [row.id, '修订：' + (quote(row.payload.anchorIds[0]) || row.id).slice(0, 60)])], id => updateOutput(output.key, row => ({ ...row, targetEventId: id || null })))),
          h('p', { style: muted }, '逐段选择所属陈述或关联上下文；用途不变。变更归属会清除该段已有主体和字段勾选，请重新核对。'),
          ...draft.evidence.filter(row => row.purpose !== 'legacy_unclassified').map(clause => h('div', { key: clause.id, className: 'fc-manual-member' },
            h('blockquote', { className: 'fc-memory-evidence' }, clause.quote),
            select('输出 ' + (index + 1) + ' 原话 ' + clause.id + ' 归属', output.payload.contextIds.includes(clause.id) ? 'context' : output.payload.memberIds.includes(clause.id) ? 'owner' : '',
              [['', '不属于此输出'], ...(['asserted', 'uncertain'].includes(clause.purpose) ? [['owner', '属于此输出 · ' + manualPurposes[clause.purpose]]] : []), ...(['asserted', 'context_only'].includes(clause.purpose) ? [['context', '仅作关联上下文']] : [])], mode => membership(output.key, clause, mode), frozen, '原话归属 · ' + manualPurposes[clause.purpose]),
            [...output.payload.assertionIds, ...output.payload.uncertainIds].includes(clause.id) && h('label', { className: 'fc-choice' }, h('input', { type: 'checkbox', 'aria-label': '输出 ' + (index + 1) + ' 主体 ' + clause.id, disabled: frozen, checked: output.payload.anchorIds.includes(clause.id), onChange: e => toggleId(output.key, 'anchorIds', clause.id, e.target.checked) }), '主体原话'),
            output.payload.assertionIds.includes(clause.id) && h('div', { className: 'fc-actions' }, ...Object.entries(manualFacets).map(([field, label]) => h('label', { key: field },
              h('input', { type: 'checkbox', 'aria-label': '输出 ' + (index + 1) + ' ' + label + ' ' + clause.id, checked: output.payload.facets[field].includes(clause.id), disabled: frozen, onChange: e => toggleId(output.key, field, clause.id, e.target.checked, true) }), label))))),
          h('h4', null, '依赖关系'), h('p', { style: muted }, '起点依赖目标来理解。每个端点和类型都须明确选择，不自动猜测关系。'),
          ...output.payload.dependencies.map((edge, number) => h('div', { key: number, className: 'fc-card' },
            ...[['fromId', '起点'], ['toId', '目标']].map(([field, label]) => select('输出 ' + (index + 1) + ' 关系 ' + (number + 1) + ' ' + label, edge[field], [['', '请选择完整原话'], ...output.payload.memberIds.map(id => [id, quote(id)])], id => updateOutput(output.key, row => { row.payload.dependencies[number][field] = id; return row; }))),
            select('输出 ' + (index + 1) + ' 关系 ' + (number + 1) + ' 类型', edge.kind, [['', '请选择关系类型'], ...Object.entries(manualEdges)], kind => updateOutput(output.key, row => { row.payload.dependencies[number].kind = kind; return row; })),
            h('button', { disabled: frozen, onClick: () => updateOutput(output.key, row => { row.payload.dependencies.splice(number, 1); return row; }) }, '移除输出 ' + (index + 1) + ' 关系 ' + (number + 1)))),
          h('div', { className: 'fc-actions' }, h('button', { disabled: frozen || output.payload.dependencies.length >= 128 || output.payload.memberIds.length < 2, onClick: () => updateOutput(output.key, row => { row.payload.dependencies.push({ fromId: '', toId: '', kind: '' }); return row; }) }, '输出 ' + (index + 1) + ' 添加依赖'),
            h('button', { disabled: frozen, onClick: () => edit(value => { value.outputs = value.outputs.filter(row => row.key !== output.key); value.eventActions.forEach(row => { row.outputKeys = row.outputKeys.filter(key => key !== output.key); }); return value; }) }, '移除输出 ' + (index + 1))))),
        editable && h('button', { disabled: frozen || plan.outputs.length >= 8, onClick: () => edit(value => { value.outputs.push({ key: 'out_' + crypto.randomUUID().replaceAll('-', '').slice(0, 20), targetEventId: null, taskStatus: '', payload: { version: 19, kind: '', anchorIds: [], memberIds: [], assertionIds: [], contextIds: [], uncertainIds: [], dependencies: [], facets: Object.fromEntries(Object.keys(manualFacets).map(field => [field, []])) } }); return value; }) }, '添加空白输出'),
        editable && h('details', null, h('summary', null, '未采用原话与排除原因 · 未归属 ' + manualUnassigned(draft, plan).length + ' 段'),
          ...draft.evidence.filter(row => row.purpose !== 'legacy_unclassified').map(clause => h('div', { key: clause.id },
            h('blockquote', { className: 'fc-memory-evidence' }, clause.quote),
            select('原话 ' + clause.id + ' 排除原因', plan.exclusions.find(row => row.clauseId === clause.id)?.reason || '', [['', '不排除，按所属输出或保留事件核对'], ...Object.entries(manualExclusions)], reason => edit(value => { value.exclusions = value.exclusions.filter(row => row.clauseId !== clause.id); if (reason) value.exclusions.push({ clauseId: clause.id, reason }); return value; }), frozen, '排除原因')))),
        editable && problem && h('p', { role: 'status' }, problem),
        editable && h('div', { className: 'fc-actions' },
          h('button', { className: 'fc-primary', disabled: frozen || !dirty || !!problem, onClick: () => { if (frozen || !dirty || problem) return; act('revise', { id: draft.id, expectedRevision: draft.revision, ...plan }, value => { acceptDraft(value); setMessage('完整归组已保存，尚未批准。'); }); } }, '保存完整归组'),
          h('button', { disabled: frozen || dirty || !!problem || !draft.plan, onClick: previewDraft }, '预览人工修改影响'),
          h('button', { disabled: locked, onClick: () => { setDiscard(true); setPreview(null); } }, '放弃人工草案')),
        discard && editable && h('div', { className: 'fc-memory-confirm' }, h('p', null, '确认放弃此草案？未批准的人工专属来源将被清理，正式事件不会因放弃而改变。'),
          h('button', { disabled: frozen, onClick: () => review('dismiss') }, '确认放弃人工草案'), h('button', { disabled: locked, onClick: () => setDiscard(false) }, '取消放弃')),
        preview && h('div', { className: 'fc-memory-confirm', 'data-manual-preview': draft.id },
          h('h4', null, '准确影响预览'), summaryOf(plan, draft.evidence),
          ...plan.outputs.map((output, index) => h('details', { key: output.key }, h('summary', null, '输出 ' + (index + 1) + ' 字段、用途与依赖'),
            ...Object.entries(manualFacets).map(([field, label]) => h('div', { key: field }, h('strong', null, label), h('ul', null, ...output.payload.facets[field].map(id => h('li', { key: id }, quote(id)))))),
            ...output.payload.dependencies.map((edge, number) => h('div', { key: number }, h('strong', null, manualEdges[edge.kind]), h('blockquote', { className: 'fc-memory-evidence' }, quote(edge.fromId)), h('p', null, '依赖'), h('blockquote', { className: 'fc-memory-evidence' }, quote(edge.toId)))))),
          h('ul', null, ...preview.effects.outputs.map(row => h('li', { key: row.key }, outputName(row.key), ' → ', row.eventId, ' · 新版本 ', row.revision)),
            ...preview.effects.events.map(row => h('li', { key: row.id }, '原事件 ', row.id, '：', ({ retain: '保留', revise: '修订', replace: '替代' })[row.mode], row.outputKeys.length ? ' → ' + row.outputKeys.map(outputName).join('、') : '')),
            ...preview.effects.candidates.map(row => h('li', { key: row.id }, '候选 ', row.id, row.mode === 'dismiss' ? '：忽略' : '：保留待审')),
            ...plan.exclusions.map(row => h('li', { key: row.clauseId }, manualExclusions[row.reason], '：', quote(row.clauseId)))),
          !guarded && !preview.guards.length && preview.status === 'ready' ? h('button', { className: 'fc-primary', disabled: frozen || dirty || !!problem, onClick: () => review('approve') }, '确认批准以上修改') : h('p', { role: 'status' }, '此草案仍有保护，不能批准。'),
          h('button', { disabled: locked, onClick: () => setPreview(null) }, '取消本次预览'))));
  }
  function EventMemoryPanel({ active, spaceId, baseRevision, disabled, reload, onChanged, sessions = [] }) {
    const [open, setOpen] = React.useState(false), [data, setData] = React.useState(null);
    const [loading, setLoading] = React.useState(false), [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState(''), [message, setMessage] = React.useState('');
    const [candidateOffset, setCandidateOffset] = React.useState(0), [eventOffset, setEventOffset] = React.useState(0);
    const [eventStatus, setEventStatus] = React.useState('active'), [version, setVersion] = React.useState(0);
    const [replacement, setReplacement] = React.useState(''), [preview, setPreview] = React.useState(null), [history, setHistory] = React.useState(null);
    const [auditDetail, setAuditDetail] = React.useState(null);
    const [sourcePreview, setSourcePreview] = React.useState(null);
    const [structureDraft, setStructureDraft] = React.useState(null);
    const alive = React.useRef(true), generation = React.useRef(0), inFlight = React.useRef(false);
    React.useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; }; }, []);
    const current = token => alive.current && token === generation.current;
    const request = (path, body = {}) => json('/fish-console/memory/events' + path, { space: spaceId, baseRevision, ...body });
    React.useEffect(() => {
      const token = ++generation.current; setData(null); setPreview(null); setSourcePreview(null); setStructureDraft(null); setHistory(null); setAuditDetail(null); setReplacement(''); setError('');
      if (!active || !open) { setLoading(false); return; }
      setLoading(true);
      Promise.all([request('/candidates', { status: 'all', limit: 20, offset: candidateOffset }),
        request('', { status: eventStatus, includeCompleted: true, limit: 20, offset: eventOffset }), request('/jobs', { limit: 10 })])
        .then(([candidates, events, jobs]) => {
          if (!current(token)) return;
          if (![candidates, events].every(value => Array.isArray(value.items) && Number.isSafeInteger(value.total)) || !Array.isArray(jobs.jobs)) throw serviceError('事件记忆响应无效，请刷新重试。');
          if (!candidates.items.length && candidateOffset && candidateOffset >= candidates.total) { setCandidateOffset(Math.max(0, Math.floor((candidates.total - 1) / 20) * 20)); return; }
          if (!events.items.length && eventOffset && eventOffset >= events.total) { setEventOffset(Math.max(0, Math.floor((events.total - 1) / 20) * 20)); return; }
          setData({ candidates, events, jobs: jobs.jobs });
        }).catch(e => { if (current(token)) setError(e.message || '事件记忆读取失败'); })
        .finally(() => { if (current(token)) setLoading(false); });
      return () => { generation.current++; };
    }, [active, open, candidateOffset, eventOffset, eventStatus, version, reload, spaceId, baseRevision]);
    async function operate(path, body, success, receive) {
      if (disabled || inFlight.current || structureDraft || !active || !open) return;
      const token = generation.current; inFlight.current = true; setBusy(true); setError(''); setMessage('');
      try {
        const value = await request(path, body);
        if (!current(token)) return;
        if (receive) receive(value);
        else { setMessage(success); setVersion(value => value + 1); onChanged?.(); }
      } catch (e) { if (current(token)) setError(e.message || '事件记忆操作失败'); }
      finally { inFlight.current = false; if (alive.current) setBusy(false); }
    }
    const locked = disabled || busy || loading;
    const controlsLocked = locked || !!structureDraft;
    const date = value => value ? new Date(value).toLocaleString() : '未知';
    const statuses = { active: '生效', superseded: '已替换', invalidated: '来源失效', deleted: '已删除', pending: '待确认', quarantined: '待核实' };
    const taskStatuses = { '': '未设任务状态', open: '未完成', done: '已完成', cancelled: '已取消' };
    const facets = { date: '日期', time: '活动时间', notification: '通知与提醒', conditions: '必要条件及状态', roles: '人员职责', references: '引用与范围限定' };
    const dependencyKinds = { reference: '指代', qualification: '限定范围', correction: '更正' };
    const revisable = row => row?.status === 'active' && Number.isSafeInteger(row.revision) && row.revision > 0
      && eventMemoryReviewState(row).valid && !eventMemoryReviewState(row).unsafe;
    const sameIds = (left, right) => Array.isArray(left) && Array.isArray(right)
      && JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
    const structureSignature = payload => JSON.stringify([payload.kind, [...payload.anchorIds].sort(),
      Object.keys(facets).map(facet => [...payload.facets[facet]].sort()),
      (payload.dependencies || []).map(edge => JSON.stringify([edge.fromId, edge.toId, edge.kind])).sort()]);
    function structureProblem(draft) {
      if (!draft || !revisable(draft.original)) return '这条事件暂不能人工修订，请刷新后核对。';
      const original = draft.original.payload, payload = draft.payload;
      if (!sameIds(original.memberIds, payload.memberIds) || original.version !== payload.version
        || (original.version === 19 && ['assertionIds', 'contextIds', 'uncertainIds'].some(key => !sameIds(original[key], payload[key])))) {
        return '来源成员或原话用途发生变化，请刷新后重新编辑。';
      }
      if (!payload.anchorIds?.length) return '至少选择一段主体原话。';
      const review = eventMemoryReviewState({ ...draft.original, kind: payload.kind, payload });
      return review.valid && !review.unsafe ? '' : '请核对字段与依赖：关系不能重复或指向自身，所有关联上下文都须能从用户陈述沿关系到达。';
    }
    function beginStructure(row) {
      if (controlsLocked || inFlight.current || !active || !open || !revisable(row)) return;
      setPreview(null); setSourcePreview(null); setHistory(null); setError(''); setMessage('');
      setStructureDraft({ id: row.id, token: generation.current, original: structuredClone(row), payload: structuredClone(row.payload), conflict: false });
    }
    function editStructure(update) {
      if (locked || inFlight.current || !structureDraft || structureDraft.conflict || !current(structureDraft.token)) return;
      setStructureDraft(previous => ({ ...previous, payload: update(structuredClone(previous.payload)) }));
    }
    async function saveStructure() {
      const draft = structureDraft;
      if (locked || inFlight.current || !active || !open || !draft || draft.conflict || !current(draft.token) || structureProblem(draft)
        || structureSignature(draft.payload) === structureSignature(draft.original.payload)) return;
      const token = generation.current; inFlight.current = true; setBusy(true); setError(''); setMessage('');
      try {
        const value = await request('/revise', { id: draft.id, expectedRevision: draft.original.revision, payload: draft.payload });
        if (!current(token)) return;
        const event = value.event;
        if (value.baseRevision !== baseRevision || event?.id !== draft.id || event.revision !== draft.original.revision + 1 || !revisable(event)
          || structureProblem({ original: draft.original, payload: event.payload }) || structureSignature(event.payload) !== structureSignature(draft.payload)) {
          throw Object.assign(serviceError('保存结果尚未确认，请刷新事件记忆后核对。'), { status: 409 });
        }
        setStructureDraft(null); setMessage('人工结构修订已保存，原版本保留在事件历史中。'); setVersion(value => value + 1); onChanged?.();
      } catch (error) {
        if (current(token)) {
          setError(error.message || '人工结构修订保存失败，草稿已保留。');
          if ([403, 404, 409].includes(error.status)) setStructureDraft(previous => previous ? { ...previous, conflict: true } : null);
        }
      } finally { inFlight.current = false; if (alive.current) setBusy(false); }
    }
    const structureEditor = row => {
      const draft = structureDraft?.id === row.id ? structureDraft : null;
      if (!draft) return null;
      const payload = draft.payload, problem = structureProblem(draft), frozen = locked || draft.conflict;
      const owners = new Set(payload.version === 19 ? draft.original.payload.assertionIds : draft.original.payload.memberIds);
      const ownerClauses = draft.original.clauses.filter(clause => owners.has(clause.id));
      const roles = eventMemoryReviewState(draft.original).roles;
      const choose = (id, checked, facet) => editStructure(value => {
        const ids = facet ? value.facets[facet] : value.anchorIds;
        const next = checked ? [...new Set([...ids, id])] : ids.filter(item => item !== id);
        if (facet) value.facets[facet] = next; else value.anchorIds = next;
        return value;
      });
      const changeEdge = (index, field, value) => editStructure(payload => {
        payload.dependencies[index][field] = value; return payload;
      });
      return h('div', { className: 'fc-memory-confirm', 'data-event-structure-editor': row.id },
        h('strong', null, '人工修订结构'),
        h('p', { style: muted }, '保存后作为人工结构修订写入历史。这里可以调整类型、主体原话、字段归属和依赖关系；原话内容、成员和用途身份保持原样。需要新增原话或重新归组时，请使用人工记忆与证据归组。'),
        h('label', { className: 'fc-field' }, '记忆结构类型', h('select', { 'aria-label': '记忆结构类型', value: payload.kind, disabled: frozen,
          onChange: e => editStructure(value => ({ ...value, kind: e.target.value })) },
          h('option', { value: 'event' }, '事件'), h('option', { value: 'standalone' }, '独立事实'))),
        payload.kind === 'standalone' && draft.original.kind !== 'standalone' && h('p', { role: 'status' }, '独立事实将清除当前任务状态，历史保留。'),
        h('h4', null, '主体原话'), h('p', { style: muted }, '至少选择一段用来识别这件事的原话。'),
        ...ownerClauses.map(clause => h('label', { key: clause.id, className: 'fc-choice' },
          h('input', { type: 'checkbox', 'aria-label': '主体原话：' + clause.quote, checked: payload.anchorIds.includes(clause.id), disabled: frozen,
            onChange: e => choose(clause.id, e.target.checked) }), ' ', clause.quote)),
        h('h4', null, '字段对应原话'),
        ...Object.entries(facets).map(([facet, label]) => h('details', { key: facet, 'data-event-edit-facet': facet },
          h('summary', null, label, ' · 已选 ', payload.facets[facet].length, ' 段'),
          h('p', { style: muted }, '只选择支持这个字段的用户陈述；必要条件应同时保留条件本身与当前状态。'),
          ...ownerClauses.map(clause => h('label', { key: clause.id, className: 'fc-choice' },
            h('input', { type: 'checkbox', 'aria-label': label + '：' + clause.quote, checked: payload.facets[facet].includes(clause.id), disabled: frozen,
              onChange: e => choose(clause.id, e.target.checked, facet) }), ' ', clause.quote)))),
        payload.version === 19 && h('div', null, h('h4', null, '依赖关系'),
          h('p', { style: muted }, '起点原话依赖目标原话来理解。每段关联上下文须从用户陈述沿关系可达，不能改成已确认的现实陈述。'),
          ...payload.dependencies.map((edge, index) => h('div', { key: index, className: 'fc-card', 'data-event-edit-dependency': index },
            ...[['fromId', '起点原话'], ['toId', '目标原话']].map(([field, label]) => h('label', { key: field, className: 'fc-field' }, label,
              h('select', { 'aria-label': `关系 ${index + 1} ${label}`, value: edge[field], disabled: frozen, onChange: e => changeEdge(index, field, e.target.value) },
                ...draft.original.clauses.map((clause, number) => h('option', { key: clause.id, value: clause.id }, `${number + 1}. ${roles.get(clause.id) || '原话'} · ${clause.quote}`))))),
            h('label', { className: 'fc-field' }, '关系类型', h('select', { 'aria-label': `关系 ${index + 1} 类型`, value: edge.kind, disabled: frozen,
              onChange: e => changeEdge(index, 'kind', e.target.value) }, ...Object.entries(dependencyKinds).map(([value, label]) => h('option', { key: value, value }, label)))),
            h('button', { disabled: frozen, onClick: () => editStructure(value => ({ ...value, dependencies: value.dependencies.filter((_, number) => number !== index) })) }, `移除关系 ${index + 1}`))),
          h('button', { disabled: frozen || payload.dependencies.length >= 128 || payload.memberIds.length < 2, onClick: () => editStructure(value => {
            const fromId = value.assertionIds[0], toId = value.memberIds.find(id => id !== fromId);
            value.dependencies.push({ fromId, toId, kind: 'reference' }); return value;
          }) }, '添加依赖关系')),
        problem && h('p', { role: 'status' }, problem),
        draft.conflict && h('p', { role: 'alert' }, '事件、来源或权限已变化，草稿已保留供核对。请放弃草稿并刷新后重新编辑，不能直接重试旧版本。'),
        h('div', { className: 'fc-actions' },
          h('button', { className: 'fc-primary', disabled: frozen || !!problem || structureSignature(payload) === structureSignature(draft.original.payload), onClick: saveStructure }, '保存人工结构修订'),
          h('button', { disabled: busy, onClick: () => { if (inFlight.current) return; setStructureDraft(null); if (draft.conflict) setVersion(value => value + 1); } },
            draft.conflict ? '放弃草稿并刷新' : '取消人工修订')));
    };
    const auditCodes = { missing_member: '缺少关联原话', wrong_member: '原话归属错误', missing_facet: '缺少字段标注', wrong_facet: '字段归属错误',
      unresolved_reference: '指代待核实', mixed_instances: '混入不同事项', fragmented_event: '同一事项被拆分', ambiguous_update: '状态更新关系不明',
      wrong_purpose: '原话用途待核实', wrong_kind: '记忆类型错误', missing_dependency: '缺少依赖关系', wrong_dependency: '依赖关系错误',
      missing_assertion_owner: '共享原话缺少事项归属' };
    const auditDependencyKinds = { ...dependencyKinds, adoption: '采用引文' };
    const hostReasons = { purpose_uncertain: '含待核实的原话用途', unsupported_adoption: '采用引文尚未确认可记为现实事实',
      quoted_context_requires_review: '引用的材料用途仍待核实',
      protected_initial_uncertainty: '初次审核的不确定内容仍需核对', purpose_review_failed: '原话用途审核尚未通过',
      protected_failed_reaudit: '复审未完成，已发现的保护问题仍需核对',
      audit_issue: '自动审核仍有问题', affected_by_review: '受到关联事项审核问题影响', owns_affected_evidence: '包含受到审核问题影响的原话',
      shares_quarantined_evidence: '与待核实事项共享原话', audit_uncertain: '自动审核仍有未确认项', review_issues: '审核记录仍有待核对的问题',
      repair_failed: '修订未成功完成', repair_no_change: '修订未改变原有问题' };
    const sourceTarget = clause => clause && typeof clause.id === 'string' && clause.id && typeof clause.sourceId === 'string' && clause.sourceId
      && Number.isSafeInteger(clause.sourceRevision) && clause.sourceRevision > 0
      && Number.isSafeInteger(clause.start) && clause.start >= 0 && Number.isSafeInteger(clause.end) && clause.end > clause.start
      && typeof clause.quote === 'string' && clause.quote.length === clause.end - clause.start
      ? { sourceId: clause.sourceId, expectedRevision: clause.sourceRevision, start: clause.start, end: clause.end } : null;
    function previewSource(clause, key) {
      const target = sourceTarget(clause);
      if (!target || controlsLocked || inFlight.current || !active || !open) return;
      setSourcePreview(null); setPreview(null);
      return operate('/sources/delete/preview', target, '', value => {
        const preview = value.preview, returned = preview?.target;
        if (value.baseRevision !== baseRevision || returned?.kind !== 'source' || Object.keys(target).some(field => returned[field] !== target[field])
          || !Array.isArray(preview?.clauseIds) || preview.clauseIds.length !== 1 || preview.clauseIds[0] !== clause.id
          || !Array.isArray(preview.sourceIds) || preview.sourceIds.length !== 1 || preview.sourceIds[0] !== target.sourceId
          || preview.removedClauseCount !== 1 || !Array.isArray(preview.events) || !Array.isArray(preview.candidates)
          || [preview.affectedVersionCount, ...['removedReviewCount', 'affectedReviewCandidateCount'].map(field => Object.hasOwn(preview, field) ? preview[field] : 0)]
            .some(count => !Number.isSafeInteger(count) || count < 0)
          || typeof preview.impactHash !== 'string' || !/^[a-f0-9]{64}$/u.test(preview.impactHash)) {
          throw serviceError('来源范围或删除影响已变化，未开放确认。请刷新事件记忆后重新预览。');
        }
        setSourcePreview({ key, token: generation.current, target, quote: clause.quote, preview });
      });
    }
    function confirmSource(key) {
      if (controlsLocked || inFlight.current || !active || !open || sourcePreview?.key !== key || !current(sourcePreview.token)) return;
      const reviewed = sourcePreview;
      // A failed or conflicted confirmation always requires a new preview.
      setSourcePreview(null);
      return operate('/sources/delete', { ...reviewed.target, impactHash: reviewed.preview.impactHash }, '这段来源及预览中的关联记忆内容已删除。');
    }
    const sourceControls = (clause, key) => {
      const target = sourceTarget(clause), selected = sourcePreview?.key === key ? sourcePreview : null, impact = selected?.preview;
      return h('details', { 'data-event-source-control': clause.id }, h('summary', null, '管理这段来源'),
        h('p', { style: muted }, '删除的是这段原话在记忆系统中的副本。引用它的候选、事件、历史版本和审核详情也可能失效；已有聊天原文不在删除范围内。'),
        !target && h('p', { role: 'status' }, '来源版本或完整范围不可用，请刷新后再操作。'),
        h('button', { disabled: controlsLocked || !target, onClick: () => previewSource(clause, key) }, '预览删除这段来源'),
        selected && h('div', { className: 'fc-memory-confirm', 'data-event-source-preview': clause.id },
          h('strong', null, '来源删除影响预览'),
          h('p', null, '请核对将删除的完整原话；确认后无法在这里撤销。'),
          h('blockquote', { className: 'fc-memory-evidence' }, selected.quote),
          h('p', null, '将删除 1 段来源，影响 ', impact.events.length, ' 个事件、', impact.candidates.length, ' 个候选和 ', impact.affectedVersionCount, ' 个历史版本。'),
          Array.isArray(impact.affectedEdits) && impact.affectedEdits.length > 0 && h('p', null, '另影响 ', impact.affectedEdits.length, ' 份人工草案或人工批准记录；未批准草案将失效，相关证据副本会被清理。'),
          h('p', null, '另将清除 ', impact.removedReviewCount ?? 0, ' 份自动审核详情，涉及 ', impact.affectedReviewCandidateCount ?? 0,
            ' 个候选。仅审核详情受影响的生效事件不会因此删除。'),
          h('div', { className: 'fc-actions' },
            h('button', { disabled: controlsLocked, onClick: () => confirmSource(key) }, '确认删除这段来源及关联内容'),
            h('button', { disabled: busy, onClick: () => { if (!inFlight.current) setSourcePreview(null); } }, '取消来源删除'))));
    };
    const auditSummary = row => {
      const value = row?.auditSummary;
      if (value == null) return null;
      if (value.version !== 1 || typeof value.available !== 'boolean' || !Number.isSafeInteger(value.issueCount) || value.issueCount < 0
        || !Array.isArray(value.hostReasons) || value.hostReasons.some(reason => typeof reason !== 'string')) return false;
      return value;
    };
    function loadAudit(row, offset = 0) {
      if (disabled || inFlight.current || loading || structureDraft || !active || !open) return;
      setAuditDetail(null); setSourcePreview(null);
      return operate('/candidates/get', { id: row.id, expectedRevision: row.revision, auditLimit: 20, auditOffset: offset }, '', value => {
        const candidate = value.candidate, review = candidate?.auditReview, summary = auditSummary(candidate);
        if (candidate?.id !== row.id || candidate.revision !== row.revision || value.baseRevision !== baseRevision) {
          throw serviceError('候选或记忆设置已变化，请刷新事件记忆后重新核对。');
        }
        const clauseIds = new Set();
        let validClauses = Array.isArray(review?.clauses) && review.clauses.length <= 64;
        if (validClauses) for (const clause of review.clauses) {
          if (!clause || typeof clause.id !== 'string' || typeof clause.quote !== 'string' || !clause.quote || clauseIds.has(clause.id)) {
            validClauses = false; break;
          }
          clauseIds.add(clause.id);
        }
        const preciseAudit = review?.auditFormat === 2;
        const validAuditDependency = issue => {
          if (!preciseAudit) return !Object.hasOwn(issue, 'dependency');
          if (!['missing_dependency', 'wrong_dependency'].includes(issue.code)) return issue.dependency === null;
          const edge = issue.dependency;
          return edge && typeof edge === 'object' && !Array.isArray(edge)
            && Object.keys(edge).length === 3 && ['fromClauseId', 'toClauseId', 'kind'].every(key => Object.hasOwn(edge, key))
            && edge.fromClauseId !== edge.toClauseId && Object.hasOwn(auditDependencyKinds, edge.kind)
            && Array.isArray(issue.clauseIds) && issue.clauseIds.length === 2
            && [edge.fromClauseId, edge.toClauseId].every(id => clauseIds.has(id) && issue.clauseIds.includes(id));
        };
        if (!review || review.version !== 1 || typeof review.available !== 'boolean'
          || (Object.hasOwn(review, 'auditFormat') && !preciseAudit)
          || !Number.isSafeInteger(review.totalIssues) || review.totalIssues < 0 || review.offset !== offset || review.limit !== 20
          || !Array.isArray(review.issues) || review.issues.length > 20 || !validClauses
          || review.issues.some(issue => !issue || typeof issue.phase !== 'string' || typeof issue.code !== 'string'
            || !(issue.facet === null || typeof issue.facet === 'string') || typeof issue.reason !== 'string' || !issue.reason.trim()
            || [issue.clauseIds, issue.ownerClauseIds, issue.relatedClauseIds].some(ids => !Array.isArray(ids)
              || ids.length > 64 || new Set(ids).size !== ids.length || ids.some(id => !clauseIds.has(id)))
            || !validAuditDependency(issue))
          || (review.available && (!summary || !summary.available || summary.issueCount !== review.totalIssues
            || review.issues.length !== Math.min(20, Math.max(0, review.totalIssues - offset))))
          || (!review.available && (review.issues.length || review.clauses.length))) {
          throw serviceError('审核详情不完整或已变化，请刷新事件记忆后重新核对。');
        }
        setAuditDetail({ id: row.id, revision: row.revision, review, summary });
      });
    }
    const auditOf = row => {
      const detail = auditDetail?.id === row.id && auditDetail.revision === row.revision ? auditDetail : null;
      const summary = detail ? detail.summary : auditSummary(row), review = detail?.review;
      const evidence = new Map((review?.clauses || []).map(clause => [clause.id, clause]));
      return h('div', { 'data-event-audit-summary': row.id },
        h('p', { style: muted }, '自动审核意见供核对参考，可能存在误判；不代表事实已确认，也不代替你的采纳。'),
        summary === null ? h('p', { style: muted }, '这条候选未保存逐项审核详情，请结合原话核对。')
          : summary === false ? h('p', { role: 'status' }, '审核概要不可用，请刷新后核对。')
          : h('div', null,
            summary.hostReasons.length > 0 && h('div', null, h('strong', null, '当前隔离依据'),
              h('ul', null, ...summary.hostReasons.map((reason, index) => h('li', { key: index }, hostReasons[reason] || '存在其他需要核对的问题')))),
            !summary.available && h('p', { role: 'status' }, '审核详情已失效，不能据此判断没有问题。请刷新后核对来源。'),
            summary.available && h('div', { className: 'fc-actions' },
              h('span', { style: muted }, '已保存 ', summary.issueCount, ' 项审核意见'),
              h('button', { disabled: controlsLocked, 'aria-expanded': !!detail, onClick: () => {
                if (disabled || inFlight.current || loading || structureDraft || !active || !open) return;
                if (detail) setAuditDetail(null); else return loadAudit(row);
              } }, detail ? '收起自动审核问题' : '查看自动审核问题'))),
        review && h('div', { className: 'fc-memory-confirm', 'data-event-audit-detail': row.id },
          h('strong', null, '自动审核详情'),
          !review.available ? h('p', { role: 'status' }, '审核详情已失效，无法展示原有问题及证据。请刷新后核对来源。')
            : h('div', null,
              h('p', { style: muted }, '初次审核意见可能已经过修订；当前是否隔离以上方状态和隔离依据为准。原话时间是记录时间，不是事项日期。'),
              review.totalIssues === 0 && h('p', null, '本次保存的自动审核没有列出逐项问题；这不证明原话或字段已确认正确。'),
              ...review.issues.map((issue, index) => {
                const ids = [...new Set([...issue.clauseIds, ...issue.ownerClauseIds, ...issue.relatedClauseIds])];
                return h('div', { key: review.offset + index, className: 'fc-event-audit-issue', 'data-event-audit-issue': review.offset + index },
                  h('div', { className: 'fc-card-heading' }, h('strong', null, '意见 ', review.offset + index + 1, ' · ', auditCodes[issue.code] || '其他审核问题'),
                    h('span', { className: 'fc-badge' }, issue.phase === 'initial' ? '初次审核（可能已修订）' : issue.phase === 'final' ? '最终审核'
                      : issue.phase === 'attempted' ? '未完成复审中保留的意见' : '审核阶段待核实')),
                  h('p', { className: 'fc-memory-meta' }, '涉及字段：', issue.facet === null ? '事项整体' : facets[issue.facet] || '未识别字段，需要核对'),
                  h('p', { className: 'fc-event-audit-reason' }, issue.reason),
                  ['missing_dependency', 'wrong_dependency'].includes(issue.code) && (review.auditFormat === 2
                    ? h('div', { 'data-event-audit-dependency': issue.dependency.kind },
                      h('p', null, issue.code === 'missing_dependency' ? '审核模型认为缺少以下依赖，尚待核对：' : '审核模型认为以下依赖有误，尚待核对：'),
                      h('p', { className: 'fc-memory-meta' }, '关系类型：', auditDependencyKinds[issue.dependency.kind], '；方向为起点原话依赖前件原话。'),
                      h('strong', null, '起点原话'), h('blockquote', { className: 'fc-memory-evidence' }, evidence.get(issue.dependency.fromClauseId).quote),
                      h('strong', null, '依赖的前件原话'), h('blockquote', { className: 'fc-memory-evidence' }, evidence.get(issue.dependency.toClauseId).quote))
                    : h('p', { className: 'fc-memory-meta', 'data-event-audit-legacy-dependency': true }, '这条历史审核当时未记录依赖方向和类型，不能从理由推断。')),
                  h('details', null, h('summary', null, '查看这项意见的关联原话'),
                    ...ids.map(id => {
                      const clause = evidence.get(id);
                      const roles = [issue.clauseIds.includes(id) && '问题依据', issue.ownerClauseIds.includes(id) && '原审核事项', issue.relatedClauseIds.includes(id) && '关联事项'].filter(Boolean);
                      return h('div', { key: id, 'data-event-audit-clause': id },
                        h('span', { className: 'fc-badge' }, roles.join(' · ')),
                        h('blockquote', { className: 'fc-memory-evidence' }, clause.quote),
                        h('div', { className: 'fc-memory-meta' }, '来源 ', clause.sessionId, ' · ', clause.sourceMessageId, ' · ', clause.speaker, ' · ', date(clause.recordedAt)),
                        sourceControls(clause, `audit:${row.id}:${row.revision}:${review.offset + index}:${id}`));
                    })));
              }),
              h('div', { className: 'fc-actions' },
                h('button', { disabled: controlsLocked || !review.offset, onClick: () => loadAudit(row, Math.max(0, review.offset - 20)) }, '审核问题上一页'),
                h('span', { style: muted }, '第 ', Math.floor(review.offset / 20) + 1, ' 页 · 共 ', review.totalIssues, ' 项'),
                h('button', { disabled: controlsLocked || review.offset + review.issues.length >= review.totalIssues, onClick: () => loadAudit(row, review.offset + 20) }, '审核问题下一页')))));
    };
    const bodyOf = (row, context = 'event') => {
      const review = eventMemoryReviewState(row), clauses = Array.isArray(row.clauses) ? row.clauses.filter(clause => clause && typeof clause === 'object') : [];
      const quote = id => clauses.find(clause => clause.id === id)?.quote || '来源不可用，请刷新核对';
      const relationships = { reference: '指代', qualification: '限定范围', correction: '更正', adoption: '采用引文' };
      return h('div', null,
      h('div', { className: 'fc-memory-meta' }, '修订 ', row.revision, ' · 记录于 ', date(row.recordedAt || row.createdAt)),
      ['manual-approved', 'manual-evidence'].includes(row.changeKind) && h('span', { className: 'fc-badge' }, row.changeKind === 'manual-approved' ? '人工草案批准' : '人工证据归组'),
      (Array.isArray(row.replacements) && row.replacements.length > 0 || row.replacedBy) && h('p', { className: 'fc-memory-meta', 'data-event-replacements': row.id },
        '本版本替代去向：', Array.isArray(row.replacements) && row.replacements.length ? row.replacements.map(item => item.eventId + ' · 版本 ' + item.revision).join('；') : row.replacedBy),
      h('p', { style: muted }, '记录时间仅表示收到或保存的时间；事项日期以原话为准。以下是关联来源，不代表完整聊天历史。'),
      review.version === 19 && review.valid && h('p', { style: muted }, '用户陈述表示拟记入的现实陈述，仍需核对原话；关联上下文仅帮助理解，不单独当作事实；待核实内容不会进入正常回答。'),
      !review.valid && row.payload && h('p', { role: 'status' }, '记忆用途或来源信息不完整，暂不能采纳。请刷新后核对。'),
      review.valid && review.unsafe && h('p', { role: 'status' }, row.payload.uncertainIds.length
        ? '含待核实原话，暂不能采纳。' : '包含采用引文的关系，尚未确认可作为现实记忆，暂不能采纳。'),
      ...clauses.map(clause => h('div', { key: clause.id, 'data-event-clause': clause.id },
        (review.version === 19 || !review.valid) && h('span', { className: 'fc-badge', 'data-tone': review.roles.get(clause.id) === '待核实' || !review.valid ? 'warning' : undefined }, review.roles.get(clause.id) || '用途尚未核实'),
        h('blockquote', { className: 'fc-memory-evidence' }, typeof clause.quote === 'string' ? clause.quote : '原话不可用，请刷新核对'),
        h('div', { className: 'fc-memory-meta' }, clause.origin === 'manual' ? '人工录入来源 ' : '来源 ', clause.sessionId, ' · ', clause.sourceMessageId, ' · ', clause.speaker, ' · ', date(clause.enteredAt || clause.recordedAt)),
        sourceControls(clause, `${context}:${row.id}:${row.revision}:${clause.id}`))),
      review.version === 19 && review.valid && review.dependencies.length > 0 && h('details', null, h('summary', null, '查看关联关系'),
        ...review.dependencies.map(edge => h('div', { key: JSON.stringify([edge.fromId, edge.toId, edge.kind]), 'data-event-dependency': edge.kind },
          h('strong', null, relationships[edge.kind]), h('blockquote', { className: 'fc-memory-evidence' }, quote(edge.fromId)),
          h('p', { style: muted }, '依赖以下原话理解：'), h('blockquote', { className: 'fc-memory-evidence' }, quote(edge.toId))))),
      review.valid && h('details', null, h('summary', null, '查看字段对应原话'),
        ...Object.entries(facets).map(([key, label]) => h('div', { key }, h('strong', null, label),
          (row.payload.facets?.[key] || []).length ? h('ul', null, ...row.payload.facets[key].map(id => h('li', { key: id }, quote(id)))) : h('p', { style: muted }, '未标注；不代表已确认没有。')))));
    };
    const pager = (name, rows, offset, setter) => rows && h('div', { className: 'fc-actions' },
      h('button', { disabled: controlsLocked || !offset, onClick: () => setter(Math.max(0, offset - 20)) }, name + '上一页'),
      h('span', { style: muted }, '第 ', Math.floor(offset / 20) + 1, ' 页 · 共 ', rows.total, ' 条'),
      h('button', { disabled: controlsLocked || offset + rows.items.length >= rows.total, onClick: () => setter(offset + 20) }, name + '下一页'));
    const target = data?.events.items.find(row => row.id === replacement && row.status === 'active');
    return h('details', { open, onToggle: e => { if (e.target === e.currentTarget) setOpen(e.target.open); }, 'data-event-memory': true },
      h('summary', null, '结构化事件记忆'),
      h('p', { style: muted }, '核对完整事项、条件、通知状态和来源后采纳。待核实候选不会进入回答；只有生效事件参与检索，已完成或取消的任务退出自动召回。'),
      disabled && h('p', { style: muted }, '请先保存或撤销记忆设置草稿，再操作事件。'),
      error && h('p', { role: 'alert' }, error), message && h('p', { role: 'status' }, message),
      h('button', { disabled: busy || loading || !!structureDraft, onClick: () => setVersion(value => value + 1) }, '刷新事件记忆'),
      h(ManualEventEditPanel, { active: active && open, spaceId, baseRevision, sessions, disabled: controlsLocked,
        candidates: data?.candidates.items || [], events: data?.events.items || [], onChanged }),
      loading && h('p', { role: 'status' }, '正在读取事件记忆…'),
      data && h('div', null,
        h('h3', null, '事件候选'),
        !data.candidates.total && h('p', { className: 'fc-empty' }, '当前空间没有事件候选。'),
        data.candidates.items.length > 0 && h('label', { className: 'fc-field' }, '采纳时替换的事件',
          h('select', { 'aria-label': '采纳时替换的事件', value: replacement, disabled: controlsLocked, onChange: e => setReplacement(e.target.value) },
            h('option', { value: '' }, '新建事件，不替换已有记录'),
            ...data.events.items.filter(row => row.status === 'active').map(row => h('option', { key: row.id, value: row.id }, (row.clauses?.[0]?.quote || row.id).slice(0, 90) + ' · 修订 ' + row.revision)))),
        target && h('p', { role: 'status' }, '采纳下一条候选会替换所选事件，旧版本保留在修订历史中。'),
        ...data.candidates.items.map(row => h('article', { key: row.id, className: 'fc-card', 'data-event-candidate-id': row.id },
          h('span', { className: 'fc-badge', 'data-tone': 'warning' }, statuses[row.status] || row.status), bodyOf(row, 'candidate'),
          auditOf(row),
          row.status === 'quarantined' && h('p', { role: 'status' }, '自动审核仍有未确认项，暂不能采纳。请结合原话用途、字段和关联关系进一步核实。'),
          row.status !== 'quarantined' && !eventCandidateAcceptable(row) && h('p', { role: 'status' }, '候选状态或审核尚未确认完整，暂不能采纳。'),
          h('div', { className: 'fc-actions' },
            h('button', { className: 'fc-primary', disabled: controlsLocked || !eventCandidateAcceptable(row), onClick: () => {
              if (!eventCandidateAcceptable(row)) return;
              return operate('/candidates/review', { id: row.id, expectedRevision: row.revision, decision: 'accept', replaces: target ? [{ id: target.id, expectedRevision: target.revision }] : [] }, '事件已采纳。');
            } }, target ? '采纳并替换所选事件' : '采纳事件'),
            h('button', { disabled: controlsLocked, onClick: () => operate('/candidates/review', { id: row.id, expectedRevision: row.revision, decision: 'dismiss' }, '事件候选已忽略。') }, '忽略事件候选')))),
        pager('事件候选', data.candidates, candidateOffset, setCandidateOffset),
        h('h3', null, '已保存事件'),
        h('label', { className: 'fc-field' }, '事件状态', h('select', { 'aria-label': '事件状态', value: eventStatus, disabled: controlsLocked, onChange: e => { setEventStatus(e.target.value); setEventOffset(0); } },
          ...['active', 'superseded', 'invalidated', 'deleted', 'all'].map(value => h('option', { key: value, value }, statuses[value] || '全部状态')))),
        !data.events.total && h('p', { className: 'fc-empty' }, '当前筛选下没有事件。'),
        ...data.events.items.map(row => h('article', { key: row.id, className: 'fc-card', 'data-event-id': row.id },
          h('span', { className: 'fc-badge' }, statuses[row.status] || row.status),
          h('span', { className: 'fc-badge' }, row.kind === 'standalone' ? '独立事实' : '事件'), bodyOf(row), structureEditor(row),
          row.status === 'active' && row.kind === 'event' && h('label', { className: 'fc-field' }, '事件任务状态', h('select', { 'aria-label': '事件任务状态', value: row.taskStatus || '', disabled: controlsLocked, onChange: e => operate('/task-status', { id: row.id, expectedRevision: row.revision, taskStatus: e.target.value || null }, '事件任务状态已更新。') },
            ...Object.entries(taskStatuses).map(([value, label]) => h('option', { key: value, value }, label)))),
          h('div', { className: 'fc-actions' },
            row.status === 'active' && h('button', { disabled: controlsLocked || !revisable(row), onClick: () => beginStructure(row) }, '人工修订结构'),
            h('button', { disabled: controlsLocked, onClick: () => operate('/history', { id: row.id, limit: 20, offset: 0 }, '', value => setHistory({ id: row.id, ...value, items: value.versions })) }, '查看事件历史'),
            row.status !== 'deleted' && h('button', { disabled: controlsLocked, onClick: () => {
              if (controlsLocked || inFlight.current || !active || !open) return;
              setSourcePreview(null);
              return operate('/delete/preview', { id: row.id, expectedRevision: row.revision }, '', value => setPreview({ id: row.id, expectedRevision: row.revision, ...value.preview }));
            } }, '预览删除事件')),
          history?.id === row.id && h('div', { className: 'fc-memory-confirm', 'data-event-history': row.id },
            h('strong', null, '事件修订历史'), ...(history.items || []).map(item => h('div', { key: item.revision, className: 'fc-card' },
              h('span', null, statuses[item.status] || item.status, ' · ', item.kind === 'standalone' ? '独立事实' : '事件', ' · ', taskStatuses[item.taskStatus || '']),
              item.changeKind === 'manual-revision' && h('span', { className: 'fc-badge' }, '人工结构修订'), bodyOf(item, 'history'))),
            pager('事件历史', history, history.offset || 0, offset => operate('/history', { id: row.id, limit: 20, offset }, '', value => setHistory({ id: row.id, ...value, items: value.versions })))),
          preview?.id === row.id && h('div', { className: 'fc-memory-confirm' },
            h('strong', null, '删除影响预览'),
            h('p', null, '将删除 ', preview.removedClauseCount, ' 段来源，影响 ', preview.events.length, ' 个事件、', preview.candidates.length, ' 个候选和 ', preview.affectedVersionCount, ' 个历史版本。共享来源的关联记忆也可能失效，已有聊天原文不在此操作范围内。'),
            Array.isArray(preview.affectedEdits) && preview.affectedEdits.length > 0 && h('p', null, '另影响 ', preview.affectedEdits.length, ' 份人工草案或人工批准记录；未批准草案将失效，相关证据副本会被清理。'),
            ((preview.removedReviewCount ?? 0) > 0 || (preview.affectedReviewCandidateCount ?? 0) > 0) && h('p', null,
              '另将清除 ', preview.removedReviewCount ?? 0, ' 份自动审核详情，涉及 ', preview.affectedReviewCandidateCount ?? 0,
              ' 个候选。仅审核详情受影响的生效事件不会因此删除。'),
            h('div', { className: 'fc-actions' },
              h('button', { disabled: controlsLocked, onClick: () => operate('/delete', { id: row.id, expectedRevision: preview.expectedRevision, impactHash: preview.impactHash }, '事件及预览中的关联来源已删除。') }, '确认删除事件及关联来源'),
              h('button', { disabled: busy, onClick: () => setPreview(null) }, '取消事件删除'))))),
        pager('已保存事件', data.events, eventOffset, setEventOffset),
        h('details', null, h('summary', null, '最近后台处理任务'),
          !data.jobs.length && h('p', { style: muted }, '当前空间尚无事件处理任务。'),
          ...data.jobs.map(job => h('div', { key: job.jobId, className: 'fc-card' },
            h('strong', null, ({ queued: '排队中', running: '处理中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' })[job.state] || job.state),
            h('p', { className: 'fc-memory-meta' }, '会话 ', job.sourceSessionId, ' · ', date(job.recordedAt), ' · 模型调用 ', job.callCount, '/', job.maxCalls),
            job.lastStage === 'eligibility_skipped' && h('p', null, '全部为临时内容，无需建立长期记忆。'),
            job.errorCode && h('p', { role: 'status' }, '处理未完成，未自动采纳。', extractionFailureText(job.errorCode), '诊断标识：', job.errorCode))))));
  }

  function MemoryPage({ active }) {
    const [data, setData]=React.useState(null), [draft,setDraft]=React.useState(null);
    const [principal,setPrincipal]=React.useState(''), [spaceName,setSpaceName]=React.useState('');
    const [rows,setRows]=React.useState([]), [space,setSpace]=React.useState(''), [remove,setRemove]=React.useState('');
    const [editHint,setEditHint]=React.useState('');
    const kinds={hobby:'兴趣爱好',habit:'生活习惯',communication:'沟通偏好',food:'饮食偏好'};
    const [kind,setKind]=React.useState('all'),[entryKind,setEntryKind]=React.useState('hobby'),[value,setValue]=React.useState('');
    const [readState,setReadState]=React.useState('idle'),[selection,setSelection]=React.useState('');
    const [detail,setDetail]=React.useState(null);
    const selectedKey=JSON.stringify([space,kind]);
    const viewer=React.useRef(null),settingsVersion=React.useRef('');
    const [busy,setBusy]=React.useState(false), [notice,setNotice]=React.useState('');
    const serial=React.useRef(0);
    function show(v){
      settingsVersion.current=v.baseRevision;
      setData(v);setDraft(structuredClone(v.config));setSpace(prev=>v.spaces.some(s=>s.id===prev)?prev:v.spaces[0]?.id||'');setRemove('');
    }
    React.useEffect(()=>{
      let live=true;
      if(active)json('/fish-console/memory').then(v=>{if(live)show(v);},e=>{if(live)setNotice(e.message);});
      else {setData(null);setDraft(null);setRows([]);}
      return ()=>{live=false;serial.current++;};
    },[active]);
    React.useEffect(()=>{
      let stream,leaseTimer,permit,listRequest,sourceRequest,sourceId,overviewRequest,requestedSettings;
      let focused=window.document?.hasFocus?.()??true;
      const empty=(state='idle')=>{
        clearTimeout(leaseTimer);permit=null;
        listRequest?.abort();sourceRequest?.abort();overviewRequest?.abort();requestedSettings=null;
        setSelection('');setRows([]);setDetail(null);setRemove('');setEditHint('');setReadState(state);
      };
      empty();
      if(!active||!space)return;
      const valid=(request,view)=>!request.signal.aborted && stream && permit?.view===view && Date.now()<permit.until;
      function reloadSettings(baseRevision){
        if(!baseRevision||settingsVersion.current===baseRevision||requestedSettings===baseRevision)return;
        overviewRequest?.abort();const request=overviewRequest=new AbortController();requestedSettings=baseRevision;
        json('/fish-console/memory',undefined,request.signal).then(v=>{
          if(!request.signal.aborted&&v.baseRevision===baseRevision)show(v);
        }).catch(()=>{}).finally(()=>{if(overviewRequest===request)requestedSettings=null;});
      }
      function readList(){
        const {baseRevision,view}=permit;
        listRequest?.abort();const request=listRequest=new AbortController();
        json('/fish-console/memory/records',{space,kind,baseRevision,viewRevision:view},request.signal).then(v=>{
          if(!valid(request,view)||v.viewRevision!==view)return;
          setRows(v.records.filter(r=>permit.ids.has(r.id)));setSelection(selectedKey);setReadState(v.status);
        }).catch(()=>{if(!request.signal.aborted)empty('error');});
      }
      function openSource(id){
        sourceRequest?.abort();sourceId=id;setDetail(null);
        if(!id||!permit?.ids.has(id)||Date.now()>=permit.until)return;
        const {view,baseRevision}=permit, request=sourceRequest=new AbortController();
        setDetail({id});
        json('/fish-console/memory/records',{space,kind,id,baseRevision,viewRevision:view},request.signal).then(v=>{
          if(!valid(request,view)||v.viewRevision!==view)return;
          const row=v.records.find(r=>r.id===id);
          setDetail(row?.source&&permit.ids.has(id)?{id,source:row.source}:null);
        }).catch(()=>{if(!request.signal.aborted)empty('error');});
      }
      function disconnect(){
        const connection=stream;stream=null;connection?.close();empty();
      }
      function connect(){
        disconnect();
        if(!focused||window.document?.visibilityState==='hidden'||window.navigator?.onLine===false)return;
        if(!window.EventSource){setReadState('error');return;}
        const connection=stream=new window.EventSource('/fish-console/memory/updates?space='+encodeURIComponent(space));
        connection.onerror=()=>{if(stream===connection)empty('error');};
        connection.onmessage=event=>{
          if(stream!==connection)return;
          let frame;
          try{frame=JSON.parse(event.data);}catch{empty('error');return;}
          const now=Date.now();
          if(!frame?.view||!Number.isFinite(frame.until)||frame.until<=now||
            (frame.ids!==undefined&&!Array.isArray(frame.ids))){
            empty('error');reloadSettings(frame?.baseRevision);return;
          }
          if(!Array.isArray(frame.ids) && (!permit||permit.view!==frame.view||now>=permit.until)){
            connect();return;
          }
          const ids=Array.isArray(frame.ids)?new Set(frame.ids):permit.ids;
          const changed=permit?.view!==frame.view||permit.ids.size!==ids.size||!!frame.ids?.some(id=>!permit.ids.has(id));
          permit={view:frame.view,baseRevision:frame.baseRevision,ids,until:Math.min(frame.until,now+3500)};
          clearTimeout(leaseTimer);leaseTimer=setTimeout(()=>empty('error'),permit.until-now);
          reloadSettings(frame.baseRevision);
          if(changed){
            listRequest?.abort();sourceRequest?.abort();
            setRows(old=>old.filter(r=>ids.has(r.id)));setDetail(old=>old?.source&&ids.has(old.id)?old:null);
            setRemove(old=>ids.has(old)?old:'');setEditHint(old=>ids.has(old)?old:'');
            readList();
          }
        };
      }
      function blur(){focused=false;disconnect();}
      function focus(){focused=true;connect();}
      function visibility(){if(window.document?.visibilityState==='hidden')disconnect();else connect();}
      const events={focus,blur,pagehide:blur,pageshow:focus,offline:disconnect,online:connect};
      for(const [name,fn] of Object.entries(events))window.addEventListener(name,fn);
      window.document?.addEventListener('visibilitychange',visibility);
      viewer.current={openSource,removed(id){
        if(permit?.ids.delete(id))listRequest?.abort();
        if(sourceId===id)sourceRequest?.abort();
        setRows(items=>items.filter(r=>r.id!==id));setDetail(old=>old?.id===id?null:old);
      }};
      connect();
      return ()=>{
        viewer.current=null;disconnect();
        for(const [name,fn] of Object.entries(events))window.removeEventListener(name,fn);
        window.document?.removeEventListener('visibilitychange',visibility);
      };
    },[active,space,kind]);
    async function deleteRecord(id){
      const token=serial.current;setBusy(true);setNotice('');
      try{
        const result=await json('/fish-console/memory/forget',{space,id,baseRevision:data.baseRevision});
        if(token!==serial.current)return;
        if(result.status!=='committed'||result.id!==id)throw Error('暂时无法确认删除结果，请重新查看。');
        viewer.current?.removed(id);setRemove('');setNotice(result.message);
      }catch(e){if(token===serial.current)setNotice(e.message);}
      finally{setBusy(false);}
    }
    async function act(fn,success){
      const token=serial.current;setBusy(true);setNotice('');
      try{const v=await fn();if(serial.current===token){show(v);setNotice(success);}}
      catch(e){if(serial.current===token)setNotice(e.message);}
      finally{setBusy(false);}
    }
    async function refreshPreviewStats() {
      const token = serial.current, revision = settingsVersion.current;
      setBusy(true);
      try {
        const { candidatePreview } = await json('/fish-console/memory/status');
        if (serial.current === token && revision === settingsVersion.current)
          setData(prior => prior && ({ ...prior, status: { ...prior.status, candidatePreview } }));
      } catch (error) {
        if (serial.current === token) setNotice(error.message);
      } finally { setBusy(false); }
    }
    if(!active)return null;
    if(!draft)return h('p',{},notice||'正在读取陪伴记忆设置…');
    const savedBindings = new Map(data.config.bindings.map(b => [b.sessionId, b]));
    const draftBindings = new Map(draft.bindings.map(b => [b.sessionId, b]));
    const groups=draft.workspaceGrants??[], savedGroups=data.config.workspaceGrants??[];
    const workspaces=new Map((data.workspaceOptions??[]).map(w=>[w.workspace,w]));
    for(const g of savedGroups) if(!workspaces.has(g.workspace)) workspaces.set(g.workspace,{...g,title:g.workspace,unavailable:true});
    const sessions = new Map(data.candidates.map(c => [c.sessionId, c]));
    for (const b of savedBindings.values()) {
      if (!sessions.has(b.sessionId)) sessions.set(b.sessionId, b);
    }
    const selectable = [], covered = [], unavailable = [], titleCounts = new Map();
    for (const session of sessions.values()) {
      const title = session.title || session.sessionId;
      titleCounts.set(title, (titleCounts.get(title) || 0) + 1);
      if (session.workspaceAuthorized && !savedBindings.has(session.sessionId)) covered.push(session);
      else if (savedBindings.has(session.sessionId) || session.companionEligible) selectable.push(session);
      else unavailable.push(session);
    }
    const hasScope = Boolean(principal.trim() && spaceName.trim());
    const needsScope = !hasScope && selectable.some(c => !draftBindings.has(c.sessionId) && !savedBindings.has(c.sessionId));
    function toggleWorkspace(option,checked) {
      setDraft(d=>{
        const next=(d.workspaceGrants??[]).filter(g=>g.workspace!==option.workspace);
        if(checked) next.push(savedGroups.find(g=>g.workspace===option.workspace) ?? {workspace:option.workspace,roleId:option.roleId,
          principalId:option.principalId||principal.trim(),spaceId:option.spaceId||spaceName.trim()});
        return {...d,workspaceGrants:next};
      });
    }
    function setAutoSave(workspace,checked) {
      setDraft(d=>({...d,workspaceGrants:d.workspaceGrants.map(g=>g.workspace===workspace ? {...g,autoSave:checked,recall:checked} : g)}));
    }
    function toggle(session, checked) {
      const id = session.sessionId;
      if (!checked) {
        setDraft(d => ({ ...d, bindings: d.bindings.filter(b => b.sessionId !== id) }));
        return;
      }
      const binding = savedBindings.get(id) || { sessionId: id, kind: 'companion', roleId: session.roleId,
        workspace: session.workspace, principalId: principal.trim(), spaceId: spaceName.trim() };
      setDraft(d => ({ ...d, bindings: [...d.bindings, binding] }));
    }
    function sessionText(session, binding) {
      const title = session.title || session.sessionId;
      return h('span', { className: 'fc-grant-text' }, h('span', null, title),
        titleCounts.get(title) > 1 && h('small', { className: 'fc-memory-meta' }, '会话编号 ', session.sessionId),
        binding && h('small', { className: 'fc-memory-meta' }, binding.principalId, ' / ', binding.spaceId),
        session.reason && h('small', { className: 'fc-memory-meta' }, session.reason));
    }
    return h('div',{className:'fc-panel'},h('h3',{},'陪伴记忆'),
      h('div', { className: 'fc-memory-switches' },
        h('label', null, h('input', { type: 'checkbox', checked: draft.enabled, disabled: busy,
          onChange: e => setDraft({ ...draft, enabled: e.target.checked }) }), '启用全局记忆'),
        h('label', null, h('input', { type: 'checkbox', checked: draft.companionEnabled === true, disabled: busy,
          onChange: e => setDraft({ ...draft, companionEnabled: e.target.checked }) }), '启用长期个人偏好')),
      h('details',null,h('summary',null,'偏好识别诊断'),
        h('label', null, h('input', { type: 'checkbox', checked: draft.candidatePreview === true, disabled: busy || !draft.enabled || !draft.companionEnabled,
          onChange: e => setDraft({ ...draft, candidatePreview: e.target.checked }) }), '测试自动提取偏好候选'),
      (draft.candidatePreview || data.status?.candidatePreview?.enabled || data.status?.automaticWrite) && h('p', { className: 'fc-memory-meta' },
        '仅测试候选时可查看识别统计。',
        (data.status?.candidatePreview?.enabled || data.status?.automaticWrite) && h('span', null, ' 本次加载后识别 ' + data.status.candidatePreview.candidates + ' 条候选，通过自动保存校验 ' + (data.status.candidatePreview.approved??0) + ' 条，自动保存 ' + (data.status.candidatePreview.saved??0) + ' 条，提取失败 ' + data.status.candidatePreview.failed + ' 次。 ',
          h('button', { type: 'button', disabled: busy, onClick: refreshPreviewStats }, '刷新统计')))),
      h('section', { className: 'fc-card fc-memory-grants', 'aria-labelledby': 'fc-grants-title' },
        h('h3', { id: 'fc-grants-title' }, data.companion?.status === 'active' ? '主对话记忆' : '授权私聊'),
        data.companion?.status === 'active' && h('p', null, data.config.bindings.some(b => b.sessionId === data.companion.nativeId.replace(/^session-/, ''))
          ? '主对话已加入陪伴记忆。可在这里确认保存偏好，或按工作区开启自动保存。'
          : '主对话的记忆空间为「' + data.companion.principalId + ' / ' + data.companion.spaceId + '」。当前尚未接通长期个人偏好。'),
        workspaces.size>0 && h('section', {'aria-label':'按工作区授权记忆'},
          h('h4',null,'按工作区授权记忆'),
          h('p',{className:'fc-memory-meta'},'选中并保存后，已有和新建的本机私聊共享这个记忆空间。只纳入授权后新发的消息。'),
          [...workspaces.values()].map(w=>{
            const saved=savedGroups.find(g=>g.workspace===w.workspace), checked=groups.some(g=>g.workspace===w.workspace);
            const g=groups.find(group=>group.workspace===w.workspace);
            const writeOn=g?.autoSave??!!g?.autoSaveSince, readOn=g?.recall??!!g?.recallSince;
            return h('div',{key:w.workspace},h('label',{className:'fc-choice fc-grant-choice'},
              h('input',{type:'checkbox',checked,disabled:busy||(!checked&&!saved&&(w.unavailable||(!w.principalId&&!hasScope))),
                onChange:e=>toggleWorkspace(w,e.target.checked)}),
              h('span',{className:'fc-grant-text'},h('span',null,w.title||w.workspace),
                saved && h('small',{className:'fc-memory-meta'},'授权起点 ',new Date(saved.since).toLocaleString()),
                !saved && !w.principalId && !hasScope && h('small',{className:'fc-memory-meta'},'请先填写下方的使用者和空间'))),
              g && h('label',{className:'fc-field'},'工作区自动记忆',
                h('select',{value:writeOn?(readOn?'on':'write'):(readOn?'read':'off'),disabled:busy||!draft.enabled||!draft.companionEnabled,
                  onChange:e=>setAutoSave(w.workspace,e.target.value==='on')},
                  h('option',{value:'off'},'暂停'),
                  writeOn&&!readOn && h('option',{value:'write',disabled:true},'仅自动保存（当前设置）'),
                  readOn&&!writeOn && h('option',{value:'read',disabled:true},'仅在聊天中使用（当前设置）'),
                  h('option',{value:'on'},'记住并使用我的偏好')),
                h('small',{className:'fc-memory-meta'},'启用并保存后，会记录新说的个人偏好，并在本工作区私聊时把相关偏好提供给 DeepSeek 账号的 Flash。')));
          }),
          covered.length>0 && h('details',null,h('summary',null,'已按工作区授权的本机私聊（',covered.length,'）'),
            h('ul',{className:'fc-unavailable-sessions'},covered.map(c=>h('li',{key:c.sessionId},sessionText(c)))))),
        h(data.companion?.status === 'active' ? 'details' : 'div', null,
        data.companion?.status === 'active' && h('summary', null, '管理单独授权的私聊'),
        h('p', { className: 'fc-memory-meta', id: 'fc-grants-scope' }, '同一使用者在同一空间的已授权私聊中可以共享偏好。'),
        h('div', { className: 'fc-fields' },
          h('label', { className: 'fc-field' }, '新授权的使用者',
            h('input', { value: principal, maxLength: 200, disabled: busy, placeholder: '例如「本人」', 'aria-describedby': 'fc-grants-scope',
              onChange: e => setPrincipal(e.target.value) })),
          h('label', { className: 'fc-field' }, '新授权的空间',
            h('input', { value: spaceName, maxLength: 200, disabled: busy, placeholder: '例如「日常」', 'aria-describedby': 'fc-grants-scope',
              onChange: e => setSpaceName(e.target.value) }))),
        needsScope && h('p', { className: 'fc-memory-meta' }, '填写使用者和空间后，即可勾选新私聊。'),
        selectable.map(c => {
          const binding = draftBindings.get(c.sessionId), saved = savedBindings.get(c.sessionId);
          return h('label', { key: c.sessionId, className: 'fc-choice fc-grant-choice' },
            h('input', { type: 'checkbox', checked: !!binding, disabled: busy || (!saved && !binding && !hasScope),
              onChange: e => toggle(c, e.target.checked) }), sessionText(c, binding || saved));
        }),
        !selectable.length && h('p', { className: 'fc-empty' }, '可在已启用私聊规则的工作区打开一间新会话，再到这里授权。')),
        h('div', { className: 'fc-actions' },
          h('button', { className: 'fc-primary', disabled: busy, onClick: () => act(() => json('/fish-console/memory/config',
            { config: draft, baseRevision: data.baseRevision }), '设置已保存') }, '保存设置'),
          h('span', { role: 'status' }, notice || data.status.error || '')),
        unavailable.length > 0 && h('details', null,
          h('summary', null, '暂不可授权的会话（', unavailable.length, '）'),
          h('ul', { className: 'fc-unavailable-sessions' }, unavailable.map(c =>
            h('li', { key: c.sessionId }, sessionText(c)))))),
      data.status.available && data.spaces.length>0 && h('div',{},h('label',{},'记忆空间 ',
        h('select',{value:space,onChange:e=>setSpace(e.target.value)},data.spaces.map(s=>h('option',{key:s.id,value:s.id},s.roleLabel+' · '+s.principalId+' / '+s.spaceId)))),
        h('h4',{},'新增全局记忆'),
        h('label',{},'记忆类别 ',h('select',{value:entryKind,onChange:e=>setEntryKind(e.target.value)},Object.entries(kinds).map(([k,v])=>h('option',{key:k,value:k},v)))),
        h('label',{},'偏好内容 ',h('input',{value,maxLength:42,onChange:e=>setValue(e.target.value)})),
        value.trim()&&h('label',{},'发送到已授权私聊以预览 ',h('input',{readOnly:true,value:'新增记忆 '+kinds[entryKind]+' '+value.trim(),onFocus:e=>e.target.select()})),
        h('h4',{},'我的全局记忆'),
        h('label',{},'查看类别 ',h('select',{value:kind,onChange:e=>setKind(e.target.value)},Object.entries({all:'全部',...kinds}).map(([k,v])=>h('option',{key:k,value:k},v)))),
        h('p',{className:'fc-memory-meta'},'在已授权私聊中，按预览给出的草稿编号确认后即可保存。'),
        selection===selectedKey&&readState==='empty'&&h('p',{},'当前类别没有可用记忆。'),readState==='error'&&h('p',{},'暂时无法查询全局记忆。'),
        selection===selectedKey&&rows.map(r=>h('div',{className:'fc-row',key:r.id},h('div',{},h('strong',{},r.text),
          h('div',{className:'fc-memory-meta'},({communication:'沟通偏好',food:'饮食偏好',hobby:'兴趣爱好',habit:'生活习惯',preference:'个人偏好'}[r.kind]||'个人偏好')+
            (r.mode==='automatic'?' · 自动保存':' · 用户确认')),
          h('button',{'aria-expanded':detail?.id===r.id,onClick:()=>viewer.current?.openSource(detail?.id===r.id?null:r.id)},detail?.id===r.id?'收起来源':'查看来源'),
          detail?.id===r.id&&detail.source&&h('div',{},h('div',{className:'fc-memory-evidence'},detail.source.quote),
            h('small',{},(detail.source.archived?'备份来源（原会话在本机不可用） ':'来源会话 ')+detail.source.sessionId+' · 消息 '+detail.source.messageId)),
          editHint===r.id&&h('p',{className:'fc-memory-meta'},'在已授权私聊发送“修改记忆 '+r.id+' '+kinds[r.kind]+' 新内容”，核对预览后确认。')),
          h('button',{disabled:busy,onClick:()=>setEditHint(editHint===r.id?'':r.id)},'修改'),remove===r.id?h('span',{},
          h('button',{disabled:busy,onClick:()=>deleteRecord(r.id)},'确认删除'),
          h('button',{onClick:()=>setRemove('')},'取消')):h('button',{onClick:()=>setRemove(r.id)},'删除')))));
  }
  function CompanionCard({ home, workspaces, spaces = [], config, role, onChange, openQuestions, locked }) {
    const [chosen, choose] = React.useState(''), [editing, setEditing] = React.useState(false);
    const [scopeChoice, setScopeChoice] = React.useState(null);
    const [busy, setBusy] = React.useState(false), [notice, setNotice] = React.useState(''), [error, setError] = React.useState('');
    const pending = React.useRef(false);
    const options = workspaces.filter(w => w.id && w.available);
    const selected = options.find(w => w.id === (chosen || home.workspaceId));
    const same = selected?.id === home.workspaceId;
    const roleId = same && home.roleId ? home.roleId : config.bindings.workspaces.find(b => b.workspace === selected?.path)?.roleId || role.id;
    const scopes = spaces.filter(s => s.roleId === roleId && !(s.principalId === '本人' && s.spaceId === '日常'));
    const scopeId = scopeChoice ?? (scopes.length === 1 && spaces.filter(s => s.roleId === roleId).length === 1 ? scopes[0].id : '');
    const scope = scopes.find(s => s.id === scopeId);
    const active = home.status === 'active';
    async function submit(action) {
      if (pending.current) return;
      pending.current = true; setBusy(true); setError(''); setNotice('');
      try {
        const value = await json('/fish-console/companion', { action, workspaceId: selected?.id, roleId, revision: home.revision, memorySpace: !same ? scope?.id : undefined });
        onChange(value.companion); choose(''); setScopeChoice(null); setEditing(false);
        setNotice(value.companion.memoryNotice || (action === 'pause' ? '陪伴已暂停，待发提问已取消。' : value.companion.status === 'active' ? '主对话已就绪。' : '请检查原主对话的状态。'));
      } catch (e) {
        setError(e.message);
        try { const v = await json('/fish-console/companion'); onChange(v.companion); } catch {}
      } finally { pending.current = false; setBusy(false); }
    }
    async function open() {
      setError('');
      try {
        const v = await json('/fish-console/companion');
        onChange(v.companion);
        if (!v.companion.nativeId || v.companion.nativeId !== home.nativeId) throw Error('主对话已变化，请核对后重新打开。');
        navigateHome(v.companion.nativeId);
      } catch (e) { setError(e.message); }
    }
    const workspaceName = options.find(w => w.id === home.workspaceId)?.title || home.workspace;
    return h('section', { className: 'fc-card', 'aria-label': '陪伴工作区' },
      h('h3', null, '陪伴工作区'),
      active && h('p', null, workspaceName, ' · ', home.title),
      active && h('div', { className: 'fc-actions' },
        h('button', { className: 'fc-primary', onClick: open }, '打开主对话'),
        openQuestions && h('button', { onClick: openQuestions }, '设置主动提问'),
        h('button', { onClick: () => { choose(''); setEditing(!editing); } }, editing ? '收起管理' : '管理工作区')),
      home.status === 'error' && h('p', { role: 'alert' }, '陪伴工作区设置暂时无法读取。请检查本机存储后刷新。'),
      home.status !== 'error' && (!active || editing) && h('div', null,
        h('p', null, '小肥鱼会在所选工作区创建自己的主对话。桌宠和主动提问使用这间对话。你原有的项目聊天由你单独管理。'),
        home.status === 'paused' && h('p', { role: 'status' }, '陪伴已暂停。重新启用同一工作区可以回到原主对话。'),
        home.status === 'pending' && h('p', { role: 'status' }, '主对话还在准备中，可以继续完成设置。'),
        home.status === 'unavailable' && h('p', { role: 'status' }, '原主对话暂不可用。可恢复原会话，或在这里创建新的主对话。'),
        h('label', { className: 'fc-field' }, '选择陪伴工作区', h('select', { value: selected?.id || '', disabled: busy || locked,
          onChange: e => { choose(e.target.value); setScopeChoice(null); setError(''); setNotice(''); } },
          h('option', { value: '', disabled: true }, '请选择工作区'),
          ...options.map(w => h('option', { key: w.id, value: w.id }, w.title)))),
        selected && !same && scopes.length > 0 && h('label', { className: 'fc-field' }, '主对话的个人记忆空间',
          h('select', { value: scope?.id || '', disabled: busy || locked, onChange: e => setScopeChoice(e.target.value) },
            h('option', { value: '' }, '本人 / 日常'), ...scopes.map(s => h('option', { key: s.id, value: s.id }, s.principalId + ' / ' + s.spaceId)))),
        selected && h('p', { className: 'fc-memory-meta' }, '启用长期记忆后，只共享「' +
          ((same && home.principalId) || scope?.principalId || '本人') + ' / ' + ((same && home.spaceId) || scope?.spaceId || '日常') + '」中的已确认偏好。'),
        editing && selected && !same && h('p', null, '切换后，原主对话中待发的提问会取消，聊天记录会保留。'),
        h('div', { className: 'fc-actions' },
          h('button', { className: 'fc-primary', disabled: busy || locked || !selected || (active && same),
            onClick: () => submit('activate') }, busy ? '正在处理…' : home.status === 'pending' && same ? '继续设置' : '在这里启用小肥鱼'),
          same && ['unavailable','pending'].includes(home.status) && h('button', { disabled: busy || locked, onClick: () => submit('replace') }, '重新建立主对话'),
          ['active','pending','unavailable'].includes(home.status) && h('button', { disabled: busy || locked, onClick: () => submit('pause') }, '暂停陪伴'))),
      notice && h('p', { role: 'status' }, notice), error && h('p', { role: 'alert' }, error));
  }
  function changeTabByKey(event, items, selected, select) {
    const current = items.findIndex(([key]) => key === selected);
    const next = { ArrowRight: (current + 1) % items.length, ArrowLeft: (current + items.length - 1) % items.length, Home: 0, End: items.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    select(items[next][0]);
    event.currentTarget.parentElement.querySelectorAll('[role="tab"]')[next]?.focus();
  }
  function Section() {
    const [data, setData] = React.useState(null), [draft, setDraft] = React.useState(null);
    const [roleId, setRoleId] = React.useState(''), [page, setPage] = React.useState(guideState.returnScreen ? 'screen' : 'role');
    const tab = page === 'backup' ? 'memory' : page;
    const [busy, setBusy] = React.useState(false), [error, setError] = React.useState(''), [status, setStatus] = React.useState('');
    const accept = value => {
      setData(value);
      if (value.protocolVersion === 7) {
        setDraft(structuredClone(value.config));
        setRoleId(previous => value.config.roles.some(r => r.id === previous) ? previous : value.config.roles[0].id);
      }
    };
    React.useEffect(() => { let active = true; json('/fish-console/config').then(value => { if (active) accept(value); }).catch(e => { if (active) setError(e.message); }); return () => { active = false; }; }, []);
    React.useEffect(() => {
      let active = true;
      const timer = setInterval(() => json('/fish-console/coverage').then(value => {
        if (active) setData(previous => previous ? { ...previous, ...value,
          companion: value.companion?.revision < previous.companion?.revision ? previous.companion : value.companion } : previous);
      }).catch(() => {}), 8000);
      return () => { active = false; clearInterval(timer); };
    }, []);
    if (!data || data.protocolVersion !== 7 || !draft) return h('div', { className: 'fish-console' }, h('style', null, consoleStyles),
      h('p', { role: error || data ? 'alert' : 'status' }, error || (data ? '控制台接口已升级，请刷新设置页或重启 DSH 后使用。' : '正在读取控制台…')));
    const role = draft.roles.find(r => r.id === roleId) || draft.roles[0];
    const roleName = id => draft.roles.find(r => r.id === id)?.label || data.config.roles.find(r => r.id === id)?.label || id || '未绑定';
    const dirty = JSON.stringify(draft) !== JSON.stringify(data.config);
    const edit = fn => { setDraft(previous => fn(previous)); setStatus(''); };
    const editRole = patch => edit(c => ({ ...c, roles: c.roles.map(r => r.id === role.id ? { ...r, ...patch } : r) }));
    const editPrivate = patch => editRole({ privateChat: { ...role.privateChat, ...patch } });
    const bindWorkspace = (target, checked) => edit(c => ({ ...c, bindings: { workspaces: [...c.bindings.workspaces.filter(b => b.workspace !== target), ...(checked ? [{ workspace: target, roleId: role.id }] : [])] } }));
    const save = async () => {
      setBusy(true); setError(''); setStatus('正在保存…');
      try { await json('/fish-console/config', { config: draft, baseRevision: data.baseRevision }); const saved = await json('/fish-console/config'); accept(saved); setStatus(saved.identitySync?.state === 'complete' ? '已保存；插件名字和称呼已同步，后续请求使用新角色规则。' : '控制台已保存；插件名称同步有待处理项，请查看下方结果。'); }
      catch (e) { setStatus(''); setError(e.message); } finally { setBusy(false); }
    };
    const refresh = async () => { setBusy(true); setError(''); try { accept(await json('/fish-console/config')); setStatus('已刷新'); } catch (e) { setError(e.message); } finally { setBusy(false); } };
    const syncNamesNow = async () => {
      setBusy(true); setError(''); setStatus('正在核对并同步插件名字和称呼…');
      try { const value = await json('/fish-console/sync', { baseRevision: data.baseRevision }); setData(previous => ({ ...previous, ...value })); setStatus(value.identitySync?.state === 'complete' ? '插件名字和称呼已同步。' : '同步已检查，请查看各插件结果。'); }
      catch (e) { setStatus(''); setError(e.message); } finally { setBusy(false); }
    };
    const connectPrivate = async channel => {
      setBusy(true); setError(''); setStatus('正在核对专用会话并保存私信连接…');
      try { const value = await json('/fish-console/private-connect', { baseRevision: data.baseRevision, roleId: role.id, channel }); setData(previous => ({ ...previous, ...value })); setStatus(value.connection.message); }
      catch (e) { setStatus(''); setError(e.message); } finally { setBusy(false); }
    };
    const workspaceMap = new Map((data.workspaces || []).map(w => [w.path, w]));
    for (const b of draft.bindings.workspaces) if (!workspaceMap.has(b.workspace)) workspaceMap.set(b.workspace, { path: b.workspace, title: b.workspace, available: false });
    const workspaces = [...workspaceMap.values()];
    const sessionMap = new Map((data.sessions || []).map(s => [s.id, s]));
    const sessions = [...sessionMap.values()];
    const field = (label, value, onChange, maxLength, placeholder) => h('label', { className: 'fc-field' }, label, h('input', { value, disabled: busy, maxLength, placeholder, onChange: e => onChange(e.target.value) }));
    const roleProfile = h(React.Fragment, null,
      h('section', { className: 'fc-card', 'aria-label': '角色信息' }, h('h3', null, '角色信息'),
        h('div', { className: 'fc-fields' },
          h('div', { className: 'fc-wide' }, field('角色名称（用于区分）', role.label, value => editRole({ label: value }), 40)),
          field('它的名字', role.selfName, value => editRole({ selfName: value }), 16), field('它对我的称呼', role.ownerName, value => editRole({ ownerName: value }), 16))),
      h('section', { className: 'fc-card', 'aria-labelledby': 'fc-persona-title' },
        h('h3', { id: 'fc-persona-title' }, '统一人设'), h('p', { id: 'fc-persona-help', style: muted }, '正文可用 {{selfName}} 和 {{ownerName}} 引用名字与称呼。'),
        h('textarea', { rows: 10, value: role.persona, disabled: busy, 'aria-labelledby': 'fc-persona-title', 'aria-describedby': 'fc-persona-help', onChange: e => editRole({ persona: e.target.value }) }),
        h('p', { style: muted }, '完整人设由本控制台注入。')));
    const nameSync = h('section', { className: 'fc-card', 'aria-label': '插件名字和称呼同步' },
        h('h3', null, '插件名字和称呼同步'),
        h('p', { style: muted }, '保存角色后，鱼的心情同步名字和称呼，刷 B 站同步对你的称呼。'),
        h('div', { className: 'fc-actions' }, h('button', { style: control, disabled: busy || dirty, onClick: syncNamesNow }, '重新同步名字和称呼'),
          dirty && h('span', { style: muted }, '先保存本页修改，再同步。')),
        data.identitySync?.message && h('p', { role: 'status' }, data.identitySync.message),
        h('div', { className: 'fc-grid' }, ...Object.entries(data.identitySync?.results || {}).filter(([key]) => Object.hasOwn(syncPluginNames, key)).map(([key, item]) => h('div', { key, className: 'fc-card' },
          h('div', { className: 'fc-card-heading' }, h('strong', null, syncPluginNames[key]), h('span', { className: 'fc-badge', 'data-tone': item.state === 'synced' ? 'success' : ['partial', 'failed', 'conflict', 'unsupported'].includes(item.state) ? 'warning' : undefined }, syncNames[item.state] || item.state)),
          h('div', { style: muted }, item.message)))),
        h('details', null, h('summary', null, '同步范围与说明'), h('p', { style: muted }, '心情按已有绑定同步，昵称由心情插件单独管理。刷 B 站使用全局称呼。多个角色共用的名称发生冲突时会在这里提示。')),
        !data.identitySync?.checkedAt && h('p', { style: muted }, '尚未同步，保存或点上方按钮后检查。'),
        data.identitySync?.checkedAt && h('p', { style: muted }, '最近检查：' + new Date(data.identitySync.checkedAt).toLocaleString()));
    const profile = role.privateChat;
    const privateSaved = data.privateChat?.find(item => item.roleId === role.id);
    const home = data.companion, managedPrivate = home?.status === 'active' && home.roleId === role.id;
    const workspaceChoices = privatePage => workspaces.map(w => {
      const binding = draft.bindings.workspaces.find(b => b.workspace === w.path);
      const companionScope = privatePage && managedPrivate && w.path === home.workspace && (!binding || binding.roleId === role.id);
      const checked = companionScope || binding?.roleId === role.id;
      return h('label', { key: w.path, className: 'fc-choice' },
        h('input', { type: 'checkbox', checked, disabled: busy || companionScope || (!w.available && !checked),
          onChange: e => bindWorkspace(w.path, e.target.checked) }), ' ', w.title,
        h('div', { style: { ...muted, marginLeft: 22 } }, w.path, !w.available ? ' · 当前不可用' : '',
          companionScope ? ' · 当前陪伴工作区' : binding && binding.roleId !== role.id ? ' · 已绑定 ' + roleName(binding.roleId) + '，勾选会改为当前角色' : ''));
    });
    const emptyWorkspaces = !workspaces.length && h('p', { className: 'fc-empty' }, '暂无工作区。在 DSH 中打开工作区后，点击刷新即可选择。');
    const projectRoles = h('details', null, h('summary', null, '项目会话角色（可选）'),
      h('p', { style: muted }, '选中工作区并保存后，其中的普通会话和子代理会使用「' + role.label + '」。'),
      emptyWorkspaces, ...workspaceChoices(false));
    const isHomeSession = session => !!home?.nativeId && session.nativeId === home.nativeId;
    const canChoosePrivate = session => !isHomeSession(session) && !session.ambiguous && !session.parentId && session.origin !== 'subagent' && draft.bindings.workspaces.some(b => b.workspace === session.workspace && b.roleId === role.id);
    const privatePage = h('div', null,
      h('p', null, '统一人设描述鱼是谁；这里补充“你是谁、你们的关系，以及只在与你私聊时使用的相处规则”。专属规则叠加在统一人设之后，不继承到子代理，也不写进群聊或插件的全局人设。'),
      h('section', { className: 'fc-card', 'aria-label': '私聊身份与规则' },
      h('h3', null, '私聊身份与规则'),
      managedPrivate && h('p', null, '主对话「' + home.title + '」已使用下面的私聊称呼和相处规则。'),
      h('label', { className: 'fc-choice' }, h('input', { type: 'checkbox', checked: profile.enabled, disabled: busy, onChange: e => editPrivate({ enabled: e.target.checked }) }), managedPrivate ? ' 在所选工作区的本机聊天和已绑定的平台私信中也使用这些规则' : ' 启用与我的私聊身份'),
      field('私聊时它怎么称呼我', profile.ownerName, value => editPrivate({ ownerName: value }), 16, '留空沿用：' + role.ownerName),
      h('label', { className: 'fc-field', style: { marginTop: 16 } }, '我的个人情况、与鱼的关系和专属相处规则',
        h('textarea', { rows: 10, maxLength: 12000, disabled: busy, value: profile.persona,
          placeholder: '例如：我希望你了解的个人情况；我们之间的称呼、习惯；与你私聊时需要特别照顾的沟通方式。请按自己的意愿填写。', onChange: e => editPrivate({ persona: e.target.value }) })),
      h('p', { style: muted }, '可用 {{selfName}}、{{ownerName}} 引用本轮名字和私聊称呼。这里只保存你填写的内容，不预设你们的关系。')),
      h('details', { style: { margin: '16px 0' } }, h('summary', null, '本机私聊工作区'),
        h('p', { style: muted }, '现有和新建的本机聊天都会使用所选工作区的私聊规则。这里和「统一角色」共用工作区设置。要让这些聊天共享偏好，请在「记忆」页开启工作区记忆授权。'),
        emptyWorkspaces, ...workspaceChoices(true)),
      h('h3', null, '绑定我的平台私信账号'),
      h('p', { style: muted }, '先填写账号、选择专用会话并保存，再点连接按钮。连接只配置入口，不发送测试私信。QQ 连接服务仍在通到QQ中设置；同一会话连接了群聊、其他人或公开任务时，会提示冲突。'),
      ...[['bili', 'B站', 'uid', 'B站 UID（数字账号）'], ['qq', 'QQ', 'number', '我的 QQ号']].map(([channel, label, key, inputLabel]) => {
        const binding = profile[channel], saved = privateSaved?.[channel];
        const suggestion = channel === 'bili' ? data.privateSuggestions?.bili : data.privateSuggestions?.qq?.[0];
        return h('div', { key: channel, style: card }, h('h3', { style: { marginTop: 0 } }, label + ' 私信'),
          field(inputLabel, binding[key], value => editPrivate({ [channel]: { ...binding, [key]: value } }), channel === 'bili' ? 16 : 12),
          suggestion?.[key] && h('button', { style: control, disabled: busy, onClick: () => {
            edit(c => ({ ...c, roles: c.roles.map(r => r.id !== role.id ? r : { ...r, privateChat: { ...r.privateChat, [channel]: { ...r.privateChat[channel], [key]: suggestion[key] } } }) }));
            setStatus('已把插件现有账号填入草稿；请自行核对是否为本人，再保存。');
          } }, '填入插件当前账号（需你核对）'),
          h('label', { className: 'fc-field', style: { margin: '16px 0' } }, label + ' 专用私聊会话 ',
            h('select', { style: control, value: binding.sessionId, disabled: busy, onChange: e => editPrivate({ [channel]: { ...binding, sessionId: e.target.value } }) }, h('option', { value: '' }, '请选择专用会话'),
              ...sessions.map(session => h('option', { key: session.id, value: session.id, disabled: session.id !== binding.sessionId && !canChoosePrivate(session) }, session.title + ' · ' + (session.workspace || '未分组'))))),
          h('button', { style: control, disabled: busy || dirty || !profile.enabled || !binding[key] || !binding.sessionId, onClick: () => connectPrivate(channel) }, channel === 'bili' ? '连接并启用 B站私信' : '保存到 QQ 私聊绑定'),
          saved && h('p', { style: muted }, saved.account ? saved.account + ' · ' : '', saved.message),
          channel === 'bili' && h('p', { style: muted }, 'B站当前插件共用一个互动入口。连接会启用本人私信接收；已有自动刷或公开互动正在使用入口时会拒绝覆盖。自动公开动态的原目标会保留。'));
      }),
      dirty && h('p', { style: muted }, '有未保存修改；请先保存控制台设置，平台连接按钮随后可用。'),
      h('p', { style: muted }, '仅凭聊天正文里自称本人、昵称或账号不能触发专属规则。规则在下一条来源可确认的新私聊中生效；关闭此身份只停止专属规则，不删除平台连接。'));
    const coverage = data.coverage || { records: [], counters: {}, categories: [] };
    const coveragePage = h('div', null,
      h('p', null, '覆盖检查对应已保存的设置。绑定或尝试注入后，仍需观察到实际请求，才会显示“确认携带”。'),
      h('p', { style: muted }, '只观察经过 DSH 模型入口的请求，不代表模型执行成功或一定遵循人设。仅保留本次加载后最近 ' + (coverage.limit || 200) + ' 条元数据，不保存聊天正文；不改写插件内部请求。'),
      (!data.capabilities?.modelEntry || coverage.observationErrors > 0) && h('p', { role: 'alert' }, '模型入口观察接口不可用或有观察失败；此时不能判断完整覆盖。'),
      h('div', { className: 'fc-grid' }, ...coverage.categories.map(category => {
        const records = coverage.records.filter(r => r.category === category);
        const historical = records.filter(r => r.currentBinding === false || (r.roleId && !r.currentRevision));
        const current = records.filter(r => !historical.includes(r));
        return h('div', { key: category, className: 'fc-card' }, h('strong', null, categoryNames[category] || category), h('div', { style: muted }, records.length ? `当前设置下 ${current.length} 条观测：` + Object.keys(statusNames).map(state => `${statusNames[state]} ${current.filter(r => r.status === state).length}`).join('，') + (historical.length ? `；另有 ${historical.length} 条旧绑定／版本记录` : '') : '尚未观察到请求'));
      })),
      h('h3', null, '后台任务的会话归属'),
      h('p', { style: muted }, '以下只读检查插件保存的目标，不代表任务已执行。目标会话使用其所在工作区绑定的角色。'),
      !data.integrations?.tasks?.length && h('p', { className: 'fc-empty' }, '暂无可检查的后台任务。'),
      ...(data.integrations?.tasks || []).map(task => h('div', { key: task.id, style: card }, h('strong', null, task.label),
        h('div', null, task.title || (task.sessionId ? task.sessionId : '插件自动挑选会话')), h('div', { style: muted }, task.workspace || '', task.enabled === false ? ' · 自动任务未开启' : ''),
        h('div', null, task.roleId ? '已配置角色：' + roleName(task.roleId) + '（待请求验证）' : task.state === 'automatic' ? '目标未固定，无法预先确认角色' : '目标未绑定角色或归属未知'),
        task.workspace && workspaceMap.get(task.workspace)?.available && h('button', { style: control, disabled: busy, onClick: () => { bindWorkspace(task.workspace, true); setStatus('已将目标所在工作区加入当前角色的绑定草稿，请保存；该工作区内的所有会话都会使用此角色。'); } }, '绑定所在工作区到当前角色'))),
      ...(data.integrations?.notes || []).map((note, i) => h('p', { key: i, style: muted }, note.message)),
      h('h3', null, '会话检查'),
      !sessions.length && h('p', { className: 'fc-empty' }, '暂无会话，创建会话后会在这里显示检查结果。'),
      ...sessions.map(s => {
        const last = s.lastRequest;
        const message = !s.roleId ? (s.roleStatus === 'unresolved' ? '归属不明' : '未绑定角色') : last ? (last.currentBinding === true && last.roleId === s.roleId && last.revision === s.revision ? statusNames[last.status] : '已有历史记录，等待当前角色的新请求') : s.assemblyAttempt?.roleId === s.roleId && s.assemblyAttempt?.revision === s.revision ? '已尝试注入，尚未观察到请求' : '已绑定，等待请求';
        return h('div', { key: s.id, className: 'fc-card' }, h('strong', null, s.title), ' · ', message, h('div', { style: muted }, s.roleId ? roleName(s.roleId) + ' · ' + (sourceNames[s.source] || s.source) : s.workspace));
      }),
      h('h3', null, '最近请求'),
      !coverage.records.length && h('p', { className: 'fc-empty' }, '尚未观察到请求。在已绑定的工作区发起对话后，结果会自动更新。'),
      ...[...coverage.records].reverse().slice(0, 40).map(r => h('div', { key: r.id, style: card }, h('strong', null, (categoryNames[r.category] || r.category) + ' · ' + statusNames[r.status]),
        r.privateInput && h('div', null, '本人私聊规则：' + ({ covered: '确认携带', uncovered: '未携带', unexpected: '来源不符，需要检查' }[r.privateInput.status] || r.privateInput.status) + (r.privateInput.channel ? ' · ' + r.privateInput.channel : '')),
        h('div', null, r.reason), h('div', { style: muted }, r.sessionId ? (sessionMap.get(r.sessionId)?.title || r.sessionId) : '无可靠会话归属', r.roleId ? ' · 预期角色 ' + roleName(r.roleId) + ' · ' + r.revision : '', r.currentBinding === false ? ' · 旧绑定或版本记录' : r.roleId && !r.currentRevision ? ' · 非当前角色版本' : '', ' · ' + new Date(r.observedAt).toLocaleTimeString()))));
    const bound = draft.bindings.workspaces.some(b => b.roleId === role.id);
    const globalTab = tab === 'proactive' || tab === 'screen' || tab === 'desktop' || tab === 'memory';
    const memoryPanelProps = key => ({
      id: 'fc-memory-panel-' + key, hidden: page !== key, tabIndex: 0,
      role: tab === 'memory' ? 'tabpanel' : undefined,
      'aria-labelledby': tab === 'memory' ? 'fc-memory-tab-' + key : undefined,
    });
    return h('div', { className: 'fish-console' },
      h('style', null, consoleStyles),
      h('header', { className: 'fc-header' }, h('h2', null, '统一角色控制台')),
      data.configError && h('p', { role: 'alert' }, data.configError),
      data.bindingMigration && h('p', { role: 'status' }, data.bindingMigration),
      data.catalog?.registryAvailable === false && h('p', { role: 'alert' }, 'DSH 工作区名单暂不可用，新绑定可能无法保存。'),
      h('div', { className: 'fc-toolbar', 'aria-label': '控制台保存操作' },
        h('div', { className: 'fc-toolbar-line' },
          h('button', { className: 'fc-primary', disabled: busy || !dirty, onClick: save }, busy ? '处理中…' : '保存控制台设置'),
          h('button', { disabled: busy || dirty, title: dirty ? '先保存或撤销未保存修改，再刷新' : '重新读取控制台设置', onClick: refresh }, '刷新'),
          dirty && h('button', { disabled: busy, onClick: () => { setDraft(structuredClone(data.config)); setError(''); setStatus('已撤销本页未保存修改'); } }, '撤销未保存修改'),
          h('span', { className: 'fc-save-state', 'data-dirty': dirty, role: 'status' }, busy ? '正在处理…' : dirty ? '有未保存修改' : '角色设置已保存')),
        globalTab && h('p', { className: 'fc-toolbar-note' }, tab === 'proactive' ? '主动提问的时段、话题和开关在下方保存。' : tab === 'screen' ? '屏幕设置即时保存，无需点击此处保存。' : tab === 'memory' ? '记忆设置和备份在各自页面保存。' : '桌宠设置在下方直接生效，轮换时间单独保存。')),
      !globalTab && h('div', { className: 'fc-role-picker' },
      h('label', { className: 'fc-field' }, '当前编辑角色', h('select', { value: role.id, disabled: busy, onChange: e => { setRoleId(e.target.value); setStatus(''); } }, ...draft.roles.map(r => h('option', { key: r.id, value: r.id }, r.label)))),
      h('div', { className: 'fc-actions' }, h('button', { disabled: busy || draft.roles.length >= 32, title: draft.roles.length >= 32 ? '最多创建 32 个角色' : '复制人设，私聊账号与工作区绑定需重新设置', onClick: () => {
        const id = 'role-' + Date.now().toString(36); edit(c => ({ ...c, roles: [...c.roles, { ...role, id, label: (role.label + '副本').slice(0, 40), privateChat: { ...structuredClone(role.privateChat), enabled: false, localSessions: [], bili: { uid: '', sessionId: '' }, qq: { number: '', sessionId: '' } } }] })); setRoleId(id);
      } }, '复制为新角色'),
      h('button', { className: 'fc-danger', disabled: busy || bound || draft.roles.length <= 1, title: bound ? '先解除当前角色的工作区绑定' : draft.roles.length <= 1 ? '至少保留一个角色' : '删除后保存生效，保存前可以撤销', onClick: () => { edit(c => ({ ...c, roles: c.roles.filter(r => r.id !== role.id) })); setRoleId(draft.roles.find(r => r.id !== role.id).id); } }, '删除未绑定角色'))),
      h('div', { className: 'fc-tabs', role: 'tablist', 'aria-label': '控制台功能' }, ...tabs.map(([key, label]) => h('button', {
        key, id: 'fc-tab-' + key, role: 'tab', 'aria-selected': tab === key, 'aria-controls': 'fc-settings-panel',
        tabIndex: tab === key ? 0 : -1, onKeyDown: e => changeTabByKey(e, tabs, tab, setPage), onClick: () => { if (tab !== key) setPage(key); },
      }, label))),
      status && h('p', { className: 'fc-feedback', role: 'status' }, status), error && h('p', { role: 'alert' }, error),
      h('div', { id: 'fc-settings-panel', role: 'tabpanel', 'aria-labelledby': 'fc-tab-' + tab, tabIndex: 0 },
        tab === 'memory' && h('div', { className: 'fc-memory-nav', role: 'tablist', 'aria-label': '记忆功能' },
          ...memoryTabs.map(([key, label]) => h('button', {
            key, id: 'fc-memory-tab-' + key, role: 'tab', 'aria-selected': page === key, 'aria-controls': 'fc-memory-panel-' + key,
            tabIndex: page === key ? 0 : -1, onKeyDown: e => changeTabByKey(e, memoryTabs, page, setPage), onClick: () => setPage(key),
          }, label))),
        home && h(CompanionCard, { home, workspaces, spaces: data.companionSpaces, config: data.config,
          role: data.config.roles.find(r => r.id === role.id) || data.config.roles[0], locked: busy,
          openQuestions: tab === 'proactive' ? undefined : () => {
            setPage('proactive');
            document.getElementById('fc-tab-proactive')?.focus();
          },
          onChange: value => setData(prev => value.revision < prev.companion.revision ? prev : { ...prev, companion: value }) }),
        tab === 'role' && roleProfile,
        tab === 'role' && nameSync,
        tab === 'role' && projectRoles,
        tab === 'private' && privatePage,
        tab === 'coverage' && coveragePage,
        tab === 'proactive' && h(ProactivePage, { key: home?.revision, openTab: setPage }),
        h(ScreenPage, { active: tab === 'screen', sessions, companion: home }),
        h('div', memoryPanelProps('memory'), h(MemoryPage, { active: page === 'memory' })),
        tab === 'memory' && h('div', memoryPanelProps('backup'), page === 'backup' && h(BackupPage,{home,workspaces,roleIds:data.config.roles.map(r=>r.id),
          openMemory: () => {
            setPage('memory');
            document.getElementById('fc-memory-tab-memory')?.focus();
          },
          createRole:async id=>{
            const v=await json('/fish-console/memory-backup/role',{roleId:id,baseRevision:data.baseRevision,confirm:true});
            setData(old=>({...old,config:v.config,baseRevision:v.baseRevision}));
            setDraft(old=>old.roles.some(r=>r.id===id)?old:{...old,roles:[...old.roles,v.config.roles.find(r=>r.id===id)]});
          },
          onHome:companion=>setData(old=>({...old,companion}))})),
        h(DesktopPage, { active: tab === 'desktop', sessions })));
  }
  let backupModule;
  function BackupPage(props) {
    const [Panel,setPanel]=React.useState(null), [error,setError]=React.useState('');
    React.useEffect(()=>{
      let active=true;
      backupModule ??= import('/fish-console/memory-backup/panel.js?load='+Date.now()).then(m=>m.backupPanel(React,json));
      backupModule.then(view=>{if(active)setPanel(()=>view);}).catch(()=>{
        backupModule=undefined;if(active)setError('记忆备份页面加载失败，请重新打开此页。');
      });
      return ()=>{active=false;};
    },[]);
    return Panel?h(Panel,props):h('p',{role:error?'alert':'status'},error||'正在加载记忆备份…');
  }
  let desktopModule;
  let proactiveModule;
  function ProactivePage({openTab}) {
    const [Panel,setPanel]=React.useState(null), [error,setError]=React.useState('');
    React.useEffect(()=>{
      let active=true;
      // DSH can reload the plugin inside the same webview. Import the current panel once per activation.
      proactiveModule ??= import('/fish-console/avatar/proactive-settings.js?load=' + Date.now()).then(m=>m.proactiveSettings(React,json));
      proactiveModule.then(p=>{if(active)setPanel(()=>p);}).catch(()=>{
        proactiveModule=undefined;if(active)setError('主动提问设置加载失败，请重新打开此页。');
      });
      return ()=>{active=false;};
    },[]);
    return Panel?h(Panel,{openTab}):h('p',{role:error?'alert':'status'},error||'正在加载主动提问设置…');
  }
  function DesktopPage({ active, sessions }) {
    const [Panel, setPanel] = React.useState(null), [error, setError] = React.useState('');
    React.useEffect(() => {
      if (!active) return;
      let live = true;
      desktopModule ??= import('/fish-console/avatar/desktop-settings.js?load=' + Date.now()).then(module => module.desktopSettings(React));
      desktopModule.then(view => { if (live) { setPanel(() => view); setError(''); } }).catch(() => {
        desktopModule = undefined;
        if (live) setError('桌宠设置尚未加载，请重新加载控制台插件或重启 DSH。');
      });
      return () => { live = false; };
    }, [active]);
    return Panel ? h(Panel, { active, sessions })
      : active ? h('p', { role: error ? 'alert' : 'status' }, error || '正在加载桌宠设置…') : null;
  }
  function apply(ctx) {
    const slots = ctx.get('slots'); if (!slots) return;
    navigateHome = sessionId => {
      const workspace = ctx.get('uiWorkspace');
      if (!workspace?.openSession) throw Error('可以在所选工作区的会话列表中打开「与小肥鱼聊天」。');
      workspace.openSession(sessionId);
    };
    navigateSettings = id => {
      if (!slots.entries('settings.section').some(entry => entry.options?.id === id)) throw new Error('目标设置页尚未加载');
      const entry = slots.entries('sidebar.settings').find(item => typeof item.store?.create === 'function');
      const shell = entry?.store.create();
      if (typeof shell?.actions?.openSection !== 'function') throw new Error('宿主未提供设置页跳转接口');
      shell.actions.openSection(id);
    };
    slots.inject('settings.section', () => slots.register({ name: 'settings.section', id: 'fish-console', order: 55, label: () => '大肥鱼工作区' }, Section));
    slots.inject('settings.action', () => slots.register({ name: 'settings.action', id: 'fish-screen-guide-return', order: 10 }, GuideActions));
    ctx.effect?.(() => {
      let disposed = false, stop;
      import('/fish-console/avatar/desktop-client.js?v=0.15.0').then(module => {
        if (!disposed) stop = module.installDesktopBridge();
      }).catch(error => console.warn('[fish-console] 桌宠联动未加载', error));
      return () => { disposed = true; stop?.(); };
    });
    ctx.effect?.(() => () => { endGuide(); navigateSettings = navigateHome = undefined; proactiveModule = desktopModule = undefined; });
  }
  return { apply, inject: ['slots'] };
}});
