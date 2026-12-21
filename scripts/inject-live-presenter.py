#!/usr/bin/env python3
import sys, os, struct, json, base64, urllib.request, time, subprocess

def main():
    if len(sys.argv) < 2:
        print('usage: inject_dylib.py <dylib-name-in-work> [logfile-basename]'); sys.exit(2)
    work = '/tmp/opencode/simuweb-full.71'
    name = sys.argv[1]
    logfile = sys.argv[2] if len(sys.argv) > 2 else None
    path_bytes = ('/Volumes/SystemRoot/work/' + name).encode() + b'\x00'
    assert len(path_bytes) <= 0x100 - 0x60, f'path too long: {len(path_bytes)}'
    pump_base = 0xc36000000
    loader_base = 0x51b000000
    entry = pump_base + 0x2c00
    path_addr = entry + 0x60
    def movz(rd, imm, shift=0): return 0xD2800000 | ((shift//16)<<21) | ((imm & 0xffff)<<5) | rd
    def movk(rd, imm, shift=0): return 0xF2800000 | ((shift//16)<<21) | ((imm & 0xffff)<<5) | rd
    def mov_imm(rd, val):
        ins=[movz(rd, val & 0xffff, 0)]
        for sh in (16,32,48):
            imm=(val>>sh)&0xffff
            if imm: ins.append(movk(rd, imm, sh))
        return ins
    code=[0xA9BF7BFD, 0x910003FD]  # stp x29,x30,[sp,#-16]! ; mov x29,sp
    code += mov_imm(0, path_addr)
    code += mov_imm(1, 0x102)  # RTLD_NOW|RTLD_GLOBAL
    code += mov_imm(16, loader_base + 0xf64)  # loader's dlopen stub
    code += [0xD63F0200, 0xA8C17BFD, 0xD65F03C0]  # blr x16 ; ldp ; ret
    payload=bytearray(0x100)
    payload[:len(code)*4]=b''.join(struct.pack('<I',i) for i in code)
    payload[0x60:0x60+len(path_bytes)]=path_bytes
    perl = f'''no warnings; use strict; use Fcntl; $|=1;
my $addr=hex("{entry:x}"); my $data=pack("H*","{payload.hex()}");
sysopen(my $f,"/proc/3886/mem",O_RDWR) or die "open: $!\\n";
sysseek($f,$addr,0) or die "seek: $!\\n";
my $w=syswrite($f,$data,length($data)); print "wrote=",(defined $w?$w:"undef")," errno=$!\\n";
close $f;'''
    b64 = base64.b64encode(perl.encode()).decode()
    cmd = f'echo {b64} | base64 -d > /tmp/inj_sw.pl; sudo -n timeout -s KILL 5 perl /tmp/inj_sw.pl 2>&1'
    body = json.dumps({'cmd': cmd, 'timeoutSec': 12}).encode()
    req = urllib.request.Request('http://127.0.0.1:5191/debug/exec', data=body, headers={'Content-Type':'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            j = json.loads(r.read().decode())
            print('INJECT', json.dumps({k:j.get(k) for k in ('ok','exitCode','ms','stdout','stderr')}))
    except Exception as e:
        print('INJECT_ERR', e)
        sys.exit(1)
    if logfile:
        time.sleep(1.5)
        lp = os.path.join(work, logfile)
        print('---', lp, '---')
        if os.path.exists(lp):
            print(open(lp, errors='replace').read()[-6000:])
        else:
            print('(missing)')
if __name__ == '__main__': main()
