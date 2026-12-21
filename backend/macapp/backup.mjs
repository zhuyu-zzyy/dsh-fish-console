// Streaming authenticated storage. The 256-bit key is read only from an inherited pipe.
import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {open} from 'node:fs/promises';
import {pipeline} from 'node:stream/promises';

async function main() {
  const [mode, source, target] = process.argv.slice(2);
  const key = Buffer.from((await new Promise((resolve,reject)=>{
    const parts=[]; process.stdin.on('data',c=>parts.push(c)).on('end',()=>resolve(Buffer.concat(parts))).on('error',reject);
  })));
  if (key.length !== 32) throw Error();
  const magic = Buffer.from('FishDB01');
  if (mode==='seal') {
    const iv = randomBytes(12);
    const encoder = createCipheriv('aes-256-gcm',key,iv).setAAD(magic);
    const out = createWriteStream(target,{flags:'wx',mode:0o600});
    out.write(magic); out.write(iv);
    await pipeline(createReadStream(source), encoder, out, {end:false});
    await new Promise((resolve,reject)=>out.once('error',reject).end(encoder.getAuthTag(),resolve));
    return;
  }
  if (mode!=='open') throw Error();
  const input=await open(source,'r');
  try {
    const size=(await input.stat()).size;
    if (size<=36) throw Error();
    const header=Buffer.alloc(20), tag=Buffer.alloc(16);
    await input.read(header,0,20,0); await input.read(tag,0,16,size-16);
    if (!magic.equals(header.subarray(0,8))) throw Error();
    const decoder=createDecipheriv('aes-256-gcm',key,header.subarray(8)).setAAD(magic).setAuthTag(tag);
    await pipeline(input.createReadStream({start:20,end:size-17,autoClose:false}),decoder,
                   createWriteStream(target,{flags:'wx',mode:0o600}));
  } finally { await input.close(); }
}
main().catch(()=>{process.exitCode=1;});
