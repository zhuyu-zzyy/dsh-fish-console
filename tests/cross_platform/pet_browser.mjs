// Optional Playwright check. Only the origin and message bridge are adapted for Chromium.
// The application files remain byte-identical on disk. For native checks use scene_trace.py.
import {createRequire} from 'node:module';
import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';

const {chromium} = createRequire(import.meta.url)('playwright');
const avatar = process.argv[2] ? path.resolve(process.argv[2]) :
  fileURLToPath(new URL('../../lib/avatar', import.meta.url));
const out = path.resolve(process.argv[3]);
mkdirSync(out, {recursive:true});
const browser = await chromium.launch({
  executablePath:process.env.FISH_TEST_CHROME || undefined,
  args:['--disable-background-networking','--disable-sync','--disable-component-update',
        '--no-first-run','--enable-unsafe-swiftshader'],
});
const origin='https://pet.invalid';
const requests=[], errors=[];
try {
  const ctx=await browser.newContext({serviceWorkers:'block',viewport:{width:500,height:720}});
  await ctx.route('**/*', async route=>{
    const url=new URL(route.request().url());
    const file=path.resolve(avatar,'.'+url.pathname);
    requests.push(url.pathname);
    if(url.origin!==origin || !file.startsWith(path.resolve(avatar)+path.sep) || !existsSync(file)) {
      errors.push('blocked or missing '+url.pathname);
      return route.abort();
    }
    if (url.pathname==='/desktop/pet.html') {
      const html=readFileSync(file,'utf8').replaceAll('fishpet:',"'self'");
      return route.fulfill({body:html,contentType:'text/html; charset=utf-8'});
    }
    return route.fulfill({path:file});
  });
  const page=await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', err=>errors.push(err.message));
  page.on('console', m=>{if(m.type()==='error') errors.push(m.text());});
  page.on('requestfailed', r=>errors.push('failed '+new URL(r.url()).pathname));
  await page.addInitScript(()=>{
    window.fishMacApp=true;
    window.fishIndependent=true;
    window.fishEmotionStudio=true;
    window.qa=[];
    window.webkit={messageHandlers:{fishPet:{postMessage: packet=>window.qa.push(packet)}}};
  });
  await page.goto(origin+'/desktop/pet.html');
  await page.waitForFunction(()=>window.qa.some(e=>['ready','error'].includes(e.kind)));
  assert.deepEqual(await page.evaluate(()=>window.qa.filter(e=>e.kind==='error')),[]);
  const send=(kind,packet={})=>page.evaluate(p=>window.fishReceive(p),{kind,generation:1,...packet});
  await send('initialScale',{scale:50,docked:false});
  await send('bind',{name:'QA',chatEnabled:true,chatIdentity:['qa'],desktopByDefault:true,
    voice:false,offline:false,preferences:{scale:50,reduced:false,voice:false,scene:'auto',expression:'auto'}});
  await send('petCommand',{name:'settings'});
  assert.deepEqual(await page.locator('#scene option').allTextContents(),['自动','聊天立姿','躺床睡觉']);
  assert.equal(await page.locator('#rotationSettings,#rotationForm,#eatSeconds,#swingSeconds').count(),0);
  for (const id of ['main','sleep','main']) {
    await page.selectOption('#scene',id);
    await page.waitForFunction(value=>document.querySelector('#avatar').dataset.fishScene===value,id);
    await page.waitForTimeout(260);
    await page.screenshot({path:path.join(out,id+'.png')});
  }
  for(const id of ['swing','eat_rice']) await send('petCommand',{name:'scene:'+id});
  await send('petCommand',{name:'scale:62'});
  await page.waitForTimeout(160);
  assert.equal(await page.inputValue('#scene'),'main');
  assert.equal(await page.inputValue('#scale'),'62');
  const changes=await page.evaluate(()=>window.qa.filter(e=>e.kind==='appearanceChange').map(e=>e.change));
  assert.deepEqual(changes,[{scene:'main'},{scene:'sleep'},{scene:'main'},{scale:62}]);
  assert.ok(!requests.some(p=>/\/(swing|eat_rice)\//.test(p)));
  assert.deepEqual(requests.filter(p=>p.endsWith('.model3.json')),['/model/fish.model3.json','/scenes/sleep/sleep.model3.json']);
  assert.deepEqual(errors,[]);
  console.log('PASS',requests.length,'local requests, no page or console errors');
} finally {
  writeFileSync(path.join(out,'network.json'),JSON.stringify({requests,errors},null,2));
  await browser.close();
}
