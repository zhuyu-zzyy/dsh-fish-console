// Run the fixed synthetic corpus once with the DSH account adapter. Arguments
// are the project's read-only synthetic model fixture and a new receipt file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDsh } from '../test/dsh-runtime.js';
import { candidateLines, extractCompanionCandidates } from '../lib/memory/companion-candidates.js';

const [adapterFile, output] = process.argv.slice(2);
if (!adapterFile || !output || existsSync(output) || !process.env.FISH_CONSOLE_DSH_MODULES) {
  throw Error('请指定 DSH 测试 SDK、只读测试模型适配器和新的回执文件。');
}
const corpus = readFileSync(new URL('../test/fixtures/companion-candidate-samples.json', import.meta.url));
const samples = JSON.parse(corpus);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const report = {version:'0.16.3', fixtureSha256:sha(corpus), started:new Date().toISOString(),cases:[]};
const [{ Context },{ LlmRuntime },{ openSyntheticAnswerModel }] = await Promise.all([
  loadDsh('cordis'),loadDsh('dsh-llm'),import(pathToFileURL(path.resolve(adapterFile)))
]);
const original = globalThis.fetch, ctx = new Context();
let account, current, sentLines;
globalThis.fetch = async (input, options) => {
  const req = new Request(input,options);
  if (req.method === 'GET' && req.url === 'https://api.deepseek.com/models') return original(req);
  assert.equal(req.url,'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(req.method,'POST');
  assert.ok(current && sentLines?.length && !current.wire);
  const body = await req.clone().json();
  assert.ok(['deepseek-flash','deepseek-v4.1-flash'].includes(String(body.model).toLowerCase()));
  assert.ok(!body.tools?.length);
  assert.equal(body.messages.length,1);
  assert.equal(body.messages[0].role,'user');
  const content = body.messages[0].content;
  const text = typeof content === 'string' ? content : content.map(block => {assert.equal(block.type,'text');return block.text;}).join('');
  assert.deepEqual(JSON.parse(text),sentLines.map((line,i)=>({line:i+1,text:line.quote})));
  const wire = current.wire = {model:body.model,requestSha256:sha(JSON.stringify(body)),http:null};
  let response;
  try { response = await original(req); }
  catch (error) { wire.transportError = error.cause?.code || error.name; throw error; }
  wire.http = response.status;
  if (response.ok) {
    // Synthetic responses only. Store the service's model identifier and request ID.
    const block = (await response.clone().text()).split('\n').find(line=>line.startsWith('data:') && line.includes('"message_start"'));
    if (block) wire.serviceModel = JSON.parse(block.slice(5)).message?.model;
    wire.requestId = response.headers.get('request-id') || response.headers.get('x-request-id');
  }
  return response;
};
try {
  new LlmRuntime(ctx);
  account = await openSyntheticAnswerModel(samples.length,{timeoutMs:30000});
  await account.model.configure(ctx);
  for (const sample of samples) {
    current = {id:sample.id,text:sample.text,expected:sample.expect};
    report.cases.push(current);
    sentLines = candidateLines(sample.text);
    current.locallyExcluded = !sentLines.length;
    const items = await extractCompanionCandidates(sentLines,req=>ctx.llm.stream(req),AbortSignal.timeout(30000));
    if (sentLines.length && (current.wire?.http !== 200 || !['deepseek-flash','deepseek-v4.1-flash'].includes(String(current.wire.serviceModel).toLowerCase()))) throw Error('没有取得指定模型的有效回执');
    current.candidates = items;
    current.pass = JSON.stringify(items.map(i=>i.kind))===JSON.stringify(sample.expect) &&
      items.every(i=>sample.text.slice(i.offset,i.offset+i.quote.length)===i.quote);
    if (!sample.expect.length && items.length) { report.stop = '产生不应保留的候选'; break; }
  }
} catch (error) {
  report.stop = String(error.code || error.message).slice(0,160);
  if (current && !current.wire) current.beforeHttp = true;
} finally {
  account?.close(); globalThis.fetch=original;
  await ctx.fiber.dispose();
  report.finished=new Date().toISOString();
  report.completed=report.cases.filter(s=>typeof s.pass==='boolean').length;
  report.passed=report.cases.filter(s=>s.pass).length;
  report.http200=report.cases.filter(s=>s.wire?.http===200).length;
  writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({completed:report.completed, passed:report.passed, http200:report.http200,
    stop:report.stop, last:current?.id, status:current?.wire?.http, transportError:current?.wire?.transportError}));
  if (report.stop || report.completed!==samples.length || report.passed!==samples.length) process.exitCode=1;
}
