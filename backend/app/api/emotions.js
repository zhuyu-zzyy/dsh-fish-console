"use strict";
const $ = id => document.getElementById(id);
const root = "/v1/settings/emotions", publicRoot = "/v1/admin/emotions";
const emotions = { happy: ["开心", "😊"], gentle: ["温柔", "🥰"], calm: ["平静", "😌"], excited: ["兴奋", "🤩"], shy: ["害羞", "😳"], surprised: ["惊喜", "😯"], curious: ["好奇", "🤔"], proud: ["得意", "😎"], worried: ["担心", "😟"], sad: ["难过", "😢"], disappointed: ["失落", "😞"], angry: ["生气", "😠"], resigned: ["无奈", "😮‍💨"], sleepy: ["困倦", "😴"], lazy: ["慵懒", "🥱"], natural: ["自然", "😐"] };
const moods = { cheerful: "开心", quiet: "安静", lively: "活跃", subdued: "低落", settled: "平稳" };
const reasons = { praise: "受到称赞", kindness: "收到善意", friendly_chat: "轻松交流", relaxation: "放松休息", exciting_news: "听到振奋的消息", unexpected_news: "遇到意外的事", discovery: "发现新事物", task_succeeded: "顺利完成任务", user_difficulty: "得知对方遇到困难", sad_news: "听到难过的消息", tool_failed: "工具执行未成功", frustration: "遇到阻碍", setback: "经历挫折", night_rest: "夜间休息", quiet_break: "安静小憩" };
const audiences = { home: "陪伴主会话", owner_direct: "本人私聊", direct: "访客私聊", group: "群聊" };
const traitNames = { sensitivity: "敏感度", optimism: "乐观程度", stability: "稳定度", expressiveness: "表达欲", curiosity: "好奇心", shyness: "害羞程度", recovery: "恢复能力" };
const axisNames = { valence: "愉悦", arousal: "唤醒", agency: "掌控", warmth: "亲和", novelty: "新奇" };
const operations = { life_schedule: '修改角色作息', life_sources: '修改事件来源授权', reset: "重置状态", personality: "保存角色性格", override: "设置调试覆盖", cancel_override: "撤销调试覆盖", engine: "修改引擎开关", share: "修改群聊监控授权" };
const display = e => emotions[e]?.[0] || "未知", glyph = e => emotions[e]?.[1] || "";
const stamp = t => new Date(t).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const number = v => (v >= 0 ? "+" : "") + v.toFixed(2);
const element = (tag, txt, cls) => { const el = document.createElement(tag); if (txt !== undefined)
    el.textContent = txt; if (cls)
    el.className = cls; return el; };
