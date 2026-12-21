#!/usr/bin/env python3
"""Keep a local iOS boot independent of the invoking terminal session."""
import argparse
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--name', default='memory64-fast')
parser.add_argument('--prefix', type=Path, default=Path('/tmp/simuweb-ios-detached'))
parser.add_argument('--url', default='http://127.0.0.1:5174/ios/index.html?memory64=fast&touch=7&icount=2&jitThreshold=64',
                    help='experiment page URL; defaults to the verified touch profile')
args = parser.parse_args()
prefix = args.prefix.resolve()
metadata = Path(str(prefix) + '-process.json')
active_metadata = Path('/tmp/simuweb-ios-active-process.json')
# Serialize launches across prefixes; a second command reuses the live session.
launch_lock = Path('/tmp/simuweb-ios-launcher.lock').open('a')
fcntl.flock(launch_lock, fcntl.LOCK_EX)


def running_harness(state):
    try:
        os.kill(state['pid'], 0)
    except ProcessLookupError:
        return False
    result = subprocess.run(['ps', '-p', str(state['pid']), '-o', 'lstart=',
                             '-o', 'command='], capture_output=True, text=True,
                            env=dict(os.environ, LC_ALL='C'))
    if result.stderr.strip():
        parser.error('cannot verify the recorded instance; refusing to start a duplicate')
    fields = result.stdout.strip().split(None, 5)
    if len(fields) != 6 or not fields[5].endswith('node test/ios-browser.mjs'):
        return False
    started = time.mktime(time.strptime(' '.join(fields[:5]), '%a %b %d %H:%M:%S %Y'))
    recorded = datetime.fromisoformat(state['startedUtc'].replace('Z', '+00:00')).timestamp()
    return abs(started - recorded) < 30


for recorded_path in dict.fromkeys([active_metadata, metadata]):
    if not recorded_path.exists():
        continue
    previous = json.loads(recorded_path.read_text())
    if previous.get('workspace', str(root)) == str(root) and running_harness(previous):
        print(json.dumps(previous, indent=2))
        print('iOS is already running. Use its existing browser window.')
        print(f"Control file: {previous['controlFile']}")
        sys.exit(0)
node = shutil.which('node')
if not node:
    parser.error('node is not available')
prefix.parent.mkdir(parents=True, exist_ok=True)
server_pid = None
try:
    with socket.create_connection(('127.0.0.1', 5174), timeout=1):
        pass
except OSError:
    with Path(str(prefix) + '-vite.log').open('ab') as log:
        server = subprocess.Popen(
            [node, str(root / 'node_modules/vite/bin/vite.js'),
             '--host', '127.0.0.1', '--port', '5174', '--strictPort'],
            cwd=root, stdin=subprocess.DEVNULL, stdout=log,
            stderr=subprocess.STDOUT, start_new_session=True, close_fds=True)
    server_pid = server.pid
    for _ in range(100):
        if server.poll() is not None:
            parser.error('Vite failed; inspect the -vite.log file')
        try:
            with socket.create_connection(('127.0.0.1', 5174), timeout=1):
                break
        except OSError:
            time.sleep(0.1)
    else:
        server.terminate()
        parser.error('Vite did not start')

control = Path(str(prefix) + '-control.txt')
control.write_text('')
control.chmod(0o600)
url = args.url
env = dict(os.environ, IOS_HEADFUL=os.environ.get('IOS_HEADFUL', '1'),
           IOS_CONTROL_FILE=str(control), IOS_TIMEOUT='43200000',
           IOS_HOLD_ON_PANIC='1', IOS_HOLD_ON_TIMEOUT='1',
           IOS_HOLD_ON_CHECKPOINT='1', IOS_BASE_URL=url,
           IOS_TRACE_PREFIX=str(prefix),
           IOS_SCREENSHOT=f'test/ios-browser-{args.name}.png',
           IOS_FRAMEBUFFER=f'artifacts/ios26-browser/framebuffer-{args.name}.png')
with Path(str(prefix) + '.log').open('ab') as log:
    harness = subprocess.Popen([node, 'test/ios-browser.mjs'], cwd=root, env=env,
        stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
        start_new_session=True, close_fds=True)
sleep_assertion_pid = None
if sys.platform == 'darwin':
    assertion = subprocess.Popen(['/usr/bin/caffeinate', '-i', '-w', str(harness.pid)],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)
    sleep_assertion_pid = assertion.pid
state = dict(pid=harness.pid, serverPid=server_pid, workspace=str(root),
             sleepAssertionPid=sleep_assertion_pid, controlFile=str(control),
             log=str(prefix) + '.log', url=url,
             startedUtc=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))
metadata.write_text(json.dumps(state, indent=2) + '\n')
active_metadata.write_text(json.dumps(state, indent=2) + '\n')
print(json.dumps(state, indent=2))
print(f'Append a newline-terminated stop command to {control} for a clean shutdown.')
