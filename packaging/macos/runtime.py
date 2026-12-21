#!/usr/bin/env python3
"""Assemble a relocatable arm64 server runtime. Network access requires --fetch or --fetch-only.

The cache is external to both the code and the resulting .app. Nothing installs
system-wide. The target must be empty or an unchanged output of this recipe.
"""
from __future__ import annotations

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import csv
from email.parser import BytesParser
from hashlib import sha256
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib
from urllib.parse import unquote, urlparse
import zipfile


ROOT = Path(__file__).resolve().parents[2]
LOCK = ROOT / 'backend' / 'uv.lock'
CACHE = ROOT.parent / 'dev/macos-acceptance' / 'runtime-build'
NOTICES = Path(__file__).resolve().parent / 'vendor-licenses'
PREFIX = '/private/var/empty/FishCompanion/PostgreSQL'
PG_TOOLS = ('postgres', 'pg_ctl', 'pg_dump', 'pg_dumpall', 'pg_restore', 'initdb',
            'createdb', 'createuser', 'dropdb', 'pg_isready', 'psql', 'pg_controldata',
            'pg_config', 'pg_checksums')
PYTHON = '3.13.11'
NODE = '25.5.0'
POSTGRES = '18.3'
PYLIB = Path('lib/python3.13')
SITES = PYLIB / 'site-packages'
SYSTEM = ('/usr/lib/', '/System/Library/')
SOURCES = {
    'postgres': ('https://ftp.postgresql.org/pub/source/v18.3/postgresql-18.3.tar.bz2',
                 'd95663fbbf3a80f81a9d98d895266bdcb74ba274bcc04ef6d76630a72dee016f'),
    'python': ('https://releases.astral.sh/github/python-build-standalone/releases/download/'
               '20260127/cpython-3.13.11%2B20260127-aarch64-apple-darwin-install_only_stripped.tar.gz',
               '718a87bf84d81cb81355488ca37be1f66c2252304be2090721016948de96e7ca'),
    'node': ('https://nodejs.org/dist/v25.5.0/node-v25.5.0-darwin-arm64.tar.gz',
             '568ff9aae73e82499346be25250c7caacab2ca4bbb697bc73056cf3b983b8211')
}
# Resolve only the PEP 508 conditions used by this lock on macOS arm64 / CPython 3.13.
# A changed marker must be reviewed rather than guessed.
MARKERS = {
    '': True,
    "implementation_name != 'pypy'": True,
    "python_full_version < '3.15'": True,
    "python_full_version < '3.13'": False,
    "sys_platform == 'win32'": False,
    "platform_machine == 'AMD64' or platform_machine == 'WIN32' or platform_machine == 'aarch64' "
    "or platform_machine == 'amd64' or platform_machine == 'ppc64le' or platform_machine == 'win32' "
    "or platform_machine == 'x86_64'": False,
}


def digest(path):
    with path.open('rb') as f:
        h = sha256()
        for part in iter(lambda: f.read(1024 * 1024), b''):
            h.update(part)
        return h.hexdigest()


def require(condition, message):
    if not condition:
        raise RuntimeError(str(message))


def wheels():
    lock = tomllib.loads(LOCK.read_text())
    packages = {p['name']: p for p in lock['package']}
    pending = ['fish-companion-backend']
    seen = set()
    result = {}
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        seen.add(name)
        p = packages[name]
        deps = list(p.get('dependencies', []))
        if name == 'psycopg':
            deps.extend(p['optional-dependencies']['binary'])
        pending.extend(d['name'] for d in deps if MARKERS[d.get('marker', '')])
        if name == 'fish-companion-backend':
            continue
        compatible = [x for x in p['wheels'] if re.search(
            r'-(cp313-cp313-macosx_\d+_\d+_arm64|py3-none-any)\.whl$', x['url'])]
        require(compatible, f'no macOS arm64 / CPython 3.13 wheel for {name}')
        wheel = min(compatible, key=lambda x: x['url'].endswith('-any.whl'))
        require(wheel['url'].startswith('https://files.pythonhosted.org/packages/'), name)
        require(re.fullmatch('sha256:[a-f0-9]{64}', wheel['hash']), name)
        result[name] = (wheel['url'], wheel['hash'][7:])
    return dict(sorted(result.items()))


