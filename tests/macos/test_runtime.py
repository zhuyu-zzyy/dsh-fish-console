"""Moved, read-only arm64 runtime acceptance. Uses an isolated UDS-only PG cluster."""
import hashlib
import base64
import csv
import json
import os
from pathlib import Path
import secrets
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
WORK = Path(os.getenv('FISH_RUNTIME_WORK', ROOT.parent / 'dev/macos-acceptance/runtime-build')).resolve()
VERSION = json.loads((ROOT / "package.json").read_text())["version"]
RUNTIME = Path(os.getenv("FISH_TEST_RUNTIME", ROOT.parent / "dev/macos-acceptance/main-dev" / VERSION / "Runtime")).resolve()
BACKEND = Path(os.getenv('FISH_TEST_BACKEND', ROOT / 'backend')).resolve()
DEMO = r"""
from pathlib import Path
import sys, os, socket, importlib.metadata, ssl, platform, zoneinfo, json, tomllib
from hashlib import sha256
assert platform.machine() == 'arm64'
assert sys.version_info[:3] == (3, 13, 11)
root = Path(sys.executable).parent.parent
assert Path(sys.prefix) == root == Path(sys.base_prefix)
assert all(Path(p).is_relative_to(root) for p in sys.path)
from sqlalchemy import create_engine, text
import psycopg, pydantic, httpx, uvicorn, fastapi, websockets, dotenv, certifi
from alembic import command
from alembic.config import Config
assert Path(certifi.where()).is_relative_to(root)
assert len(ssl.create_default_context(cafile=certifi.where()).get_ca_certs()) > 0
assert zoneinfo.ZoneInfo('Asia/Shanghai').key == 'Asia/Shanghai'
manifest = json.loads((root/'licenses/runtime.json').read_text())
actual = {d.name.lower(): d.version for d in importlib.metadata.distributions()}
assert len(actual) == 25
for p in manifest['python_distributions']:
    assert actual[p['name'].lower()] == p['version']
if len(sys.argv) > 1:
    work = Path(sys.argv[1])
    sys.path.insert(0, str(work))
    from app.bootstrap import create_app
    from app.core.version import SCHEMA_REVISION
    from sqlalchemy.engine import URL
    db = create_engine(URL.create('postgresql+psycopg', username=os.environ['PGUSER'], database='runtime_test',
              query={'host': os.environ['PGHOST'], 'port': os.environ['PGPORT']}))
    with db.begin() as conn:
        assert conn.scalar(text('select inet_server_addr()')) is None
        assert conn.scalar(text('show listen_addresses')) == ''
        assert conn.scalar(text('show server_version_num')) == '180003'
        cfg = Config(str(work/'alembic.ini'))
        cfg.attributes['connection'] = conn
        command.upgrade(cfg,'head')
        rev = conn.scalar(text('select version_num from alembic_version'))
        assert rev == SCHEMA_REVISION
        conn.execute(text('CREATE TABLE runtime_canary AS SELECT 1::int AS code'))
    db.dispose()
    print(rev)
else:
    print(json.dumps({'arm':platform.machine(), 'python':platform.python_version(),
                      'dependencies': len(actual), 'tls': ssl.OPENSSL_VERSION,
                      'psycopg_mode': psycopg.pq.__impl__, 'libpq': psycopg.pq.version()}))
"""


