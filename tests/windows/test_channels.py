"""Extra Windows acceptance scenarios. The shared fixtures use in-memory QQ transports only."""
from dataclasses import replace
import json
from pathlib import Path
import secrets
import sys
import pytest
sys.path.insert(0,str(Path(__file__).resolve().parents[2]/'backend/tests'))
from conftest import database
from test_companion_topics import change,setup_topics,native,incoming,generate,TopicTurn,Message,Outbox
from test_runtime import Sequence,answer


def wire(model):
    assert len(model.inputs)==1
    return json.dumps([model.estimates,model.inputs[0][0]],ensure_ascii=False)


@pytest.mark.parametrize('sender,recipient',[(native,incoming),(incoming,native)])
def test_random_selected_phrase(database,sender,recipient):
    _,db=database
    s,sharing,sent=setup_topics(db)
    try:
        private,selected=secrets.token_hex(8),secrets.token_hex(8)
        sender(s,'仅本频道 '+private)
        generate(s,Sequence(answer()))
        change(sharing,True)
        sender(s,'新建话题 通行词 '+selected)
        generate(s,Sequence(answer()))
        topic=sharing.read()['topics'][0]['id']
        recipient(s,'续聊 '+topic+' 上条的通行词是什么')
        model=Sequence(answer())
        generate(s,model)
        assert selected in wire(model) and private not in wire(model)
        change(sharing,False)
        recipient(s,'另起一次普通对话')
        clean=Sequence(answer())
        generate(s,clean)
        assert private not in wire(clean) and selected not in wire(clean)
    finally:s.qq.close()


def test_quote_equal_text_by_message_id(database):
    _,db=database
    s,sharing,sent=setup_topics(db)
    try:
        change(sharing,True)
        ids=[]
        for _ in range(2):
            marker=secrets.token_hex(8)
            start=native(s,'新建话题 编号 '+marker)
            generate(s,Sequence(answer()))
            with db() as tx:topic=tx.get_one(TopicTurn,start.run_id).topic_id
            selected=incoming(s,'续聊 '+topic+' 只回复一个字')
            generate(s,Sequence(replace(answer(),text='乙')))
            with db() as tx:
                result=tx.get_one(Outbox,selected.run_id)
                msg=tx.get_one(Message,result.delivered_message_id)
                assert msg.text=='乙' and msg.external_id
                ids.append((topic,msg.external_id,marker))
        assert len(sent)==2 and len({x[1] for x in ids})==2
        for index in (0,1):
            topic,ref,token=ids[index]
            run=incoming(s,'继续对应话题',quoted=ref)
            with db() as tx:
                turn=tx.get_one(TopicTurn,run.run_id)
                assert turn.method=='reference' and turn.topic_id==topic
            model=Sequence(answer())
            generate(s,model)
            assert token in wire(model) and ids[1-index][2] not in wire(model)
        assert len(sent)==4
    finally:s.qq.close()

