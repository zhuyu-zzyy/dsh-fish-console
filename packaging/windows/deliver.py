"""Package only immutable build evidence and a baseline-verified delta. Never publish."""
import argparse
from email.parser import Parser
from pathlib import Path
import hashlib
import json
import re
import shutil
import subprocess as sp
import sys
import zipfile


def digest(path):
    with path.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()


def read(path):
    return path.read_text(encoding='utf-8-sig')


def clean(value):
    value=re.sub(r'(?i)[a-z]:\\users\\[^\\\r\n]+',r'%USERPROFILE%',value)
    value=re.sub(r'(?i)(?:postgres(?:ql)?(?:\+psycopg)?://|bearer\s+|sk-)[^\s"\']+','[redacted]',value)
    return value


def licenses(work):
    rows=['# 依赖、许可与签名','',
          '本机私有候选构建。未签名，未公示或上传。重新分发前须核对美术、第三方运行库、WebView2 和 Visual Studio 所适用的授权。完整运行文件的逐项摘要见证据包 files.json，签名核对见 signatures.json。','',
          '| 组件 | 版本或锁定文件 | 许可与位置 |','|---|---|---|',
          '| Windows 宿主 | .NET 10 SDK 10.0.405，自包含 win-x64 | Runtime/licenses 内 .NET LICENSE 及第三方声明 |',
          '| Windows 语音 | System.Speech 10.0.0 | MIT，见 NuGet 包及 Runtime/licenses |',
          '| WebView2 | SDK 1.0.3537.50，Evergreen x64 离线安装器 | Microsoft，见 Runtime/licenses/WebView2-* |',
          '| Python | CPython 3.13.12 x64 嵌入版 | Runtime/Python/LICENSE.txt |',
          '| Node | 24.13.1 x64 | Runtime/Node/LICENSE |',
          '| PostgreSQL | EDB 17.7-1 x64 | Runtime/licenses/PostgreSQL.html |',
          '| Visual C++ | 14.44.35211 x64 | Microsoft，见 Runtime/licenses/Microsoft-VC.txt |',
          '| Inno Setup | 6.4.3 | 编译工具，见原始发行许可 |',
          '| Purism | 原项目 WASM 与脚本 | MIT，Core/lib/avatar/PURISM-LICENSE.txt |',
          '| 原版角色 | 四场景与全部原始引用 | 仅在本项目本机验收，不推定有公开再分发权 |',
          '| 测试工具 | uv 0.8.20、Python 3.12.11、pytest、Playwright 1.56.0、Edge | 与产品运行环境分离 |',
          '','## 嵌入 Python 依赖','',
          '以下按安装版 dist-info/METADATA 汇总，原始许可文件在对应目录。实际依赖及哈希以 backend/uv.lock 和包内文件为准。','',
          '| 名称 | 版本 | 许可元数据 |','|---|---|---|']
    for meta in sorted((work/'app/Runtime/Python/site').glob('*.dist-info/METADATA')):
        m=Parser().parsestr(read(meta),headersonly=True)
        lic=m.get('License-Expression') or m.get('License')
        if not lic or len(lic)>75:
            lic=next((x.split(' :: ')[-1] for x in m.get_all('Classifier',[]) if x.startswith('License :: ')), '见原包许可')
        rows.append('| '+' | '.join([m['Name'],m['Version'],lic.replace('\n',' ').replace('|','/')])+' |')
    rows.extend(['','## 获取与核验','',
        'deps.json 记录八个原始构建输入的来源和 SHA-256。Python 运行依赖用 uv 锁文件的 wheel 哈希，.NET 直接包用 packages.lock.json。Visual Studio 目录文件下载摘要与频道声明不一致，未作为可信构建输入。实际使用的 x64 CRT VSIX 为微软官方固定地址，包摘要与地址一致，三份 DLL 均另验微软有效签名与固定摘要。','',
        '本机未执行 WebView2 离线安装器。运行时实际使用系统既有 134.0.3124.85。安装器和宿主未签名。PostgreSQL 可执行文件没有 Authenticode，使用原厂二进制归档固定摘要。'])
    return '\n'.join(rows)+'\n'