def fingerprint(folder):
    return {str(p.relative_to(folder)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in folder.rglob('*') if p.is_file()}


def permissions(folder, readonly):
    for item in [folder, *folder.rglob('*')]:
        item.chmod(item.stat().st_mode & ~0o222 if readonly else item.stat().st_mode | 0o200)


class RelocatedRuntime(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        WORK.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=WORK, prefix='rt-')
        cls.addClassCleanup(tmp.cleanup)
        cls.work = Path(tmp.name)
        # Use an unpredictable private name and never bind a TCP port.
        cls.sock = cls.work / 'socket'
        cls.sock.mkdir(mode=0o700)
        if len(os.fsencode(cls.sock / '.s.PGSQL.65535')) >= 103:
            raise ValueError('Use a shorter FISH_RUNTIME_WORK for a macOS unix socket')
        cls.path = cls.work / '移动验收 小肥鱼.app' / 'Contents' / 'Resources' / 'Runtime'
        cls.before = fingerprint(RUNTIME)
        shutil.copytree(RUNTIME, cls.path)
        permissions(cls.path, True)
        cls.addClassCleanup(permissions, cls.path, False)
        cls.env = {'PATH': '/usr/bin:/bin', 'HOME': str(cls.work), 'TMPDIR': str(cls.work),
                   'LANG': 'en_US.UTF-8', 'LC_ALL': 'en_US.UTF-8', 'PGHOST': str(cls.sock),
                   'PGPORT': str(32000 + secrets.randbelow(4000)), 'PGUSER': 'fixture',
                   'PGDATABASE': 'postgres', 'PGCONNECT_TIMEOUT': '3', 'TZ': 'Asia/Shanghai'}

    def exe(self, binary, *args, send=None):
        job = subprocess.run([self.path / 'bin' / binary, *args], cwd=self.work, check=False, timeout=65,
                             input=send, text=True, capture_output=True, env=self.env)
        self.assertEqual(job.returncode, 0, f'{binary}: {job.stdout[-550:]} {job.stderr[-700:]}')
        return job.stdout.strip()

    def test_environment_and_no_dev_dependency(self):
        info = json.loads(self.exe('python3', '-IB', '-c', DEMO))
        self.assertEqual(info['psycopg_mode'], 'binary')
        self.assertEqual(self.exe('node', '--version'), 'v25.5.0')
        print(json.dumps(info))
        self.assertEqual(self.exe('pg_config', '--sharedir'), str(self.path / 'share/postgresql'))
        self.assertEqual(self.exe('pg_config', '--pkglibdir'), str(self.path / 'lib/postgresql'))
        for f in self.path.rglob('*'):
            self.assertFalse(f.is_symlink(), str(f))
            if f.is_file():
                contents = f.read_bytes()
                for marker in [os.fsencode(Path.home()), os.fsencode(ROOT), b'/opt/homebrew/',
                               b'macos-acceptance', b'.venv/bin/']:
                    self.assertNotIn(marker, contents, f'{f}: {marker}')
                self.assertFalse(f.name.endswith(('.pyc', '.pth', '.whl')), f)
                self.assertFalse(f.name in {'INSTALLER', 'pip', 'pytest', 'direct_url.json'}, f)

    def test_manifest_and_installed_wheel_records(self):
        hashes = dict(self.before)
        hashes.pop('SHA256SUMS')
        self.assertEqual((self.path / 'SHA256SUMS').read_text(),
                         ''.join(f'{h}  {name}\n' for name, h in sorted(hashes.items())))
        site = self.path / 'lib/python3.13/site-packages'
        records = sorted(site.glob('*.dist-info/RECORD'))
        self.assertEqual(len(records), 25)
        for record in records:
            with record.open(newline='') as f:
                for name, expected, length in csv.reader(f):
                    item = (site / name).resolve()
                    self.assertTrue(item.is_relative_to(site))
                    if item != record:
                        data = item.read_bytes()
                        payload = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip('=')
                        self.assertEqual(expected, 'sha256=' + payload, name)
                        self.assertEqual(len(data), int(length), name)

    def test_pg_schema_native_driver_backup_restore(self):
        data = self.work / '独立 数据库'
        self.exe('initdb', '-D', data, '-U', 'fixture', '--no-locale', '-E', 'UTF8',
                 '--auth-local=trust', '--auth-host=reject')
        opts = shlex.join(['-k', str(self.sock), '-p', self.env['PGPORT'], '-c', 'listen_addresses='])
        ctl = ['-D', data, '-w', '-t', '15']
        log = self.work / 'postgres.log'
        try:
            self.exe('pg_ctl', *ctl, '-o', opts, '-l', log, 'start')
            self.assertIn('accepting connections', self.exe('pg_isready'))
            self.exe('createdb', 'runtime_test')
            rev = self.exe('python3', '-IB', '-c', DEMO, BACKEND)
            self.assertEqual(rev, '0015_companion_cognition')
            backup = self.work / '合成数据库 副本.dump'
            self.exe('pg_dump', '-Fc', '-f', backup, 'runtime_test')
            self.exe('createdb', 'check_restore')
            self.exe('pg_restore', '-e', '-d', 'check_restore', backup)
            self.assertEqual(self.exe('psql', '-XAt', '-d', 'check_restore', '-c',
                                      'select code, version_num from runtime_canary, alembic_version'), '1|' + rev)
            self.assertEqual(self.exe('psql', '-XAt', '-d', 'check_restore', '-c',
                                      "select convert_from(convert_to('小鱼', 'GB18030'),'GB18030')"), '小鱼')
            print(json.dumps({'schema':rev, 'dump_bytes':backup.stat().st_size, 'listen_addresses':'',
                              'parse_restore':True, 'db':'18.3'}))
        except Exception:
            if log.exists():
                print(log.read_text()[-1600:], file=sys.stderr)
            raise
        finally:
            if (data / 'postmaster.pid').is_file():
                self.exe('pg_ctl', *ctl, '-m', 'fast', 'stop')

    def test_node_codec_and_reminder(self):
        scripts = BACKEND / 'integrations'
        reminder = json.loads(self.exe('node', scripts / 'companion/reminder.mjs',
                                        send=json.dumps(['十五分钟后问我画完水彩了吗', 1800000000000])))
        self.assertEqual(reminder['due'], 1800000900000)
        secret = secrets.token_urlsafe(20)

        def codec(**options):
            return json.loads(self.exe('node', scripts / 'memory/codec.mjs', send=json.dumps(options)))

        recipient = codec(op='recipient', password=secret)
        payload = {'format': 'fish-independent-memory', 'marker': secrets.token_hex(16)}
        archive = codec(op='seal', parts=payload, recipient=recipient)
        self.assertNotIn(payload['marker'], archive)
        self.assertEqual(codec(op='open', archive=archive, password=secret)['data'], payload)

    def test_unchanged_files(self):
        self.assertEqual(fingerprint(self.path), self.before)


if __name__ == '__main__':
    unittest.main(verbosity=2)