def source_path(cache, url):
    return cache / unquote(Path(urlparse(url).path).name)


def retrieve(cache, key, pair, fetch):
    url, expected = pair
    path = source_path(cache, url)
    if fetch and not path.exists():
        print(f'Downloading locked dependency {key}', flush=True)
        with tempfile.NamedTemporaryFile(dir=cache) as partial:
            subprocess.run(['/usr/bin/curl', '-q', '--proto', '=https', '--proto-redir', '=https',
                            '--connect-timeout', '15', '--max-time', '180', '--retry', '2',
                            '-fsSL', url, '-o', partial.name], check=True)
            require(digest(Path(partial.name)) == expected, f'SHA-256 mismatch: {key}')
            # Only publish after verifying all bytes. Avoid partial cached files on interruption.
            os.link(partial.name, path)
    require(path.is_file() and not path.is_symlink(), f'Missing {path.name} (run --fetch first)')
    require(digest(path) == expected, f'SHA-256 mismatch: {key}')
    return path


def inputs(cache, fetch):
    cache.mkdir(parents=True, exist_ok=True)
    packages = {**SOURCES, **wheels()}
    with ThreadPoolExecutor(max_workers=3) as pool:
        futures = {key: pool.submit(retrieve, cache, key, entry, fetch)
                   for key, entry in packages.items()}
        return {key: fut.result() for key, fut in futures.items()}


PG_CONFIGURE = ['--prefix=' + PREFIX, '--without-icu', '--without-readline', '--disable-rpath']
PG_FLAGS = {
    'PATH': '/usr/bin:/bin:/usr/sbin:/sbin',
    'LC_ALL': 'C',
    'LANG': 'C',
    'CC': 'clang',
    'CFLAGS': '-O2 -arch arm64',
    'LDFLAGS': '-arch arm64 -Wl,-headerpad_max_install_names',
    'MACOSX_DEPLOYMENT_TARGET': '13.0',
}


def capture(*args):
    return subprocess.check_output(args, text=True).strip()


def tree_hashes(root):
    files = {}
    for entry in sorted(root.rglob('*')):
        require(not entry.is_symlink(), f'Unexpected symlink: {entry}')
        if entry.is_file():
            files[entry.relative_to(root).as_posix()] = digest(entry)
    return dict(sorted(files.items()))


def make_postgres(cache, archive, jobs):
    fingerprint = sha256(json.dumps([SOURCES['postgres'], PG_CONFIGURE, PG_FLAGS, PG_TOOLS,
                                     capture('/usr/bin/clang', '--version'),
                                     capture('/usr/bin/xcrun', '--show-sdk-version')]).encode()).hexdigest()
    target = cache / ('pg-arm64-' + fingerprint[:16])
    if target.exists():
        expected = json.loads((target / 'compiled.json').read_text())
        require(expected == tree_hashes(target / 'payload'), 'PostgreSQL staged files have changed')
        return target / 'payload'
    print('Building PostgreSQL with Apple clang for arm64', flush=True)
    log = cache / 'postgres-build.log'
    # PostgreSQL makefiles prohibit spaces in their working directory.
    tmp = cache if not re.search(r'\s', str(cache)) else Path('/private/tmp')
    with tempfile.TemporaryDirectory(prefix='fish-pg-', dir=tmp) as folder:
        work = Path(folder)
        with tarfile.open(archive) as tar:
            tar.extractall(work, filter='data')
        src = work / ('postgresql-' + POSTGRES)
        dest = work / 'stage'
        with log.open('w') as output:
            for command in (['./configure', *PG_CONFIGURE], ['/usr/bin/make', '-j', str(jobs)],
                            ['/usr/bin/make', 'install', 'DESTDIR=' + str(dest)]):
                print('$', *command, file=output, flush=True)
                result = subprocess.run(command, cwd=src, env={**PG_FLAGS, 'TMPDIR': folder},
                                        stdout=output, stderr=subprocess.STDOUT)
                if result.returncode and (src / 'config.log').exists():
                    shutil.copy(src / 'config.log', cache / 'failed-pg-config.log')
                require(result.returncode == 0, f'Failed compiling PostgreSQL. See {log}')
        install = dest / PREFIX[1:]
        with tempfile.TemporaryDirectory(prefix='pg-cache-', dir=cache) as staging:
            stage = Path(staging) / 'pg'
            payload = stage / 'payload'
            (payload / 'bin').mkdir(parents=True)
            (payload / 'lib/postgresql').mkdir(parents=True)
            (payload / 'licenses').mkdir()
            for tool in PG_TOOLS:
                shutil.copy(install / 'bin' / tool, payload / 'bin')
            shutil.copy(install / 'lib/libpq.5.dylib', payload / 'lib')
            for dylib in (install / 'lib/postgresql').glob('*.dylib'):
                shutil.copy(dylib, payload / 'lib/postgresql')
            shutil.copytree(install / 'share/postgresql', payload / 'share/postgresql')
            shutil.copy(src / 'COPYRIGHT', payload / 'licenses/PostgreSQL-COPYRIGHT.txt')
            (stage / 'compiled.json').write_text(json.dumps(tree_hashes(payload), indent=2))
            stage.rename(target)
    return target / 'payload'


