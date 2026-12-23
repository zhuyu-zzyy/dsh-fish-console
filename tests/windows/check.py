"""Windows-only isolated regression entry point. Never accepts an external DB URL."""
import sys
import os
import json
from pathlib import Path
import tempfile
import threading
import secrets
import subprocess as sp
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'backend'))
for name in list(os.environ):
    if name.upper().startswith(('FISH_', 'PG', 'DSH_', 'LLM_', 'KIMI_', 'QQ_', 'MOONSHOT_', 'NODE_OPTIONS')):
        del os.environ[name]


def run(work, suite):
    from winapp.database import Cluster
    from app.bootstrap import create_app
    from app.core.config import Settings
    from app.core.desktop_assets import desktop_files, model_assets, AVATAR
    from app.core.memory_assets import codec_files
    from app.core.version import SCHEMA_REVISION
    from fastapi.testclient import TestClient
    from sqlalchemy import text
    os.environ['FISH_NODE']=str(work/'deps/node-v24.13.1-win-x64/node.exe')
    for f in [*desktop_files(),*codec_files()]:
        assert f.is_file() and f.stat().st_size>0 and not f.read_bytes().startswith(b'version https://git-lfs'), f.name
    assert (AVATAR/'purism.wasm').read_bytes()[:4]==b'\0asm'
    print('assets OK',len(list(model_assets())),flush=True)
    with tempfile.TemporaryDirectory(prefix='QA 小鱼 ',dir=work) as tmp:
        folder=Path(tmp)
        pg=Cluster(folder/'db',work/'deps/pg/pgsql/bin')
        with pg.running():
            print('cluster OK',flush=True)
            for workers in (False,True):
                settings=Settings(pg.url,secrets.token_hex(32),secrets.token_hex(32),'',
                    base_url='https://127.0.0.1:1/v1',settings_token=secrets.token_hex(32),
                    dsh_directory=folder/'disabled', pet_directory=folder/'pet')
                app=create_app(settings,start_worker=workers)
                with TestClient(app) as client:
                    res=client.get('/health')
                    assert res.status_code==200 and res.json()['schema_revision']==SCHEMA_REVISION
                    with app.state.database_sessions() as db:
                        assert db.scalar(text('select 1'))==1
                    assert any(t.name=='fish-companion' for t in threading.enumerate())==workers
                    print('lifespan',workers,res.json(),flush=True)
                assert not any(t.name.startswith(('fish-replies','fish-companion','fish-memory')) for t in threading.enumerate())
            if suite:
                # Keep pytest, its fixtures, child processes and DB pools out of the cluster owner.
                code=sp.run([sys.executable,'-IB','-X','utf8',__file__,str(work),'--child',
                            *[k for k in ('--browser','--channels') if k in sys.argv]],cwd=ROOT/'backend',
                            input=pg.url.encode('ascii')).returncode
                pg.stop()
                assert not (pg.data/'postmaster.pid').exists()
                print('suite cleanup OK',flush=True)
                return code
            backup=pg.backup()
            pg.restore(backup)
            print('backup + restore OK',flush=True)
        assert not (pg.data/'postmaster.pid').exists()
        with pg.running():
            assert pg.owner['db'].startswith('restored_')
        print('restart + cleanup OK',flush=True)

if __name__=='__main__':
    if '--child' in sys.argv:
        import pytest
        work=Path(sys.argv[1]).resolve()
        import re
        url=sys.stdin.buffer.read(256).decode('ascii')
        assert re.fullmatch(r'postgresql\+psycopg://fish_[a-f0-9]{12}:[\w-]{48}@127\.0\.0\.1:\d+/fish_windows',url)
        os.environ['FISH_TEST_DATABASE_URL']=url
        os.environ['FISH_NODE']=str(work/'deps/node-v24.13.1-win-x64/node.exe')
        files=['tests']
        if (work/'browser/playwright').is_dir():
            sys.path.append(str(work/'browser'))
            edge=Path(os.environ['ProgramFiles(x86)'])/'Microsoft/Edge/Application/msedge.exe'
            if edge.is_file():os.environ['FISH_TEST_CHROME']=str(edge)
        if '--browser' in sys.argv:
            files=['tests/test_'+name+'.py' for name in ('perception_settings','cognition_console',
                   'companion_topic_settings','companion_routing_ui')]
        if '--channels' in sys.argv:
            files=[str(Path(__file__).with_name('test_channels.py'))]
        sys.exit(pytest.main(['-p','no:cacheprovider','-q','-rs','--tb=short','--continue-on-collection-errors',*files]))
    sys.exit(run(Path(sys.argv[1]).resolve(),'--suite' in sys.argv))