function notice(text = "", error = false) { $("notice").textContent = text; $("notice").hidden = !text; $("notice").dataset.error = String(error); }
async function api(path, method = "GET", body) {
    const opt = { method, cache: "no-store" };
    if (body !== undefined) {
        opt.headers = { "Content-Type": "application/json" };
        opt.body = JSON.stringify(body);
    }
    const r = await browserFetch(path, opt);
    if (!r.ok) {
        let detail = "服务暂不可用";
        try {
            const v = (await r.json()).detail;
            detail = typeof v === "string" ? v : "参数格式或范围不正确";
        }
        catch { }
        const e = new Error(detail);
        e.status = r.status;
        throw e;
    }
    return r.status === 204 ? null : r.json();
}
const params = new URLSearchParams(location.search);
let mode = params.get("mode") === "advanced" ? "advanced" : "daily", key = params.get("scope") ?? null;
let manager = false, meta = null, state = null, day = null, historyData = null, epoch = 0, dirty = false, editingRole = "", formRev = 0, busy = false, expiryTimer = 0;
let steps = [], previewItems = [], labGeneration = 0, lastScopeAudit = [], lastRoleAudit = [];
function url() {
    const u = new URL(location.href);
    if (key)
        u.searchParams.set("scope", key);
    else
        u.searchParams.delete("scope");
    if (mode === "advanced")
        u.searchParams.set("mode", mode);
    else
        u.searchParams.delete("mode");
    history.replaceState(null, "", u.pathname + u.search);
}
function renderMode() {
    const advanced = manager && mode === "advanced";
    $("advancedTab").hidden = !manager;
    $("dailyTab").setAttribute("aria-pressed", String(!advanced));
    $("advancedTab").setAttribute("aria-pressed", String(advanced));
    $("daily").hidden = advanced || !state;
    $("advanced").hidden = !advanced;
    $("dailyDetails").hidden = !manager;
    $("limited").hidden = manager;
    syncDialogueAccess(advanced);
    if (advanced && !state) {
        $("scopeMeta").textContent = "尚无可用会话，可以编辑角色性格或运行模拟。";
    }
    for (const id of ["toggle", "reset", "share", "cancelDebug", "saveTraits", "simulate"])
        $(id).disabled = busy || ((id === "reset" || id === "share" || id === "cancelDebug") && !state);
    $("debugForm").querySelector("button").disabled = busy || !state;
}
function clearScope() {
    state = day = historyData = null;
    clearTimeout(expiryTimer);
    for (const id of ["mood", "narrative", "scopeLabel", "scopeMeta", "signals", "axes", "decay", "snapshot", "scopeAudit", "roleAudit", "dailyChart", "historyChart", "stories", "events", "debugState"])
        $(id).replaceChildren();
    $("daily").hidden = true;
    $("shareRow").hidden = true;
    $("cancelDebug").hidden = true;
}
function clearAccess() {
    clearScope();
    dirty = false;
    editingRole = "";
    meta = null;
    manager = false;
    $("app").hidden = true;
    $("environment").hidden = $("engineState").hidden = true;
    $("scope").replaceChildren();
    $("traits").replaceChildren();
    if ($("lab").open)
        $("lab").close();
    wipeLab();
    $("previews").replaceChildren();
    $("previewDetail").textContent = "";
}
function scopeName(item) { return audiences[item.audience] + (item.audience === "home" ? "" : " · #" + (item.room ?? item.key)); }
function fillTraits(force = false) {
    if (!manager || !meta)
        return;
    if (force || editingRole !== meta.role_id || !dirty) {
        editingRole = meta.role_id;
        formRev = meta.profile_revision;
        dirty = false;
        $("traits").replaceChildren();
        for (const [name, label] of Object.entries(traitNames)) {
            const line = element("label", undefined, "trait"), input = element("input"), out = element("output", meta.traits[name]);
            input.type = "range";
            input.min = 0;
            input.max = 100;
            input.value = meta.traits[name];
            input.name = name;
            input.id = "trait-" + name;
            input.oninput = () => { out.value = input.value; dirty = true; };
            line.append(element("span", label), input, out);
            $("traits").append(line);
        }
    }
    $("profileRev").textContent = meta.role_id + " · v" + formRev + (dirty ? " · 待保存" : "");
}
function summary() {
    const life = manager && state?.life;
    $("dailyLife").hidden = !life || life.phase === "off";
    if (!$("dailyLife").hidden) {
        const labels = {morning:"晨起", day:"白天", midday:"午休", afternoon:"午后", evening:"晚间放松", night:"夜间休息"};
        $("dailyLife").textContent = labels[life.phase]+" · 作息活力基准 "+life.base_energy+"/100 · "+life.timezone;
    }
    const item = meta.scopes.find(s => s.key === key), snap = manager ? state.snapshot : state.summary;
    $("scopeLabel").textContent = scopeName(item);
    $("signals").replaceChildren();
    const debug = manager && state.override;
    $("mood").textContent = snap ? moods[snap.mood] : "等待第一条记录";
    if (debug && !snap)
        $("mood").textContent = "临时调试表现";
    $("narrative").textContent = snap ? ("小鱼的整体心情" + moods[snap.mood] + "，" + (manager ? "此刻的即时反应是「" + display(snap.immediate) + "」。" : "当前主要表现为「" + display(snap.expression) + "」。")) : "这个范围还没有已记录的情绪状态。";
    const pills = [];
    if (snap) {
        pills.push((debug ? "调试覆盖" : "主要表现") + " · " + glyph(debug ? debug.expression : snap.expression) + " " + display(debug ? debug.expression : snap.expression));
        pills.push("模拟活力 · " + (manager ? snap.energy + " / 100" : ({ low: "较低", normal: "日常", high: "充沛" })[snap.energy_band]));
    }
    else if (debug)
        pills.push("调试覆盖 · " + display(debug.expression));
    if (debug)
        pills.push(stamp(debug.expires_at) + " 到期");
    if (!state.enabled)
        pills.push("已暂停 · 实际状态冻结");
    for (const text of pills)
        $("signals").append(element("span", text));
}
function list(target, data, emptyText, make) {
    target.replaceChildren();
    if (!data.length) {
        target.append(element("li", emptyText, "empty"));
        return;
    }
    for (const item of data) {
        const [name, time, desc] = make(item), li = element("li"), line = element("div", undefined, "line");
        line.append(element("strong", name), element("time", stamp(time)));
        li.append(line);
        if (desc)
            li.append(element("small", desc));
        target.append(li);
    }
}
function story(row) { return [reasons[row.kind] || row.kind, row.applied_at, "整体" + moods[row.snapshot.mood] + " · 即时" + display(row.snapshot.immediate)]; }
function auditRow(row) {
    const d = row.change;
    const effect = d.expression ? display(d.expression) + " · " + d.minutes + " 分钟" : d.enabled !== undefined ? (d.enabled ? "启用" : "关闭") : "";
    return [operations[row.action] || row.action, row.at, "本机管理员" + (effect ? " · " + effect : "")];
}
function chart(target, data) {
    target.replaceChildren();
    if (!data || (!data.events.length && !data.curve.some(p => p.value))) {
        target.append(element("p", "所选时段没有可展示的状态记录。", "empty"));
        return;
    }
    const legend = element("div", undefined, "legend");
    for (const [name, cls] of [["愉悦度", "pleasure"], ["模拟活力", "energy"]]) {
        const s = element("span");
        s.append(element("i", undefined, cls), document.createTextNode(name));
        legend.append(s);
    }
    legend.append(element("span", "● 观测　┄ 时间推算"));
    const c = element("canvas");
    c.setAttribute("role", "img");
    c.setAttribute("aria-label", "愉悦度与模拟活力曲线，时间从" + stamp(data.start) + "到" + stamp(data.end));
    target.append(legend, c);
    const width = Math.max(240, target.clientWidth), height = 155, ratio = devicePixelRatio || 1;
    c.width = width * ratio;
    c.height = height * ratio;
    const g = c.getContext("2d");
    g.scale(ratio, ratio);
    const color = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    const L = 29, R = 11, T = 12, B = 26, a = +new Date(data.start), b = +new Date(data.end);
    const x = t => L + (new Date(t) - a) / (b - a) * (width - L - R), y = v => T + (100 - v) / 100 * (height - B - T);
    g.font = "11px system-ui";
    g.fillStyle = color("--muted");
    g.lineWidth = 1;
    for (const n of [0, 50, 100]) {
        g.fillText(String(n), 0, y(n) + 4);
        g.strokeStyle = color("--line");
        g.beginPath();
        g.moveTo(L, y(n));
        g.lineTo(width - R, y(n));
        g.stroke();
    }
    for (let i = 0; i < 3; i++) {
        const t = new Date(a + (b - a) * i / 2);
        g.textAlign = ["left", "center", "right"][i];
        g.fillText((b - a > 86401000 ? t.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" }) : t.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })), x(t), height - 2);
    }
    g.textAlign = "left";
    for (const [field, tint] of [["pleasure", "--accent"], ["energy", "--accent2"]]) {
        g.strokeStyle = g.fillStyle = color(tint);
        g.lineWidth = 2;
        g.setLineDash([4, 4]);
        g.beginPath();
        let draw = false;
        for (const point of data.curve) {
            if (!point.value) {
                draw = false;
                continue;
            }
            const px = x(point.at), py = y(point.value[field]);
            if (draw)
                g.lineTo(px, py);
            else
                g.moveTo(px, py);
            draw = true;
        }
        g.stroke();
        g.setLineDash([]);
        for (const e of data.events) {
            g.beginPath();
            g.arc(x(e.applied_at), y(e.snapshot[field]), 2.8, 0, Math.PI * 2);
            g.fill();
        }
    }
}
function adv() {
    const snap = state?.snapshot, axes = state?.axes;
    $("axes").replaceChildren();
    $("decay").replaceChildren();
    if (!state || !snap) {
        $("axes").append(element("p", "尚无连续坐标。", "empty"));
        $("decay").append(element("p", "记录事件后可查看强度与衰减。", "empty"));
    }
    if (axes) {
        $("axes").append(element("small", "左为持续心情，右为即时情绪"));
        for (const [id, title] of Object.entries(axisNames)) {
            const row = element("div", undefined, "axis");
            row.append(element("span", title));
            for (const [index, values] of [axes.mood, axes.impulse].entries()) {
                const v = values[id], track = element("div", undefined, index ? "track second" : "track"), bar = element("i");
                bar.style.left = (50 + Math.min(0, v) * 50) + "%";
                bar.style.width = Math.abs(v) * 50 + "%";
                track.append(bar);
                row.append(track, element("b", number(v)));
            }
            $("axes").append(row);
        }
        for (const [label, value] of [["即时强度", Math.round(snap.intensity * 100) + "%"], ["即时半衰期", Math.round(state.decay.impulse_seconds) + " 秒"], ["心情半衰期", Math.round(state.decay.mood_seconds / 60) + " 分钟"], ["活力半衰期", Math.round(state.decay.energy_seconds / 60) + " 分钟"]]) {
            const line = element("div", undefined, "rowline");
            line.append(element("span", label), element("strong", value));
            $("decay").append(line);
        }
    }
    $("snapshot").textContent = snap ? JSON.stringify({ sample: state.snapshot, projected_axes: state.axes, stored_anchor: state.stored_anchor }, null, 2) : "该范围尚无已存快照。";
    if (state)
        $("scopeMeta").textContent = scopeName(meta.scopes.find(s => s.key === key)) + " · 工作区 " + state.scope.workspace_id + " · 状态 v" + state.state_revision + " · 性格 v" + state.profile_revision;
    $("toggle").textContent = meta.enabled ? "暂停引擎" : "恢复引擎";
    $("shareRow").hidden = !state || state.scope.audience !== "group";
    $("share").textContent = state?.shared ? "撤销授权" : "授权概览";
    $("debugState").textContent = state?.override ? "调试覆盖 · " + display(state.override.expression) + " · " + stamp(state.override.expires_at) + " 到期" : "当前没有调试覆盖";
    $("cancelDebug").hidden = !state?.override;
    chart($("historyChart"), historyData);
    list($("events"), historyData?.events || [], "此时段没有实际情绪事件。", r => [reasons[r.kind], r.applied_at, "强度 " + r.intensity + " · 状态 v" + r.revision + " · 性格 v" + r.profile_revision + " · 发生于 " + stamp(r.occurred_at)]);
    if (historyData?.truncated)
        $("events").append(element("li", "仅列出最近 100 条，缩短时间范围可查看更早的记录。"));
    list($("scopeAudit"), lastScopeAudit, "该时段没有会话管理操作。", auditRow);
    list($("roleAudit"), lastRoleAudit, "该时段没有角色或引擎管理操作。", auditRow);
}
function filterQuery() {
    const v = $("range").value;
    if (v === "24")
        return "";
    if (v === "custom") {
        if (!$("start").value || !$("end").value)
            return "";
        return "?" + new URLSearchParams({ start: new Date($("start").value).toISOString(), end: new Date($("end").value).toISOString() });
    }
    return "?start=" + encodeURIComponent(new Date(Date.now() - Number(v) * 3600000).toISOString());
}
async function refresh(reset = false) {
    const generation = ++epoch;
    if (reset) {
        clearScope();
        $("app").hidden = true;
    }
    try {
        const auth = await api("/v1/browser/session"), isManager = auth.can_manage, base = isManager ? root : publicRoot;
        const overview = await api(base);
        if (generation !== epoch)
            return;
        if (manager && !isManager)
            clearAccess();
        meta = overview;
        manager = isManager;
        if (!manager)
            mode = "daily";
        if (key === null)
            key = meta.scopes[0]?.key || "";
        const exists = meta.scopes.some(s => s.key === key);
        if (!exists) {
            key = "";
            clearScope();
        }
        $("scope").replaceChildren();
        if (!key)
            $("scope").add(new Option("请选择范围", ""));
        for (const item of meta.scopes)
            $("scope").add(new Option(scopeName(item), item.key));
        $("scope").value = key;
        $("noScope").hidden = !!key;
        $("noScope").textContent = manager ? "当前没有选定的可用范围。已启用的陪伴主会话和有状态记录的会话可在上方选择。" : "暂无已授权的群聊概览。";
        $("environment").hidden = meta.environment === "stored";
        $("environment").textContent = meta.environment === "fixture" ? "验收库 · 合成样本" : (meta.environment === "production" ? "本机正式服务" : "独立开发环境");
        $("engineState").hidden = false;
        $("engineState").textContent = meta.enabled ? "引擎运行中" : "引擎已暂停";
        $("subtitle").textContent = manager ? "查看小鱼在不同会话里的情绪与心情。" : "查看已授权群聊的脱敏心情概览。";
        $("auth").hidden = true;
        url();
        const path = base + "/scopes/" + encodeURIComponent(key), q = filterQuery(), roleAuditPath = root + "/audit" + q;
        const [s, h, other, scopeLog, roleLog] = await Promise.all([key ? api(path) : null, manager && key ? api(path + "/history") : null,
            manager && key && mode === "advanced" && q ? api(path + "/history" + q) : null,
            manager && key && mode === "advanced" ? api(root + "/audit" + (q ? q + "&" : "?") + "scope=" + encodeURIComponent(key)) : [],
            manager && mode === "advanced" ? api(roleAuditPath) : []]);
        if (generation !== epoch)
            return;
        state = s;
        day = h;
        historyData = other || h;
        lastScopeAudit = scopeLog;
        lastRoleAudit = roleLog;
        $("app").hidden = false;
        renderMode();
        fillTraits();
        if (state) {
            summary();
            if (manager) {
                chart($("dailyChart"), day);
                list($("stories"), state.recent_events, "还没有可讲述的实际情绪事件。", story);
            }
        }
        if (manager && mode === "advanced")
            adv();
        clearTimeout(expiryTimer);
        if (state?.override)
            expiryTimer = setTimeout(() => {
                if (!state?.override)
                    return;
                state.override = null;
                summary();
                if (mode === "advanced")
                    adv();
                refresh();
            }, Math.max(0, new Date(state.override.expires_at) - Date.now()));
    }
    catch (e) {
        if (generation !== epoch)
            return;
        clearAccess();
        $("subtitle").textContent = "当前未显示会话数据。";
        $("auth").hidden = e.status !== 401;
        notice(e.status === 401 ? "请从已有的本机登录入口进入。" : e.message, true);
    }
}
function guard() { return { stamp: state.stamp, version: state.version }; }
async function change(path, method, payload, message) {
    if (busy)
        return;
    busy = true;
    renderMode();
    let success = false;
    try {
        await api(path, method, payload);
        success = true;
        notice(message);
    }
    catch (e) {
        notice(e.status === 409 ? "版本冲突，请核对最新状态后再保存。" : e.message, true);
    }
    finally {
        busy = false;
        if (success && path.endsWith("/personality"))
            dirty = false;
        await refresh();
    }
    return success;
}
$("scope").onchange = () => { key = $("scope").value; notice(); url(); refresh(true); };
$("dailyTab").onclick = () => { mode = "daily"; notice(); url(); refresh(); };
$("advancedTab").onclick = () => { mode = "advanced"; notice(); url(); refresh(); };
$("refresh").onclick = () => { notice(); refresh(true); };
$("range").onchange = () => { $("timeForm").hidden = $("range").value !== "custom"; if ($("timeForm").hidden)
    refresh(); };
$("timeForm").onsubmit = e => {
    e.preventDefault();
    const a = new Date($("start").value), b = new Date($("end").value);
    if (!(a < b) || b - a > 31 * 86400000 || a > Date.now()) {
        notice("请选择 31 天以内且已开始的时间范围。", true);
        return;
    }
    refresh();
};
$("traitsForm").onsubmit = e => {
    e.preventDefault();
    const traits = {};
    for (const input of $("traits").querySelectorAll("input"))
        traits[input.name] = input.valueAsNumber;
    change(root + "/personality", "PUT", { role_id: editingRole, revision: formRev, traits }, "已保存角色的情绪性格。");
};
$("undoTraits").onclick = async () => {
    dirty = false;
    await refresh();
    if (manager) {
        fillTraits(true);
        notice("已读回保存的参数。");
    }
};
$("defaultTraits").onclick = () => { for (const input of $("traits").querySelectorAll("input")) {
    input.value = meta.defaults[input.name];
    input.dispatchEvent(new Event("input"));
} notice("默认值已填入，点击保存后生效。"); };
$("toggle").onclick = () => change(root + "/engine", "PUT", { revision: meta.policy_revision, enabled: !meta.enabled }, "引擎开关已更新。");
$("reset").onclick = () => { if (state && confirm("将这个会话恢复到角色基准心情？已记录的历史会保留。"))
    change(root + "/scopes/" + key + "/reset", "POST", guard(), "当前范围已重置。"); };
$("share").onclick = () => change(root + "/scopes/" + key + "/monitor-access", "PUT", { ...guard(), enabled: !state.shared }, "群聊概览授权已更新。");
for (const [id, [name, emoji]] of Object.entries(emotions))
    $("debugExpression").add(new Option(emoji + " " + name, id));
$("debugForm").onsubmit = e => { e.preventDefault(); if (state)
    change(root + "/scopes/" + key + "/override", "PUT", { ...guard(), expression: $("debugExpression").value, minutes: $("minutes").valueAsNumber }, "临时调试覆盖已生效。"); };
$("cancelDebug").onclick = () => change(root + "/scopes/" + key + "/override", "DELETE", guard(), "调试覆盖已撤销。");
for (const [id, name] of Object.entries(reasons))
    $("labKind").add(new Option(name, id));
function drawSteps() {
    $("steps").replaceChildren();
    for (const [i, step] of steps.entries()) {
        const li = element("li"), line = element("div", undefined, "line"), del = element("button", "移除");
        del.onclick = () => { steps.splice(i, 1); drawSteps(); invalidateLab(); };
        line.append(element("span", step.minute + " 分 · " + reasons[step.kind] + " · " + step.intensity), del);
        li.append(line);
        $("steps").append(li);
    }
}
function invalidateLab() { labGeneration++; $("labResults").textContent = "运行模拟后，可比较即时情绪与整体心情。"; $("labNotice").textContent = ""; }
function wipeLab() { steps = []; drawSteps(); invalidateLab(); $("stepMin").value = 0; $("until").value = 15; }
$("openLab").onclick = async () => {
    $("lab").showModal();
    $("labNotice").textContent = "";
    try {
        const data = await api(root + "/previews");
        if (!$("lab").open)
            return;
        previewItems = data.items;
        $("previews").replaceChildren();
        $("previewDetail").textContent = "";
        for (const item of previewItems) {
            const b = element("button");
            b.append(element("span", glyph(item.expression)), document.createTextNode(display(item.expression)));
            b.setAttribute("aria-pressed", "false");
            b.onclick = () => { for (const other of $("previews").children)
                other.setAttribute("aria-pressed", String(other === b)); $("previewDetail").textContent = display(item.expression) + " · " + (reasons[item.kind] || "初始基准") + " · 愉悦度 " + item.snapshot.pleasure + " · 活力 " + item.snapshot.energy; };
            $("previews").append(b);
        }
    }
    catch (e) {
        $("labNotice").textContent = e.message;
    }
};
$("closeLab").onclick = () => $("lab").close();
$("lab").addEventListener("close", () => { labGeneration++; endDialogue(); });
$("addStep").onclick = () => {
    if (!$("stepMin").reportValidity() || !$("stepStrength").reportValidity())
        return;
    const minute = $("stepMin").valueAsNumber, intensity = $("stepStrength").valueAsNumber;
    if (!Number.isInteger(minute) || !Number.isFinite(intensity) || steps.length >= 32 || minute < (steps.at(-1)?.minute ?? 0)) {
        $("labNotice").textContent = "最多 32 个事件，请按发生时间排序并填写有效强度。";
        return;
    }
    steps.push({ minute, kind: $("labKind").value, intensity });
    $("until").value = Math.max(minute, Number($("until").value));
    drawSteps();
    invalidateLab();
};
$("until").oninput = invalidateLab;
$("clearLab").onclick = wipeLab;
$("simulate").onclick = async () => {
    const until = $("until").valueAsNumber;
    if (!$("until").reportValidity() || !Number.isInteger(until) || until < (steps.at(-1)?.minute ?? 0)) {
        $("labNotice").textContent = "结束时间应晚于或等于最后一个事件。";
        return;
    }
    const generation = ++labGeneration;
    try {
        const res = await api(root + "/simulate", "POST", { traits: meta.traits, steps, until_minute: until });
        if (generation !== labGeneration)
            return;
        $("labResults").replaceChildren();
        $("labResults").className = "";
        const items = element("ol", undefined, "timeline");
        for (const r of res.timeline) {
            const li = element("li");
            li.append(element("strong", r.minute + " 分 · " + (reasons[r.kind] || ({ baseline: "起点", projection: "自然演化" })[r.kind])), element("small", "整体" + moods[r.snapshot.mood] + " · 即时" + display(r.snapshot.immediate) + " · 愉悦 " + r.snapshot.pleasure + " · 活力 " + r.snapshot.energy));
            items.append(li);
        }
        $("labResults").append(items);
        $("labNotice").textContent = "";
    }
    catch (e) {
        $("labNotice").textContent = e.message;
    }
};
window.addEventListener("resize", () => { if (manager && state) {
    if (mode === "daily")
        chart($("dailyChart"), day);
    else
        chart($("historyChart"), historyData);
} });
if (typeof BroadcastChannel === "function") {
    const changes = new BroadcastChannel("fish-console-session");
    changes.onmessage = () => { ++epoch; clearAccess(); refresh(true); };
}
document.addEventListener("visibilitychange", () => { if (!document.hidden)
    refresh(true); });
setInterval(() => { if (!document.hidden && !busy && !$("lab").open)
    refresh(); }, 30000);
const presets = {natural:"日常", joy:"开心", shy:"害羞", surprise:"惊喜", concern:"关切", subdued:"低落", disappointed:"失落", calm:"平静"};
const appraisalNames = {local:"本地规则", local_neutral:"本地无明显刺激", kimi:"Kimi 结构化评估", invalid_advice:"结构无效，已降级", low_confidence:"置信度不足", semantic_neutral:"语义中性", gateway_failure:"网关异常，已降级", no_stimulus:"无事件"};
for (const [value, name] of Object.entries(presets)) {
    $("chatPreset").add(new Option(name, value));
    $("chatCompare").add(new Option(name, value));
}
let labSession = null, labTurn = 0, chatEpoch = 0, grant = null, grantKey = "";
function syncDialogueAccess(advanced) {
    const enabled = advanced && !!meta?.dialogue_available;
    $("labModes").hidden = !enabled;
    $("petMode").hidden = $("petPair").hidden = !(enabled && meta?.pet_lab_available);
    $("dataUse").hidden = !enabled || !state;
    if (!enabled || grantKey !== key) {
        grant = null;
        $("dataUse").open = false;
        grantKey = key;
    }
}
async function loadUse() {
    const target = key, box = $("dataUse");
    if (!box.open || !target) return;
    grant = null;
    $("saveUse").disabled = true;
    try {
        const row = await api(root+"/scopes/"+encodeURIComponent(target)+"/data-use");
        if (!box.open || key !== target) return;
        grant = row;
        for (const [field, id] of [["derive","useDerive"],["semantic","useSemantic"],["expression","useExpression"],["pet","usePet"]])
            $(id).checked = !!row.uses[field];
        $("usePersist").checked = row.effective_persist;
        $("saveUse").disabled = false;
        $("useStatus").textContent = "授权版本 "+row.revision;
    } catch (e) { $("useStatus").textContent = e.message; }
}
$("dataUse").ontoggle = loadUse;
$("saveUse").onclick = async () => {
    if (!grant) return;
    const target = key;
    try {
        await api(root+"/scopes/"+encodeURIComponent(target)+"/data-use","PUT",{
            stamp:grant.stamp,revision:grant.revision,derive:$("useDerive").checked,
            persist:$("usePersist").checked,pet:$("usePet").checked,
            semantic:$("useSemantic").checked,expression:$("useExpression").checked});
        if (key === target) await loadUse();
    } catch(e) { $("useStatus").textContent=e.message; }
};
function dialogueMode(chat) {
    $("lifePanel").hidden = true;
    $("lifeMode").setAttribute("aria-pressed","false");
    $("petPanel").hidden = true;
    $("petMode").setAttribute("aria-pressed","false");
    $("chatPanel").hidden = !chat;
    $("eventPanel").hidden = chat;
    $("eventMode").setAttribute("aria-pressed",String(!chat));
    $("chatMode").setAttribute("aria-pressed",String(chat));
}
$("eventMode").onclick = () => dialogueMode(false);
$("chatMode").onclick = () => dialogueMode(true);
function endDialogue() {
    chatEpoch++;
    if (labSession) browserFetch(root+"/dialogue/"+labSession,{method:"DELETE"}).catch(()=>{});
    labSession = null;
    labTurn = 0;
    $("chatPreset").disabled = false;
    $("chatSend").disabled = false;
    $("chatText").value = "";
    $("chatConsent").checked = false;
    $("pairCheck").checked = false;
    if (petLease) petDo("stop").catch(e => { $("petStatus").textContent=e.message; });
    $("chatTurns").replaceChildren();
    $("chatStatus").textContent = "";
    if (!$("lab").open) dialogueMode(false);
}
$("chatNew").onclick = endDialogue;
function resultCard(title, r) {
    const col = element("section",undefined,"labResponse");
    col.append(element("h4",title),element("p",r.reply || r.error,"labReply"));
    const stateLabel = x => moods[x.mood]+" · "+display(x.immediate)+" · 活力 "+x.energy;
    col.append(element("small","评估前 "+stateLabel(r.before)),element("small","评估后 "+stateLabel(r.after)),
        element("small","持续心情的愉悦分量 "+r.mood_valence.map(n=>n.toFixed(3)).join(" → ")));
    const details = element("details");
    details.append(element("summary","实际情绪上下文"),element("p",r.context || "本轮预算未容纳表达摘要。"),
        element("small","表达摘要 ≤ "+r.hint_tokens_upper+" Token · 整轮输入 ≤ "+r.input_tokens_upper+" Token"));
    col.append(details,element("small","生成 "+r.elapsed_ms+" ms · "+(r.usage.total_tokens ?? "未返回")+" Token"));
    return col;
}
$("chatSend").onclick = async () => {
    const consent=$("chatConsent").checked, text=$("chatText").value.trim(), epoch=chatEpoch;
    if (!consent || !text) { $("chatStatus").textContent = "请输入合成消息并勾选本次外发授权。"; return; }
    $("chatSend").disabled = true;
    $("chatStatus").textContent = "正在生成…";
    try {
        if (!labSession) {
            const created = await api(root+"/dialogue","POST",{preset:$("chatPreset").value});
            if (epoch !== chatEpoch) { browserFetch(root+"/dialogue/"+created.session,{method:"DELETE"}).catch(()=>{}); return; }
            labSession = created.session;
            $("chatPreset").disabled = true;
        }
        const pair = $("pairCheck").checked && meta?.pet_lab_available;
        if (pair && !petLease) await petDo("reset");
        const r = await api(root+"/dialogue/"+labSession+"/turns","POST",{
            ...(pair ? {pet_lease:petLease,pet_side:$("pairSide").value} : {}),
            consent,text,semantic:$("chatSemantic").checked,compare:$("chatCompare").value || null,turn:labTurn});
        if (epoch !== chatEpoch) return;
        labTurn=r.turn;
        const section=element("article",undefined,"labTurn"), cols=element("div",undefined,"labColumns"), a=r.appraisal;
        const advice=a.kind ? (reasons[a.kind] || a.kind)+" · 强度 "+a.intensity.toFixed(2) : "无情绪事件";
        const confidence=a.confidence == null ? "" : " · 置信度 "+a.confidence.toFixed(2);
        section.append(element("h3",text),element("small",(appraisalNames[a.route] || a.route)+" · "+advice+confidence+" · 评估调用 "+a.calls+" 次 · "+a.elapsed_ms+" ms · "+(a.usage.total_tokens ?? (a.calls ? "未返回" : 0))+" Token"));
        cols.append(resultCard("当前实验",r.primary));
        if (r.comparison) cols.append(resultCard("同句对比",r.comparison));
        section.append(cols);
        $("chatTurns").prepend(section);
        if (r.primary.reply) $("chatText").value="";
        const status = r.primary.reply ? "已完成 "+labTurn+" 轮" : "本轮未完成（"+r.primary.error_code+"），输入已保留";
        $("chatStatus").textContent=status+" · "+r.costs.calls+" 次模型调用 · "+r.costs.elapsed_ms+" ms · "+r.costs.known_tokens+" Token"+(r.costs.unreported_calls ? "（另有调用未返回用量）" : "");
    } catch (e) { if (epoch===chatEpoch) $("chatStatus").textContent=e.message; }
    finally { if (epoch===chatEpoch) $("chatSend").disabled=false; }
};

const petRoot = () => root + (meta?.environment === "production" ? "/preview-pet" : "/pet");
let petLease=null, petData=null;
for (const [id,[name]] of Object.entries(emotions)) $("petFace").add(new Option(name,id));
for (const [id,name] of Object.entries(reasons)) $("petStimulus").add(new Option(name,id));
$("petForce").oninput=()=>{ $("petForceValue").value=$("petForce").value; };
function petControl(fn) {
    return async () => {
        try { await fn(); }
        catch(e) { $("petStatus").textContent=e.message; }
    };
}
function showPetFrame(w){
    const f=w.expression?.frame;
    $("petConnection").textContent=!w.connected ? "窗口离线" : w.geometry?.docked ? "已连接 · 右侧探头" : "已连接 · "+(f ? display(f.reaction) : "原版待机");
    const detail=f ? Object.entries(f.parameters).map(([id,n])=>id+" "+n).join(" · ") : "";
    $("petLiveValues").textContent=w.geometry?.docked ? "右侧探头显示静态立绘，找回完整窗口后恢复模型渲染。" :
        !f ? "当前没有情绪叠加帧。" : (f.source==="debug" ? "临时调试覆盖 · " : "")+"动作速度 "+f.speed+"× · "+(f.manual ? "手动表现优先" : f.state)+" · "+(detail || "使用场景原有姿态");
}
let petPolling=false;
setInterval(async()=>{
    if(petPolling || document.hidden || !$("lab").open || $("petPanel").hidden || !meta?.pet_lab_available) return;
    petPolling=true;
    try { showPetFrame(await api(petRoot()+"/frame")); }
    catch { $("petConnection").textContent="未取得窗口状态"; }
    finally { petPolling=false; }
},1500);
async function readPet() {
    petData=await api(petRoot());
    showPetFrame(petData.window);
    $("petScene").value=petData.appearance.scene;
    $("petReduced").checked=petData.appearance.reduced;
    $("petVoice").checked=petData.appearance.voice;
    $("petFollow").closest("label").hidden = $("petGrant").hidden = !!petData.synthetic_only;
    $("petFollow").checked=petData.following;
    $("petResourceList").replaceChildren();
    for(const [id,v] of Object.entries(petData.scenes)){
        const box=element("section"), name=Array.from($("petScene").options).find(o=>o.value===id)?.text;
        box.append(element("h4",name),element("p",v.parameters.join(" · ")),element("small","原版表情 "+v.expressions.join("、")+" / 动作 "+v.motions.join("、")));
        $("petResourceList").append(box);
    }
}
async function petDo(action){
    const body={action,lease:petLease,intensity:Number($("petForce").value)};
    if(action==="pose") body.expression=$("petFace").value;
    if(action==="event") body.event=$("petStimulus").value;
    if(action==="advance") body.minutes=Number($("petMinutes").value);
    let r;
    try { r=await api(petRoot()+"/preview","POST",body); }
    catch (e) { if (e.status===409) petLease=null; throw e; }
    petLease=r.lease || null;
    if(r.stopped) { $("petTimeline").replaceChildren(); $("petStatus").textContent="预览已停止"; return; }
    const text=display(r.snapshot.reaction)+" · 心情"+moods[r.snapshot.mood]+" · 强度 "+r.snapshot.strength.toFixed(2)+" · 模拟活力 "+r.snapshot.energy;
    $("petTimeline").prepend(element("li",text));
    $("petStatus").textContent="预览已更新，已连接的开发窗口会同步当前状态";
}
$("petMode").onclick=petControl(async()=>{
    dialogueMode(false);
    $("eventPanel").hidden=true; $("petPanel").hidden=false;
    $("eventMode").setAttribute("aria-pressed","false"); $("petMode").setAttribute("aria-pressed","true");
    await readPet();
});
for (const [id,action] of Object.entries({petPose:"pose",petEvent:"event",petAdvance:"advance",petReset:"reset",petStop:"stop"}))
    $(id).onclick=petControl(()=>petDo(action));
for (const [id,action] of [["petOpen","open"],["petRecall","recall"],["petClose","close"]])
    $(id).onclick=petControl(async()=>{await api(petRoot()+"/window/"+action,"POST"); await readPet();});
$("petSave").onclick=petControl(async()=>{
    await api(petRoot()+"/appearance","PUT",{revision:petData.revision,scene:$("petScene").value,voice:$("petVoice").checked,reduced:$("petReduced").checked});
    await readPet(); $("petStatus").textContent="窗口设置已更新";
});
$("petGrant").onclick=petControl(async()=>{
    await api(petRoot()+"/follow","PUT",{scope:petData.scope || "",enabled:$("petFollow").checked});
    petLease=null; await readPet(); $("petStatus").textContent="当前开发会话授权已更新";
});
$("petRefresh").onclick=petControl(readPet);
window.addEventListener("pagehide",()=>{
    if (petLease) browserFetch(petRoot()+"/preview",{method:"POST",keepalive:true,
        headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"stop",lease:petLease})}).catch(()=>{});
});

(async () => {
    const ticket = new URLSearchParams(location.hash.slice(1)).get("launch");
    if (ticket !== null) {
        history.replaceState(null, "", location.pathname + location.search);
        try {
            await api("/v1/browser/session", "POST", { ticket });
        }
        catch {
            notice("启动授权已过期，请重新打开「启动小肥鱼.command」。", true);
        }
    }
    refresh(true);
})();