def write_runtime_file(base, path, data):
    rel = Path(path)
    require(not rel.is_absolute() and '..' not in rel.parts and rel.parts, f'Unsafe archive member: {path}')
    out = base / rel
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open('xb') as f:
        f.write(data)
    out.chmod(0o755 if rel.parts[0] == 'bin' or rel.suffix in {'.dylib', '.so'} else 0o644)


def python_payload(archive, dest):
    # The install-only build is fully relocatable. Exclude SDKs, alternative
    # desktops, testing utilities, ensurepip, and pip's entire vendor tree.
    skip = {'config-3.13-darwin', 'site-packages', 'test', 'tests', 'ensurepip', 'venv',
            'idlelib', 'tkinter', 'turtledemo', '__pycache__'}
    with tarfile.open(archive) as source:
        for entry in source:
            if not entry.isfile():
                continue
            path = Path(entry.name).relative_to('python')
            if str(path) == 'bin/python3.13':
                path = Path('bin/python3')
            elif path.is_relative_to(PYLIB):
                if any(item in skip for item in path.parts):
                    continue
                if path.name.startswith(('_ctypes_test.', '_tkinter.')) or path.suffix in {'.pyc', '.pyo'}:
                    continue
            elif str(path) != 'lib/libpython3.13.dylib':
                continue
            write_runtime_file(dest, path, source.extractfile(entry).read())
    require((dest / 'bin/python3').exists() and (dest / PYLIB / 'os.py').exists(),
            'CPython distribution does not match expected layout')


def node_payload(archive, dest):
    prefix = f'node-v{NODE}-darwin-arm64/'
    with tarfile.open(archive) as source:
        for name, target in (('bin/node', 'bin/node'), ('LICENSE', 'licenses/Node-LICENSE.txt')):
            write_runtime_file(dest, target, source.extractfile(prefix + name).read())


def wheel_payload(path, dest):
    # These pinned wheels are all purelib/platlib. Enforce that assumption:
    # never copy console-script wrappers, executable .pth or editable files.
    with zipfile.ZipFile(path) as source:
        info = next(x for x in source.namelist() if x.endswith('.dist-info/METADATA'))
        meta = BytesParser().parsebytes(source.read(info))
        licenses = []
        for item in source.infolist():
            if item.is_dir():
                continue
            p = Path(item.filename)
            require(p.suffix not in ('.pth', '.pyc', '.pyo') and '.data/' not in item.filename,
                    f'Unexpected wheel contents: {item.filename}')
            if 'licenses' in p.parts:
                licenses.append(str(SITES / p))
            write_runtime_file(dest / SITES, p, source.read(item))
        require(licenses, f'No license supplied for {path.name}')
        return {'name': meta['Name'], 'version': meta['Version'],
                'license': meta.get('License-Expression', meta.get('License')), 'notices': sorted(licenses)}


