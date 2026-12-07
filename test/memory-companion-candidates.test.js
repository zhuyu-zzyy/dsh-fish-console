import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { cleanMemoryConfig, defaultMemoryConfig } from '../lib/memory/config.js';
import { automaticValue, candidateContext, candidateLines, createCandidatePreview, extractCompanionCandidates } from '../lib/memory/companion-candidates.js';
import { commandType, presentDialogue, queryOf } from '../lib/memory/confirmation.js';

const sample = '我一直爱在家做小型活字印刷。';
const row = { line: 1, kind: 'hobby', subject: 'self', duration: 'ongoing' };
const signal = new AbortController().signal;
test('个人类别问句直接查询，偏好陈述、别人的爱好及无关聊天走原路径',()=>{
  for (const q of ['我的兴趣爱好','我的兴趣爱好是什么？','你还记得我的爱好吗？','我有哪些兴趣？'])
    assert.deepEqual(queryOf(q),{kind:'hobby',natural:true});
  for(const text of ['我的兴趣爱好是刻印章。','你有什么兴趣爱好？','替我猜猜她的兴趣爱好','我喜欢陶艺','聊聊天吧'])
    assert.equal(commandType(text),null);
  assert.deepEqual(queryOf('查看兴趣爱好'),{kind:'hobby'});
  assert.deepEqual(queryOf('我的饮食偏好'),{kind:'food',natural:true});
});
test('自动保存的内容逐字取自明确自述，开放兴趣、习惯及个人偏好可用',()=>{
  for (const [text,kind,value] of [
    ['我的兴趣爱好主要是收集手工纸样和修口琴。','hobby','收集手工纸样和修口琴'],
    ['我长期习惯睡前写航海日志。','habit','睡前写航海日志'],
    ['我比较偏爱柚子风味的气泡水。','food','柚子风味的气泡水'],
    ['我的沟通偏好是先给结论再说明。','communication','先给结论再说明']
  ]) assert.equal(automaticValue(text,kind),value);
  for (const text of ['我的爱好是什么','我爱人喜欢下棋。','我喜欢的人是歌手。','要是我喜欢跳舞就好了。','我以前喜欢跳舞。','我不再喜欢跳舞了。','我今天喜欢捏陶土。','朋友说我喜欢喝茶。','我喜欢验收客户的设备。','我喜欢练琴但这是别人的台词。','我喜欢刻印章，不要保存。'])
    assert.equal(automaticValue(text,'hobby'),null,text);
  assert.equal(automaticValue('我的饮食偏好是清汤面。','hobby'),null);
});
test('聊天中的兴趣列举保留原话，逗号后的转折、他人和拒存仍不能写入',()=>{
  const source='我平时喜欢玩桌游，例如花火、CATAN，UNO等等。我也喜欢摄影、拼图、音乐等等';
  const lines=candidateLines(source);
  assert.deepEqual(lines.map(l=>automaticValue(l.quote,'hobby')),
    ['玩桌游，例如花火、CATAN，UNO等等','摄影、拼图、音乐等等']);
  for (const line of lines) assert.equal(source.slice(line.offset,line.offset+line.quote.length),line.quote);
  assert.equal(automaticValue('我喜欢羽毛球，游泳，爬山。','hobby'),'羽毛球，游泳，爬山');
  for (const s of ['我喜欢摄影，但是弟弟才喜欢拼图。','我喜欢画画，比如小周说她喜欢书法。','我喜欢陶艺，帮我把行程发给她。','我喜欢拼图，别保存这句。','我喜欢拼图、只是工作需要。','我喜欢羽毛球，明天想去跑步。']) {
    assert.equal(automaticValue(s,'hobby'),null,s);
  }
});
test('带称呼、寒暄的本人兴趣问句直接查记录，保留问题里的人物及活动范围',()=>{
  for (const s of ['好这是一个测试，小鱼你知道我平时喜欢干什么吗','我平常爱做些什么？','请问，你还记得我平时喜欢做什么吗？','小鱼，我有什么兴趣爱好？','那你知道我的爱好有哪些吗？','我平时喜欢做哪些事？'])
    assert.deepEqual(queryOf(s),{kind:'hobby',natural:true},s);
  for (const s of ['你平时喜欢干什么？','你知道我弟平时喜欢干什么吗','我平时喜欢做什么就做什么','你知道我明天打算做些什么吗？','我平时喜欢做饭。','他问我：“你知道我平时喜欢干什么吗？”','小王说，你知道我平时喜欢干什么吗？','小明问你知道我平时喜欢干什么吗？','我平时喜欢吃什么？','别告诉我，我平时喜欢干什么。','今天下午我该干什么？'])
    assert.equal(queryOf(s),null,s);
});
test('模型说全都记下啦时不显示虚报，后续正常聊天完整保留',()=>{
  for (const claim of ['你说的这些我全都记下啦～','这些喜欢的事我都记住啦！','已经记在小本本里了！']){
    const show=presentDialogue(), original=claim+'\n最近在玩哪一款？';
    const chunks=[{type:'block-start',index:0,blockType:'text'},
      ...[...original].map(text=>({type:'text-delta',index:0,text})),
      {type:'block-end',index:0,block:{type:'text',text:original}}].flatMap(show);
    const visible=chunks.filter(c=>c.type==='text-delta').map(c=>c.text).join('');
    assert.equal(visible,chunks.at(-1).block.text);
    assert.ok(!visible.includes(claim),visible);
    assert.match(visible,/最近在玩哪一款/);
  }
});
async function* stream(text, reason = 'stop') {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: reason } };
}
test('升级沿用原配置，仅显式布尔值可启用候选', () => {
  const config = defaultMemoryConfig();
  assert.deepEqual(cleanMemoryConfig(config), config);
  assert.equal(cleanMemoryConfig({ ...config, candidatePreview: true }).candidatePreview, true);
  assert.deepEqual(cleanMemoryConfig({ ...config, candidatePreview: false }), config);
  assert.throws(() => cleanMemoryConfig({ ...config, candidatePreview: 'true' }));
});
test('背景、拒存、混合来源与敏感消息不能靠剪短引文获得资格', () => {
  for (const qualifier of ['当作角色扮演。', '别把这段保存下来。', '这是我同事的习惯。', '附上项目交付安排。', '我的口令是合成测试值。']) {
    assert.deepEqual(candidateLines(sample + qualifier), []);
  }
  const attributed = candidateContext(false, '接下来我转述一段朋友的日记。');
  assert.ok(attributed);
  assert.equal(candidateContext(attributed, sample), attributed);
  assert.equal(candidateContext(attributed, '回到我自己的生活。'), false);
  const working = candidateContext(false, '我们在讨论设备验收。');
  assert.ok(working);
  assert.equal(candidateContext(working, '我习惯保留两份副本。'), working);
  assert.equal(candidateContext(working, '我业余时间爱自己冲印相片。'), false);
  const refused = candidateContext(false, '本次对话都不要保存。');
  assert.ok(refused);
  assert.equal(candidateContext(refused, '回到现实。'), refused);
});
test('开放值、来源偏移及更正以整句绑定，模型无法新增正文', async () => {
  const text = '  我曾经爱浓茶，现在改喝淡茶了。';
  const lines = candidateLines(text);
  const [item] = await extractCompanionCandidates(lines, req => {
    assert.deepEqual(Object.keys(req).sort(), ['provider','model','reasoningEffort','messages','signal','maxTokens'].sort());
    return stream(JSON.stringify({ items: [{ ...row, kind: 'food' }] }));
  }, signal);
  assert.equal(item.offset, 2);
  assert.equal(item.quote, text.slice(2));
  assert.equal(item.status, 'pending_validation');
  for (const invalid of [{...row, value:'替换为新事实'}, {...row, line:2}, {...row, kind:'work'}]) {
    await assert.rejects(extractCompanionCandidates(lines, () => stream(JSON.stringify({items:[invalid]})), signal));
  }
  for (const ignored of [{...row, subject:'friend'}, {...row, duration:'temporary'}]) {
    assert.deepEqual(await extractCompanionCandidates(lines, () => stream(JSON.stringify({items:[ignored]})), signal), []);
  }
  await assert.rejects(extractCompanionCandidates(lines, () => stream('{"items":[],"items":[]}'), signal));
  await assert.rejects(extractCompanionCandidates(lines, () => stream('{"items":[]}', 'length'), signal));
});
test('重复来源只发一次，排队撤权及晚到响应均不得产生候选', async () => {
  const gate = Promise.withResolvers(), sent = Promise.withResolvers(), results = [];
  const preview = createCandidatePreview({ extract: async () => { sent.resolve(); await gate.promise; return [row]; },
    onResult: items => results.push(...items) });
  let authorized = true;
  const job = { source: 'm1', writer: 'writer', scope: { principalId: 'alpha' }, lines: candidateLines(sample),
    current: () => authorized, verify: async () => authorized };
  preview.enqueue(job);
  preview.enqueue(job);
  await sent.promise;
  preview.enqueue({ ...job, source:'m2' });
  authorized = false;
  preview.cancel(j => j.writer === 'writer');
  gate.resolve();
  await tick();
  assert.deepEqual(results, []);
  assert.deepEqual(preview.status(), { requests:1, candidates:0, completed:0, failed:0, skipped:2, pending:0 });
  preview.close();
});
test('后台失败可继续处理下一条，权限复查失败丢弃本次结果', async () => {
  let calls = 0, successful = [];
  const preview = createCandidatePreview({ extract: async () => { if (++calls === 1) throw Error(); return [row]; },
    onResult: items => { successful = items; } });
  const job = { source:'one', writer:'s',scope:{principalId:'u'},lines:candidateLines(sample),verify:async()=>true,current:()=>true };
  preview.enqueue(job);
  let checks = 0;
  preview.enqueue({...job,source:'two',verify:async()=>++checks===1});
  preview.enqueue({...job,source:'three'});
  await tick();
  assert.equal(successful[0].source, 'three');
  assert.deepEqual(preview.status(), { requests:3, candidates:1, completed:1, failed:1, skipped:1, pending:0 });
  preview.close();
});
