// Guest bring-up recipe for the browser-native live simulator, ported from the
// proven server-side controller (scripts/live-controller.mjs): cleanup of
// crash-looping daemons, fast instruction patches + fresh fixldapr2 daemon,
// dyld_sim LDAR bind, RunningBoard entitlement patch, swprobe24 injection via
// the pump trampoline, home-tick neutralization and KeyboardArbiter/Scene
// loop patch.

function b64encode(str) {
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}
function bytesToHex(u8) {
  let s = ''
  for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).padStart(2, '0')
  return s
}
function writeU32(u8, off, v) {
  u8[off] = v & 255; u8[off + 1] = (v >>> 8) & 255; u8[off + 2] = (v >>> 16) & 255; u8[off + 3] = (v >>> 24) & 255
}

export const RB_PATCH_PERL = `no warnings 'portable'; use strict; use warnings; use Fcntl;
my $pid = 0;
for my $cf (glob('/proc/[0-9]*/cmdline')) {
  open(my $fh, '<', $cf) or next;
  local $/; my $cmd = <$fh>; close $fh;
  $cmd = '' unless defined $cmd;
  $cmd =~ s/\\0/ /g;
  if ($cmd =~ m{/usr/libexec/runningboardd}) { ($pid) = ($cf =~ m{/proc/([0-9]+)/}); last; }
}
die "no runningboardd\\n" unless $pid;
open(my $m, "<", "/proc/$pid/maps") or die "maps: $!\\n";
my $base;
while (<$m>) { if (m{^([0-9a-f]+)-[0-9a-f]+ r-xp .*RunningBoard\\.framework/RunningBoard$}) { $base = hex($1); last; } }
close $m; die "no RB base\\n" unless $base; printf "pid=%d base=0x%x\\n", $pid, $base;
my $addr = $base + 0x34c4;
sysopen(my $f, "/proc/$pid/mem", O_RDWR) or die "mem: $!\\n";
sysseek($f, $addr, 0) or die "seek: $!\\n";
my $old = ""; my $n = sysread($f, $old, 8); printf "old=%s n=%d\\n", unpack("H*", $old), $n;
sysseek($f, $addr, 0);
my $w = syswrite($f, pack("H*", "20008052c0035fd6"), 8); printf "wrote=%s\\n", defined $w ? $w : "undef";
sysseek($f, $addr, 0);
my $new = ""; sysread($f, $new, 8); printf "new=%s\\n", unpack("H*", $new);
close $f;`

export const STOP_HOME_TICK_PERL = `no warnings; use strict; use Fcntl; $|=1;
my $pid = 0;
for my $cf (glob('/proc/[0-9]*/cmdline')) {
  open(my $fh, '<', $cf) or next;
  local $/; my $cmd = <$fh>; close $fh;
  $cmd = '' unless defined $cmd;
  $cmd =~ s/\\0/ /g;
  if ($cmd =~ m{SpringBoard\\.app/SpringBoard}) { ($pid) = ($cf =~ m{/proc/([0-9]+)/}); last; }
}
die "no SpringBoard\\n" unless $pid;
my $addr = 0xc36002c00;
sysopen(my $f, "/proc/$pid/mem", O_RDWR) or die "open: $!\\n";
sysseek($f, $addr, 0) or die "seek: $!\\n";
my $w = syswrite($f, pack("H*", "c0035fd6"), 4);
print "pid=$pid wrote=", (defined $w ? $w : "undef"), "\\n";
close $f;`

export const PATCH_KB_PERL = `no warnings; use strict; use Fcntl; $|=1;
my $pid = 0;
for my $cf (glob('/proc/[0-9]*/cmdline')) {
  open(my $fh, '<', $cf) or next;
  local $/; my $cmd = <$fh>; close $fh;
  $cmd = '' unless defined $cmd;
  $cmd =~ s/\\0/ /g;
  if ($cmd =~ m{SpringBoard\\.app/SpringBoard}) { ($pid) = ($cf =~ m{/proc/([0-9]+)/}); last; }
}
die "no SpringBoard\\n" unless $pid;
open(my $m, '<', "/proc/$pid/maps") or die "maps: $!\\n";
my $base = 0;
while (<$m>) {
  if (m{^([0-9a-f]+)-[0-9a-f]+ r-xp 00000000 [^ ]+ [^ ]+ +[^ ]*KeyboardArbiter\\.framework/KeyboardArbiter$}) { $base = hex($1); last; }
}
close $m;
die "no KeyboardArbiter\\n" unless $base;
sysopen(my $f, "/proc/$pid/mem", O_RDWR) or die "open: $!\\n";
my @patches = (
  [$base + 0x1e108, "6e1f0094", "1f2003d5"],
  [0x1f0630414, "83d30294", "1f2003d5"],
  [0x1f0630508, "46d30294", "1f2003d5"],
);
my @out;
for my $p (@patches) {
  my ($addr, $old, $new) = @$p;
  sysseek($f, $addr, 0) or die "seek: $!\\n";
  my $cur = ''; sysread($f, $cur, 4);
  my $h = unpack("H*", $cur);
  if ($h eq $old) {
    sysseek($f, $addr, 0);
    my $w = syswrite($f, pack("H*", $new), 4);
    push @out, sprintf("0x%x:wrote=%s", $addr, defined $w ? $w : "undef");
  } elsif ($h eq $new) {
    push @out, sprintf("0x%x:already", $addr);
  } else {
    die sprintf("unexpected bytes at 0x%x: %s\\n", $addr, $h);
  }
}
print "pid=$pid ", join(" ", @out), "\\n";
close $f;`