def refresh_records(site):
    # Ad-hoc signatures change Mach-O bytes. Record installed hashes in the
    # PEP 376 inventory while retaining each original wheel hash in runtime.json.
    for record in site.glob('*.dist-info/RECORD'):
        with record.open(newline='') as source:
            entries = list(csv.reader(source))
        for row in entries:
            path = (site / row[0]).resolve()
            require(path.is_relative_to(site) and path.is_file(), row[0])
            if path == record:
                continue
            encoded = base64.urlsafe_b64encode(bytes.fromhex(digest(path))).decode().rstrip('=')
            actual = ['sha256=' + encoded, str(path.stat().st_size)]
            if path.suffix not in {'.so', '.dylib'}:
                require(row[1:] == actual, f'Unexpected wheel input: {row[0]}')
            else:
                row[1:] = actual
        with record.open('w', newline='') as writer:
            csv.writer(writer).writerows(entries)


def machos(root):
    return sorted(x for x in root.rglob('*')
                  if x.is_file() and (x.parent == root / 'bin' or x.suffix in {'.so', '.dylib'}))


def load_commands(path):
    output = capture('/usr/bin/otool', '-arch', 'arm64', '-l', path)
    commands = re.findall(r'\bcmd (LC_\w+)\n\s*cmdsize \d+\n\s*(?:name|path) (.*?) \(offset ', output)
    floor = re.search(r'\bminos ([\d.]+)', output)
    require(floor, f'Cannot determine minimum macOS: {path}')
    return commands, floor.group(1)


def sign_binary(base, path):
    # Homebrew and DYLD_LIBRARY_PATH are deliberately absent. Bind client
    # utilities to the same SSL-capable client library as the Python driver.
    require(capture('/usr/bin/lipo', '-archs', path) == 'arm64', f'Unexpected slice: {path}')
    commands, _ = load_commands(path)
    fix = []
    for cmd, value in commands:
        if cmd == 'LC_ID_DYLIB' and not value.startswith('@'):
            fix += ['-id', '@rpath/' + str(path.relative_to(base))]
        elif cmd == 'LC_LOAD_DYLIB' and value.startswith(PREFIX + '/'):
            target = base / value[len(PREFIX) + 1:]
            if path.parent == base / 'bin' and target.name == 'libpq.5.dylib':
                target = base / SITES / 'psycopg_binary/.dylibs/libpq.5.dylib'
            require(target.is_file(), value)
            fix += ['-change', value, '@loader_path/' + os.path.relpath(target, path.parent)]
    if fix:
        subprocess.run(['/usr/bin/install_name_tool', *fix, path], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    subprocess.run(['/usr/bin/codesign', '--force', '--timestamp=none', '--sign', '-', path],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def inspect_binary(base, path):
    require(capture('/usr/bin/lipo', '-archs', path) == 'arm64', f'Unexpected slice: {path}')
    subprocess.run(['/usr/bin/codesign', '--verify', '--strict', path], check=True)
    commands, floor = load_commands(path)
    rel = str(path.relative_to(base))
    links = []
    scopes = []
    for cmd, value in commands:
        if cmd == 'LC_RPATH':
            require(value.startswith(('@loader_path/', '@executable_path/')), f'Foreign rpath {rel}: {value}')
            here = (path.parent / value.split('/', 1)[1]).resolve()
            require(here.is_relative_to(base), f'rpath escape at {rel}')
            scopes.append(here)
    for cmd, value in commands:
        if cmd == 'LC_ID_DYLIB':
            require(value.startswith('@'), f'Foreign dynamic library ID at {rel}')
            continue
        if cmd == 'LC_RPATH':
            continue
        links.append(value)
        if value.startswith(SYSTEM):
            continue
        if value.startswith(('@loader_path/', '@executable_path/')):
            search = [path.parent]
        elif value.startswith('@rpath/'):
            search = scopes
        else:
            raise RuntimeError(f'External library at {rel}: {value}')
        children = [(d / value.split('/', 1)[1]).resolve() for d in search]
        require(any(c.is_file() and c.is_relative_to(base) for c in children), f'Unresolved: {rel} → {value}')
    require(links, f'Empty load commands: {rel}')
    require(tuple(map(int, floor.split('.')[:2])) <= (13, 5), f'Unexpected macOS minimum: {rel}: {floor}')
    return rel, {'minimum_macos': floor, 'dependencies': links}


def inspect_all(base):
    paths = machos(base)
    with ThreadPoolExecutor(max_workers=3) as pool:
        return dict(pool.map(lambda p: inspect_binary(base, p), paths))


def assemble(base, assets, pg):
    shutil.copytree(pg, base)
    python_payload(assets['python'], base)
    node_payload(assets['node'], base)
    dependencies = [wheel_payload(assets[p], base) for p in wheels()]
    for notice in sorted(NOTICES.rglob('*.txt')):
        write_runtime_file(base / 'licenses', notice.relative_to(NOTICES), notice.read_bytes())
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda p: sign_binary(base, p), machos(base)))
    refresh_records(base / SITES)
    inventory = {
        'format': 1, 'platform': 'macos-arm64', 'build_recipe': digest(Path(__file__)),
        'minimum_macos': '13.5', 'ad_hoc': True,
        'runtime': {'python': PYTHON, 'node': NODE, 'postgresql': POSTGRES},
        'uv_lock_sha256': digest(LOCK), 'inputs': {**SOURCES, **wheels()},
        'license_hashes': tree_hashes(NOTICES),
        'python_distributions': dependencies, 'mach_o': inspect_all(base),
    }
    (base / 'licenses/runtime.json').write_text(json.dumps(inventory, indent=2) + '\n')
    (base / 'SHA256SUMS').write_text(''.join(f'{h}  {name}\n' for name, h in tree_hashes(base).items()))
    return inventory


