"""Read-only delivery audit against stage.py's external, pre-installer manifest."""
import hashlib
import json
from pathlib import Path
import sys
import tomllib

work=Path(sys.argv[1]).resolve()
root=Path(__file__).resolve().parents[2]
assert not work.is_relative_to(root)
app=work/'app'
manifest=json.loads((work/'evidence/files.json').read_text('utf8'))
def digest(p):
    with p.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
for name,entry in json.loads((root/'packaging/windows/deps.json').read_text('utf8')).items():
    assert digest(work/'deps'/name)==entry['sha256'],name
count=0
for p in app.rglob('*'):
    if p.is_symlink() or p.resolve()!=p:raise ValueError('redirected path')
    if not p.is_file():continue
    count+=1
    name=p.relative_to(app).as_posix()
    assert manifest.get(name)==digest(p),name
    if name.startswith('Core/') and name!='Core/package.json':
        assert manifest[name]==digest(root/name[5:]),name
    if p.suffix.lower() in {'.key','.dpapi','.pdb','.log','.dump','.db','.sqlite','.pyc','.pfx'} or p.name.startswith('.env'):
        raise ValueError('forbidden output')
assert count==len(manifest)
assert tomllib.loads((app/'Core/backend/pyproject.toml').read_text('utf8'))['project']['version']=='1.2.0'
print('PASS cache, source and',count,'staged files')