export function buildInjectPerl(dylibName) {
  const pathBytes = new TextEncoder().encode('/Volumes/SystemRoot/work/' + dylibName + '\0')
  const pumpBase = 0xc36000000, loaderBase = 0x51b000000
  const entry = pumpBase + 0x2c00, pathAddr = entry + 0x60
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
  for (let i = 0; i < code.length; i++) writeU32(payload, i * 4, code[i])
  payload.set(pathBytes, 0x60)
  return `no warnings; use strict; use Fcntl; $|=1;
my $pid = 0;
for my $cf (glob('/proc/[0-9]*/cmdline')) {
  open(my $fh, '<', $cf) or next;
  local $/; my $cmd = <$fh>; close $fh;
  $cmd = '' unless defined $cmd;
  $cmd =~ s/\\0/ /g;
  if ($cmd =~ m{SpringBoard\\.app/SpringBoard}) { ($pid) = ($cf =~ m{/proc/([0-9]+)/}); last; }
}
die "no SpringBoard\\n" unless $pid;
print "pid=$pid\\n";
my $addr=hex("${entry.toString(16)}"); my $data=pack("H*","${bytesToHex(payload)}");
sysopen(my $f,"/proc/$pid/mem",O_RDWR) or die "open: $!\\n";
sysseek($f,$addr,0) or die "seek: $!\\n";
my $w=syswrite($f,$data,length($data)); print "wrote=",(defined $w?$w:"undef")," errno=$!\\n";
close $f;`
}

