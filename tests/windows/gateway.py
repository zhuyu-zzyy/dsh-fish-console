"""Exercise the actual packaged Kimi client/decoder and process-isolated pure tool, without a remote model."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import secrets
import sys
import time
from threading import Thread

def run():
    from app.stores.kimi import Kimi, ModelFailure
    from app.utils.model_egress import authorized
    from app.skills.tools import ToolRegistry
    from app.schemas.runtime import ToolContext
    from app.service.tool_executor import ToolExecutor
    import httpx
    calls=[]
    marker=secrets.token_hex(12)
    class Route(BaseHTTPRequestHandler):
        def log_message(self,*a):pass
        def do_POST(self):
            if self.path=='/v1/tokenizers/estimate-token-count':
                self.send_error(404)
                return
            assert self.path=='/v1/chat/completions'
            data=json.loads(self.rfile.read(int(self.headers['content-length'])))
            calls.append(data)
            content='收到'+marker
            if 'response_format' in data:content='{"ok":true}'
            if data['messages'][-1].get('content')=='wait':time.sleep(1.2)
            result={'content':content}
            reason='stop'
            if data.get('tools') and data['messages'][-1]['role']!='tool':
                reason='tool_calls'
                result={'tool_calls':[dict(id='case7',type='function',function=dict(name='add_numbers',arguments='{"left":2,"right":5}'))]}
            if data['messages'][-1]['role']=='tool':
                assert json.loads(data['messages'][-1]['content'])['data']=={'total':7}
                content=result['content']='结果为7'
            stream=data['stream']
            frame=dict(id='local',model='kimi-k3',choices=[{'delta' if stream else 'message':result,'finish_reason':reason}])
            body=json.dumps(frame)
            if stream:body='data: '+body+'\n\ndata: [DONE]\n\n'
            self.send_response(200)
            self.send_header('Content-type','text/event-stream' if stream else 'application/json')
            self.end_headers()
            try:self.wfile.write(body.encode())
            except OSError:pass

    with ThreadingHTTPServer(('127.0.0.1',0),Route) as srv:
        Thread(target=srv.serve_forever,daemon=True).start()
        k=Kimi(f'http://127.0.0.1:{srv.server_port}/v1','','kimi-k3')
        k.options['trust_env']=False
        msgs=[dict(role='system',content='合成角色，遵循本人规则。'),dict(role='user',content='核验'+marker)]
        noop=lambda:None
        try:
            k.complete(msgs)
            raise AssertionError('missing outbound guard')
        except PermissionError:assert not calls
        with authorized('agent_count',msgs,noop):
            assert k.estimate(msgs) is None and not k.can_estimate
        with authorized('agent_reply',msgs,noop):
            for streaming in (False,True):
                assert k.infer(msgs,[],100,None,streaming=streaming).text=='收到'+marker
        with authorized('synthetic_advice',msgs,noop):
            assert json.loads(k.appraise(msgs,{'type':'object'},96,5).text)=={'ok':True}
        scope=ToolContext('public',False,'fixture','fish',1)
        tool=ToolRegistry().entries['add_numbers']
        tools=[tool.wire()]
        with authorized('agent_reply',msgs,noop,tools=tools):
            ret=k.infer(msgs,tools,128,None)
        assert len(ret.calls)==1
        call=ret.calls[0]
        class Guard:
            def check(self):pass
        result=ToolExecutor().execute(tool,call.arguments,scope,Guard())
        assert result=={'ok':True,'data':{'total':7}},result
        msgs+=[dict(role='assistant',tool_calls=[dict(id=call.id,type='function',function=dict(name=call.name,arguments=call.arguments))]),
               dict(role='tool',tool_call_id=call.id,content=json.dumps(result))]
        with authorized('agent_reply',msgs,noop,tools=tools):
            assert k.infer(msgs,tools,128,None).text=='结果为7'
        assert len(calls)==5 and all(c['messages'][:2]==msgs[:2] for c in calls)
        print('PASS normal, stream, structured, estimate fallback, tool and second round')
        waiting=[dict(role='user',content='wait')]
        with authorized('synthetic_advice',waiting,noop):
            try:k.appraise(waiting,{},80,.22)
            except ModelFailure as exc:assert str(exc)=='emotion_gateway_unavailable'
            else:raise AssertionError('timeout')
        class Cancelled(Exception):pass
        class Cancel:
            checks=0
            def check(self):
                self.checks+=1
                if self.checks==2:raise Cancelled()
        with authorized('agent_reply',waiting,noop):
            try:k.infer(waiting,[],80,Cancel())
            except Cancelled:pass
            else:raise AssertionError('cancel')
        k.close()
        srv.shutdown()
        print('PASS timeout, cancel, no unauthorized request and 127.0.0.1 only')

if __name__=='__main__':
    import asyncio
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    run()

