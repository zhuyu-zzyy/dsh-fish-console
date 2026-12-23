"""Create immutable baseline or verify a Windows delta without VCS."""
import argparse, hashlib, json, os, zipfile, shutil, tempfile
from pathlib import Path, PurePosixPath
allow={'.py','.js','.json','.md','.txt','.mjs','.swift','.png','.html','.moc3','.css','.plist','.toml','.sh','.patch','.mako','.m','.lock','.ini','.command','.cjs','.wasm','.cs','.xaml','.csproj','.props','.targets','.manifest','.ico','.ps1','.cmd','.iss','.svg'}
skip={'.git','.runtime','.venv','.codex','.agents','.aws','__pycache__','.pytest_cache','node_modules','obj','dist','artifacts','build','logs','data','.vs'}
def files(root):
    for base,dirs,names in os.walk(root):
        dirs[:]=[d for d in dirs if d not in skip and not d.startswith('.') and not (Path(base)/d).is_symlink()]
        for n in names:
            p=Path(base)/n
            if (n.startswith('.') or p.suffix.lower() not in allow or p.is_symlink() or
                    n.lower() in {'config.local.json','settings.json','secrets.json','credentials.json','launchsettings.json'}):
                continue
            if p.resolve()!=p or not p.resolve().is_relative_to(root):raise ValueError('redirected source path')
            yield p.relative_to(root).as_posix()
def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else None
def scan(root):
    return {f:sha(root/f) for f in sorted(files(root))}
def main():
    if not __debug__:raise SystemExit('Run with assertions enabled')
    parser=argparse.ArgumentParser()
    parser.add_argument('action',choices=['baseline','delta','verify','apply'])
    parser.add_argument('root',type=Path)
    parser.add_argument('output',type=Path)
    a=parser.parse_args()
    root,out=a.root.resolve(),a.output.resolve()
    assert (root/'backend/pyproject.toml').exists() and not out.is_relative_to(root)
    baseline=out/'baseline'
    if a.action=='baseline':
        baseline.mkdir(parents=True,exist_ok=False)
        index=scan(root)
        for f in index:
            p=baseline/'src'/f
            p.parent.mkdir(parents=True,exist_ok=True)
            shutil.copy2(root/f,p)
        assert scan(baseline/'src')==index
        (baseline/'sha256.json').write_text(json.dumps(index,indent=2,ensure_ascii=False),encoding='utf8')
        print('Baseline',len(index),sha(baseline/'sha256.json'))
        return
    archive=out/'windows-source.zip'
    if a.action=='delta':
        before=json.loads((baseline/'sha256.json').read_text(encoding='utf8'))
        assert scan(baseline/'src')==before
        after=scan(root)
        changes=[dict(path=f,before=before.get(f),after=after.get(f),action='add' if f not in before else 'delete' if f not in after else 'modify') for f in sorted(set(before)|set(after)) if before.get(f)!=after.get(f)]
        for item in changes:
            item['mode']='preserve-existing' if item['before'] else 'regular-file'
        with zipfile.ZipFile(archive,'w',zipfile.ZIP_DEFLATED) as z:
            z.writestr('CHANGES.json',json.dumps(changes,indent=2,ensure_ascii=False))
            for row in changes:
                if row['after']: z.write(root/row['path'],row['path'])
        with tempfile.TemporaryDirectory(dir=out) as tmp:
            clone=Path(tmp)/'src'
            shutil.copytree(baseline/'src',clone)
            apply(archive,clone,False)
            modified=next((r for r in changes if r['action']=='modify'),None)
            addition=next((r for r in changes if r['action']=='add'),None)
            if modified and addition:
                # Exercise a conflicting Mac edit and a colliding new path on
                # the disposable copy. No unrelated file may be touched.
                prior=clone/modified['path']
                other=clone/addition['path']
                other.parent.mkdir(parents=True,exist_ok=True)
                other.write_bytes(b'local new file')
                prior.write_bytes(b'local editing in progress')
                snapshot=scan(clone)
                try:apply(archive,clone,True)
                except SystemExit as exc:
                    assert all(p['path'] in str(exc) for p in (modified,addition))
                else:raise AssertionError('missing conflict')
                assert scan(clone)==snapshot
                print('PASS preflight prevented changes on both simulated conflicts')
                other.unlink()
                shutil.copy2(baseline/'src'/modified['path'],prior)
            apply(archive,clone,True)
            assert scan(clone)==after
            print('PASS replay matches working inventory',len(after))
        print('verified delta',len(changes),'deleted',sum(r['action']=='delete' for r in changes))
    else:
        apply(archive,root,a.action=='apply')
def apply(archive,root,write):
    with zipfile.ZipFile(archive) as z:
        rows=json.loads(z.read('CHANGES.json'))
        conflicts=[]
        if len({r['path'].casefold() for r in rows})!=len(rows):raise SystemExit('Duplicate paths')
        for r in rows:
            f=r['path']
            p=root/f
            if (not f or f.startswith('/') or any(s in f for s in ['\\',':','..']) or p.resolve()!=p or not p.resolve().is_relative_to(root)
                or p.is_symlink() or any(x.startswith('.') or x in skip for x in PurePosixPath(f).parts)
                or p.suffix.lower() not in allow or p.is_dir() or (p.is_file() and p.stat().st_nlink>1)
                or sha(p)!=r['before']):
                conflicts.append(f)
            if r['after'] and hashlib.sha256(z.read(f)).hexdigest()!=r['after']: conflicts.append(f)
        if conflicts:raise SystemExit('Conflict: '+', '.join(conflicts))
        if write:
            for r in rows:
                p=root/r['path']
                if sha(p)!=r['before']: raise SystemExit('Changed: '+str(p))
                if r['after']:
                    p.parent.mkdir(parents=True,exist_ok=True)
                    p.write_bytes(z.read(r['path']))
                else:p.unlink()
        print('checked',len(rows))
if __name__=='__main__':main()

