#!/usr/bin/env python3
import sys, os, time, json, urllib.request, subprocess, signal

def post_debug(cmd, timeout=15):
    body = json.dumps({'cmd': cmd, 'timeoutSec': timeout}).encode()
    req = urllib.request.Request('http://127.0.0.1:5191/debug/exec', data=body, headers={'Content-Type':'application/json'})
    with urllib.request.urlopen(req, timeout=timeout+5) as r:
        return json.loads(r.read().decode())

def health():
    try:
        with urllib.request.urlopen('http://127.0.0.1:5191/health', timeout=1) as r:
            return json.loads(r.read().decode())
    except Exception:
        return None

def main():
    if len(sys.argv) < 3:
        print('usage: start_live_presenter.py <restore-number> <dylib-name> [template-restore-script]'); sys.exit(2)
    n = sys.argv[1]
    dylib = sys.argv[2]
    tmpl = sys.argv[3] if len(sys.argv) > 3 else '/tmp/opencode/warm-restore19.sh'
    script_path = f'/tmp/opencode/warm-restore{n}.sh'
    src = open(tmpl).read()
    import re
    src = re.sub(r'warm-restore\d+-live\.log', f'warm-restore{n}-live.log', src)
    open(script_path, 'w').write(src)
    os.chmod(script_path, 0o755)
    log_path = f'/tmp/opencode/warm-restore{n}.log'
    logf = open(log_path, 'wb')
    p = subprocess.Popen(['/tmp/opencode/' + os.path.basename(script_path)], cwd='/Users/alex/Development/SimuWeb', stdin=subprocess.DEVNULL, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)
    open(f'/tmp/opencode/warm-restore{n}.pid', 'w').write(str(p.pid) + '\n')
    print(f'RESTORE{n}_PID={p.pid}')
    t0 = time.time()
    while time.time() - t0 < 25:
        h = health()
        if h and h.get('daemon'):
            print(f'BRIDGE_UP after {time.time()-t0:.1f}s')
            break
        time.sleep(0.5)
    else:
        print('BRIDGE_TIMEOUT'); sys.exit(1)
    time.sleep(1.0)
    cleanup = r'''pids=$(ps -eo pid,args | awk '/\/usr\/libexec\/(profiled|appprotectiond|tccd)|ManagedSettingsAgent|SystemStatusServer.framework\/Support\/systemstatusd|MTLCompilerService.xpc|iconservicesagent/ && !/awk/ {print $1}' | tr '\n' ' '); echo "CLEAN_PIDS=$pids"; sudo -n sh -c "kill -9 $pids 2>/dev/null; sleep 1; sync; echo 3 > /proc/sys/vm/drop_caches"; free -m | head -2'''
    try:
        r = post_debug(cleanup, timeout=15)
        print('CLEANUP', (r.get('stdout') or '').strip().replace('\n', ' | ')[:500])
    except Exception as e:
        print('CLEANUP_ERR', e)
    time.sleep(0.5)
    log_file = '/tmp/opencode/simuweb-full.71/' + dylib.replace('.dylib','.log')
    try: os.unlink(log_file)
    except FileNotFoundError: pass
    subprocess.run(['python3','/tmp/opencode/inject_dylib.py',dylib], check=False)
    t1 = time.time()
    while time.time() - t1 < 100:
        try:
            if 'PRESENT[1]' in open(log_file, errors='replace').read():
                print(f'PRESENT1 after {time.time()-t1:.1f}s')
                break
        except FileNotFoundError:
            pass
        time.sleep(0.5)
    else:
        print('PRESENT1_TIMEOUT')
    try:
        print(open(log_file, errors='replace').read()[-2500:])
    except FileNotFoundError:
        print('no presenter log')
if __name__ == '__main__': main()