def main():
    if not __debug__:raise SystemExit('Do not disable assertions')
    cli=argparse.ArgumentParser()
    cli.add_argument('work',type=Path)
    cli.add_argument('acceptance',help='Name of completed accept-YYYYMMDD-HHMMSS folder')
    cli.add_argument('--supplement',help='A second Quick run including additional scenarios')
    a=cli.parse_args()
    base=Path(__file__).resolve().parent
    repo=base.parents[1]
    work=a.work.resolve()
    out=work.parent/'artifacts'
    ev=work/'evidence'
    assert re.fullmatch('accept-[0-9]{8}-[0-9]{6}',a.acceptance)
    qa=ev/a.acceptance
    if a.supplement:assert re.fullmatch('accept-[0-9]{8}-[0-9]{6}',a.supplement)
    assert not work.is_relative_to(repo) and not out.is_relative_to(repo)
    installer=out/'FishCompanion-1.2.0-win.rc1-x64-Setup.exe'
    inputs=json.loads(read(ev/'signatures.json'))
    assert digest(installer)==inputs[0]['Sha256']==read(Path(str(installer)+'.sha256')).split()[0]
    for item in inputs:
        path=work.parent/item['File']
        assert path.resolve().is_relative_to(work.parent) and digest(path)==item['Sha256']
    sp.run([sys.executable,'-IB','-X','utf8',base/'inspect_app.py',work],check=True)
    replay=sp.run([sys.executable,'-IB','-X','utf8',base/'source.py','delta',repo,work.parent],check=True,
                  stdout=sp.PIPE,encoding='utf8')
    print(replay.stdout)
    artifacts=[]
    def include(src,name=None):
        target=out/(name or src.name)
        if src!=target:shutil.copyfile(src,target)
        artifacts.append(target)
    include(installer)
    include(Path(str(installer)+'.sha256'))
    include(work.parent/'windows-source.zip')
    include(work.parent/'baseline/sha256.json','baseline-sha256.json')
    include(base/'source.py')
    include(base/'deps.json')
    include(repo/'docs/windows-app/acceptance.md','验收报告.md')
    include(repo/'docs/windows-app/操作与回归.md')
    include(repo/'docs/windows-app/progress.md')
    with zipfile.ZipFile(out/'windows-source.zip') as archive:
        assert archive.testzip() is None
        changes=archive.read('CHANGES.json')
        assert not any(e['action']=='delete' for e in json.loads(changes))
        (out/'CHANGES.json').write_bytes(changes)
    include(out/'CHANGES.json')
    (out/'依赖与许可.md').write_text(licenses(work),encoding='utf8')
    include(out/'依赖与许可.md')
    proof=out/'验收证据.zip'
    with zipfile.ZipFile(proof,'w',zipfile.ZIP_DEFLATED) as z:
        z.writestr('delta-replay.txt',replay.stdout)
        if a.supplement:
            for name in ['summary.json','local-chat.log','voice.log','channels.log']:
                z.writestr('supplement/'+name,clean(read(ev/a.supplement/name)))
        for name in ['main','swing','sleep','eat_rice','chat','resumed','probe','interactive',
                     'center-home','center-setup']:
            f=ev/(name+'.png')
            assert f.read_bytes().startswith(b'\x89PNG')
            z.write(f,'images/'+f.name)
        for name in ['files.json','signatures.json','drag.log','interaction.log','clicks.txt','hit-count.txt',
                     'installed.log','suite3.log','suite-final.log','channels.log','local-chat.log','build.log',
                     'before-import.log','desktop.log','node-pet.log','voice.log','交互复测.md']:
            z.writestr(name,clean(read(ev/name)))
        for name in ['summary.json','environment.log','lifecycle.log','private.log','gateway.log','conversation.log',
                     'pet.log','fault.log','install.log']:
            z.writestr('quick/'+name,clean(read(qa/name)))
        for name in ['before-node','node-regression','node-store-single','node-store-part','node-without-crash']:
            lines=read(ev/(name+'.log')).splitlines()
            safe=[s for s in lines if s.startswith(('test at test','ℹ ','# Fatal error','# Check failed'))]
            z.writestr('legacy/'+name+'.txt','\n'.join(safe)+'\n')
        z.writestr('legacy/before-py.txt',clean('\n'.join(read(ev/'before-py.log').splitlines()[-34:])))
    with zipfile.ZipFile(proof) as z:assert z.testzip() is None
    include(proof)
    hashes=''.join(digest(p)+'  '+p.name+'\n' for p in sorted(artifacts))
    (out/'SHA256SUMS').write_bytes(hashes.encode('utf8'))
    for line in hashes.splitlines():
        sha,name=line.split('  ',1)
        if digest(out/name)!=sha:raise ValueError(name)
    print('PASS',len(artifacts),'verified deliverables. Installer',digest(installer))


if __name__=='__main__':main()