def verify(base):
    require((base / 'SHA256SUMS').is_file(), 'Not a Fish Companion runtime')
    actual = tree_hashes(base)
    actual.pop('SHA256SUMS')
    expected = ''.join(f'{h}  {name}\n' for name, h in actual.items())
    require((base / 'SHA256SUMS').read_text() == expected, 'Runtime file integrity check failed')
    inventory = json.loads((base / 'licenses/runtime.json').read_text())
    require(inventory['uv_lock_sha256'] == digest(LOCK), 'backend/uv.lock changed')
    require(inventory['license_hashes'] == tree_hashes(NOTICES), 'Supplementary notices changed')
    for name, h in inventory['license_hashes'].items():
        require(actual['licenses/' + name] == h, f'Mismatched license: {name}')
    for group in (wheels(), SOURCES):
        for name, pair in group.items():
            require(tuple(inventory['inputs'][name]) == pair, f'Dependency changed: {name}')
    require(inventory['mach_o'] == inspect_all(base), 'Unexpected Mach-O dependencies')
    return inventory


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--cache', type=Path, default=CACHE)
    parser.add_argument('--jobs', type=int, default=3, choices=range(1, 17))
    group = parser.add_mutually_exclusive_group()
    group.add_argument('--fetch', action='store_true', help='Download missing public source archives and wheels')
    group.add_argument('--fetch-only', action='store_true', help='Populate the cache only, without compiling')
    group.add_argument('--verify', action='store_true', help='Recheck checksums, signatures and dynamic libraries')
    args = parser.parse_args()
    require(platform.machine() == 'arm64' and sys.platform == 'darwin', 'Use Apple Silicon macOS')
    require(not args.output.is_symlink(), 'Refusing symlink target')
    out = args.output.resolve()
    cache = args.cache.resolve()
    if args.fetch_only:
        print(f'{len(inputs(cache, True))} verified archives')
        return
    if args.verify or (out.exists() and any(out.iterdir())):
        inventory = verify(out)
        if not args.verify:
            require(inventory['build_recipe'] == digest(Path(__file__)),
                    'Build recipe changed. Use a new output directory.')
    else:
        assets = inputs(cache, args.fetch)
        pg = make_postgres(cache, assets['postgres'], args.jobs)
        out.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='fish-runtime-', dir=out.parent) as folder:
            payload = Path(folder) / 'Runtime'
            inventory = assemble(payload, assets, pg)
            payload.rename(out)
    print(json.dumps({'path': str(out), 'runtime': inventory['runtime'],
                      'python_distributions': len(inventory['python_distributions']),
                      'arm64_mach_o': len(inventory['mach_o']),
                      'manifest_sha256': digest(out / 'SHA256SUMS')}, ensure_ascii=False))


if __name__ == '__main__':
    main()
