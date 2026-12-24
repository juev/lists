"""Run one JNI call on the explicitly selected disposable emulator."""
from base64 import b64encode
from pathlib import Path
import os
import shlex
import subprocess
import sys

out, database, task, title = sys.argv[1:]
serial = os.environ['ANDROID_SERIAL']
assert serial.startswith('emulator-'), 'use an owned emulator, not a device'
adb = ['adb', '-s', serial]


def shell(*args, **kwargs):
    return subprocess.run([*adb, 'shell', shlex.join(args)], text=True, **kwargs)


remote = shell('mktemp', '-d', '/data/local/tmp/lists-go.XXXXXXXX', check=True, capture_output=True).stdout.strip()
assert remote.startswith('/data/local/tmp/lists-go.') and Path(remote).parent == Path('/data/local/tmp')
try:
    # Never copy a live WAL database to or from the emulator.
    assert not Path(database + '-wal').exists()
    subprocess.run([*adb, 'push', Path(out) / 'classes.dex', Path(out) / 'x86_64/liblistsgo.so', remote + '/'], check=True)
    shell('chmod', '444', remote + '/classes.dex', check=True)
    db = remote + '/lists.sqlite'
    if Path(database).exists():
        subprocess.run([*adb, 'push', database, db], check=True)
    # app_process takes JNI modified UTF-8 for its argv; pass ASCII and decode to UTF-8 bytes.
    encoded = [b64encode(value.encode('utf-8')).decode('ascii') for value in (db, task, title)]
    result = shell('env', 'CLASSPATH=' + remote + '/classes.dex', 'app_process', '/system/bin',
                   'Probe', remote + '/liblistsgo.so', *encoded)
    if shell('test', '-e', db).returncode == 0:
        shell('test', '!', '-e', db + '-wal', check=True)
        subprocess.run([*adb, 'pull', db, database], check=True)
finally:
    shell('rm', '-rf', remote, check=True)
sys.exit(result.returncode)
