#!/usr/bin/env python3
"""PTY relay for SimuWeb's in-tab terminal.

Spawns an interactive shell on a real pty and bridges it to stdin/stdout.
Stdin is a tiny framed protocol from live-host-bridge.mjs:
    'i' + u32be length + bytes   -> write bytes to the shell
    'r' + u32be length=4 + u16be rows + u16be cols -> resize the pty
    'c' + u32be length=0         -> close the session
Shell output is emitted as raw bytes on stdout.
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def set_winsize(fd, rows, cols):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    except OSError:
        pass


def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            n = os.write(fd, view)
        except (BrokenPipeError, OSError):
            return False
        if n <= 0:
            return False
        view = view[n:]
    return True


def main():
    def terminate(_signum, _frame):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGHUP, terminate)
    rows = int(sys.argv[1]) if len(sys.argv) > 1 else 32
    cols = int(sys.argv[2]) if len(sys.argv) > 2 else 120
    shell = os.environ.get('SIMUWEB_TERM_SHELL') or os.environ.get('SHELL') or '/bin/zsh'
    if not os.path.exists(shell):
        shell = '/bin/sh'
    master, slave = pty.openpty()
    set_winsize(master, rows, cols)
    pid = os.fork()
    if pid == 0:
        try:
            os.close(master)
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            os.dup2(slave, 0)
            os.dup2(slave, 1)
            os.dup2(slave, 2)
            if slave > 2:
                os.close(slave)
            env = os.environ.copy()
            env['TERM'] = 'xterm-256color'
            env['COLORTERM'] = 'truecolor'
            env['TERM_PROGRAM'] = 'SimuWeb'
            env.setdefault('LANG', 'en_US.UTF-8')
            os.execvpe(shell, [shell, '-il'], env)
        except BaseException:
            pass
        os._exit(127)
    os.close(slave)
    os.set_blocking(0, False)
    incoming = bytearray()
    try:
        while True:
            try:
                ready, _, _ = select.select([0, master], [], [], 1.0)
            except InterruptedError:
                continue
            if master in ready:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    data = b''
                if not data:
                    break
                if not write_all(1, data):
                    break
            if 0 in ready:
                try:
                    chunk = os.read(0, 65536)
                except BlockingIOError:
                    chunk = b''
                except OSError:
                    chunk = b''
                if not chunk:
                    break
                incoming.extend(chunk)
                closing = False
                while len(incoming) >= 5:
                    kind = incoming[0]
                    length = struct.unpack('>I', incoming[1:5])[0]
                    if length > (1 << 20):
                        closing = True
                        break
                    if len(incoming) < 5 + length:
                        break
                    payload = bytes(incoming[5:5 + length])
                    del incoming[:5 + length]
                    if kind == ord('i'):
                        write_all(master, payload)
                    elif kind == ord('r') and len(payload) == 4:
                        r, c = struct.unpack('>HH', payload)
                        set_winsize(master, max(1, r), max(1, c))
                        try:
                            os.kill(pid, signal.SIGWINCH)
                        except OSError:
                            pass
                    elif kind == ord('c'):
                        closing = True
                        break
                if closing:
                    break
    finally:
        try:
            os.close(master)
        except OSError:
            pass
        for sig in (signal.SIGHUP, signal.SIGTERM):
            try:
                os.killpg(pid, sig)
            except OSError:
                pass
        reaped = False
        try:
            for _ in range(20):
                wpid, _status = os.waitpid(pid, os.WNOHANG)
                if wpid:
                    reaped = True
                    break
                time.sleep(0.01)
            if not reaped:
                try:
                    os.killpg(pid, signal.SIGKILL)
                except OSError:
                    pass
                os.waitpid(pid, 0)
        except OSError:
            pass


if __name__ == '__main__':
    main()
