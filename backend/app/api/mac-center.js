"use strict";
// The document has one active section and, where appropriate, the existing web
// console's script. Keep app-specific state lexical, including unsaved secrets.
(() => {
  const id = key => document.getElementById(key);
  const all = selector => Array.from(document.querySelectorAll(selector));
  const text = (key, value) => { id(key).textContent = value ?? ""; };
  const section = document.body.dataset.macSection;
  if (window.fishWindows) {
    document.querySelectorAll(".macBody p, .macBody small, .macBody label").forEach(el => {
      for (const n of el.childNodes) if (n.nodeType === Node.TEXT_NODE)
        n.nodeValue=n.nodeValue.replaceAll("菜单栏","托盘").replaceAll("钥匙串","Windows 凭据保护");
    });
    id("macLogin").previousElementSibling.textContent = "登录 Windows 时启动";
    id("macQQEnabled").disabled = true;
    id("macQQEnabled").parentNode.lastChild.textContent = " 候选版仅保存凭证，禁止连接正式 QQ";
    id("macDBMode").disabled = true;
    for (const name of ["upgrade", "import", "export"])
      document.querySelector('[data-action-mac="'+name+'"]')?.remove();
  }
  const bridge = window.fishWindows && window === top
    ? {postMessage: action => window.chrome.webview.postMessage({bridge:'fish', action})}
    : window.webkit?.messageHandlers?.fish;
  const content = document.querySelector(".macBody");
  const activeValues = new Set();
  const configForms = { macKimi: ["macAPI"], macQQ: ["macSecret"], macDB: ["macDBPassword"] };
  const restartNote = "本机服务将自动重启。请先保存其他修改，稍后从" + (window.fishWindows ? "托盘" : "菜单栏") + "重新打开控制中心。";
  const approval = document.createElement("label");
  const initialize = document.createElement("input");
  initialize.type = "checkbox";
  initialize.id = "macDBInitialize";
  approval.append(initialize," 本次允许初始化指定的独立空库");
  id("macExisting").append(approval);
  // Connection changes now reload automatically. Keep an explicit repair
  // action in System for disconnected or deliberately stopped services.
  id("macFolder").closest(".card").querySelector(".actions").append(id("macRestart").querySelector("button"));
  text("macRestart", "本机服务正在重新启动，稍后请重新打开控制中心。");
  const targetPanel = location.hash.slice(1);
  let state, appearance, outreach, phase = 1, activated = false;
  let request = 0;
  let feedback;
  for (const el of all("[data-on]")) el.hidden = !el.dataset.on.split(" ").includes(section);
  for (const link of all(".rail [data-id]")) {
    if (link.dataset.id === (section === "setup" ? "system" : section)) link.setAttribute("aria-current", "page");
  }
  if (!bridge) for (const b of all("[data-action-mac]")) b.hidden = true;

  function notice(message, error = false) {
    clearTimeout(feedback);
    id("macNotice").hidden = !message;
    id("macNotice").dataset.error = String(error);
    text("macNotice", message);
    if (message && !error) feedback = setTimeout(() => notice(""), 5000);
  }

  async function read(path, method = "GET", body) {
    const options = { method, cache:"no-store" };
    if (body !== undefined) {
      options.headers = { "Content-Type":"application/json" };
      options.body = JSON.stringify(body);
    }
    let response;
    try { response = await browserFetch(path, options); }
    catch { throw Error("本机服务暂时不可用。请稍后刷新页面。"); }
    if (response.status === 401 || response.status === 403) {
      content.hidden = true;
      wipe();
      throw Error("设置权限已失效。请关闭后重新打开控制中心。");
    }
    if (!response.ok) {
      const detail = (await response.json().catch(() => null))?.detail;
      throw Error(typeof detail === "string" && /[\u4e00-\u9fff]/u.test(detail) ?
        detail : (response.status === 422 ? "请检查输入内容和范围。" : "操作未完成，请重新读取后再试。"));
    }
    return response.json();
  }

  function action(button, callback) {
    const form = button.tagName === "FORM" ? button : null;
    button.addEventListener(form ? "submit" : "click", async event => {
      event.preventDefault();
      if (button.dataset.busy) return;
      const control = form ? event.submitter : button;
      if (control) control.disabled = true;
      button.dataset.busy = "true";
      notice("");
      try { await callback(); }
      catch (error) { notice(error.message, true); }
      finally {
        delete button.dataset.busy;
        if (control) control.disabled = false;
      }
    });
  }

  function wipe() {
    for (const input of all("input[type=password], #pairCommand")) input.value = "";
  }

  function connected(ok) {
    text("macConnection", ok ? "本机服务已连接" : "本机连接中断");
    id("macConnection").dataset.ok = String(ok);
  }

  function showStatus(s) {
    connected(true);
    text("macVersion", "v" + s.version);
    id("macRestart").hidden = !s.pending_restart;
    text("macModel", s.kimi_state);
    text("macBot", s.qq_state);
    text("macPet", !s.opened ? "已关闭" : s.visible ? "显示中" : "已隐藏");
    text("macMute", s.muted ? "开启朗读" : "设为静音");
    text("macDnd", s.dnd ? "结束免打扰" : "开启免打扰");
    text("macKimiState", s.kimi_state);
    text("macKimiLast", s.kimi_last ? "最近调用 · " + s.kimi_last : "尚无模型请求记录。");
    if (section === "system" || section === "emotion" || section === "active") {
      // Connected functions stay out of the local-only path. The backend still
      // makes all authorization decisions, independent of these UI hints.
      const ready = s.model_available && !s.pending_restart;
      const control = id({system:"scProbe",emotion:"chatMode",active:"coTrial"}[section]);
      const hint = id("macModelHint") || document.createElement("p");
      if (!hint.id) {
        hint.id = "macModelHint";
        (section === "emotion" ? id("labModes") : control).after(hint);
      }
      const label = {system:"网关识图测试",emotion:"对话实验",active:"15 秒试问"}[section];
      hint.textContent = s.kimi_configured ? "连接配置已变化。请重启后台后再使用" + label + "。" :
        "配置 Kimi K3 后可使用" + label + "。";
      hint.hidden = ready;
      control.disabled = !ready;
    }
    text("macQQState", s.qq_state);
    text("macLogin", s.login ? "已开启，点击关闭" : "已关闭，点击开启");
    text("macVersionDetail", "v" + s.version + (s.build ? " · " + s.build.slice(0, 12) : ""));
    text("macSchema", s.schema);
    text("macPort", "127.0.0.1 · " + s.port);
    text("macFolder", s.directory);
    id("macGuide").hidden = !s.needs_setup;
    id("macForgetKimi").hidden = !s.has_kimi_item;
    id("macForgetQQ").hidden = !s.has_qq_item;
    approval.hidden = initialize.disabled = s.qa;
    if (s.notice && s.notice !== id("macNotice").dataset.last) {
      id("macNotice").dataset.last = s.notice;
      notice(s.notice);
    }
  }

  function fill(idOfForm) {
    if (activeValues.has(idOfForm)) return;
    if (idOfForm === "macKimi") {
      id("macURL").value = state.kimi_url || "";
      id("macAPI").placeholder = state.kimi_configured ? "已保存。留空不修改" : "未配置";
    } else if (idOfForm === "macQQ") {
      id("macAppID").value = state.qq_app_id || "";
      id("macSecret").placeholder = state.qq_configured ? "已保存。留空不修改" : "未配置";
      id("macQQEnabled").checked = state.qq_enabled;
      const captions = id("macCaption");
      captions.checked = state.owner_captions;
      captions.disabled = !state.caption_available;
      captions.dataset.generation = state.caption_generation ?? "";
      captions.dataset.approved = String(state.owner_captions);
      captions.parentElement.replaceChildren(captions, state.caption_available ?
        (state.owner_captions ? " 在桌宠显示本人 QQ 私聊回复字幕" : " 在桌宠显示本人 QQ 私聊回复字幕（待授权）") :
        " 本人字幕未开启。请先连接 QQ、启用角色并绑定本人私聊，再回来授权。");
    } else if (idOfForm === "macDB") {
      id("macDBMode").value = state.database_mode;
      for (const [key, field] of Object.entries({ db_socket:"macSocket", db_port:"macDBPort", db_name:"macDBName", db_user:"macDBUser" }))
        id(field).value = state[key] ?? "";
      id("macDBPassword").placeholder = "可选";
      initialize.checked = false;
      dbMode();
    }
  }

  async function update() {
    const n = ++request;
    const data = await read("/v1/mac/state");
    if (n !== request) return;
    const previous = state;
    state = data;
    showStatus(data);
    for (const name of Object.keys(configForms)) fill(name);
    if (activated && section === "pet") {
      windowState((await read("/v1/settings/desktop")).window);
      if (previous.muted !== data.muted || previous.owner_captions !== data.owner_captions) {
        if (id("petForm").dataset.edited) notice("桌宠设置已在其他窗口更新。请刷新后再保存。", true);
        else await loadPet();
      }
    }
    if (activated && section === "active" && previous.dnd !== data.dnd) {
      if (id("coForm").dataset.edited) notice("免打扰已在其他窗口更新。请刷新后再保存。", true);
      else await loadCompanion();
    }
  }

  function dbMode() {
    const managed = id("macDBMode").value === "managed";
    id("macExisting").disabled = managed;
    id("macExisting").hidden = managed;
    if (managed) initialize.checked = false;
  }

  async function save(changes, form) {
    if (!Object.keys(changes).length) { activeValues.delete(form); notice("配置没有变化。"); return; }
    if (form) {
      activeValues.delete(form);
      for (const field of configForms[form]) id(field).value = "";
    }
    let result;
    try { result = await read("/v1/mac/config", "POST", changes); }
    catch (error) {
      if (form) activeValues.add(form);
      throw error;
    }
    notice(result.notice || "设置已保存。");
    if (result.pending_restart) {
      wipe();
      await update().catch(() => connected(false));
    } else await update();
  }

  function bindConfig() {
    function changed(field, value) { return value !== state[field] ? { [field]: value } : {}; }
    for (const name of [...Object.keys(configForms), "macAppearance", "macOutreach"]) {
      id(name).addEventListener("input", () => activeValues.add(name));
    }
    action(id("macKimi"), async () => {
      let url;
      try { url = new URL(id("macURL").value.trim()); }
      catch { throw Error("请输入有效的 Kimi K3 网关地址。"); }
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
          !url.pathname.replace(/\/+$/, "").endsWith("/v1"))
        throw Error("请输入以 /v1 结尾且不含账号、密码、查询和片段的 HTTPS 网关地址。");
      const kimi_url = url.href.replace(/\/+$/, "");
      const patch = changed("kimi_url", kimi_url);
      const key = id("macAPI").value.trim();
      if (!key && (!state.kimi_configured || patch.kimi_url)) throw Error("请为这个网关输入密钥。");
      if (key) patch.kimi_key = key;
      if (!confirm("将 Kimi K3 对话发送至 " + url.host + "。确认信任这个网关并保存？" + restartNote)) return;
      await save(patch, "macKimi");
    });
    action(id("macForgetKimi"), async () => {
      if (confirm("清除模型密钥并停用 QQ 连接？随后仅保留本机基础功能。" + restartNote)) await save({clear_kimi:true}, "macKimi");
    });
    action(id("macQQ"), async () => {
      const app = id("macAppID").value.trim();
      const secret = id("macSecret").value.trim();
      const enabled = id("macQQEnabled").checked;
      const patch = {...changed("qq_app_id", app), ...changed("qq_enabled", enabled)};
      if (secret) patch.qq_secret = secret;
      const captions = id("macCaption");
      if (!captions.disabled && captions.dataset.approved !== String(captions.checked)) {
        if (Object.keys(patch).length) throw Error("请先保存连接配置，待应用重新连接后再单独修改本人字幕授权。");
        if (captions.checked && !confirm("只在本机桌宠显示当前已绑定本人的 QQ 私聊回复字幕？更换绑定后需要重新授权。")) return;
        await save({owner_captions:captions.checked, caption_generation:Number(captions.dataset.generation)}, "macQQ");
        return;
      }
      if ((app && !/^\d{5,24}$/.test(app)) || (!app && (enabled || secret || state.qq_configured)))
        throw Error("请核对 5 至 24 位数字的 AppID。停用并删除凭证请用「清除 QQ 密钥」。");
      if (enabled && !state.kimi_configured) throw Error("连接 QQ 前，请先配置 Kimi K3。");
      if (((enabled && !state.qq_configured) || patch.qq_app_id) && !secret) throw Error("请为这个机器人填写 AppSecret。");
      if (Object.keys(patch).length) {
        const message = enabled ? "请确认其他服务和设备已断开此机器人。允许这里连接 QQ 并回复真实消息？" :
          "保存设置并保持 QQ 连接关闭？";
        if (!confirm(message + restartNote)) return;
        if (enabled) patch.qq_enabled = true;
      }
      await save(patch, "macQQ");
    });
    action(id("macForgetQQ"), async () => {
      if (confirm("停用 QQ 并清除已保存的机器人密钥？" + restartNote)) await save({clear_qq:true}, "macQQ");
    });
    id("macDBMode").addEventListener("change", dbMode);
    action(id("macDB"), async () => {
      const mode = id("macDBMode").value;
      const patch = changed("database_mode", mode);
      if (mode === "existing") {
        const socket = id("macSocket").value.trim(), port = id("macDBPort").valueAsNumber;
        if (!socket.startsWith("/") || [18764,18801,26801,26411,26831].includes(port)) throw Error("请指定独立数据库的本机套接字目录和端口。");
        if (!/^fish_mac_[a-z0-9_]{1,42}$/.test(id("macDBName").value.trim()))
          throw Error("数据库名应以 fish_mac_ 开头，后接 1 至 42 位小写字母、数字或下划线。");
        Object.assign(patch, changed("db_socket", socket), changed("db_port", port),
          changed("db_name", id("macDBName").value.trim()), changed("db_user", id("macDBUser").value.trim()));
        if (id("macDBPassword").value) patch.db_password = id("macDBPassword").value;
        if (initialize.checked && !initialize.disabled) patch.db_initialize = true;
      }
      if (Object.keys(patch).length && !confirm("切换连接不会搬移原数据。请确认已备份、目标库独立且未被其他应用使用。" +
        (patch.db_initialize ? "若目标为空库，本次将初始化数据库。" : "") + restartNote)) return;
      await save(patch, "macDB");
    });
  }

  async function home() {
    const stamp = new Date();
    text("macDate", stamp.toLocaleDateString("zh-CN",{month:"long",day:"numeric",weekday:"long"}));
    const hour = stamp.getHours();
    text("macHello", hour < 5 ? "夜深了" : hour < 12 ? "早上好" : hour < 14 ? "中午好" : hour < 18 ? "下午好" : "晚上好");
    const [counts, meta] = await Promise.all([read("/v1/mac/today"), read("/v1/settings/emotions")]);
    for (const key of ["Rooms","Messages","Tokens"]) text("mac" + key, counts[key.toLowerCase()].toLocaleString("zh-CN"));
    const home = meta.scopes.find(s => s.key === "home");
    if (!home) { text("macMood","陪伴主会话尚未启用。"); return; }
    const {snapshot} = await read("/v1/settings/emotions/scopes/home");
    const mood = {cheerful:"开心",quiet:"安静",lively:"活跃",subdued:"低落",settled:"平稳"};
    const summary = !meta.enabled ? "情绪引擎已暂停" : !snapshot ? "还没有心情记录" :
      "心情" + (mood[snapshot.mood] || "未知") + " · 模拟活力 " + Math.round(snapshot.energy);
    text("macMood", "陪伴主会话 · " + summary);
  }

  async function recent() {
    const memory = section === "memory";
    text("macRecordLabel", memory ? "最近的记忆召回" : "最近运行");
    const rows = await read("/v1/mac/recent" + (memory ? "?recalled=true" : ""));
    const status = {queued:"待生成", generating:"生成中", pending_delivery:"待投递", sending:"正在发送",
      qq_accepted:"腾讯已接受", delivery_unknown:"投递待核实", local_completed:"已完成", failed:"失败", skipped:"已跳过"};
    const lines = rows.map(row => {
      const li = document.createElement("li"), link = document.createElement("a");
      const strength = document.createElement("strong"), detail = document.createElement("small");
      link.href = "/mac?" + new URLSearchParams({section:"chat",conversation:row.room_id,run:row.id});
      strength.textContent = "#" + row.id + " · " + (row.channel === "qq" ? "QQ" : "本机") + " · " + (status[row.status] || "未知状态");
      detail.textContent = new Date(row.received_at).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"}) +
        " · " + row.rounds + " 轮推理 · " + row.tool_count + " 次工具调用 ›";
      link.append(strength, detail);
      li.append(link);
      return li;
    });
    id("macRecent").replaceChildren(...lines);
  }

  async function agent() {
    id("macBudget").append(id("budgetPanel"));
    const [capabilities, tools] = await Promise.all([read("/v1/admin/runtime/capabilities"),read("/v1/admin/runtime/tools")]);
    const labels = { streaming:"流式输出",tools:"工具调用", native_tools:"原生工具", native_tool_call:"原生工具调用", tool_feedback:"工具反馈", named_tool_choice:"指定工具",
      json_object:"结构化输出", token_estimate:"远程估算", token_estimation:"远程估算", vision:"图像输入" };
    const facts = Object.entries(capabilities.features).filter(([,v]) => typeof v === "boolean")
      .map(([key,value]) => (labels[key] || key) + (value ? "可用" : "不可用"));
    text("macCapabilities", facts.join(" · ") || "尚无能力检测记录，打开此页不会调用模型。");
    id("macTools").replaceChildren(...tools.map(t => {
      const item = document.createElement("li"), title = document.createElement("strong"), row = document.createElement("p");
      title.textContent = t.name + " · v" + t.version;
      row.textContent = t.description + " " + (t.permission === "public" ? "公开可用" : "仅已验证的本人私聊") +
        " · " + (t.enabled ? "已启用" : "已停用") + " · 超时 " + t.timeout_seconds + " 秒";
      item.append(title,row);
      return item;
    }));
  }

  function step(n) {
    phase = n;
    for (const element of all("[data-phase]")) {
      element.hidden = Number(element.dataset.phase) !== phase;
    }
    for (const b of all("[data-step]")) b.setAttribute("aria-pressed", String(Number(b.dataset.step) === phase));
    text("macStepNext", phase === 3 ? "完成设置" : "下一步");
  }

  async function setup() {
    [appearance, outreach] = await Promise.all([read("/v1/settings/desktop"), read("/v1/settings/companion")]);
    const o = appearance.options, p = outreach.options;
    id("macScene").value = o.scene;
    id("macScale").value = o.scale;
    id("macQuiet").checked = !o.voice;
    id("macReduced").checked = o.reduced;
    id("macFrom").value = p.start;
    id("macUntil").value = p.end;
    id("macOutreachEnabled").checked = p.enabled;
    id("macOutreachIdle").checked = p.idle;
    id("macOutreachActivity").checked = p.mac_activity;
    id("macOutreachEnabled").disabled = !outreach.owner_room && !p.enabled;
    const target = {pet:"本机桌宠",qq:"本人 QQ",smart:"智能选择"}[p.target];
    text("macOutreachHelp", "当前渠道为" + target + "，时间按 " + p.timezone + " 计算。" +
      (outreach.owner_room ? "" : "启用前需要在 QQ 管理中完成本人绑定。"));
    action(id("macAppearance"), async () => {
      const options = {...appearance.options,scene:id("macScene").value,scale:id("macScale").valueAsNumber,
        voice:!id("macQuiet").checked,reduced:id("macReduced").checked};
      const data = await read("/v1/settings/desktop","PUT",{revision:appearance.revision,options});
      appearance = {options,revision:data.revision};
      activeValues.delete("macAppearance");
      notice("桌宠外观已保存。");
    });
    action(id("macOutreach"), async () => {
      const options = {...outreach.options,enabled:id("macOutreachEnabled").checked,idle:id("macOutreachIdle").checked,
        mac_activity:id("macOutreachActivity").checked,start:id("macFrom").value,end:id("macUntil").value};
      if (!confirm("保存主动陪伴偏好？当前投递策略为" + target + "。修改策略可能结束进行中的等待。")) return;
      const data = await read("/v1/settings/companion","PUT",{revision:outreach.revision,options});
      outreach = {options,revision:data.revision};
      activeValues.delete("macOutreach");
      notice("陪伴偏好已保存。");
    });
    async function finish() {
      if (activeValues.size && !confirm("仍有未保存的修改。放弃这些修改，返回首页？")) return;
      await save({setup_completed:true});
      location.replace("/mac?section=home");
    }
    for (const b of all("[data-step]")) action(b, () => step(Number(b.dataset.step)));
    action(id("macStepNext"), () => phase < 3 ? step(phase + 1) : finish());
    action(id("macSkip"), finish);
    step(1);
  }

  function events() {
    for (const key of ["petForm", "coForm"]) {
      const form = id(key);
      form?.addEventListener("input", () => { form.dataset.edited = "true"; });
    }
    action(id("macReload"), () => {
      if ((!activeValues.size && !document.querySelector("form[data-edited]")) ||
          confirm("放弃尚未保存的修改并刷新？")) location.reload();
    });
    action(id("macHistory"), recent);
    if (bridge) for (const b of all("[data-action-mac]")) action(b, async () => {
      if (window !== window.top || !activated) return;
      const auth = await read("/v1/browser/session");
      if (!auth.can_manage) { wipe(); content.hidden = true; throw Error("需要重新打开控制中心。"); }
      if (b.dataset.actionMac === "close" && !confirm("只关闭桌宠窗口？后台服务继续运行。")) return;
      if (b.dataset.actionMac === "restart" && !confirm("重启本机服务将关闭当前窗口，未保存的修改将丢失。继续？")) return;
      bridge.postMessage(b.dataset.actionMac);
      notice("已请求" + b.textContent + "。");
      setTimeout(() => {
        if (!document.hidden) update().catch(() => connected(false));
      }, 1000);
    });
    window.addEventListener("pagehide", wipe);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        wipe();
        if (section === "memory") text("memEvidence","");
      } else if (activated) update().catch(() => connected(false));
    });
    window.addEventListener("pageshow", e => { if (e.persisted) location.reload(); });
    window.addEventListener("focus", () => {
      if (activated && !document.hidden) update().catch(() => connected(false));
    });
    if (typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel("fish-console-session");
      channel.addEventListener("message", event => {
        if (event.data === "logout" || event.data === "settings-locked") {
          wipe(); content.hidden = true; location.reload();
        }
      });
    }
  }

  async function open() {
    const auth = await read("/v1/browser/session");
    if (!auth.can_manage) {
      if (!["chat","emotion"].includes(section)) throw Error("需要本机设置权限。请关闭后重新打开控制中心。");
      text("macConnection", "只读监控");
      document.querySelector(".rail .logo").href = "/mac?section=chat";
      for (const label of all(".rail nav span")) label.hidden = true;
      for (const link of all(".rail nav a")) link.hidden = !["chat","emotion"].includes(link.dataset.id);
      if (section === "chat") await enterConsole();
      return;
    }
    await update();
    bindConfig();
    if (section === "home") await home();
    else if (section === "chat") await enterConsole();
    else if (section === "setup") await setup();
    else if (section !== "emotion") {
      await enterSettings();
      if (section === "qq") {
        const binding = new MutationObserver(() => update().catch(() => connected(false)));
        binding.observe(id("binding"), {childList:true, characterData:true, subtree:true});
      }
      if (section === "agent") await agent();
      if (section === "agent" || section === "memory") await recent();
    }
    activated = true;
  }

  events();
  open().then(() => {
    id("macPending").hidden = true;
    content.hidden = false;
    const focus = targetPanel;
    if (["sharingPanel", "cognitionPanel","traitsForm","screenPane"].includes(focus)) {
      const panel = id(focus);
      if (!panel) return;
      if (panel.tagName === "DETAILS") panel.open = true;
      const reveal = () => requestAnimationFrame(() => panel.scrollIntoView({block:"start"}));
      if (focus === "traitsForm" && id("app")?.hidden) {
        const watcher = new MutationObserver(() => {
          if (!id("app").hidden) { watcher.disconnect(); reveal(); }
        });
        watcher.observe(id("app"), {attributes:true,attributeFilter:["hidden"]});
      } else reveal();
    }
    if (section === "home") window.setInterval(() => {
      if (!document.hidden && !content.hidden) update().then(home).catch(() => connected(false));
    }, 60000);
    window.dispatchEvent(new Event("resize"));
  }).catch(error => {
    connected(false);
    id("macPending").hidden = true;
    notice(error.message || "本机服务无法读取。请稍后刷新。", true);
  });
})();
