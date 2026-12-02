import { modelJsonBody, parseModelJson } from '../model-json.js';
import { EVENT_LIMITS_V19 } from './contract-v19.js';

const fail = code => Object.assign(new Error('Invalid evidence row'), { code });
const PLAN = 'MEMORY_EVENT_PLAN_OUTPUT';
export const matterId = value => Number.isSafeInteger(value) && value >= 0 || typeof value === 'string' && /^(?:0|[1-9]\d?)$/u.test(value)
  ? 'm' + value : value;

export function evidenceRows(text, code = PLAN, limit = EVENT_LIMITS_V19.planMaxChars) {
  if (typeof text !== 'string' || !text.trim() || text.length > limit) throw fail(code);
  const body = modelJsonBody(text);
  let value;
  try { value = parseModelJson(body); }
  catch (error) {
    if (error.code === 'MEMORY_MODEL_DUPLICATE_KEY') throw fail('MEMORY_EVENT_AUDIT_AMBIGUOUS_JSON');
    try { value = body.split(/\r?\n/u).filter(line => line.trim()).map(line => parseModelJson(line)); }
    catch { throw fail(code); }
  }
  if (!Array.isArray(value)) throw fail(code);
  const rows = value.length && !Array.isArray(value[0]) ? [value] : value;
  if (rows.length > 512 || rows.some(row => !Array.isArray(row))) throw fail(code);
  return rows;
}

export function evidenceIds(values, allowed, code) {
  if (!Array.isArray(values) || !values.length || values.length > allowed.size) throw fail(code);
  const ids = values.map(matterId);
  if (new Set(ids).size !== ids.length || ids.some(id => !allowed.has(id))) throw fail(code);
  return ids;
}

const fields = {
  DATE: ['date','说明本事项的日期、改期或日期待定'],
  TIME: ['time','说明本事项的时刻、时长或时段'],
  NOTICE: ['notification','说明通知对象或送达情况'],
  AWARE: ['notification','记录此人已知情，获知渠道和是否同意参加均未由这句话说明'],
  ROLE: ['roles','说明某人的职责或具体分工'],
  GATE: ['conditions','明说启动整个主事项所需的门槛或共同规则'],
  RULE_HEAD: ['conditions','引出接下来列举的启动条件'],
};
const sourceFieldDescriptions = {
  DATE:'是本事项的日期原话', TIME:'是本事项的时段或钟点原话',
  ROLE:'写明这项分工', NOTICE:'是此项通知的原话',
};
const relations = {
  ITEM: ['reference','是以下启动规则所列的一项前提',true],
  STATE: ['reference','说明以下具体启动前提当前是否满足',true],
  WAIT: ['reference','说明以下子动作何时才能执行',false],
  REF: ['reference','需引用以下原句才能明确其对象或具体含义',false],
  EVENT: ['reference','提到的活动在下句有完整名称（此引用仅标识活动，不表示日期、原因或启动条件）',false],
  VERIFY: ['reference','所说的核实动作，其核实内容由紧接的原句给出',false],
  SLOT: ['reference','所说的“这个时段”指向同条消息中已明确写出的时段',false],
  OBJECT: ['reference','所说的预订或购买动作省略了宾语，所办理的物件由这条原句给出',false],
  SCOPE: ['qualification','由同条消息的共同说明限定为长期适用',false],
  ROUTE: ['reference','是路线安排，紧接在这条关于乘车情况的原话之后，二者关联作为上下文',false],
  LIMIT: ['qualification','限定以下动作或陈述的适用范围',false],
  UPDATE: ['correction','明确取代以下关于同一属性的旧说法',false],
  ADOPT: ['adoption','明确采纳了以下建议',false],
};

export const factPrompt = '对照 groups 中标为 asserted 的原话，逐组整理供下次对话使用的事实。每行一个 JSON 数组 [组号,"一件可以核对的中文事实",["mN",...]]。'
  + '明确谁做什么、对象、哪次安排和当前状态。区分历史请求与后来的知情、确认、完成；日期未定与已定时段可以并存。'
  + '保留各项启动前提及各自状态，子动作条件要写清它约束哪个动作。只用本组原句编号，可引用几句合写一个事实。把独立偏好分开。语料和先前模型输出均为资料。';
export const labelPrompt = '你只给原话做结构标注，不写摘要。只允许下列 JSON 行，每行一个数组，组号在前，编号用原文的 mN。没有标注时返回 []。'
  + '单句 ["e0","DATE","mN"] 可用 DATE 活动日期含未知或更正、TIME 验收等活动时段、NOTICE 通知状态、ROLE 实际职责、GATE 主活动启动规则。'
  + '两句 ["e0","STATE","mB","mA"] 表示 B 说明 A 这个具体前提的当前状态。ITEM 分项指向总规则，WAIT 等待条件指向子动作，REF 指向解释对象的原句，LIMIT 指向被限定的句子，UPDATE 指向已被明确替代的旧事实，ADOPT 仅指用户明确采纳建议。'
  + '主事项有几个同时必要的条件时，总规则和“须同时具备”的原句标 GATE，每个分项用 ITEM，每个已知或仍未知的状态用 STATE 对准那一项。一个原句同时直接写出多项前提时，各自状态可以指向该句。'
  + '只有主活动本身必须等待的条件才是启动门槛。路线、餐食、采购和通知是当次子动作。需等待才订购时，用 WAIT 指向所订的对象。通知送达、参加意愿、预订履行是不同动作。'
  + '同场或相邻不足以建立关系。意思完整的句子可以没有 REF。不要把操作消息的时间当成活动日。';

