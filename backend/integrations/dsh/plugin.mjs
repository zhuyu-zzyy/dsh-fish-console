// An opt-in DSH profile plugin. Its only producer checks the native job that is running it.
import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'fish-reviewed-executor';
export const inject = ['jobs'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const capability = 'dsh_runtime_check';
const done = new Set(['completed', 'failed', 'killed', 'unknown']);
const digest = text => createHash('sha256').update(text).digest();

function persist(path, record, initial = false) {
  const file = initial ? path : path + '.tmp';
  const fd = openSync(file, initial ? 'wx' : 'w', 0o600);
  try { writeFileSync(fd, JSON.stringify(record)); fsyncSync(fd); } finally { closeSync(fd); }
  if (!initial) renameSync(file, path);
  const parent = openSync(join(path, '..'), 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

function accessKey(dir) {
  const file = join(dir, 'pair.key'), meta = lstatSync(file);
  if (!meta.isFile() || meta.uid !== process.getuid() || (meta.mode & 0o077)) throw Error('invalid pairing');
  const value = readFileSync(file,'ascii').trim();
  if (!/^[0-9a-f]{64}$/.test(value)) throw Error('invalid pairing');
  return value;
}

export function apply(ctx) {
  const dir = process.env.FISH_DSH_DIRECTORY;
  if (!dir) throw Error('Missing executor directory');
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('Unsafe executor directory');
  accessKey(dir);
  const ledger = join(dir,'checks');
  mkdirSync(ledger,{recursive:true,mode:0o700});
  const epoch = randomUUID();
  const jobs = ctx.jobs;
  jobs.attachController(name);
  const pathFor = id => join(ledger,id+'.json');
  function read(id) {
    try { return JSON.parse(readFileSync(pathFor(id),'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function snapshot(id) {
    const row = read(id);
    if (!row || done.has(row.state)) return row;
    if (row.epoch !== epoch || !row.external_id) row.state = 'unknown';
    else {
      const job = jobs.get(row.external_id);
      row.state = job.status;
      if (job.status === 'completed') {
        const output = jobs.readAt(row.external_id,0);
        const value = JSON.parse(output.chunks.map(chunk => chunk.text).join(''));
        if (output.lossy || value.check !== 'passed' || !/^[0-9A-F]{8}$/.test(value.code)) throw Error('invalid job output');
        row.result = {check:'passed',code:value.code};
      }
    }
    if (done.has(row.state)) persist(pathFor(id),row);
    return row;
  }
  function wire(row) {
    return {request_id:row.request_id, external_id:row.external_id, state:row.state, result:row.result};
  }
  function submit(id) {
    const previous = snapshot(id);
    if (previous) return previous;
    const row = {request_id:id,external_id:null,state:'submitting',result:null,epoch};
    persist(pathFor(id),row,true);
    try {
      row.external_id = jobs.start({kind:'fishcheck',label:'小肥鱼只读作业自检',outputLimitBytes:256,
        run(handle) {
          let settle;
          const promise = new Promise(resolve => { settle=resolve; });
          const timer = setTimeout(() => {
            try {
              if (jobs.get(handle.id).status !== 'running') throw Error('job inactive');
              handle.append(JSON.stringify({check:'passed',code:randomBytes(4).toString('hex').toUpperCase()}));
              settle({status:'completed'});
            } catch { settle({status:'failed'}); }
          },250);
          return {done:promise,cancel(){ clearTimeout(timer); settle({status:'killed'}); }};
        }});
      row.state='running';
    } catch { row.state='failed'; }
    persist(pathFor(id),row);
    if (row.state === 'running') {
      // Persist completion even if the client disconnects before its next poll.
      jobs.wait(row.external_id, 10000).then(() => snapshot(id)).catch(() => {});
    }
    return row;
  }
  function send(res,status,body) {
    res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
    res.end(JSON.stringify(body));
  }
  const server = createServer(async (req,res) => {
    try {
      let expected;
      try { expected = 'Bearer '+accessKey(dir); } catch { return send(res,403,{error:'pairing_revoked'}); }
      if (!timingSafeEqual(digest(req.headers.authorization || ''),digest(expected))) return send(res,401,{error:'unauthorized'});
      let permitted=false;
      try {permitted=readFileSync(join(dir,'host-permission'),'ascii')==='allow\n';} catch {}
      if (!permitted) return send(res,403,{error:'permission_revoked'});
      if (req.method==='GET' && req.url==='/v1/capabilities')
        return send(res,200,{protocol:1,tools:[capability],operations:['submit','lookup','cancel']});
      if (req.method==='POST' && req.url==='/v1/checks') {
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') return send(res,415,{error:'json_required'});
        let size=0;const chunks=[];
        for await(const chunk of req) {size+=chunk.length;if(size>192)return send(res,413,{error:'invalid_request'});chunks.push(chunk);}
        let data; try {data=JSON.parse(Buffer.concat(chunks).toString());} catch {return send(res,400,{error:'invalid_request'});}
        if (!data || Object.keys(data).length!==1 || typeof data.request_id!=='string' || !uuid.test(data.request_id))
          return send(res,400,{error:'invalid_request'});
        return send(res,200,wire(submit(data.request_id)));
      }
      const match = /^\/v1\/checks\/([0-9a-f-]+)(\/cancel)?$/.exec(req.url);
      if (!match || !uuid.test(match[1])) return send(res,404,{error:'not_found'});
      const row = snapshot(match[1]);
      if (!row) return send(res,404,{error:'not_found'});
      if (!match[2] && req.method==='GET') return send(res,200,wire(row));
      if (match[2] && req.method==='POST') {
        if (!done.has(row.state) && row.external_id) jobs.kill(row.external_id,undefined,'cancelled by delegator');
        return send(res,200,wire(snapshot(match[1])));
      }
      return send(res,405,{error:'method'});
    } catch { return send(res,503,{error:'executor_error'}); }
  });
  server.requestTimeout=3000;
  server.headersTimeout=3000;
  const socket=join(dir,'executor.sock');
  ctx.effect(() => {
    server.listen(socket,() => chmodSync(socket,0o600));
    return () => { server.closeAllConnections(); server.close(); };
  });
}
