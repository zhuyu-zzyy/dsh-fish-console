#!/usr/bin/env python3
"""Independent read-only verification of trusted local Runtime or signed app.

Read Mach-O headers directly, compare licenses to installed wheel metadata,
and observe dyld during offline library imports. No backend, network or GUI.
"""
import argparse
from collections import Counter, defaultdict
from email.parser import BytesParser
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import struct
import subprocess
import tempfile


def check(ok, context):
    if not ok:
        raise RuntimeError(str(context))


def version(s):
    return tuple(map(int, s.split('.')[:2]))


def binary(path, blob, root):
    magic, arch, sub, kind, n, size, _, _ = struct.unpack_from('<8I', blob)
    check(magic == 0xfeedfacf and arch == 0x100000c, f'non-arm64 Mach-O: {path}')
    at = 32
    minimum, search, links = None, [], []
    for _ in range(n):
        cmd, length, arg = struct.unpack_from('<3I', blob, at)
        check(length >= 8 and at + length <= 32 + size, f'unexpected load command: {path}')
        key = cmd & 0x7fffffff
        if key == 0x32:  # LC_BUILD_VERSION
            check(arg == 1, f'not a macOS binary: {path}')
            floor, = struct.unpack_from('<I', blob, at + 12)
            minimum = f'{floor >> 16}.{floor >> 8 & 255}'
        elif key in {0xc, 0x18, 0x1c, 0x1f, 0x20, 0x23}:
            value = blob[at+arg:at+length].split(b'\0')[0].decode()
            if key == 0x1c:  # LC_RPATH
                check(value.startswith(('@executable_path/', '@loader_path/')), value)
                resolved = (path.parent / value.split('/', 1)[1]).resolve()
                check(resolved.is_relative_to(root), value)
                search.append(resolved)
            else:
                links.append(value)
        at += length
    check(minimum and links and at == size + 32, path)
    for value in links:
        if value.startswith(('/System/Library/', '/usr/lib/')):
            continue
        check(value.startswith(('@rpath/', '@executable_path/', '@loader_path/')), value)
        dirs = search if value.startswith('@rpath/') else [path.parent]
        options = [(p / value.split('/', 1)[1]).resolve() for p in dirs]
        check(any(p.is_relative_to(root) and p.is_file() for p in options), value)
    return minimum


def trace(runtime):
    # Use a private disposable home and Darwin system utilities only.
    tests = {
        'python3': ['-IB', '-c', 'import fastapi, psycopg, ssl, sqlalchemy, uvicorn, websockets, httpx, alembic'],
        'node': ['-e', 'require("node:crypto").createHash("sha256").update("fixture").digest()'],
        'pg_config': ['--sharedir'], 'pg_dump': ['--version'], 'postgres': ['--version'],
    }
    evidence = {}
    with tempfile.TemporaryDirectory(prefix='fish-dyld-') as home:
        env = {'PATH': '/usr/bin:/bin', 'HOME': home, 'TMPDIR': home, 'DYLD_PRINT_LIBRARIES': '1'}
        for name, args in tests.items():
            cmd = [runtime / 'bin' / name, *args]
            job = subprocess.run(cmd, cwd=home, env=env, capture_output=True, text=True, check=True, timeout=45)
            if name == 'pg_config':
                check(Path(job.stdout.strip()).resolve() == runtime / 'share/postgresql', 'resource resolution')
            loaded = {Path(p) for p in re.findall(r'^dyld\[\d+\]: <.*?> (/.*)$', job.stderr, re.M)}
            system = {p for p in loaded if str(p).startswith(('/System/Library/', '/usr/lib/'))}
            internal = set()
            for path in loaded - system:
                obj = path.resolve()
                check(obj.is_relative_to(runtime), f'non-system external library: {path.name}')
                internal.add(str(obj.relative_to(runtime)))
            check('bin/' + name in internal, f'No dyld trace for {name}')
            evidence[name] = {'system_count': len(system), 'internal': sorted(internal)}
    return evidence


def audit(path):
    app = path.suffix == '.app'
    runtime = path / 'Contents/Resources/Runtime' if app else path
    if app:
        subprocess.run(['/usr/bin/codesign', '--verify', '--strict', '--deep', path], check=True)
    manifest = runtime / 'SHA256SUMS'
    expected = {name: h for h, name in (line.split('  ', 1) for line in manifest.read_text().splitlines())}
    floors, references, verified = defaultdict(list), defaultdict(list), {}
    for item in sorted(path.rglob('*')):
        check(not item.is_symlink(), f'link: {item.name}')
        if not item.is_file():
            continue
        rel = str(item.relative_to(path))
        data = item.read_bytes()
        if item.is_relative_to(runtime) and item != manifest:
            verified[str(item.relative_to(runtime))] = hashlib.sha256(data).hexdigest()
        if data[:4] in (b'\xcf\xfa\xed\xfe', b'\xce\xfa\xed\xfe', b'\xca\xfe\xba\xbe', b'\xca\xfe\xba\xbf'):
            floors[binary(item, data, path)].append(rel)
        for marker in (b'/Users/admin/', b'/Users/runner/', b'/Library/Developer/', b'/usr/local/',
                       b'/opt/homebrew/', b'/private/var/empty/', b'macos-acceptance/'):
            if marker in data:
                references[marker.decode()].append(rel)
        check(not set(re.findall(rb'/Users/([^/\s\x00]+)/', data)) - {b'admin', b'runner'}, rel)
        check(b'macos-acceptance/' not in data, rel)
        if item.is_relative_to(runtime):
            check(b'/opt/homebrew/' not in data, rel)
    check(expected == verified, 'Runtime manifest mismatch')
    maximum = max(floors, key=version)
    info = plistlib.loads((path / 'Contents/Info.plist').read_bytes()) if app else {}
    if app:
        check(version(info['LSMinimumSystemVersion']) >= version(maximum), 'LSMinimumSystemVersion too low')
    metadata = json.loads((runtime / 'licenses/runtime.json').read_text())
    wheels = metadata['python_distributions']
    counts = Counter()
    for wheel in wheels:
        files = [runtime / x for x in wheel['notices']]
        check(files and all(x.is_file() and x.stat().st_size for x in files), wheel['name'])
        meta_file = files[0].parent.parent / 'METADATA'
        meta = BytesParser().parsebytes(meta_file.read_bytes())
        check((meta['Name'], meta['Version'], meta['License-Expression'] or meta['License']) ==
              (wheel['name'], wheel['version'], wheel['license']), wheel['name'])
        counts[wheel['license']] += 1
    return {'manifest_sha256':hashlib.sha256(manifest.read_bytes()).hexdigest(),
            'verified_files':len(verified), 'bytes':sum((runtime / name).stat().st_size for name in verified) + manifest.stat().st_size,
            'app_release':info.get('FishRelease'), 'ls_minimum':info.get('LSMinimumSystemVersion'),
            'highest_required_version':maximum, 'mach_o':dict(floors),
            'license_count':counts, 'upstream_or_compatibility_strings':dict(references),
            'license_documents':sorted(str(f.relative_to(runtime)) for f in (runtime / 'licenses').rglob('*.txt')),
            'dyld':trace(runtime)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('path', type=Path, help='Runtime directory or local .app')
    print(json.dumps(audit(parser.parse_args().path.resolve()), indent=2, ensure_ascii=False))
