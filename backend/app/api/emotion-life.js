"use strict";
(() => {
    const phases = {morning:"晨起", day:"白天", midday:"午休", afternoon:"午后", evening:"晚间放松", night:"夜间休息", off:"节律关闭"};
    const scenes = {main:"聊天立姿", swing:"荡秋千", eat_rice:"吃白米饭", sleep:"躺床睡觉"};
    const phasesInOrder = Object.keys(phases).filter(p => p !== "off");
    let saved, consent, selected, result, experiment, series = [], generation = 0;
    const fields = Object.fromEntries(phasesInOrder.map(p => {
        const label = element("label", phases[p]), input = element("input");
        input.type = "time"; input.required = true;
        label.append(input); $("lifeTimes").append(label); return [p, input];
    }));
    for (const [code, name] of Object.entries(reasons)) $("lifeKind").add(new Option(name, code));
    const num = id => $(id).valueAsNumber;
    function runAction(id, action) {
        $(id).onclick = async () => {
            $(id).disabled = true;
            try { $("lifeNotice").textContent = ""; await action(); }
            catch (error) { $("lifeNotice").textContent = error.message; }
            finally { $(id).disabled = false; }
        };
    }
    function schedule(enabled) {
        return {enabled, timezone:$("lifeZone").value.trim(),
            ...Object.fromEntries(phasesInOrder.map(p => [p,fields[p].value]))};
    }
    runAction("lifeMode", async () => {
        dialogueMode(false);
        $("eventMode").setAttribute("aria-pressed","false");
        $("lifeMode").setAttribute("aria-pressed","true");
        $("eventPanel").hidden = true; $("lifePanel").hidden = false;
        $("lifeNative").hidden = !meta?.pet_lab_available;
        const request = ++generation;
        const scope = key;
        const [role, use] = await Promise.all([api(root+"/life/schedule"),
            scope ? api(root+"/scopes/"+encodeURIComponent(scope)+"/life-sources") : null]);
        if (request !== generation || !$("lab").open || scope !== key) return;
        selected = scope; saved = role; consent = use;
        for (const p of phasesInOrder) fields[p].value = role.schedule[p];
        $("lifeEnabled").checked = role.schedule.enabled; $("lifeZone").value = role.schedule.timezone;
        $("lifeSources").hidden = use?.audience !== "owner_direct";
        $("lifeMemory").checked = !!use?.options.memory_confirmation;
        $("lifeAnswer").checked = !!use?.options.companion_answer;
    });
    runAction("lifeSave", async () => {
        saved = await api(root+"/life/schedule","PUT",{role_id:saved.role_id,revision:saved.revision,schedule:schedule($("lifeEnabled").checked)});
        $("lifeNotice").textContent = "角色作息已保存 · 版本 "+saved.revision;
    });
    runAction("lifeSourceSave", async () => {
        if (selected !== key) throw new Error("会话范围已变化，请重新打开实验室");
        consent = await api(root+"/scopes/"+encodeURIComponent(selected)+"/life-sources","PUT",
            {revision:consent.revision,stamp:consent.stamp,options:{memory_confirmation:$("lifeMemory").checked,companion_answer:$("lifeAnswer").checked}});
        $("lifeNotice").textContent = "已更新此会话的事件来源授权";
    });
    function drawSeries() {
        $("lifeSteps").replaceChildren(...series.map(s => element("li",s.minute+" 分 · "+reasons[s.kind]+" × "+s.count+"，间隔 "+s.interval_minutes+" 分")));
    }
    runAction("lifeAdd", () => {
        if (series.length >= 16) throw new Error("最多添加 16 组事件");
        series.push({minute:num("lifeMinute"),kind:$("lifeKind").value,count:num("lifeCount"),interval_minutes:num("lifeInterval")});
        drawSeries();
    });
    runAction("lifeClear", () => { series = []; drawSeries(); });
    function svg(tag, attrs, content) {
        const node = document.createElementNS("http://www.w3.org/2000/svg",tag);
        for (const [name,val] of Object.entries(attrs)) node.setAttribute(name,String(val));
        if (content !== undefined) node.textContent = content;
        return node;
    }
    function graph(rows) {
        const width=760, height=180, x=m=>36+712*m/Math.max(1,rows.at(-1).minute), y=n=>148-1.26*n;
        const chart=svg("svg",{viewBox:"0 0 "+width+" "+height,role:"img","aria-label":"持续心情、即时情绪强度与活力随时间的变化"});
        for(const v of [0,50,100]) {
            chart.append(svg("line",{x1:36,x2:748,y1:y(v),y2:y(v),stroke:"var(--line)"}),svg("text",{x:3,y:y(v)+4},v));
        }
        const paths=[[r=>(r.valence+1)*50,"var(--accent)",""],[r=>r.intensity*100,"var(--muted)","2 4"],[r=>r.energy,"var(--accent2)","7 3"]];
        for(const [get,color,dash] of paths) chart.append(svg("polyline",{points:rows.map(r=>x(r.minute).toFixed(1)+","+y(get(r)).toFixed(1)).join(" "),
            fill:"none",stroke:color,"stroke-width":2,"stroke-dasharray":dash}));
        chart.append(svg("text",{x:36,y:174},"起点"),svg("text",{x:748,y:174,"text-anchor":"end"},Math.round(rows.at(-1).minute/60*10)/10+" 小时"));
        const legend = element("div",undefined,"lifeLegend");
        for (const [kind,label] of [["mood","持续心情（50 为中性）"],["instant","即时强度"],["energy","模拟活力"]]) {
            legend.append(element("span",label,kind));
        }
        $("lifePlot").replaceChildren(chart,legend);
    }
    function point() {
        if (!result) return;
        const row = result.samples[num("lifeCursor")];
        const local = new Intl.DateTimeFormat("zh-CN",{timeZone:experiment.schedule.timezone, month:"short",day:"numeric",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(new Date(row.at));
        $("lifePoint").textContent = [local,phases[row.phase],moods[row.mood],display(row.immediate),"活力 "+row.energy,scenes[row.scene] || "原版待机"].join(" · ");
    }
    $("lifeCursor").oninput = point;
    runAction("lifeRun", async () => {
        const body = {start:$("lifeStart").value.trim(), days:numSelect("lifeDays"), seed:num("lifeSeed"),scenario:$("lifeScenario").value,
            schedule:schedule($("lifeSimEnabled").checked),events:series.map(e=>({...e})),traits:meta.traits};
        for (const [id,field] of [["lifeRestart","restart_minute"],["lifeUntil","until_minute"]]) if ($(id).value!=="") body[field]=num(id);
        const data = await api(root+"/life/simulate","POST",body);
        result = data; experiment = body; $("lifeResults").hidden=false; graph(data.samples);
        $("lifeStats").replaceChildren(...[data.samples.length+" 个观测点",data.events.length+" 个事件",data.scenes.length+" 次模拟场景切换",
            ...(data.restart ? [data.restart.same_state?"重启前后状态一致":"重启前后状态不同"] : [])].map(s=>element("strong",s)));
        $("lifeEffects").replaceChildren(...data.events.map(e=>element("li",e.minute+" 分 · "+reasons[e.kind]+" · 增益 "+e.gain.toFixed(2)+" · 心情 "+number(e.mood_delta)+" · 活力 "+number(e.energy_delta*100))));
        if (!data.events.length) $("lifeEffects").append(element("li","所选时段没有事件"));
        $("lifeScenes").replaceChildren(...data.scenes.map(s=>element("li",s.minute+" 分 · "+phases[s.phase]+" · "+scenes[s.from]+" → "+scenes[s.scene])));
        if (!data.scenes.length) $("lifeScenes").append(element("li","此区间没有节律驱动的场景切换"));
        $("lifeCursor").max=data.samples.length-1; $("lifeCursor").value=data.samples.length-1; point();
    });
    function numSelect(id) { return Number($(id).value); }
    runAction("lifePet",async()=>{
        if (!result) return;
        const selectedMinute = result.samples[num("lifeCursor")].minute;
        const endpoint = petRoot();
        await api(endpoint+"/window/open","POST");
        const response=await api(endpoint+"/preview","POST",{action:"life",lease:petLease, experiment:{...experiment,until_minute:Math.floor(selectedMinute)}});
        petLease=response.lease; $("lifeNotice").textContent="已把所选时间点发送到预览桌宠";
    });
    runAction("lifePetStop",async()=>{
        if(petLease) await petDo("stop");
        $("lifeNotice").textContent="已结束桌宠预览";
    });
})();
