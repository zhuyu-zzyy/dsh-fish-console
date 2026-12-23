"""Stage an allowlisted standalone local candidate. Never traverse the project parent."""
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tomllib
import zipfile

root=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(root/'backend'))
from app.core.desktop_assets import desktop_files,AVATAR
from app.core.memory_assets import codec_files


def sha(path):
    with open(path,'rb') as file:return hashlib.file_digest(file,'sha256').hexdigest()


def copy(src,dest):
    if not src.is_file() or src.resolve()!=src:raise ValueError(src)
    dest.parent.mkdir(parents=True,exist_ok=True)
    shutil.copyfile(src,dest)


def core(app):
    backend=root/'backend'
    files={*codec_files(),*(p for p in desktop_files() if p.is_relative_to(AVATAR) and p.suffix!='.m')}
    for name in ['pyproject.toml','uv.lock','alembic.ini','scripts/desktop_pet.py','macapp/__init__.py',
                 'macapp/profile.py','macapp/database.py','macapp/preferences.py','macapp/service.py']:
        files.add(backend/name)
    for folder in ('app','migrations','winapp'):
        files.update(p for p in (backend/folder).rglob('*') if p.suffix in {'.py','.html','.css','.js','.mako'})
    for f in files:copy(f,app/'Core'/f.relative_to(root))
    release=tomllib.loads((backend/'pyproject.toml').read_text(encoding='utf8'))['project']['version']
    assert release==json.loads((root/'package.json').read_text(encoding='utf8'))['version']=='1.2.0'
    (app/'Core/package.json').write_text(json.dumps(dict(name='fish-companion',private=True,type='module',version=release)),encoding='utf8')


def runtime(work,app):
    deps=work/'deps'
    rt=app/'Runtime'
    notice=rt/'licenses'
    lock=root/'packaging/windows/deps.json'
    if lock.is_file():
        for f,expected in json.loads(lock.read_text(encoding='utf8')).items():
            if sha(deps/f)!=expected['sha256']:raise ValueError('Dependency mismatch '+f)
    for f in (deps/'py').rglob('*'):
        if f.is_file() and '__pycache__' not in f.parts and f.suffix not in {'.pyc','.pyo'} and f.name!='pythonw.exe' and 'Scripts' not in f.parts and 'bin' not in f.parts:
            copy(f,rt/'Python'/f.relative_to(deps/'py'))
    (rt/'Python/python313._pth').write_text("python313.zip\n.\nsite\n../../Core/backend\n",encoding='ascii')
    n=deps/'node-v24.13.1-win-x64'
    for name in ('node.exe','LICENSE'):copy(n/name,rt/'Node'/name)
    pg=deps/'pg/pgsql'
    for folder in ('bin','share','lib'):
        for f in (pg/folder).rglob('*'):
            if not f.is_file() or any(sub in f.parts for sub in ('locale','pgAdmin 4','bitcode')):continue
            if folder=='bin' and not (f.name in {'initdb.exe','pg_ctl.exe','postgres.exe','pg_dump.exe','pg_restore.exe','createdb.exe'}
                or f.suffix=='.dll' and not f.name.startswith(('wx','testplug'))):continue
            if folder=='lib' and f.suffix!='.dll':continue
            copy(f,rt/'PostgreSQL'/f.relative_to(pg))
    copy(pg/'doc/src/sgml/html/legalnotice.html',notice/'PostgreSQL.html')
    # PostgreSQL's ICU DLL depends on the desktop C++ runtime. Deploy the
    # signed x64 CRT next to pg_ctl and postgres, with no global changes.
    crt={
        'msvcp140.dll':'0f885b509a685d2bbfa652fed26b5fb31d88fbdab0a978c641d1c7b8aa460aa9',
        'vcruntime140.dll':'d5e4d9a3e835fa679450145d6a7d94e36573a509317111904d9b3712c30d9066',
        'vcruntime140_1.dll':'1f2d41c4aa5db0bc33ebf7b66d72943a817d7ce6cbe880502a9403823633093f',
    }
    with zipfile.ZipFile(deps/'vc.vsix') as z:
        for name,expected in crt.items():
            buf=z.read('Contents/VC/Redist/MSVC/14.44.35112/x64/Microsoft.VC143.CRT/'+name)
            if hashlib.sha256(buf).hexdigest()!=expected:raise ValueError('Bad CRT '+name)
            (rt/'PostgreSQL/bin'/name).write_bytes(buf)
    (notice/'Microsoft-VC.txt').write_text('Visual C++ 14.44.35211 x64, Microsoft Corporation. '
        'For local evaluation only. Review applicable Microsoft license terms before redistribution.\n'
        'https://visualstudio.microsoft.com/license-terms/\n',encoding='utf8')
    for f in ['LICENSE.txt','NOTICE.txt']:copy(deps/'web'/f,notice/('WebView2-'+f))
    for package in (work/'nuget').iterdir():
        for f in package.glob('*/*'):
            if f.is_file() and f.name.lower().startswith(('license','thirdpartynotice','third-party-notice','notice')):
                copy(f,notice/(package.name+'-'+f.name))
    (notice/'NOTICE.txt').write_text('本机候选验收专用。角色、动作和纹理未授权公开再分发。\n渲染许可见 Core/lib/avatar/PURISM-LICENSE.txt，Python 及各依赖许可见 Runtime/Python 和 site 下的 dist-info，Node 许可见 Runtime/Node/LICENSE。',encoding='utf8')


def audit(work,app):
    files={}
    for path in app.rglob('*'):
        if not path.is_file():continue
        rel=path.relative_to(app).as_posix()
        if path.is_symlink() or path.suffix.lower() in {'.key','.dpapi','.log','.pdb','.pyc','.dump','.pem','.db','.sqlitedb','.env'} or any(
           name in path.parts for name in ['.runtime','.git','.env','__pycache__','WebView','QA','venv','cluster']):
            if path.name!='cacert.pem': raise ValueError('Blocked '+rel)
        files[rel]=sha(path)
    for required in ['FishCompanion.exe','WebView2Loader.dll','Core/lib/avatar/purism.wasm','Runtime/Node/node.exe',
                     'Runtime/Python/python.exe','Runtime/PostgreSQL/bin/postgres.exe','Core/backend/winapp/service.py']:
        assert required in files
    (work/'evidence/files.json').write_text(json.dumps(files,indent=2,sort_keys=True),encoding='utf8')
    print('staged',len(files),'files')


if __name__=='__main__':
    work=Path(sys.argv[1]).resolve()
    app=work/'app'
    if work.is_relative_to(root):raise ValueError('Build outside source tree')
    core(app)
    if '--core-only' not in sys.argv:runtime(work,app)
    audit(work,app)

