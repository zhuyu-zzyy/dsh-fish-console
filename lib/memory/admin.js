export function registerMemoryAdmin(memory,route,readBody,respond) {
  route('/fish-console/memory/updates',(req,res)=>{
    if(req.method!=='GET')return respond(res,405,{ok:false,error:'请使用 GET'});
    if(req.headers.origin && new URL(req.headers.origin).host!==req.headers.host)return respond(res,403,{ok:false,error:'来源不匹配'});
    const space=new URL(req.url,'http://localhost').searchParams.get('space');
    if(!/^[a-f0-9]{64}$/u.test(space??''))return respond(res,400,{ok:false,error:'空间编号无效'});
    res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
    const off=memory.observe(space,state=>res.write('data: '+JSON.stringify(state)+'\n\n'),()=>res.end());
    res.once('close',off);
  });
  for (const [url,method,action] of [
    ['', 'GET', ()=>memory.overview()], ['/config','POST',value=>memory.save(value)],
    ['/records','POST',value=>memory.records(value)], ['/forget','POST',value=>memory.forget(value)],
  ]) route('/fish-console/memory'+url,async(req,res)=>{
    if (req.method!==method) return respond(res,405,{ok:false,error:'请求方法无效'});
    try {return respond(res,200,{ok:true,...await action(method==='POST'?await readBody(req):undefined)});}
    catch(error){return respond(res,error.httpStatus||503,{ok:false,error:error.httpStatus?error.message:'陪伴记忆服务暂不可用'});}
  });
}