export function readOverlayFile(workFs, path) {
  try {
    const obj = workFs._files.get(path)
    return obj ? obj.data : null
  } catch { return null }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function setupGuest(vm, { log = () => {}, workFs, ldPid, settleMs = 0, injectProbe = true } = {}) {
  const run = async (cmd, timeoutMs = 25000) => {
    try {
      const r = await vm.exec('/bin/sh', ['-c', cmd], { timeout: timeoutMs })
      return { ok: r.exitCode === 0, exitCode: r.exitCode, stdout: r.stdout || '', stderr: r.stderr || '' }
    } catch (e) {
      return { ok: false, exitCode: -1, stdout: '', stderr: String(e?.message || e) }
    }
  }
  const t0 = performance.now()
  // 1. cleanup crash-looping daemons + drop caches
  const cleanupCmd = `pids=$(ps -eo pid,args | awk '/\\/usr\\/libexec\\/(profiled|tccd)|ManagedSettingsAgent|SystemStatusServer.framework\\/Support\\/systemstatusd/ && !/awk/ {print $1}' | tr '\\n' ' '); sb=$(ps -eo pid,args | awk '/[S]pringBoard.app.SpringBoard/ {print $1; exit}'); bd=$(ps -eo pid,args | awk '/[b]ackboardd$/ {print $1; exit}'); mh=$(ps -eo pid,args | awk '/[m]etalhostd$/ {print $1; exit}'); mt=$(ps -eo pid,args | awk '/[m]tlvk \\/dev/ {print $1; exit}'); loops=$(ps -eo pid,args | awk '/[m]emguard\\.sh|[o]omguard\\.sh|[n]icepref\\.sh|[f]ixudot-watch\\.sh|[w]atchdog\\.sh/ {print $1}' | tr '\\n' ' '); echo "CLEAN_PIDS=$pids SB=$sb LOOPS=$loops"; sudo -n sh -c "kill -9 $pids $loops 2>/dev/null; sleep 1; sh /work/quiesce.sh; for p in $sb $bd $mh $mt; do [ -e /proc/\\$p ] && echo -1000 > /proc/\\$p/oom_score_adj 2>/dev/null; done; pkill -CONT -f 'SpringBoard$' 2>/dev/null; sync; echo 3 > /proc/sys/vm/drop_caches"; ${ldPid ? `sudo -n nsenter -t ${ldPid} -m -- rm -f /work/device-a64/data/tmp/simuweb-app-touch.log 2>/dev/null; ` : ''}free -m | head -2`
  const cleanup = await run(cleanupCmd, 25000)
  log(`[setup] cleanup ok=${cleanup.ok} (${Math.round(performance.now() - t0)} ms) ${(cleanup.stdout || '').replace(/\s+/g, ' ').slice(0, 120)}`)

  // 2. fast instruction patches + fresh fixldapr2 daemon
  const fastPatch = `#!/bin/sh
perl /work/patchfile.pl 2>&1 || true
sh /work/patchallmldr.sh 2>&1 || true
for p in $(ps -eo pid,comm | awk '$2=="fixldapr2" {print $1}'); do kill -9 $p 2>/dev/null; done
sleep 0.2
/work/fixldapr2 >/work/fixldapr2-run.log 2>&1 || true
tail -8 /work/fixldapr2-run.log 2>/dev/null || true
if command -v setsid >/dev/null 2>&1; then
  setsid /work/fixldapr2 --daemon --interval 200 --rescan 20000 >/work/fixldapr2.log 2>&1 </dev/null &
else
  nohup /work/fixldapr2 --daemon --interval 200 --rescan 20000 >/work/fixldapr2.log 2>&1 </dev/null &
fi
sleep 0.4
echo DAEMONS:
pgrep -af fixldapr2 | head -3
`
  const fast = await run(`echo ${b64encode(fastPatch)} | base64 -d > /tmp/fast_patch.sh; sudo -n sh /tmp/fast_patch.sh`, 25000)
  log(`[setup] fast_patch ok=${fast.ok} ${(fast.stdout || '').replace(/\s+/g, ' ').slice(0, 260)}`)

  // 3. dyld_sim LDAR bind
  if (ldPid) {
    const bind = await run(`sudo -n nsenter -t ${ldPid} -m -- sh -c 'mount --bind /work/dyld_sim.ldar /runtime/usr/lib/dyld_sim && echo DYLD_BIND_OK'`, 12000)
    log(`[setup] dyld_sim bind ${/DYLD_BIND_OK/.test(bind.stdout || '') ? 'ok' : 'failed'}`)
  }

  // 4. RunningBoard entitlement patch
  let patched = false, patchOut = ''
  for (let attempt = 0; attempt < 3 && !patched; attempt++) {
    const r = await run(`echo ${b64encode(RB_PATCH_PERL)} | base64 -d > /tmp/rb_patch.pl; sudo -n perl /tmp/rb_patch.pl`, 15000)
    patchOut = (r.stdout || '') + ' ' + (r.stderr || '')
    if (r.ok && /new=20008052c0035fd6/.test(r.stdout || '')) patched = true
    else await sleep(400)
  }
  log(`[setup] runningboard patch ${patched ? 'ok' : 'FAILED: ' + patchOut.replace(/\s+/g, ' ').slice(0, 160)}`)

  if (injectProbe) {
    // 5. inject swprobe24-live (browser-native variant: no screenshot capture
    //    in the app; appshim-live.dylib) via pump trampoline, wait P24 ready
    const inj = await run(`echo ${b64encode(buildInjectPerl('swprobe24-live.dylib'))} | base64 -d > /tmp/inj_sw.pl; sudo -n perl /tmp/inj_sw.pl 2>&1`, 35000)
    const tInj = performance.now()
    let ready = false
    if (inj.ok && /wrote=256/.test(inj.stdout || '')) {
      for (let i = 0; i < 360 && !ready; i++) {
        await sleep(250)
        const data = readOverlayFile(workFs, '/swprobe24.log')
        if (data && new TextDecoder().decode(data).includes('P24 ready')) ready = true
      }
    }
    log(`[setup] swprobe inject ok=${inj.ok} wrote=${/wrote=256/.test(inj.stdout || '')} ready=${ready} (${Math.round(performance.now() - tInj)} ms)`)

    // 6. stop the 500ms pump timer trampoline
    const stop = await run(`echo ${b64encode(STOP_HOME_TICK_PERL)} | base64 -d > /tmp/stop_tick.pl; sudo -n perl /tmp/stop_tick.pl 2>&1`, 12000)
    log(`[setup] home tick stop ok=${/wrote=4/.test(stop.stdout || '')}`)
  }

  // 7. KeyboardArbiter / SceneWorkspace loop patch
  const kb = await run(`echo ${b64encode(PATCH_KB_PERL)} | base64 -d > /tmp/kb_patch.pl; sudo -n perl /tmp/kb_patch.pl 2>&1`, 12000)
  log(`[setup] kb loop patch ok=${/wrote=4|already/.test(kb.stdout || '')} ${(kb.stdout || '').replace(/\s+/g, ' ').slice(0, 160)}`)

  // 8. browser-native path: guard loops are not started (they caused periodic
  //    drop_caches / proc scans); the one-shot cleanup above already quiesced
  //    crash-looping daemons.
  const loops = { ok: true, stdout: 'skipped' }

  if (settleMs > 0) {
    log(`[setup] settling ${Math.round(settleMs / 1000)} s`)
    await sleep(settleMs)
  }
  log(`[setup] done in ${((performance.now() - t0) / 1000).toFixed(1)} s`)
  return { patched, fast, cleanup, loops }
}