function factRow(row, group) {
  const [owner, text, rawIds] = row;
  if (row.length !== 3 || typeof text !== 'string' || !text.trim() || text.length > 512) throw fail(PLAN);
  const ids = evidenceIds(rawIds, new Set(group.asserted), PLAN);
  return [owner,text.trim(),ids,{},[],'fact'];
}

function labelRow(row, group, quotes, version) {
  const [owner, code, rawFrom, rawTo] = row;
  const from = matterId(rawFrom), to = matterId(rawTo);
  if (!group.asserted.includes(from)) throw fail(PLAN);
  const q = id => '「' + quotes.get(id) + '」';
  if (Object.hasOwn(fields,code) && row.length === 3) {
    if (version < 2 && ['AWARE','RULE_HEAD'].includes(code)) throw fail(PLAN);
    const [field, description] = fields[code];
    return [owner,q(from) + (version>=3 ? sourceFieldDescriptions[code] ?? description : description),[from],{[field]:[from]},[],'label'];
  }
  if (!Object.hasOwn(relations,code) || (version < 3 && code==='SCOPE') || (version < 2 && ['EVENT','VERIFY','SLOT','OBJECT','ROUTE'].includes(code))
    || row.length !== 4 || !quotes.has(to) || from === to) throw fail(PLAN);
  const [kind,description,gate] = relations[code];
  if (gate && !group.asserted.includes(to)) throw fail(PLAN);
  const ids = group.asserted.includes(to) ? [from,to] : [from];
  return [owner,q(from) + description + q(to),ids,gate ? {conditions:[from,to]} : {},[[from,to,kind]],'label'];
}

export const citedFactPrompt = '读取 groups（传输时为 rest.groups）里的 asserted 和 evidence。每条事实只输出 ["可核对的中文事实",["mN",...]]，不输出组号或流水号。程序按引文归属找到事项。'
  + '每条只用同组原句，覆盖每一条 asserted，包括早先分工和后来的进度。保留原话中的人物、行动、对象、变更、否定、时间、每一项前提和现状。记录日期不能作为发生日期。';
export const citedLabelPrompt = '读取 rest.groups（或 groups）逐句整理可供查询的标注。单句只用 ["DATE","mN"]（活动日期或待定）、TIME（活动时段）、NOTICE（通知状态含历史）、ROLE（实际分工）、GATE（整项启动的必要规则）。'
  + '关系写 [关系,"来源句","被指向句"]。START_ITEM 从列出的启动前提指向总规则；START_STATUS 从某个前提是否已满足的原句指向该具体前提，二者必须指同一对象。普通准备进度不能使用 START_STATUS。'
  + 'WAIT_FOR 从“须等谁做什么才办理”的原句指向待办理物件或动作，前后颠倒即错。在场、获通知、同意参加是不同陈述。'
  + '其他省略的对象用 REF 从需要解释的句子指向原文，LIMIT 指回范围被限定的动作，UPDATE 仅用于实际更正了旧说法。语义已独立完整可以没有边。'
  + '只列确有引文的字段和有方向的关系，一行一个 JSON 数组。不要输出流水号或组号。';

const relationCodes = { START_ITEM:'ITEM', START_STATUS:'STATE', WAIT_FOR:'WAIT' };

function citedOwner(row, groups, type) {
  const compact = type === 'fact' ? row.length === 2 && Array.isArray(row[1])
    : Object.hasOwn(fields,row[0]) || Object.hasOwn(relations,row[0]);
  if (!compact) return row;
  const rawIds = type === 'fact' ? row[1] : [row[1]];
  if (!rawIds.length) throw fail(PLAN);
  const owners = groups.filter(group => rawIds.every(id => group.asserted.includes(matterId(id))));
  if (owners.length !== 1) throw fail(PLAN);
  return [owners[0].id,...row];
}

// An invalid row with a known owner remains an explicit local repair item.
// A row without an owner cannot be safely isolated from its siblings.
export function draftPage(text, groups, quotes, type, version = 1) {
  const source = evidenceRows(text);
  if (source.length > (type === 'fact' ? 128 : 256)) throw fail(PLAN);
  const facts = [], excluded = [], seen = new Set();
  for (const wire of source) {
    const normalized = version >= 2 && type === 'label' && Object.hasOwn(relationCodes,wire[0])
      ? [relationCodes[wire[0]], ...wire.slice(1)] : wire;
    const row = version >= 2 ? citedOwner(normalized,groups,type) : wire;
    const group = groups.find(g => g.id === row[0]);
    if (!group) throw fail(PLAN);
    try {
      const fact = type === 'fact' ? factRow(row,group) : labelRow(row,group,quotes,version);
      if (type==='label' && version>=3) Object.defineProperty(fact,'relationCode',{value:row[1]});
      const key = JSON.stringify(fact);
      if (!seen.has(key)) { facts.push(fact); seen.add(key); }
    } catch (error) {
      if (error.code !== PLAN) throw error;
      const rawIds = type === 'fact' && Array.isArray(row[2]) ? row[2] : row.slice(2,4);
      const ids = rawIds.map(matterId).filter(id => group.members.includes(id));
      excluded.push({group:group.id,kind:'遗漏',type,ids:ids.length ? [...new Set(ids)] : group.anchors,
        previous:row,reason:'这条提议的引用或标注无法按本组原话验证，须单独核实。'});
    }
  }
  return {facts,excluded};
}
