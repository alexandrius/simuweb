// Reliable SpringBoard dylib injection for restored snapshots (scenehost etc.).
// 1. remapmark.s payload at 0xc36002c00 (pump trampoline slot) repairs the stale
//    file-backed pages of swprobe24-live.dylib and writes /work/rd.
// 2. After /work/rd appears, write a dlopen trampoline at 0xc36003000 and
//    atomically branch the pump slot to it with a 4-byte `b` instruction.
// 3. After the dylib's log appears, patch the pump slot back to `ret`.
const REMAPMARK_HEX = 'fd7bbea9fd030091f35301a9600c8092c1050010020080d2030080d2080780d2010000d4f30300aa0020add28001c0f2010084d2a20080d2430280d2e40313aa050080d2c81b80d2010000d4000098d20020adf28001c0f2010082d2220080d2430280d2e40313aa050098d2c81b80d2010000d4e00313aa280780d2010000d4600c809281020050224880d2833480d2080780d2010000d4f40300aae00314aae1010070220080d2080880d2010000d4e00314aa280780d2010000d4f35341a9fd7bc2a8c0035fd62f776f726b2f772e64796c6962002f776f726b2f72640031'
const b64 = (s) => Buffer.from(s).toString('base64')

export function trampolineHex(dylibName, entry = 0xc36003000) {
  const pathBytes = new TextEncoder().encode('/Volumes/SystemRoot/work/' + dylibName + '\0')
  const loaderBase = 0x51b000000
  const pathAddr = entry + 0x60
  const movz = (rd, imm, shift = 0) => (0xD2800000 | (((shift >>> 4) & 3) << 21) | ((imm & 0xffff) << 5) | rd) >>> 0
  const movk = (rd, imm, shift = 0) => (0xF2800000 | (((shift >>> 4) & 3) << 21) | ((imm & 0xffff) << 5) | rd) >>> 0
  const movImm = (rd, val) => {
    const ins = [movz(rd, val & 0xffff, 0)]
    for (const sh of [16, 32, 48]) {
      const imm = Math.floor(val / 2 ** sh) & 0xffff
      if (imm) ins.push(movk(rd, imm, sh))
    }
    return ins
  }
  const code = [0xA9BF7BFD, 0x910003FD]
  code.push(...movImm(0, pathAddr))
  code.push(...movImm(1, 0x102))
  code.push(...movImm(16, loaderBase + 0xf64))
  code.push(0xD63F0200, 0xA8C17BFD, 0xD65F03C0)
  const payload = new Uint8Array(0x100)
  const dv = new DataView(payload.buffer)
  code.forEach((w, i) => dv.setUint32(i * 4, w, true))
  payload.set(pathBytes, 0x60)
  return Buffer.from(payload).toString('hex')
}

function writePerl(addr, hex) {
  return `no warnings; use strict; use Fcntl; $|=1;
my $pid = 0;
for my $cf (glob('/proc/[0-9]*/cmdline')) {
  open(my $fh, '<', $cf) or next; local $/; my $cmd = <$fh>; close $fh;
  $cmd = '' unless defined $cmd; $cmd =~ s/\\0/ /g;
  if ($cmd =~ m{SpringBoard\\.app/SpringBoard}) { ($pid) = ($cf =~ m{/proc/([0-9]+)/}); last; }
}
die "no SpringBoard\\n" unless $pid;
my $addr = ${addr}; my $data = pack("H*", "${hex}");
sysopen(my $f, "/proc/$pid/mem", O_RDWR) or die "open: $!\\n";
sysseek($f, $addr, 0) or die "seek: $!\\n";
my $w = syswrite($f, $data, length($data)); print "pid=$pid wrote=", (defined $w ? $w : "undef"), " errno=$!\\n";
close $f;`
}

export async function injectSpringBoardDylib(ex, page, dylibName, { logFile = '/work/scenehost.log', pollMs = 12000 } = {}) {
  const run = async (cmd, ms = 8000) => ex(page, cmd, ms)
  await run(`rm -f /work/rd 2>/dev/null; true`)
  const r1 = await run(`echo ${b64(writePerl(0xc36002c00, REMAPMARK_HEX))} | base64 -d > /tmp/rm.pl; sudo -n perl /tmp/rm.pl 2>&1`)
  if (!/wrote=224/.test(r1)) return { ok: false, stage: 'remap-write', detail: r1 }
  let rd = false
  for (let i = 0; i < 40 && !rd; i++) {
    await new Promise(r => setTimeout(r, 150))
    rd = /1/.test(await run(`cat /work/rd 2>/dev/null`, 3000))
  }
  if (!rd) return { ok: false, stage: 'remap-marker' }
  const hex = trampolineHex(dylibName, 0xc36003000)
  const r2 = await run(`echo ${b64(writePerl(0xc36003000, hex))} | base64 -d > /tmp/tr.pl; sudo -n perl /tmp/tr.pl 2>&1`)
  if (!/wrote=256/.test(r2)) return { ok: false, stage: 'trampoline-write', detail: r2 }
  // atomic 4-byte branch at pump slot: b 0xc36003000 => 0x14000100 (little endian 00010014)
  const r3 = await run(`echo ${b64(writePerl(0xc36002c00, '00010014'))} | base64 -d > /tmp/br.pl; sudo -n perl /tmp/br.pl 2>&1`)
  if (!/wrote=4/.test(r3)) return { ok: false, stage: 'branch-write', detail: r3 }
  // wait for the target's log file to show up
  let seen = false
  const t0 = Date.now()
  while (Date.now() - t0 < pollMs) {
    await new Promise(r => setTimeout(r, 300))
    const s = await run(`test -e ${logFile} && echo YES || echo NO`, 3000)
    if (/YES/.test(s)) { seen = true; break }
  }
  // patch pump slot back to ret to stop repeated dlopen
  await run(`echo ${b64(writePerl(0xc36002c00, 'c0035fd6'))} | base64 -d > /tmp/ret.pl; sudo -n perl /tmp/ret.pl 2>&1`)
  return { ok: seen, stage: seen ? 'loaded' : 'no-log' }
}
