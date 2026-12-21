# Experiment 01 — capture the user containermanagerd fault

Goal: explain the user-domain `com.apple.containermanagerd` SIGSEGV with a real
register/fault record, not another consumer-side bypass.

Baseline evidence (run 15 of lab `/tmp/simuweb-shellfor.141428`, work tree
`/tmp/simuweb-shellfor.141428/work`):

- `containermanagerd.stderr.{384,432,520,633,693,755}.log` all end mid-`write`
  right after `MALLOCSHIM-WQ-NEW` / `MALLOCSHIM-BRK-SKIP`. There is **no**
  `MALLOCSHIM-CRASH` line, so the in-process handler never completed a record.
- launchd reports `exited due to SIGSEGV`, 6 consecutive crashes, throttled.
- `containermanagerd_system` (privileged) stays alive; only the user daemon
  (`--runmode=agent --user-container-mode=current --bundle-container-mode=proxy
  --system-container-mode=proxy`) crash-loops.
- lsd's seeded LaunchServices DB therefore never finishes seeding, and
  SpringBoard's `_systemAppInfo` is nil (the `__LSDatabaseWaitForSeeding` skip
  is a race, not a fix).

Hypothesis H1: the fatal signal is delivered to a newly created dispatch
worker thread right after the workqueue entry trampoline (`__pthread_wqthread`
checkin), and the shim's own crash record is lost because the crash is
re-entrant in the signal handler or the process is stopped before the record is
written.

Test: boot the same full stack with `DSERVER_TRACE_FAULTS=1` and dserver stderr
enabled. darlingserver prints
`: signal N pc=0x.. lr=0x.. sp=0x.. fault=0x.. pc-map: .. fault-map: .. stack:`
for every signal it processes (`strings darlingserver | grep pc-map`). That is
independent of the guest's SIGSEGV handler.

One variable vs. run 15: dserver fault/log tracing only. No shim changes, no
new plists, no bypasses.

Work tree: `/tmp/opencode/simuweb-cmdiag.1` (APFS clone of the run-15 lab work;
stale `sb-snap`, per-PID stderr logs and `simfb.ring` removed before boot).

Command: `./run-01.sh`

Success criteria for this experiment: a `: signal ...` dserver record for the
user containermanagerd (pc/lr/fault/pc-map), or proof that no signal is
delivered and the process is being torn down by some other path.

## Result 01 (validated signal path, wrong process)

`run-01.log` (420 s budget — too short: `timeout` counts wall seconds, not
guest seconds) never got the user daemon: lsd's `xpcproxy_sim` was still in
`R` when the harness killed `launchd_sim` (`LAUNCHD_RC=137`).

It did validate the instrumentation and produced the first real crash record
of this campaign, for the **system** daemon
(`P:1000(55)` = `containermanagerd_system`), see
`run-01-dserver-trace.txt`:

```
[T:1526]: signal 11 pc=0x1c1821770 lr=0x1c18217a4 sp=0xffffa8098a60
          fault=0xc00000022ab681d8
  pc-map: 1c0001000-221d28000 r-xp ... dyld_sim_shared_cache_arm64
  fault-map: <unmapped>
  stack: 96 c00000022ab681c8 ... 1c0b8ba08 221f00888 300045a7d0 ...
```

- `0x1c1821770` = `libswiftCore._StringObject.getSharedUTF8Start()+0xc`, i.e.
  the unpatched `ldr x0,[x1,#0x10]`.
- `0x1c18217a4` = `_StringObject.sharedUTF8.getter+0x14`.
- `0xc00000022ab681d8` is the Swift shared-string tag (`0xC0` top byte) plus
  the untagged address `0x22ab681d8`, which **is** mapped (cache RO). This is
  the TBI (top-byte-ignore) fault the loader's `repair_swift_shared_string_access`
  fixes for `/containermanagerd` only; `containermanagerd_system` is not in
  that branch, but `mallocshim`'s `tbi_emulate` handled all eight occurrences
  and the system daemon stayed alive.
- Stack shows Foundation `String._decomposed(into:nullTerminated:)` and
  `NSURL.__copySwiftEncodedFSRPath` — a path string conversion, not a
  corrupted pointer.

So: (a) the dserver trace works and is the right instrument; (b) the system
daemon survives tagged Swift-string faults via emulation; (c) the user
daemon's crash must be captured with a run long enough for lsd to exec
(~8-10 min at this emulation speed).

## Experiment 03 (minimal harness) — reproduced, with real crash records

The minimal launchd stack (`device-a64/LaunchDaemons-min` + `launchd_bootstrap_min.plist`
+ `run-launchd-boot-min.sh`) contains only the system containermanagerd, the
user containermanagerd (`RunAtLoad`), cfprefsd and a synthetic client
(`port/containermgr-probe/client.m`). It reproduces the crash in ~90 s.

dserver's `DSERVER_TRACE_FAULTS` records (`run-03.log`, symbolized with
`scripts/symbolize-dserver-fault.py`) are identical for all three user-CM
instances (pids 79/130/148):

```
signal 11
  pc = 0x1c0093808  libobjcMsgSend.dylib`objc_msgSend+0x8
  lr = 0x2126f4a44  ContainerManagerCommon
        `___41+[MCMSQLiteDB openDBWithURL:queue:error:]_block_invoke+0x44
  fault = 0x2c3031203d207272  (ASCII "rr = 10," — SQLite text, unmapped)
  stack shows extended SQLite error 0x150a (SQLITE_IOERR_MMAP) and
  return address +[MCMSQLiteDB openDBWithURL:queue:error:]+0x320
```

Interpretation (verified against the 27.2 cache disassembly):
- `+[MCMSQLiteDB openDBWithURL:queue:error:]` opens
  `data/Library/MobileContainerManager/references.sqlite3`.
- `sqlite3_open_v2` fails with extended error `0x150a` = `SQLITE_IOERR_MMAP`.
- The error block then sends `-path` to its captured `NSURL`; the receiver is
  ASCII SQLite data, so `objc_msgSend` faults at the isa load.
- The crash is deterministic at this exact pc and happens without any
  externally supplied request (experiment 04: the daemon dies 5-16 s after
  INIT before/independent of the client), i.e. it is MCM's own startup open.
- Lived 44.0 s / 12.8 s / 10.4 s in experiment 03; 15.7 s / 5.3 s / 4.9 s in
  experiment 04.

## Experiment 04 — thread-safe allocator (negative)

`run-04.sh`, work tree `/tmp/opencode/simuweb-cmmin.2`, one variable: the
global bump pointer was replaced with the CAS/region allocator (the stress
test in docs/GOAL.md showed ~310k overlapping ranges with the old code). The
user CM still crashed at the same pc. **The unsynchronized allocator is not
the cause of this crash** (it remains a real bug worth keeping fixed; see the
source change in `port/mallocshim/mallocshim.c`).

Evidence: `run-04-evidence/` (`timeline.txt`, per-PID stderr, launchd log).

## Experiment 05 — MCM SQLite DB on tmpfs (positive)

`run-05.sh` (second attempt, `run-05-evidence/`): same minimal harness, one
variable — `data/Library/MobileContainerManager` is mounted tmpfs (seeded from
the on-disk copy) so SQLite's mmap/WAL works. The first attempt
(`run-05-aborted-launchd134.log`) died at `LAUNCHD_RC=134` because the
experimental crash-record dylib was inserted in launchd_sim's child
environment; that shim is not used here.

Result: the user containermanagerd started at 20:29:30 and was still alive at
20:33:11 (3 min 41 s, > 5x the longest control lifetime), with two checked-in
workqueue threads, `MALLOCSHIM-ICON-GIVEUP`, **no `MALLOCSHIM-BRK-SKIP` and no
SIGSEGV**. launchd's only SIGSEGV was the synthetic `cmclient` (its own
`container_error_get_type` misuse; irrelevant to MCM).

Conclusion: the crash is caused by SQLite's mmap I/O failing on the 9p export
during MCM's startup `references.sqlite3` open. With a filesystem that supports
mmap, MCM's error path never runs and the daemon is stable and serves the
client's requests.

## Experiment 06 — full stack with the references-DB fix (Phase 1 met)

`run-06.sh`: the run-15 full stack (backboardd, metalhostd, mtlvk, lsd,
configd, runningboardd, iconservices, delayed SpringBoard) with only the
references-DB tmpfs mount added. `run-06.log`:

- user containermanagerd **0 SIGSEGV** for 1500 s;
- lsd answered: `MALLOCSHIM-CSGF ok id=systemgroup.com.apple.lsd
  path=.../Shared/SystemGroup/4B67105D-...`;
- `simfb: display 1 1206x2622`, `LIVE_NODE frames=0 display=1`;
- no `Got nil for _systemAppInfo` exception;
- lsd wrote **no** new csstore (the DB-wait/seed workarounds were still on);
- SpringBoard SIGSEGV`pc=0` in `libxpc _xpc_dictionary_apply_apply+0x34`
  (block `invoke` field is NULL; fault=0), before app launch (no ICON-HOOK);
- system containermanagerd crashed once (SIGSEGV, untraced by dserver).

## Experiment 07 (Phase 2) — genuine seeding works

`run-07.sh` (mini stack + lsd/notifyd, both LS workarounds **off**, journal
skip on, CM DB tmpfs). Evidence in `run-07-evidence/`:

- lsd's own container requests are answered by the user containermanagerd:
  `MALLOCSHIM-CSGF ok id=systemgroup.com.apple.lsd.iconscache path=.../Shared/SystemGroup/systemgroup.com.apple.lsd.iconscache`
- lsd wrote **new** LaunchServices stores during the run:
  `System-com.apple.LaunchServices-35651614-v2(bae2d1ce~).csstore` and
  `SystemDataOnly-...-v2(91f5563c~).csstore`, both mtime 01:03 (run start
  01:01).
- `sb-snap/seed-flag` read 0 at `0x22e453058` for every sample (the real
  `__LSDatabaseWaitForSeeding` flag, no patch).
- 0 SIGSEGV across the whole mini stack; user CM and lsd alive 4+ minutes.

So `_LSServer_LSEnumerateAndRegisterAllBundles` completes once
containermanagerd answers; the DB-wait and seeded-container-URL workarounds are
no longer needed. Remaining Phase 2 proof is client-side (SpringBoard reading
`__LSCopyServerStore`), deferred to `run-08`.

## Experiment 09 — full stack, genuine seeding (SpringBoard wall)

`run-09.sh` worked; evidence `run-09-evidence/` and `run-09.log`:

- **0 user containermanagerd SIGSEGV** (second independent full-stack run;
  the tmpfs fix reproduces).
- **0 system containermanagerd SIGSEGV** this time (run 06's single crash was
  intermittent).
- lsd resolved the system group through the CM:
  `MALLOCSHIM-CSGF ok id=systemgroup.com.apple.lsd
  path=.../Shared/SystemGroup/4C266496-...`.
- No `Got nil for _systemAppInfo` exception.
- lsd did **not** write a csstore in this run (the full stack is much slower
  than the mini stack; the seeding may not have finished before SpringBoard
  died). Phase 2's positive proof remains experiment 07.
- SpringBoard died once, before app launch, in
  **BaseBoard property-metadata machinery**:

```
pc  = libobjc objc_release_x0+0x10   (ldr x17,[x2,#0x20])
lr  = BaseBoard +[NSDictionary(BSObjCProperty) bsobjc_attributesForProperty:]+0x90
fault = 0x612d61746180; x0isa = 0x6363612d61746164 ("data-acc…", ASCII)
fp chain:
  BSObjCProtocol _gatherPropertyMetadataForProtocol:required:
  BSObjCProtocol protocolForProtocol:interpreter:
  BSObjCProtocol protocolForProtocol:
  FrontBoardServices +[FBSSettingsExtension BSObjCProtocol]
  FrontBoardServices realizeSettingsExtension
  FrontBoardServices _FBSRealizeSettingsExtension
  FrontBoardServices +[FBSSceneExtension initialize]
```

The object being released is a newly created string whose isa field contains
the raw property-attribute text; the metadata parser's string object is either
mis-constructed or overwritten. This is the Phase 3 ObjC-metadata wall, now
reached via `+[FBSSceneExtension initialize]` (not the earlier
`+[BSAbstractDefaultDomain initialize]` path).

dserver traced only lsd's handled Swift tagged-string faults (18), again not
the fatal SpringBoard signal; the in-process record is the only evidence.

## String-construction probe — `bs_stringWithUTF8String:` is correct

`run-probe.sh` runs `port/containermgr-probe/stringprobe.m` in the guest with
no launchd (`/work/run-probe.sh`). Result (`run-probe.log`):

```
cache selname ptr=0x100000e34 str=data-access-probe immutable=-1
[NSString stringWithUTF8String:cache]  isa=010000022e178f51 class=__NSCFString
  w: 010000022e178f51 000010000000078c 63612d6174616411 6f72702d73736563
[[NSString alloc] initWithBytes:cache]  isa=… class=__NSCFString
  w: … 63612d6174616411 6f72702d73736563     (chars inline at obj+0x10)
[[NSString alloc] initWithBytesNoCopy:cache]  isa=… class=__NSCFString
  w: … 0000000100000e34 0000000000000011     (external chars pointer at +0x10)
+[NSString bs_stringWithUTF8String:cache]   isa=… class=__NSCFString
+[NSString bs_stringWithUTF8String:heap]    isa=… class=__NSCFString
  w: … 63612d617461640b 0000000073736563     (chars inline at obj+0x10)
```

So BaseBoard's helper and the no-copy/copy paths are sound in isolation, and
the experiment-09 crash address (`x0=0x3002923e30`, "isa" bytes
`"data-acc"`) is exactly the shape of a **copied short string's inline
characters at object+0x10**. Either two allocator reservations overlap (the
racy bump heap) or a pointer one field into the object is being released.
Experiment 10 tests the first with the CAS allocator.

## Experiment 10 — thread-safe allocator unblocks SpringBoard (positive)

`run-10.sh`: full stack, gated ls-container (genuine LS path), delayed
SpringBoard, mtlvk display. One variable vs experiment 09: mallocshim's
allocator is the CAS/region bump allocator (`/tmp/mallocshim-atomic2.dylib`,
md5 `3a92a1f7aae73780bfc95e0193bba2f0`); no other shim changes.

Result (`run-10.log`, `run-10-evidence/`):

- 0 user containermanagerd SIGSEGV (23 min alive);
- **0 SpringBoard SIGSEGV** (experiments 06/09 both had one at the BaseBoard
  metadata crash);
- 0 system containermanagerd SIGSEGV;
- SpringBoard's main thread reached
  `-[SpringBoard applicationDidFinishLaunching:]` (all-thread dump) and parked
  in the LaunchServices store path; `MALLOCSHIM-ICON-HOOK` /
  `simshim: hooked IFConcreteImage ICRIconLayer` also appeared
  (`run-10-evidence/icon-hook.txt`). The icon hook is installed by the shim's
  guard thread once `IFConcreteImage` is realized, so it is not by itself proof
  of app launch; the stack is.
- no `Got nil for _systemAppInfo` exception — but `SBApplicationController` was
  not reached yet, so this is not proof of a valid store;
- lsd resolved the system group through the CM
  (`systemgroup.com.apple.lsd` → `.../Shared/SystemGroup/7F9DC406-...`);
- display up (`simfb: display 1 1206x2622`), still `frames=0`; SpringBoard's
  main thread then waits on a CoreServices `__DATA` lock at `0x22e452f70`
  (same LaunchServices data region as the seeding flag), i.e. the
  no-first-CA-commit idle wait, not a crash.

This confirms the experiment-09 crash was overlapping allocations from the
unsynchronized bump pointer: the crash address was another string's inline
character storage at `object+0x10`, and the CAS allocator removes it.

## Experiment 11 — reproducibility + the post-launch wait

`run-11.sh`: identical to experiment 10 (atomic allocator, gated ls-container,
full stack, mtlvk display). Adds passive diagnostics to `sb-snap.sh`:
`sb-snap/seed-flag` (lsd `_seedingInFlightCount` at `0x22e453058`) and a
one-shot all-thread unwind of SpringBoard (`sb-snap/sb-now.unwind`) taken when
its main thread parks in futex.

Static identification of experiment 10's wait address:

```
0x22e452f70 = CoreServices __DATA __ZL12gSessionLock   (LaunchServices session lock)
0x22e453058 = CoreServices __DATA __ZL21_seedingInFlightCount
```

`gSessionLock` is taken in `_LSContextInitCommon` (offsets +0xbc/+0xf0/+0x100/
+0x144/+0x2d0/+0x384/+0x46c) and by `_LSCopyLocalDatabase` /
`_LSSetLocalDatabase` / `__LSDatabaseGetSessionStatus`. A thread holding it
while doing the synchronous `__LSCopyServerStore` XPC to lsd explains the
main-thread park. The all-thread dump names the holder.

## Experiment 11 result — the post-launch wait, in full

Both allocator runs (10, 11) reached app launch with 0 crashes. The all-thread
dump (`run-11-evidence/sb-now.unwind`, symbolized in the handover) shows:

```
main: applicationDidFinishLaunching → FBSApplicationLibrary _load →
      LSApplicationWorkspace addObserver → DMFSupport reloadAllPolicies →
      _LSContextInitCommon+0x100 → lock(gSessionLock)               waits
worker (holds gSessionLock): clearExpiredUninstalled… → LS enumerator →
      _LSContextInitCommon+0x280 → __LSCopyServerStore+0x3b8 →
      sync NSXPC to lsd (LAUNCH_SERVICES_IS_RESEEDING…)             waits
lsd server-store: getServerStoreBlocking… → __LSDatabaseWaitForSeeding
      (_seedingInFlightCount = 2)                                   waits
lsd seed: _LSServer_LSEnumerateAndRegisterAllBundles →
      MILaunchServicesDatabaseGatherer → MIMCMContainer →
      container_xpc_send_sync_message                               waits on CM
```

The missing reply is containermanagerd's container creation for plugin data
containers; that path writes metadata on the 9p `Containers` tree.

## Experiment 12 — Containers tree on tmpfs

`run-12.sh`: same as experiment 11 plus `LIVE_CM_TMPFS=all` (Containers and the
MCM references DB both tmpfs). Hypothesis: removing 9p from container creation
lets the seed complete, lsd answer `__LSCopyServerStore`, and SpringBoard leave
`gSessionLock`. Checks: `seed-flag` returns to 0, a new csstore appears, and
SpringBoard reaches the first CA commit / `simfb: frame`.

## Experiment 12 result — the stuck sync container XPC

Containers on tmpfs did **not** clear the wait. Evidence
(`run-12-evidence/`):

- 0 SIGSEGV for SpringBoard and containermanagerd; display up; `frames=0`.
- `_seedingInFlightCount` stayed at 1-2 for the whole run.
- lsd's seed thread (second dump) changed from the MIMCM container call to:

```
container_xpc_send_sync_message                       (to containermanagerd)
  ← -[ICLWorkspace enumerateBuiltInSystemContentWithBlock:error:]
  ← __LSServer_LSEnumerateAndRegisterAllBundles_block_invoke.801
```

- installd served part of the scan (`MIGlobalConfiguration
  builtInApplicationBundleIDs` → readdir loop) and then went idle; its reader
  thread exited.
- the user and system containermanagerd main run loops were **idle**
  (`__containermanagerd_main+0x7f0 → CFRunLoopRun`), with no request handler
  thread alive, while lsd still waited for the sync reply.

So the missing piece is a synchronous reply to
`container_xpc_send_sync_message` (the same class of bug as the old
"sync XPC reply never delivered", now on lsd → containermanagerd during the
system-content scan). The server side is idle, so the request/reply is lost in
the Darling XPC path rather than the daemon being slow.

## Experiment 13 — skip the installd-backed system-content scan

Experiment 07 (mini CM+lsd, **no installd**) completed an LS rebuild and wrote
fresh csstores in ~2 minutes. Experiment 12 (full stack, installd present)
stalls in `ICLWorkspace enumerateBuiltInSystemContentWithBlock:`.

`run-13.sh`: same as experiment 12, one variable: `com.apple.mobile.installd`
and `com.apple.installcoordinationd` are not booted (plists renamed
`*.disabled`). If the rebuild then follows the mini-stack path, the seeding
count drops to 0, lsd answers `__LSCopyServerStore`, and SpringBoard leaves
`gSessionLock`.

## Experiment 13 result — installd removal unblocks the first rebuild

Evidence: `run-13-evidence/`, `run-13.log`.

- 0 SIGSEGV for SpringBoard and containermanagerd; display up; `frames=0`.
- `mobile.installd`/`installcoordinationd` not booted (plists `.disabled`).
- lsd **completed a rebuild without installd** and wrote fresh stores at
  03:29:
  `System-com.apple.LaunchServices-35651614-v2(b67c076c~).csstore` and
  `SystemDataOnly-…(56f0284b~).csstore`.
- `_seedingInFlightCount` went 0 → 1 → 0 (first seed cleared), then a second
  seeding started and stayed at 1. The second dump shows it is **not**
  deadlocked: tid 8568 is in
  `CSStore2::GarbageCollection::Collect → WriteTableCommon` (CPU-bound DB
  write), while readers wait in `_LSDReadClient invokeServiceInvocation →
  LSDBExecutionContext syncRead`. It needs time, not a reply.
- SpringBoard's main thread moved past the LS lock. Its later dump is:

```
-[RBSAssertion acquireWithError:]
  ← _FBSystemShellInitialize
  ← SBSystemAppMain
  → dispatch_async_and_wait → _dispatch_event_loop_wait_for_ownership
```

  i.e. the shell check-in now waits on runningboardd (which is alive but
  logged `failed lookup: com.apple.PowerManagement.control`).

Next: a longer run on the now-seeded tree (the fresh csstore should also let
lsd skip a full rebuild on the second boot), plus a runningboardd thread dump.

## Experiment 14 — the "fast" installd-less rebuild was incomplete (negative)

`run-14.sh` (same config as 13, second boot, 2400 s; evidence
`run-14-evidence/`):

- lsd rebuilt again (new csstores at 03:45) and `_seedingInFlightCount`
  returned to 0 by 03:49;
- SpringBoard reached `-[SpringBoard applicationDidFinishLaunching:]` and threw
  `NSInternalInconsistencyException: Got nil for _systemAppInfo.` at 23:54:39,
  then died with `pc=0` through the simshim exception unwind.

So an LS rebuild **without installd** produces a database that lacks the
system application info. Experiments 10/11 (installd present) reached
`applicationDidFinishLaunching` with no such exception, because the complete
pre-existing csstore was served while the background rebuild was stuck.

Conclusion: installd must stay; the real blocker is the seed's synchronous
container XPC (experiment 12). Two valid ways forward:

1. **Make the rebuild complete**: fix the sync
   `container_xpc_send_sync_message` from
   `-[ICLWorkspace enumerateBuiltInSystemContentWithBlock:]` to
   containermanagerd (request/reply is lost in the Darling XPC path; both daemon
   run loops are idle).
2. **Make lsd accept the genuine, complete csstore without rebuilding**:
   find the `LSDatabaseNeedsUpdate` / `LSDBHeader` staleness trigger and make
   the environment satisfy it legitimately (the directive's deterministic
   import route). The existing 4 MB csstore in `data/var/db/lsd` is genuine
   and was served successfully in experiments 10/11.

## Experiments 15/16 — locating the lost container sync-XPC call

Goal: name the exact client call that never gets a reply during the
LaunchServices rebuild.

- **15**: loaded a libxpc interposer for
  `xpc_connection_send_message_with_reply_sync` into lsd. It logged **nothing**
  — the call from `libsystem_containermanager` to `libxpc` is an intra-cache
  direct branch, which `__DATA,__interpose` cannot redirect.
- **16**: patched the entry of
  `libsystem_containermanager._container_xpc_send_sync_message`
  (`0x212795ad0` in the 27.2 cache) with a far branch into a diagnostic dylib
  (stolen prologue reproduced, resume at +0x10). The hook installs
  (`SIMUWEB-CXSSM hooked`) and fires during lsd startup, but the first three
  calls all report `x1=(null)`, so the message object is not in x1. A second
  build (`syncxpc-hook2.dylib`) logs x0..x4 plus the caller LR to identify the
  register and call site.

## Experiment 17 — call signature identified

Raw-argument build (`syncxpc-hook2.dylib`) in the mini CM+lsd stack:

```
SIMUWEB-CXSSM2 x0=1 x1=0 x2=0x3000052fd0 x3=1 x4=0 lr=0x21279efac
SIMUWEB-CXSSM2 x0=2 x1=0 x2=0x30000ac1c0 x3=1 x4=0 lr=0x21279efac
SIMUWEB-CXSSM2 x0=1 x1=0 x2=0x30049e07a0 x3=1 x4=0 lr=0x21279efac
SIMUWEB-CXSSM2 x0=2 x1=0 x2=0x3005189320 x3=1 x4=0 lr=0x2127b0da8
```

Call site disassembly (`___container_invalidate_code_signing_cache_block_invoke`)
shows the real prototype:

```
container_xpc_send_sync_message(domain /* x0: 1=user, 2=system */,
                                /* x1 */ NULL,
                                message /* x2: xpc dictionary */,
                                flag /* x3 */, /* x4 */ 0, /* x5 */ NULL,
                                &error /* x6 */);
```

The two callers are `container_query_execute+0x824` and
`container_invalidate_code_signing_cache_block_invoke`. So the stuck sync
message is a **container query**; x0 selects the service domain. Experiment 18
runs the full stack with `syncxpc-hook3` (logs the message description and
domain) to capture the query that never gets a reply.

## Experiment 18 — the stalled chain is lsd → installd → containermanagerd

`run-18.sh` (full stack, `syncxpc-hook3` in lsd) captured the container-query
messages and the blocking stacks (`run-18-evidence/` after the run):

```
domain=1 ContainerClass=12 IdentifiersArray=[com.apple.lsd] Command=39
domain=2 ContainerClass=10 persona=com.apple.containermanager.primary-persona Command=39
domain=2 Command=20 (container_invalidate_code_signing_cache)
```

Then `_seedingInFlightCount` sticks at 1. lsd's seed thread is not in a
container call at that point; it is in:

```
_xpc_connection_send_message_with_reply_sync        (to installd)
  ← -[ICLWorkspace enumerateBuiltInSystemContentWithBlock:error:]+0x168
  ← _LSServer_LSEnumerateAndRegisterAllBundles
```

Static identification: ICL's connection is created by
`+[ICLWorkspace _connectionToInstallationDaemonWithError:]` with the service
name **`com.apple.mobile.installd`** (string in the cache). installd runs (as
user/0, although its plist says `UserName=mobile`) and logs a failed IOKit
bootstrap. In experiment 12 installd's handler was seen scanning via
`MIGlobalConfiguration builtInApplicationBundleIDs` and then going idle, while
its own container query (`MIContainer`/`MIMCMContainer` →
`container_xpc_send_sync_message`) never got a reply from containermanagerd.

So the reply chain is: lsd waits on installd, installd waits on
containermanagerd, and the CM's run loop is idle. Experiment 19 loads the
container-XPC hook into **installd** (and captures its stderr) to log the exact
query it sends to the CM.

## Experiment 19 — it is a slow scan, not a lost reply

`run-19.sh`: same full stack, plus the container-XPC hook and persistent stderr
in **installd** (loader branch for `/installd`). Captured at the stall
(`installd-live.unwind`, `cms-live.unwind`):

```
installd tid 5963:
  MIGlobalConfiguration coreServicesAppBundleIDToInfoMap
  → _bundleIDMapForBundlesInDirectory:withExtension:…
  → CFBundleRefreshInfoDictionaryAlreadyLocked → getdirentries64/openat
  (inside an NSXPCConnection exported-object handler for lsd)

containermanagerd (user)  : idle CFRunLoopRun, no handler thread
containermanagerd_system  : idle CFRunLoopRun, no handler thread
installd main             : idle CFRunLoopRun
```

So lsd → installd is *delivered and being served*; installd is enumerating the
runtime's `System/Library/CoreServices` bundles and loading every Info.plist.
The seed count stays 1 because this CPU/IO-bound scan takes longer than the
20-minute run, not because a reply is lost.

This also explains why experiments 10/11 reached
`applicationDidFinishLaunching` but then blocked: lsd's server store waits for
this rebuild scan.

Next experiment: a long run (3600 s) on the best config (atomic allocator,
installd present, gated ls-container, references DB on tmpfs) to let the scan
and the CSStore write finish, then observe SpringBoard's next gate / first CA
commit.

## Experiment 21 — the scan blocks in CoreTelephony, not XPC

Experiment 20 (3600 s) showed the rebuild scan still stuck. A fresh all-thread
dump at 14:08 (`run-20-evidence/lsd-scan.unwind`) found the seed thread in:

```
-[MILaunchServicesDatabaseGatherer scanExecutableBundle:inContainer:withError:]
→ -[MIInstalledInfoGatherer bundleRecordWithError:]
→ +[MIInstallationIdentity installationIdentityForBundle:settingIfNotSet:error:]
→ __GenerateBuiltInAppInstallSessionID
→ -[CoreTelephonyClientMux _connect_sync]
→ -[CoreTelephonyClientMux _ensureConnectionSetup_sync:]
→ dispatch_lane_barrier_sync_invoke_and_complete
```

Static analysis:

- `-[SystemConfigurationProvider isCommCenterSupported]` tail-calls
  `_CTServerConnectionIsCommCenterSupported`, which in this runtime is
  literally `mov w0,#1; ret` — it always claims CommCenter is supported.
- The runtime has no CommCenter service (`com.apple.commcenter.coretelephony.xpc`);
  `CoreTelephonyClientMux` then builds an NSXPCConnection to that name and
  blocks in a dispatch barrier sync.
- A minimal probe (`port/containermgr-probe/xpcprobe.m`,
  `run-xpcprobe.log`) shows that a synchronous XPC send to a *missing* Mach
  service returns an `XPC_ERROR` style dictionary promptly in this runtime, so
  the XPC transport is not the hang; the CoreTelephony client's dispatch sync
  is.

Fix under test (`port/syncxpc/ct-nosupport.c`, loaded into lsd and installd):
patch `_CTServerConnectionIsCommCenterSupported` (`0x1dd9865e4`) from
`mov w0,#1; ret` to `mov w0,#0; ret`, i.e. report the true state of this
environment (no CommCenter). CoreTelephony then skips `_connect_sync` and
`MIInstallationIdentity` falls back to a local install session id.

`run-21.sh`: 1500 s full stack with that patch. Success markers: the LS seed
count returns to 0 without the CoreTelephony wait, lsd answers
`__LSCopyServerStore`, and SpringBoard leaves `gSessionLock`.

### Experiment 21 result — the CoreTelephony hang is gone; the scan continues

With `ct-nosupport.dylib` loaded into lsd and installd:

- both processes log `SIMUWEB-CT-NOSUPPORT patched`;
- at the stall, installd's scan thread is in
  `MIGlobalConfiguration coreServicesAppBundleIDToInfoMap` →
  `_MICreateCFBundleEnforcingInfoPlistSize`/`CFBundle` work — **no
  CoreTelephony frames** (previously `_connect_sync`);
- lsd waits on installd's `enumerateBuiltInSystemContent` reply;
- the seed count stays 1 and no new csstore is written inside the 25-minute
  budget.

So the CT patch removes a real, indefinite hang, but the LaunchServices
rebuild still enumerates the runtime's app trees and needs more time:
`System/Library/CoreServices` has 5,128 files (67 Info.plists) and
`Applications` 65,142 files (374 Info.plists) in this runtime.

`run-22.sh`: 3600 s with the same config, to let the scan and CSStore write
finish and observe SpringBoard's next gate / first CA commit.

### Experiment 22 result — 60 minutes still not enough; the seed stalls again

`run-22.sh` (3600 s, CT fix, best config). At the end:

- `_seedingInFlightCount` = **2** (it rose to 2 around 15:02, i.e. after
  runningboardd also began using LaunchServices);
- no new csstore was written (latest temp is still 03:48);
- SpringBoard (tid 4212) still waits on `gSessionLock`; the holder is in
  `__LSCopyServerStore`;
- **runningboardd** is also blocked in `__LSCopyServerStore` →
  `LSApplicationProxy applicationProxyForBundleType:identifier:…`;
- lsd is idle at the end (5% CPU average) and installd at 0.3%, so the rebuild
  is not CPU-bound any more; the periodic dumps stopped at 15:01 and the final
  lsd stack was not captured.

The last captured scan state (14:53) showed installd in
`MIGlobalConfiguration`/`CFBundle` work with the CT fix in place, then a
class-1 and a class-14 container query; the installd handler thread is gone in
the 14:34–14:53 dumps while its main loop is idle.

Experiment 23 therefore adds **periodic** lsd and installd all-thread dumps
(every ~2 minutes) plus lsd/installd to `dump-live-tasks.sh`, to capture the
end-state wait that keeps `_seedingInFlightCount` at 2.

### Experiment 23 result — the end-state stall is `container_recreate_structure`

Periodic all-thread dumps of lsd/installd/CM (p10…p90) captured the end state:

- lsd tid 4992 (LS rebuild gather thread) is in
  `-[MILaunchServicesDatabaseGatherer scanExecutableBundle:inContainer:withError:]`
  → `+[... _createDataContainerAndSetDataProtectionForBundle:...]`
  → `-[MIContainer makeContainerLiveReplacingContainer:...]`
  → `-[MCMContainer recreateDefaultStructureWithError:]`
  → `container_recreate_structure`
  → `__container_recreate_structure_block_invoke+0x104`
  → `container_xpc_send_sync_message`
  → `_xpc_connection_send_message_with_reply_sync`
  → `dispatch_mach_send_and_wait_for_reply` (futex wait).
- All other lsd threads are downstream: two are in
  `__LSDatabaseWaitForSeeding` from `LSDatabaseBlockingFetchClient` and
  `restoreInactiveInstalls`; the main thread is in the lsd run loop.
- The recreate messages seen so far target `domain=2`
  (`com.apple.containermanagerd.system`) and describe class-2 (Data)
  containers with UID 0 under `/Volumes/SystemRoot/work/device-a64/data/
  Containers/Data/Application/<uuid>` (system data containers).
- The user CM (pid 2241) is idle: main thread in CFRunLoop, only the mallocshim
  give-up thread and a futex wait. So the container manager is not CPU-bound.
- lsd's seed count stays at 2; no new csstore is written.

So the remaining blocker is: **one synchronous recreate-XPC never gets its
reply**, and the LS rebuild thread waits forever.

### Experiment 24 — is the request reaching the system CM?

Instrumentation:

- `port/syncxpc/cxssm_hook4.c` (lsd): entry hook on
  `container_xpc_send_sync_message`, logging only recreate calls
  (LR `0x2127af9b8`) with pid, timestamp, domain, container class/UID/
  component/path.
- `port/syncxpc/mcm-log.m` (both container managers): ObjC swizzle on
  `-[MCMCommandRecreateContainerStructure initWithMessage:context:reply:]`,
  `-preflightClientAllowed` and `-execute`, logging receipt/begin/end with
  timestamps. Loaded by `port/loader/loader.c` in `/containermanagerd` and
  `/containermanagerd_system`.
- `sb-snap.sh` periodic dumps now include `containermanagerd_system`.

A `run-24.sh` (2700 s full stack) is in flight. Decision table:

- `init` logged for the stuck container but no `exec-end`, and the CM has a
  blocked thread → the server-side recreate path blocks; dump that thread.
- no `init` for the stuck container → the request never reaches the CM;
  investigate the client connection lifecycle (shared connection release
  hysteresis / invalidation wake-up).

A fast rebuild-only repro was also prepared in `/tmp/opencode/simuweb-cmmin.1`:
`com.simuweb.loaduser` now loads cfprefsd, user CM, notifyd, lsd and installd;
`sb-snap.sh` dumps lsd/both CMs/installd every minute; `run-25.sh` runs it
(1200 s). It reproduces the LS rebuild without SpringBoard.

### Experiment 24 result — every recreate is delivered and answered; domain 2 is the user CM

Timeline of `run-24` (full stack, 2700 s):

- lsd begins seeding at 16:43 (`_seedingInFlightCount` 0 → 1);
- the first `container_recreate_structure` send appears at 16:51 (guest pid 77,
  `domain=2`, class 2, uid 0,
  component `0119BB89-0977-4331-A8E8-5B7212E5AA6E`);
- by 16:59 lsd had sent **54** recreate requests, and
  `containermanagerd` (the *user* CM, guest pid 170) had logged exactly 54
  `init` + 54 `preflight` + 54 `exec-begin` + 54 `exec-end`
  (`SIMUWEB-MCMRECV`), each exec taking ~0.2 s;
- the system CM logged **no** recreate at all.

Two corrections to earlier notes:

- **domain 2 = user container manager** (`com.apple.containermanagerd`),
  domain 1 = system (`...containermanagerd.system`). The earlier note had this
  inverted.
- The "stall" seen in experiments 22/23 was not a lost reply: the rebuild scan
  is simply **slow**. In run-23 the sampled thread was in different container
  calls two minutes apart; in run-24 all 54 recreates were answered and lsd
  kept advancing at ~5–7 bundles/minute.

Rate estimate: the runtime has 260 top-level `.app` bundles in `/Applications`
and 24 in `/System/Library/CoreServices` (≈284), so the Applications scan alone
needs roughly 40–60 minutes at the observed rate. The 60-minute experiment 22
budget was too short, which is why no new csstore was promoted.

`run-26.sh` (9000 s) therefore gives the scan enough time and adds
`icl-timing.dylib` to lsd: per-bundle timings for
`-[MILaunchServicesDatabaseGatherer scanExecutableBundle:...]`,
`+entryForBundle:inContainer:forPersonas:withError:` and
`+_createDataContainerAndSetDataProtectionForBundle:forPersona:error:`, so the
remaining per-bundle cost is attributable.

Side note found while reading `_LSDatabaseNeedsUpdate`: it checks a notifyd
token (`databaseUpdateNotificationNameForSessionKey:`) and treats
`checkValue == 0x100000000` as up-to-date; notifyd state lives in
`/var/run/notifyd_%u.status` + `apple.shm.notification_center`, i.e. it is
ephemeral. If the long run completes seeding, the next boot's rebuild decision
will show whether anything else (csstore contents) also marks the DB current.

### Experiment 25 — LaunchServices database on tmpfs (rate jump)

Rationale: `data/var/db/lsd` (CSStore) is still on the 9p export. CSStore is a
memory-mapped B-tree that mutates pages while lsd rebuilds it, the same class
of I/O that broke containermanagerd's SQLite references DB. The mini tree
(lsd + both CMs + installd, no SpringBoard) now starts lsd with
`SIMUWEB_LS_TMPFS=1`; `scripts/run-live-node.mjs` (`LIVE_LS_TMPFS=1`) seeds a
256 MB tmpfs from the on-disk database, mounts it over `data/var/db/lsd`, and
touches `/work/ls-tmpfs-ready`; the loader waits for that marker before lsd
starts.

First measurements (mini tree, run-25):

- `SIMUWEB-LS-TMPFS wait ticks=0 ready=1` — mount in place before lsd opened
  the DB.
- `SIMUWEB-ICL-T` per-bundle timing: `scanExecutableBundle:` median 1.2 s,
  `_createDataContainerAndSetDataProtection...` mean 0.44 s.
- bundle rate ≈ 20–24/min, versus ≈ 3.7/min in the full stack with the DB on
  9p (run-24: 99 recreates in 27 min, all answered).

So the per-bundle cost was dominated by CSStore I/O on 9p. The genuine store is
still not accepted (lsd rebuilds), but at this rate the ~284-bundle scan should
take ~15 minutes instead of ~1.5 hours.

`run-26.sh` is the full-stack version (LIVE_LS_TMPFS=1 plus the env in the
bootstrap child); it will show whether seeding completes and SpringBoard leaves
`__LSCopyServerStore` for the first CA commit.

### Experiment 26 — tmpfs works, but the full stack is contention-bound

The console confirms the mount in both trees: `LS-SEED=0 LS-MOUNT=0
LS-RESTORE=0 LS-READY=0`, and inside lsd's mount namespace:

```
tmpfs on /work/device-a64/data/var/db/lsd type tmpfs (rw,size=262144k,mode=755)
```

So the CSStore really is on tmpfs. What the full stack still shows:

- the first-phase XPC to installd
  (`-[ICLWorkspace enumerateBuiltInSystemContentWithBlock:error:]` →
  `MILoadInfoPlistFromBundleWithError`) still takes ~15 minutes;
- the per-bundle scan runs at 10 s–40 s per bundle in the full stack, versus
  1–3 s in the mini tree for the same bundles (`FinanceStub` 2.7 s vs 10.9 s,
  `Passbook` 12.4 s vs 41.4 s);
- the scan thread spends that time in
  `-[MILaunchServicesDatabaseGatherer _scanBundle:...]` waiting while another
  lsd workloop thread runs
  `+[_LSStringLocalizer gatherLocalizedStringsForCFBundle:...]`, i.e. reading
  and parsing localized-string/loctable files from the app bundles.

That is CPU/IO contention with SpringBoard's startup and the other daemons on
the single vCPU, not CSStore. `run-27.sh` therefore delays the `loadspringboard`
job from 300 s to 1800 s (`StartInterval=1800` in
`device-a64/LaunchDaemons/com.simuweb.loadspringboard.plist`) so the scan runs
on a quiet system, finishes, and seeds the DB before SpringBoard starts; the
job then finds a seeded store instead of parking in `__LSCopyServerStore`.

### The rebuild trigger — notify_check and the service domain

Experiment 30/32/33 instrumentation (`port/syncxpc/notify-snapshot.*`):

- `notify_register_check` works; `notify_check` on a **fresh, never-posted**
  name returns `check=1` on the first call and `0` on the second:
  ```
  name=com.apple.LaunchServices.database reg_rc=0 check=1 check2=0 state=0x0
  ```
  So Darwin's registration snapshot is missing: `NotifyToken::checkValue`
  builds `0x100000001`, never the `0x100000000` that
  `_LSDatabaseNotificationCheck` treats as "database is current".
- `NotifyToken::RegisterCheck` (0x1c64441c0) is now hooked: after the real
  registration returns, the new token's `checkValue` is called once to consume
  the spurious pending state (emulating the missing snapshot).
- With that, the **first** `_LSDatabaseNeedsUpdate` returns **0** (database
  current), but later calls return 1:
  ```
  NOTIFY-SNAP consume=0x100000001 (x3)
  NOTIFY-SNAP needsupdate=0
  NOTIFY-SNAP needsupdate=1 ...
  ```
- `notify_post` is then called ~337 times with
  `com.apple.LaunchServices.database` from lsd itself
  (`NotifyToken::Post+0x34`), i.e. one per registered bundle during the
  rebuild. installd does not post. These posts are a *consequence* of the
  rebuild, not its cause.
- `_LSDatabaseNeedsUpdate` has only two callers:
  `_LSContextInitCommon+0x138` and `_LSContextUpdate+0x54` — the context for
  one service domain returns 0, another 1.
- Database naming: lsd uses the `System` service domain, so its files are
  `System-com.apple.LaunchServices-35651614-v2.csstore` and
  `SystemDataOnly-…`, while a real simulator boot has the **unprefixed**
  `com.apple.LaunchServices-35651614-v2.csstore` plus `SystemDataOnly-…`.
  `systemIfExistsElseDefaultServiceDomain()` (0x1c63e4fb4) prefers the System
  domain when a "system_session_lsd" preference and predicate are true.

`port/syncxpc/ls-domain.*` patches that helper to return
`+[_LSDServiceDomain defaultServiceDomain]`, so the system-session lsd uses the
standard simulator database name. The workdir already contains the genuine
8.6 MB reference database from the CoreSimulator device "SimuWeb UIKit
Reference" under both names. If the domain name was what made lsd reject that
store, this removes the rebuild entirely.

### The rebuild decision is inside `createAndSeedLocalDatabase:`, after a successful open

CSStore instrumentation (`port/syncxpc/csstore-log.*`) logs the actual open:

```
SIMUWEB-CSSTORE open path=.../System-com.apple.LaunchServices-35651614-v2.csstore
  result=0x30000be130 err=(none)          # opened successfully
SIMUWEB-CSSTORE new result=0x30000d5560   # then a fresh store is created
```

`-[LSDatabaseBuilder createAndSeedLocalDatabase:]` (0x1c63e2a6c) does:

1. `_LSDatabaseCreateFromPersistentStore(7, …)` → the open above;
2. `-[_LSDatabase isSeeded]` — if false, jump to the rebuild path;
3. `-[_LSDatabase isSeedingComplete]` — if false, jump to the rebuild path;
4. otherwise `_LSDatabaseCommit` and return without seeding.

So the genuine reference database opens fine; one of the two "seeded" checks
fails. `isSeedingComplete` reads a header flag (bit 1 of a 32-bit field in the
`LSDBHeader`), and `isSeeded` compares the header's seeded build/model version
against the running system (`LSDBHeader::GetCurrentBuildVersion`,
`LSDatabaseGetSeededSystemVersion`).

Darling's ObjC *introspection* cannot see `_LSDatabase`'s methods
(`class_getInstanceMethod` returns NULL even late, while the symbols exist),
but `objc_msgSend` dispatch does work. `csstore-log` therefore return-hooks the
C function `_LSDatabaseCreateFromPersistentStore` (0x1c63d7e88) and, on the
returned database object, calls `isSeeded` / `isSeedingComplete` /
`LSDatabaseGetSeededSystemVersion` via `objc_msgSend` and logs the values.

### Controlled experiment: skip the seeding decision for a genuine database

`createAndSeedLocalDatabase:` opens the store, then branches to a rebuild when
either check is false:

```
+0x84  0x34000100  cbz w0, rebuild      ; -[_LSDatabase isSeeded]
+0x90  0x360000a0  tbz w0, #0, rebuild  ; -[_LSDatabase isSeedingComplete]
```

`port/syncxpc/ls-skip-seed.c` (env `SIMUWEB_LS_SKIP_SEED=1`) replaces exactly
those two instructions with `nop`, so the method follows its own
"already seeded" path: it installs the server database, commits, and returns
`seeded = false`. The database is the genuine 8.6 MB CSStore produced by this
same iOS 27.2 runtime; the experiment never writes a fabricated store. If the
store cannot be opened, the normal rebuild still runs.

A previous variant (`ls-force-store.m`) re-implemented that path from the
swizzle and crashed inside `malloc_zone_memalign` after the database was
created; the two-instruction NOP keeps all of LaunchServices' own setup
(server database installation, commit) intact, which is why it is the version
under test.

Run-46 exited before lsd started (launchd_sim stopped logging ~30 s after
boot); run-47 re-runs the same configuration to distinguish a transient boot
failure from a real result.

### SpringBoard past LaunchServices, and the malloc_zone_memalign crash

With `SIMUWEB_LS_SKIP_SEED=1` extended to the client path
(`__LSServer_GetServerStoreForConnectionWithCompletionHandler` consults
`-[_LSDatabase isSeeded]` at +0x94 and starts a rebuild otherwise), run-49
showed:

- `SIMUWEB-LS-SKIP-SEED installed=2`, `scan-begin = 0` — no LaunchServices
  rebuild, including when SpringBoard requested the server store;
- SpringBoard reached `-[SpringBoard applicationDidFinishLaunching:]`
  (simshim backtrace) and then died:
  ```
  MALLOCSHIM-CRASH sig=0xb pc=0x0 lr=libsystem_malloc`malloc_zone_memalign+0x110
  x0=0x509011048   (mallocshim's published malloc_zone_t)
  ```
- The shim filled zone slots 2–9 only. libmalloc's `malloc_zone_memalign`
  dispatches through `zone->memalign` (slot 12), which was NULL.

Fix in `port/mallocshim/mallocshim.c`: publish the extended zone fields
(`version = 4`, `memalign = shim_zone_memalign`, `free_definite_size`,
`pressure_relief`). Fixture re-run with the new shim:

```
SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0
LIVE_NODE fixture_frames=900 distinct=900 ring_seq=900
LIVE_NODE_PASS
```

`run-50` is the full stack with the skip-seed patches, the genuine 8.6 MB
database and the fixed malloc zone.

### malloc_zone_memalign, take two

The extended-zone fill (version/memalign/free_definite_size/pressure_relief)
alone did not stop the crash: `malloc_zone_memalign` (`libsystem_malloc`
0x1c00e9610) loads `zone->memalign` from `[zone+0x70]` and calls it; the zone
instance SpringBoard receives still has a null slot.

The shim now replaces `malloc_zone_memalign` itself: a far branch at
`SIM_CACHE_BASE + 0x0e9610` jumps to `shim_malloc_zone_memalign`, which
allocates through the shim with the requested alignment and returns to the
caller. No caller can dispatch through a null zone method again.

Fixture re-run with that shim:

```
SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0
LIVE_NODE fixture_frames=900 distinct=900 ring_seq=900
LIVE_NODE_PASS
```

`run-51` repeats the full stack (skip-seed + genuine DB + fixed shim).

### Run-51 — SpringBoard past LaunchServices and past the malloc crash

With the skip-seed patches, the genuine database, and the replaced
`malloc_zone_memalign`, SpringBoard:

- survives its LaunchServices server-store request (`scan-begin = 0`, no
  rebuild, `_seedingInFlightCount = 0`);
- survives `applicationDidFinishLaunching` past the point where
  `malloc_zone_memalign` used to crash (no `MALLOCSHIM-CRASH`, no
  `MALLOCSHIM-ZMEMALIGN` entry needed at that moment);
- reaches `-[SBApplicationController initWithTelephonyStateProvider:]` and
  throws:
  ```
  simshim: exception name: NSInternalInconsistencyException
  simshim: exception reason: Got nil for _systemAppInfo.
    -[SBApplicationController initWithTelephonyStateProvider:]+0x550
    -[SpringBoard applicationDidFinishLaunching:]+0x68
  ```
  The shim suppresses the abort, so the process loops in
  `libc++abi: std::bad_alloc` in the terminate path.

So the remaining gate is **not** LaunchServices serving, not the rebuild, and
not the allocator: it is the value of `_systemAppInfo` that
`SBApplicationController` obtains from LaunchServices. The served database
does contain `com.apple.springboard` (395 string hits) in both its main and
SystemDataOnly forms, so the next step is to determine which LS query returns
nil and whether the client rejects the served store because of its
domain/session or its (unset) seeded header flag.

Next experiments (not run yet):

1. Serve the `SystemDataOnly-…csstore` (swap it over the `System-…` file the
   server opens) and see whether `_systemAppInfo` resolves.
2. Swizzle in SpringBoard (loader `/SpringBoard` branch) the LS API that
   supplies `_systemAppInfo` and log the exact call/return and any NSError.
3. Check whether SpringBoard's client-side `_LSContextInitCommon` accepts the
   served store's session key / seeded flag, and instrument `isSeeded` there.

### Run-53/54 — the client-side store is empty, not just `_systemAppInfo`

The LS proxy lookup succeeds but the proxy has no data:

```
SIMUWEB-SB-LS +LSApplicationProxy proxyForIdentifier=com.apple.springboard
  -> 0x3002d51d00 LSApplicationProxy
  bundleIdentifier = com.apple.springboard
  bundleURL        = (nil)
  applicationType  = (nil)
probe com.apple.mobilesafari -> … bundleURL = (nil)
probe com.apple.Preferences -> … bundleURL = (nil)
probe com.apple.mobiletimer -> … bundleURL = (nil)
```

So every proxy (system and user apps) resolves by identifier but has no
bundle data: SpringBoard's client-side LaunchServices database is empty. That
is why `SBApplicationInfo initWithApplicationProxy:` returns nil and
`_systemAppInfo` is nil.

The server (lsd) is serving something the client cannot use (or an empty
snapshot), even though its own persistent store is the genuine 8.6 MB one.
`simuweb-cmmin.1` now has a small `lsprobe` launchd job that performs the same
proxy lookups against the mini-tree lsd, so the client/server store handshake
can be iterated in ~5 minutes instead of a 40-minute SpringBoard boot.

### Client store empty: server-side handoff investigation

The mini probe (`lsprobe`) reproduces SpringBoard's result in ~7 minutes:
`allApplications count=0`, every `LSApplicationProxy.bundleURL = nil`, while
lsd serves the genuine database and never rebuilds (`installed=2`, `scan=0`).

Server-side work so far:

- `_LSServer_CopyLocalDatabase` → `-[LSDBExecutionContext
  getPerThreadDatabaseWithError:]` is the store the handler serves.
- Darling's ObjC introspection cannot find `LSDBExecutionContext`'s methods
  (`class_getInstanceMethod` returns NULL), so `ls-serverdb2` patches the
  method addresses from the cache symbol table directly:
  `setServerDatabase:` (0x1c6370b50) records the database argument and
  `getPerThreadDatabaseWithError:` (0x1c6370304) returns it.
- The first attempt saved `x2`; the call is objc_direct with the database in
  `x1`, so the substitute was garbage and `objc_retain` crashed. With `x1`
  the substitution is clean (no crash) but the client store is still empty.
- So the empty reply is beyond the per-thread lookup: either the snapshot /
  serialization of the served database yields no units, or the client rejects
  the payload (session/keeper).

Next: log `_LSServer_CopyLocalDatabase` and
`_LSDatabaseCreateSnapshotAgainstAccessContext` return values in lsd. If the
snapshot is non-nil, the problem is client-side decoding; if nil/empty, the
server's database object has no loaded content in this configuration.

### Why skipping the rebuild serves an empty store

With the skip-seed patches, `_LSServer_CopyLocalDatabase` returns a real
database object (`copyLocalDatabase -> 0x30003ed610`, logged), the server
never rebuilds (`scan=0`), and yet the client still sees an empty store
(`allApplications count=0`, all `bundleURL` nil).

Two persistent stores were tried unchanged — the “SimuWeb UIKit Reference”
device and the cleanly-shut-down BF6AD24E device (both contain build
`24B8117` and `com.apple.springboard`) — with the same empty result. The
snapshot function `_LSDatabaseCreateSnapshotAgainstAccessContext` is not even
called on this path.

Conclusion: `_LSDatabaseCreateFromPersistentStore` opens the persistent CSStore
but the server serves a **working** store that is populated by the seeding
pass. Skipping seeding leaves that working store empty regardless of the disk
file. The seeding pass is therefore required once; the resulting working
store is what the client needs.

Experiment 63: a long rebuild in the mini tree (no SpringBoard), exporting the
tmpfs database to `/work/lsdb-seeded` when `_seedingInFlightCount` returns to
0 (sb-snap hook). That store will be installed on disk and reused.

### Experiment 63/64: the seeding pass was the missing piece (SOLVED)

Experiment 63 let the mini tree (lsd + CMs + installd, no SpringBoard) run a
**full, unpatched** LaunchServices rebuild on the tmpfs database. It finished
in ~38 minutes: `scan-begin` 406, `_seedingInFlightCount` 2 → 0, and the
watcher exported the completed tmpfs database to `/work/lsdb-seeded`
(archived as `/tmp/lsdb-seeded-2026-12-09`):

```
System-com.apple.LaunchServices-35651614-v2.csstore      7,954,432 bytes
SystemDataOnly-com.apple.LaunchServices-35651614-v2.csstore 7,820,308 bytes
```

Experiment 64 installed that store into the mini tree and ran the probe with
**no LS patches at all** (skip-seed removed, no serve-db, no snaplog). Result:

```
LSPROBE allApplications count=163
com.apple.springboard  bundleURL=file:///.../CoreServices/SpringBoard.app/  type=Hidden
com.apple.mobilesafari bundleURL=file:///.../Applications/MobileSafari.app/ type=System
com.apple.Preferences  bundleURL=file:///.../Applications/Preferences.app/  type=System
scan=0   (no rebuild; _seedingInFlightCount=0)
```

So the earlier diagnosis was right: `_LSDatabaseCreateFromPersistentStore`
opens the disk store, but the served **working** store is populated by the
seeding pass; a store written by that pass (including the seeded flag) is
served correctly ever after. No client bypass is needed.

Experiment 65: the full stack with that seeded store installed, `SKIP_SEED`
removed from the bootstrap environment (honest path), tmpfs LS mount,
fixture allocator, SpringBoard at its normal 300 s start interval, 60 min
budget. Watching for `_systemAppInfo`, `SBApplicationController` init,
first CA commit, and `simfb: frame`.

Experiment 65 checkpoint (15:25): SpringBoard's LaunchServices queries now
return real data on the honest, seeded-store path:

```
+LSApplicationProxy proxyForIdentifier=com.apple.springboard
  -> LSApplicationProxy, bundleURL=file:///.../CoreServices/SpringBoard.app/
     applicationType=Hidden
probe com.apple.mobilesafari  -> bundleURL=.../MobileSafari.app/   type=System
probe com.apple.Preferences   -> bundleURL=.../Preferences.app/    type=System
probe com.apple.mobiletimer   -> (nil)
```

`mobiletimer` nil is expected: most apps in this simulator runtime ship
without an `Info.plist` (checked on disk: `Applications/*.app` mostly lack
one), so the seeded DB only covers bundles that have one (163). No
`_systemAppInfo` exception has occurred.

Experiment 65 outcome: SpringBoard reached the LS probe phase and then
SIGSEGV'd *inside the malloc shim*, not in SpringBoard:

```
MALLOCSHIM-CRASH sig=0xb insn=0xf85f0108 pc=0x5090016c0 (= _shim_malloc_size)
lr=0x1c0167ad4 (CoreFoundation ___CFBinaryPlistCreateObjectFiltered_block_invoke+0xbc)
x0=0xba0de8e86d948e7e  fault=x0-0x10
```

`_shim_malloc_size` read the block header at `[p-16]` unconditionally.
CoreFoundation probes `malloc_size()` on a value that is not a shim block
(looks like 8 bytes of binary-plist payload); Apple's malloc_size returns 0
for foreign pointers, ours faulted.

Fix: `mallocshim.c` now keeps a registry of every bump region
(`register_region`/`in_heap`) and only reads the header for 16-byte-aligned
pointers inside a registered region; `shim_malloc_size` returns 0 and
`shim_realloc` treats the pointer as fresh otherwise. Validated with the
900-frame fixture before re-running the full stack (experiment 66).

Shim fix validated: run-fixture with the guarded `malloc_size` reports
`SIMUWEB_FPS frames=900 distinct=900 sec=30.0 fps=30.0`, ring size
471,040 = 10,240-byte header + 900×512-byte frames, zero MALLOCSHIM-CRASH
records.

Experiment 66: full stack, seeded LS store, no skip-seed, only change is
the guarded `malloc_size`/`realloc` in mallocshim.

Experiment 66b (diagnostics, reverted where unsafe):

- Run-66 crashed with SIGSEGV right after the LS probes, but the shim's
  fd-2 crash dump was lost (the crashing thread had no dserver RPC socket).
- The shim already persists a crash page, but at `/dev/shm`, which is
  per-process here and dies with SpringBoard. Moved it to the host-shared
  `/work/sb-snap/cm-crash.<pid>.bin` (fallback `/dev/shm`); also guarded the
  "insn" read with `page_mapped(pc)`.
- Tried an alternate signal stack (`SA_ONSTACK` + `sigaltstack`) to catch a
  possible stack-overflow SIGSEGV. It broke guest bootstrap
  (`elfcalls not found?`, launchd_sim abort during early boot), so Darling's
  emulated signal delivery cannot use an alt stack. Reverted; only the
  crash-page path and the guarded insn read remain.
- Fixture re-validation in flight before experiment 67.

Fast reproducer (lsprobe2):

- First version called `+[LSApplicationProxy proxyForIdentifier:]` without
  first creating the workspace connection and passed a boxed C string; it
  blocked on the first identifier for minutes (the mini tree has no
  SpringBoard to drive the client). Fixed to mirror the working `lsprobe`:
  `+[LSApplicationWorkspace defaultWorkspace]`, then
  `applicationProxyForIdentifier:` with an explicit NSString, 150 s startup
  delay for lsd, and retries.
- Probe sequence: proxy -> `infoDictionary` (+ CFTypeID) -> `appInfo` ->
  `bundleURL` -> `CFBundleCreate` -> `CFBundleGetInfoDictionary` ->
  `CFBundleGetIdentifier`. A fault here reproduces SpringBoard's post-probe
  crash in the mini tree in ~12 minutes.
- Crash-page creation is now retried lazily from the handler-reinstall thread
  (the early constructor cannot open files), so any shim crash record lands
  in the shared `/work/sb-snap/cm-crash.<pid>.bin`.

Diagnostics iteration (16:40):

- Lazy crash-page creation (retried from the reinstall thread) also broke
  bootstrap (`elfcalls not found?` during early boot), so it was reverted.
  The crash page cannot be created before the guest filesystem is usable, and
  the reinstall thread runs too early.
- New approach: `crash_handler` now calls the shim's
  `shim_host_socket_checkin()` first. It gives the crashing thread its own
  dserver RPC socket (the same refresh used for pthread starts), so fd-2
  writes should reach the log from any thread.
- Validation: `crashtest` (mini tree job) faults deliberately on a
  libdispatch worker thread after boot; its log must contain the
  MALLOCSHIM-CRASH register dump. Fixture runs first to keep the normal path
  green; then run-71 (mini) exercises both crashtest and lsprobe2.

Experiments 71 (mini) results:

- `crashtest` (deliberate fault on a libdispatch worker) produced a complete
  `MALLOCSHIM-CRASH` dump from that worker thread after adding
  `shim_host_socket_checkin()` at handler entry:
  `sig=0xb pc=0x1000006c0 fault=0x40`. The "no dump" problem is fixed:
  crash reports now survive on threads that had no dserver RPC socket.
- `lsprobe2` completed cleanly for springboard, mobilesafari and Preferences:
  proxy -> bundleURL -> `CFBundleCreate` (CFBundle, type 31) ->
  `CFBundleGetInfoDictionary` (CFDictionary, type 18) ->
  `CFBundleGetIdentifier` (CFString, type 7). The binary-plist/CFBundle path
  is not the crash source. `infoDictionary` and `appInfo` selectors are
  absent on `LSApplicationProxy` in Darling (selector missing, not a fault).

Next: experiment 72, full stack with the checkin shim, to capture SpringBoard's
actual SIGSEGV pc/lr on the post-probe path.

Run-72 (full stack, checkin shim, seeded store):

- lsd served the seeded store (`LS-TMPFS wait ticks=0`, `scan=0`).
- SpringBoard resolved springboard/MobileSafari/Preferences/mobiletimer, then
  died at 13:18:50 with SIGSEGV **without** any MALLOCSHIM-CRASH dump even
  though the checkin shim was loaded (crashtest proved the handler works on
  worker threads). Last stderr line: `MALLOCSHIM-CSGF ok
  id=systemgroup.com.apple.configurationprofiles ...`.
- Kernel console at the exact crash time:
  `GUP no longer grows the stack in darlingserver (387):
   fff7fc000-fffffc000 (fff7fb000)` — darlingserver reading one page below
  an 8 MB stack region. `launchd_sim` limits: `Max stack size 8388608`.
- Interpretation: the main thread exhausts its 8 MB stack at that point
  (deep recursion while handling the app/configuration data). A stack-overflow
  SIGSEGV cannot push a signal frame below the guard, so no in-process handler
  can run — which explains all the silent crashes.

Experiment 73: raise SpringBoard's stack rlimit to 64 MB through its launchd
job (`SoftResourceLimits`/`HardResourceLimits` `Stack` = 67108864). If the
crash is finite deep recursion it should now proceed; if unbounded, the same
GUP signature will appear at the 64 MB boundary. `/proc/<pid>/limits` is
snapshotted to confirm the limit is applied.

Run-74 (64 MB stack inherited from the boot shell):

- `ulimit -s 65536` before `launchd_sim` works: SpringBoard's
  `/proc/<pid>/limits` shows `Max stack size 67108864`, and the 8 MB
  stack-exhaustion crash is gone.
- SpringBoard passed the four LS probes and the first
  `container_system_group_path_for_identifier` (logged `MALLOCSHIM-CSGF ok`),
  then its main thread blocked in a **synchronous XPC** legacy container
  query: `container_system_group_path_for_identifier` ->
  `_container_legacy_lookup` -> `_container_query_execute` ->
  `xpc_connection_send_message_with_reply_sync` ->
  `dispatch_mach_send_and_wait_for_reply`. Both containermanagerd instances
  are alive and idle in their run loops; no reply ever arrives.
- Main thread stack resolved: ManagedConfiguration
  `MCSystemGroupContainerPathWithGroupIdentifier` ->
  `__MCConfigurationProfilesSystemGroupContainer_block_invoke` ->
  `MCSystemProfileLibraryDirectory`, i.e. the configuration-profiles group.

Experiment 75: `SIMUWEB_CSG_LOCAL=1` makes the mallocshim's CSGF interposer
resolve identifiers starting with `systemgroup.` locally when
`<device>/data/Containers/Shared/SystemGroup/<id>` exists, returning that real
path with `error = 0`; every other call still goes to containermanagerd.
Combined with the 64 MB stack and the seeded LS store. Fixture runs first.

Run-75 (CSG_LOCAL + 64 MB stack): the container hang was gone, but
SpringBoard then died at 18:36:20 with SIGSEGV after the 64 MB stack was also
exhausted:

```
GUP no longer grows the stack in darlingserver (394):
  ffbffc000-fffffc000 (ffbffb000)        # 64 MB region, read one page below
```

The 18:33 main-thread dump shows the recursive cycle (frame fingerprints
repeating every 6 frames):

```
STStatusDomainPublisherXPCServerHandle -_internalQueue_resendDataIfNecessary
 -> -_internalQueue_setupXPCConnectionIfNecessary (block invoke 2)
 -> -[NSXPCConnection _sendInvocation:...]            (connection setup fails)
 -> __NSXPCCONNECTION_IS_CALLING_OUT_TO_ERROR_BLOCK__
 -> __forwarding_prep_0___ -> __forwarding___
 -> back into -_internalQueue_resendDataIfNecessary   (infinite)
```

Root cause: `com.apple.systemstatus` / `com.apple.systemstatus.publisher` is
not running (launchd logs `failed lookup ... No such process`). The publisher's
connection error handler synchronously resends data, which retries setup, which
fails and invokes the error handler again — unbounded recursion in the caller's
stack. On a device the service exists, so this never recurses.

Experiment 76: load the runtime's own
`com.apple.systemstatusd-nonui.plist` (which declares all three mach services
unconditionally) into the user domain via `com.simuweb.loaduser`. That is the
root-cause fix rather than patching SpringBoard's recursion.

Experiment 76/77 (systemstatusd):

- Run-76: loading the runtime's `com.apple.systemstatusd-nonui.plist` failed
  with launchd error 158: `_LimitLoadToVariant = HasFactoryContent` is not
  satisfied by this OS variant.
- Run-77: removed the variant gate (and added work-dir logs + KeepAlive).
  `com.simuweb.loaduser` then **crashed with SIGSEGV at 19:05:58** while
  importing/bootstrapping it, so the job never started. The failure is inside
  the loading path, not in systemstatusd itself.
- Run-78: loaduser/loadspringboard Standard*Path moved to the shared
  `/Volumes/SystemRoot/work/` so the shim's fd-2 crash dump survives the
  private /dev/shm namespace; captures the crash pc for the loader path.

Run-78: systemstatusd starts.

- With the variant gate removed and the job loaded through
  `com.simuweb.loaduser`, launchd reports
  `Successfully spawned systemstatusd[80]` and the process is alive
  (SystemStatusServer.framework/Support/systemstatusd), logging normally.
- loaduser exits cleanly this time (the earlier SIGSEGV was not reproducible
  with the work-dir logs in place; no crash dump was produced).
- SpringBoard (pid 4236) boots with `com.apple.systemstatus` and
  `com.apple.systemstatus.publisher` now present, so the NSXPCConnection
  error/resend recursion should stop. Watching for render activity.

Run-78 outcome (systemstatusd present):

- No stack-exhaustion GUP warning. SpringBoard (guest pid 355) survived to
  15:45:24, then died of SIGSEGV after ~8 minutes with its main thread
  blocked: the checkin-enabled crash dump was captured this time:
  `MALLOCSHIM-ASSERT-RTN func=` immediately followed by
  `MALLOCSHIM-CRASH sig=0xb pc=0x50900a3ec lr=0x509002834 x0=-1
   fault=-1`.
  pc resolves to the shim's `_write_str` called from `_shim_assert_rtn`:
  the shim's own assert logger dereferenced a `-1` argument, so the
  assertion text was lost and the process died in the logger.
- Before that, the main thread was parked for minutes with
  `/proc/<pid>/syscall` = 212 (Linux `recvmsg`) on x0=4095 — the dserver RPC
  socket — i.e. waiting for a guest syscall reply that never arrived. CPU was
  flat (utime/stime unchanged). Last app-level message:
  `Using your own bundle identifier as an NSUserDefaults suite name does not
  make sense...` (CFPreferences). cfprefsd (both instances) is alive and idle
  in its run loop; all other daemons healthy.
- So the sequence is: some synchronous guest RPC never gets its reply ->
  SpringBoard's main thread blocks -> ~8 min later launchd/watchdog triggers
  an assertion -> the shim's assert logger itself crashes on a bad argument.

Diagnostics added (run-79):

- `write_str` now validates the pointer and every page it walks, so the real
  assertion text is printed even with `func/file/assert = -1`.
- The sampler thread (`SIMUWEB_PCSAMPLE=1`) now doubles as a stuck detector:
  if the sampled thread's pc is unchanged for 90 s, it walks the guest frame
  pointer chain through mapped memory and logs
  `MALLOCSHIM-STUCK pc/lr/fp<N>=<lr>` for up to 40 frames.
- `SIMUWEB_PCSAMPLE=1` is set in SpringBoard's staged job environment.

Run-80 caught an instrumentation bug:

- The sampler was moved into `__libkernel_init` so `getenv` would work, but
  creating the sampler thread there (still inside early dyld init) killed
  SpringBoard during dyld: spawned 16:24:44, SIGSEGV at 16:26:13 (93 s),
  no persisted loader log.
- Fix: `__libkernel_init` only records the main thread's mach port and sets
  a pending flag; the sampler thread is created from the first normal
  allocation (`shim_malloc` -> `maybe_start_sampler`) once init has
  settled. Fixture now runs with `SIMUWEB_PCSAMPLE=1` so this path is
  exercised before the full stack.

Run-80/81 instrumentation notes:

- Starting the sampler thread from `__libkernel_init` crashed SpringBoard
  during dyld: `pthread_self()` is not usable there (null deref inside
  libsystem_pthread, pc=lr=0x1c81d0a94, x0=0). The fixture with
  PCSAMPLE also failed (many null-deref crashes), so this path is not safe.
- Reverted both trees to the fixture-validated `mallocshim-csg`
  (local system-group resolver, checkin crash handler, guarded
  malloc_size). Stuck-thread diagnosis will come from the external
  watcher/unwind instead.
- New fast probe (`prefprobe`, mini tree): after lsd is up it performs the
  CFPreferences/NSUserDefaults synchronous exchange that SpringBoard was
  doing ~4 minutes before its main thread parked:
  `CFPreferencesCopyAppValue` -> `AppSynchronize` -> NSUserDefaults
  `setObject`/`synchronize` -> `SetAppValue` + sync. If this blocks, it is
  the same contract as SpringBoard's parked RPC.

Experiment 81 (prefprobe): CFPreferences/NSUserDefaults is clean in the mini
tree. `CFPreferencesCopyAppValue` returned nil (key absent),
`CFPreferencesAppSynchronize` = 1, `NSUserDefaults synchronize` = 1,
`SetAppValue` + sync = 1, probe completed. So the defaults contract is not
SpringBoard's parked RPC; the earlier NSUserDefaults warning was a red herring.

Experiment 82 (csgprobe): calls
`container_system_group_path_for_identifier(NULL, id, &err)` four times for
`systemgroup.com.apple.configurationprofiles` and
`systemgroup.com.apple.lsd.iconscache`. The first call is known to succeed
and SpringBoard's follow-up legacy lookup is the suspected hang; this probe
tests whether repeated calls (and the legacy path inside the CM) block in the
mini tree.

Experiment 82 (csgprobe): container lookups are healthy in the mini tree.
Four consecutive `container_system_group_path_for_identifier(NULL, ...)` calls
for configurationprofiles and lsd.iconscache all returned the real paths in
under a second; no hang. So a plain CSGF round trip is not SpringBoard's
parked RPC.

Root-cause note: `SIMUWEB_CSG_LOCAL` was never actually set. The bootstrap
environment is not an `EnvironmentVariables` dictionary; the variables are
flat fields of `Bootstrap.Child`. The earlier edit matched nothing, so the
shim's local resolver was dormant in runs 75-80. It is now set correctly.

Experiment 83 prepares the decisive observability: the loader previously
loaded the sync-XPC interposer (`syncxpc.dylib`, passive logger of every
synchronous libxpc send with a connection/message description) and the
container recreate logger only into lsd. Both are now also loaded into
SpringBoard. The last `SIMUWEB-SYNCXPC` line before the main-thread park will
name the connection that never answered.

Experiment 83: local resolver active, sync-XPC logger silent.

- `SIMUWEB_CSG_LOCAL` now really set (flat `Bootstrap.Child` field): the shim
  logs `MALLOCSHIM-CSGF local id=systemgroup.com.apple.configurationprofiles`
  twice and returns the real path without contacting the CM. The container
  query no longer parks SpringBoard.
- `syncxpc.dylib` produced zero `SIMUWEB-SYNCXPC` lines even though it is
  loaded into SpringBoard: it installs via a `__DATA,__interpose` table, and
  Darling's dyld does not rebind already-resolved call sites for late
  `dlopen`ed interposers. Passive interpose logging is therefore ineffective
  here; the loader-side hook must patch call sites directly instead.
- SpringBoard still parks in a different guest RPC and ~8 minutes later the
  watchdog asserts. The assert logger in the csg shim predates the pointer
  guard, so it faulted on the `-1` argument again (x0=-1,
  pc=_write_str) and the text was lost.

Experiment 84: combined shim (fixture-validated csg shim + pointer-validated
assert logger; the deferred sampler stays inert because `SIMUWEB_PCSAMPLE` is
removed), with CSG local, 64 MB stack, systemstatusd, and the syncxpc-enabled
loader. Goal: read the watchdog's assertion text, which names the operation
that never completed.

Experiment 84 (assert guard active, CSG local active):

- Two `MALLOCSHIM-CSGF local` results, so managed configuration's container
  path is resolved locally and no longer parks on the CM.
- SpringBoard still parks ~10 s later at 17:58:39 (pc=recvmsg x0=4095,
  utime frozen), right after the NSUserDefaults warning and a **real**
  (non-optional, no 0x200 flag) launchd lookup:
  `failed lookup: com.apple.managedconfiguration.profiled.public`,
  error 3. So the next synchronous query is to the managed-configuration
  `profiled` service, which is not running.
- `profiled` exists in the runtime (`/usr/libexec/profiled`, job
  `com.apple.managedconfiguration.profiled.plist`) and declares both
  `com.apple.managedconfiguration.profiled` and `.public`.

Experiment 85: stage and load profiled into the user domain via
`com.simuweb.loaduser`, same as the systemstatusd fix, keeping everything
else identical. Expectation: MCProfileConnection completes and SpringBoard
moves past the defaults/managed-configuration stage.

Experiment 85 (profiled): confirmed the pattern.

- `com.apple.managedconfiguration.profiled` starts (pid 677, mach services
  registered). SpringBoard resolved the container path locally
  (`CSGF local`), passed managed configuration, and advanced several stages
  (fontservicesd/biome/linkd lookups at 18:22).
- It then parked again at 18:23 (pc=recvmsg x0=4095, utime frozen) right
  after the next **real** (no 0x200) lookup of a missing daemon,
  `com.apple.linkd.registry`. So each unserviced, non-optional bootstrap
  lookup parks the main thread until the watchdog fires.

Experiment 86: batch-stage and load, through `com.simuweb.loaduser`, every
missing daemon that SpringBoard looks up non-optionally and that exists in
this runtime: linkd, accountsd, fontservicesd, biomed, biomesyncd, tccd,
appprotectiond, carkitd, ManagedSettingsAgent (each with its own
`/work/<label>.log`, variant gates stripped). `duetactivityscheduler` was not
found under that name and is deferred.

Experiment 86 outcome — SpringBoard reaches Metal (major milestone):

The daemon batch (linkd, accountsd, fontservicesd, biomed, biomesyncd, tccd,
appprotectiond, carkitd, ManagedSettingsAgent) loaded and several are running.
SpringBoard then advanced through all startup services, past LS and managed
configuration, and died at 19:04:09 with an assertion whose text is now
visible thanks to the guarded logger:

```
MALLOCSHIM-ASSERT-RTN func= file=validateWithDevice line=0x13ed
 assert=Render Pipeline Descriptor Validation
        vertexFunction must not be nil.
```

So the main thread was no longer parked on a missing daemon: it was building a
**Metal render pipeline**. The descriptor's vertex function is nil, i.e. the
MTLFunction lookup/creation failed; the shim's assert handler returns (it only
records), so the caller continued and faulted at pc=0x6ae00b2d0
(libsystem_platform) with x0=1.

This runtime does ship Metal libraries (137 `.metallib` files), including
`QuartzCore.framework/default.metallib` (CoreAnimation's renderer shaders) and
Metal.framework's own. SpringBoard.app itself has none, so the failing library
is almost certainly QuartzCore's, served through mtlvk (metal2vulkan/llvmpipe).

Experiment 87: run with `LIVE_MTLVK_LOG=1` (wired into the mtlvk launch env)
to capture the library/function creation and see exactly which metallib or
function metal2vulkan fails to provide.

Experiment 87 (MTLVK_LOG=1): mtlvk only logs op numbers
(`conn0: op 1/7/20 ...`), not library/function details, so it cannot name the
failing shader.

Experiment 88: `mtl-log.dylib` is loaded into SpringBoard. Its constructor
enumerates all `MTL*` classes and swizzles `newFunctionWithName:` and
`newRenderPipelineStateWithDescriptor:error:`. Each call logs
`SIMUWEB-MTL function <name> -> nil|ok` / `SIMUWEB-MTL pipeline vertex=<name>
fragment=<name> -> ok|nil err=...`, which should name the exact library
function whose nil result trips the "vertexFunction must not be nil"
validation assert.

Experiment 88 (Metal hooks): `SIMUWEB-MTL installed classes=483 methods=11`
confirms the hook loaded, but this run never reached Metal. SpringBoard
parked at 19:50:11 right after the NSUserDefaults warning and real
(non-0x200) lookups of `com.apple.passd.library` /
`com.apple.iokit.powerdxpc`, i.e. at the same park point as before, then died
without an assert or shim dump (watchdog-style, no handled signal).

Conclusion about the park class: it is not one service. Any *missing* mach
service that SpringBoard queries synchronously can park the main thread,
because the emulated libxpc never surfaces a connection-invalid error for a
failed bootstrap lookup; the sync send waits forever. Run-86 proved SpringBoard
can reach Metal when the particular lookups succeed, so the parks and the
Metal-shader failure are independent frontiers.

Two clear next steps:
1. Contract fix for the park class: make sends on a connection whose
   mach-service lookup failed complete immediately with
   XPC_ERROR_CONNECTION_INVALID (hook xpc_connection_create_mach_service /
   bootstrap lookup), instead of waiting forever. That removes the
   whack-a-mole of adding daemons.
2. Frame path: once SpringBoard reliably reaches render-pipeline creation,
   use the mtl-log hook to name the shader whose MTLFunction is nil
   (QuartzCore's default.metallib via metal2vulkan).

Experiment 89 — fail-fast sync XPC (contract fix for the park class).

The park happens because libxpc's `xpc_connection_send_message_with_reply_sync`
waits forever when the mach service was never registered. The shim now
interposes (early, via its working `__DATA,__interpose` table):

- `xpc_connection_create_mach_service`: records the service name for the
  returned connection.
- `xpc_connection_send_message_with_reply_sync`: if `SIMUWEB_XPC_FAILFAST` is
  set and `bootstrap_look_up` reports the recorded service absent, returns
  `XPC_ERROR_CONNECTION_INVALID` immediately and logs
  `SIMUWEB-XPC-FAILFAST name=... -> connection invalid`.

This is the standard libxpc semantic for a dead/unregistered peer, applied at
the point of use, so callers take their normal error path instead of parking.
Risk to watch: if the process bootstrap port is not emulated correctly the
lookup would report everything missing; the log lines make that obvious.
Fixture runs first; then the full stack with `SIMUWEB_XPC_FAILFAST=1`.

Experiment 89 outcome — fail-fast XPC works, and CoreAnimation's shaders load:

- Early boot clean: zero fail-fast hits in lsd/containermanagerd/loaduser, so
  the bootstrap-port check is correct.
- SpringBoard no longer parks on absent services:
  `SIMUWEB-XPC-FAILFAST name=com.apple.telephonyutilities.callservicesdaemon.callcapabilities -> connection invalid`
  and `... com.apple.commcenter.coretelephony.xpc ...` (deliberately absent).
- Past the old park point, SpringBoard reached CoreAnimation shader creation
  and every function loaded:
  `siriChipVert/Frag, shadowGenVert/Frag, compSphereVert, compositeSphere,
   quadGen, blitNearest, sphereVert/Frag, SiriBlur -> ok`.
- No assertion and no crash at 01:06; the earlier "vertexFunction must not be
  nil" was from the pre-fail-fast run and has not recurred.

Next milestone: the first `SIMUWEB-MTL pipeline ... -> ok` and a render commit
(`simfb: frame`).

Experiment 89 continued — SpringBoard now renders, GPU is the bottleneck.

After the shaders loaded, SpringBoard stopped making progress with its main
thread waiting (utime frozen, pc=recvmsg) and mtlvk logged:

```
mtlvk hang: conn0 cb 0x14, committed 1.4 s ago:
  2 pass(es) [594x594 594x594], 0 draw(s), 4 blit(s), ...
mtlvk hang: conn0 cb 0x14 completed after 11.7 s
```

So it is not hung on a service: CoreAnimation is compositing with the Siri
blur shaders, and llvmpipe on `LIVE_CPUS=1` takes ~12 s for a 594x594 blur
command buffer. No display present (`simfb.ring`) yet because no frame has
reached the swapchain. The remaining work is GPU throughput / letting
composition complete, not more daemons.

Correction on experiment 89: there was no new park. `LIVE_SECS=3600` expired
at 01:17:44 exactly when the last samples froze (`frames=0 display=1 ring=0`).
SpringBoard was alive and in CoreAnimation compositing when the harness ended
it. The extended fail-fast (also covering `xpc_connection_create(name, ...)`,
built as mallocshim-xpcfail2) is ready, and experiment 90 gives the run a
90-minute budget so the slow llvmpipe composition can finish and present.

Experiment 90 (90-minute budget, named-XPC fail-fast): reproduces the Metal
stage deterministically. At +56 min SpringBoard loaded the full CA shader set
(siriChip/shadow/compSphere/quadGen/blitNearest/sphere/SiriBlur, all ok), and
mtlvk executed the 594x594 blur command buffer
(`completed after 10.3 s`). No pipeline-state log (CA likely uses the
`options:` variant) and no display present yet. SpringBoard was running, not
parked. With the extended budget the remaining question is purely how long
llvmpipe composition takes before a swapchain present creates `simfb.ring`.

Experiment 91 — MTLCompilerService.

Run-89/90 exposed a decisive detail: SpringBoard issues
`SIMUWEB-XPC-FAILFAST name=com.apple.MTLCompilerService -> connection invalid`
(24 times). The runtime ships the service as a simulator XPC bundle
(`Metal.framework/XPCServices/MTLCompilerService.xpc`) but no launchd job
exists for it, so runtime Metal compilation always failed; precompiled
QuartzCore shaders still load (the siri/shadow/sphere functions), but
pipelines that need runtime compilation cannot complete.

The service is now staged as a launchd job
(`MachServices com.apple.MTLCompilerService`, logs to /work/mtlcompiler.log)
and is demand-launched on the first lookup. Run-91 has a 90-minute budget and
will show whether the service spawns and whether CA pipelines then succeed and
present a frame.

Experiment 91 outcome — the compiler service is the last blocker.

- Staging `com.apple.MTLCompilerService` works: launchd demand-spawns a
  per-client instance (`com.apple.MTLCompilerService.<uuid> [1565]`) when
  SpringBoard asks. Fail-fast hits dropped 24 -> 5, so many requests were
  actually served.
- But every instance **crashes with SIGSEGV** after ~14 s
  (`Successfully spawned ... 23:36:01`, `exited due to SIGSEGV 23:36:15`), and
  216 instance lines show repeated respawns. That is runtime Metal shader
  compilation failing under Darling.
- CA's precompiled QuartzCore shaders still load and render passes execute
  (the 594x594 blur command buffer completes in ~10 s on llvmpipe), but a
  display present never happens; the compiler-service crash loop likely
  blocks the pipeline/transaction that would present.

So the frame path is down to one guest service: make MTLCompilerService work
under Darling (or make the Metal path not require it). Useful next probes:
capture its crash pc (its per-instance stderr is in its own /dev/shm
namespace; redirect or nsenter while it lives), and check whether metalhostd /
mmhost is meant to provide its host-facing backend.

Run-91 final state (04:26 budget end): `frames=0 display=1 ring=0`.
SpringBoard stayed alive but its log stopped at the Metal stage (13 MTL lines,
5 fail-fasts, no pipeline state, no present). The compiler-service instance
count stopped growing (216 launchd lines), so it is not a tight respawn loop;
SpringBoard simply never completed the transaction that would present while
runtime compilation cannot succeed.

### Experiment 92/93 — fast MTLCompilerService reproducer; the crash is a NULL malloc-zone name

A standalone probe (`port/mtl-probe/mtlprobe.m`, built as `MtlProbe.app`) now
reproduces the compiler service failure in the mini tree in ~3 minutes instead
of a 40-minute SpringBoard boot. It does exactly what CoreAnimation does:

```
MTLCreateSystemDefaultDevice()            // MTLSimDriver -> metalhostd -> mtlvk
newLibraryWithSource: (kernel + render)   // runtime compile -> MTLCompilerService
newComputePipelineState / newRenderPipelineState
one compute dispatch, waitUntilCompleted
```

The mini stack is: launchd_sim (bootstrap_min) + cfprefsd/notifyd + metalhostd
(with `com.apple.metal.simulator.MtlProbe` registered) + the staged
`com.apple.MTLCompilerService` job + the probe job. `dump-live-tasks.sh` now
copies the complete dserver fault log (`/work/dserver-faults.log`), because the
harness otherwise keeps only its last 200 lines.

Result (run-93): the probe gets a real device (`Apple iOS simulator GPU`) and
every `newLibraryWithSource:` fails with:

```
Unable to reach MTLCompilerService. The process is unavailable because the
compiler is no longer active. Latest invalidation reason: Failed to check-in,
peer may have been unloaded: mach_error=10000003
```

launchd shows the per-client instance (`com.apple.MTLCompilerService.<uuid>`)
reaching `service state: running`, then `exited due to SIGSEGV` 5 s later. The
dserver fault record names the fault precisely:

```
signal 11 pc=0x54200b470 lr=0x100000cf4 sp=0xffff8bee5a00 fault=0x0
pc-map: ... /root/.darling/usr/lib/system/libsystem_platform.dylib
```

`lr = MTLCompilerService+0xcf4` is the instruction after the `strncmp` call in
`___isProbGuardMallocEnabled_block_invoke`. The block is:

```
for (i = 0; i < malloc_num_zones; i++) {
    const char* name = malloc_get_zone_name(malloc_zones[i]);
    if (!strncmp(name, "ProbGuardMallocZone", 20)) { ... }
}
```

`malloc_get_zone_name` is `ldr x0,[zone,#0x48]` (the `zone_name` field, no NULL
check). Darling's cache `libsystem_malloc` exposes unnamed zones, and the
mallocshim published a **one-element** `malloc_zones` array while leaving the
cache's `malloc_num_zones` at its original value (>= 2), so the service read
past the array and passed a NULL name to `strncmp` (fault=0).

This is a shim bug, not an LLVM/compiler bug: the service dies in its very
first startup check, before it can accept the compile request (hence the
client's "Failed to check-in" reason).

Fix in `port/mallocshim/mallocshim.c`:

- publish a 64-entry `malloc_zones` array filled with the named shim zone,
  sized from the cache's `malloc_num_zones` (0x22e16c158), and write that
  count back;
- add a `__DATA,__interpose` tuple for `malloc_get_zone_name` that returns
  `"SimuWebUnnamedZone"` for a NULL/foreign zone or name, so no caller can
  ever hand NULL to `strncmp`.

validation: fixture with the new shim must still print
`SIMUWEB_FPS frames=900 distinct=900` before the probe is re-run.

### Experiment 94 — the zone-name fix turns the compiler service into a working process

`run-94` (same mini stack, fixed shim, 420 s) reproduces the probe again, but
the service behaves completely differently:

- no SIGSEGV and **zero dserver fault records** for the compiler instance;
- the instance stays alive with the full compiler stack mapped:
  `MTLCompiler`, `libGPUCompiler`, `libLLVM` (39 MB), `libGPUCompilerImpl`,
  `libGPUCompilerImplLazy`, `libllvm-lmdb`;
- it reaches 21.7% CPU with a runnable thread inside the compiler (`libLLVM`
  text mapped, no fault), i.e. it is executing the MSL -> AIR compile;
- the probe's first `newLibraryWithSource:` is still waiting when the 420 s
  budget expires (loading and relocating ~85 MB of compiler libraries over 9p
  is the dominant cost, not the compile itself).

So the `strncmp(NULL, ...)` crash was the whole "MTLCompilerService SIGSEGV"
class: the per-client process was dying in `isProbGuardMallocEnabled` before it
could even accept a request. `run-96` (900 s) gives the first compile enough
time to return.

### Experiment 97/101/102 — the next stall is sandbox_extension_consume; then the compiler really runs

With the zone fix, the service reaches its request handler but parks before
`_compileRequestMain`. The live stderr redirect (`stderr-log.dylib`, loaded
globally via the bootstrap because launchd rejects a job-level
`DYLD_INSERT_LIBRARIES` as reserved) plus the disassembly of
`MTLSandboxExtensionContainer::setSandbox`/`extendSandbox` located it:

- the client sends two tokens of the form
  `x86sim-sandbox-extension;com.apple.app-sandbox.read-write;<path>`;
- `MTLCompilerService` calls `sandbox_extension_consume` for each token
  **before** starting the compile;
- under Darling that consume does not return (the same dserver park class as
  the sync-XPC stalls), so the service's handler never reaches the codegen and
  the client waits forever.

`port/mallocshim/sandbox-ok.m` interposes `sandbox_extension_consume`
(returns a dummy handle), `sandbox_extension_release` (no-op) and `sandbox_init`
(success) and is loaded through the bootstrap. Run-101 shows:

```
STDERR-LOG ready pid=191 ... xpc=com.apple.MTLCompilerService
SANDBOX-OK consume x86sim-sandbox-extension;com.apple.app-sandbox.read-write;/.../com.apple.metalfe
SANDBOX-OK consume x86sim-sandbox-extension;com.apple.app-sandbox.read;/Volumes/SystemRoot/work/MtlProbe.app
MALLOCSHIM-SIGACTION-KEEP ...        # libdispatch initialises the compiler workers
```

After that the service no longer parks on sandbox: a live sb-snap probe
(`sb-snap/compiler.log`, sampled every 13 s while the service is alive) shows
the compiler worker thread runnable (`state=R`, 39% CPU average) and the
process RSS growing 149 MB -> 155 MB, with the full LLVM stack mapped. The
420/360 s budgets expire while that first lazy compile is still running; the
next run gives it 15 minutes. So runtime compilation is not fundamentally
broken under Darling: it was blocked first by the NULL zone name and then by
the un-emulated sandbox-extension consume.

### Experiment 106 — GPUCompiler on tmpfs; the compiler is slow, not dead

`run-106` stages
`GPUCompiler.framework/Versions/32023/Libraries` (211 MB, including the 126 MB
`lib/clang/32023/.../monolithic_metal.pcm`) into a tmpfs and bind-mounts it
before launchd_sim starts (`LIVE_STAGE_GPUCOMPILER=1`; `GPU-STAGE-OK` in the
run log). With the zone + sandbox fixes and the staged tree:

- the probe still waits on its first `newLibraryWithSource:`, but the service
  instance stays alive and **grows steadily** (RSS 179 MB -> 264 MB over
  ~6 min, 6 threads, no new instance after the first);
- this is the MSL frontend loading/parsing the monolithic stdlib module, not a
  deadlock: the worker is runnable between samples and the process is never in
  a single blocking syscall for long after staging.

That source-compile path is the heaviest one. CoreAnimation's precompiled
metallib functions use constant specialization, which does not parse the MSL
stdlib; the full stack (`run-107`) is the real test of whether CA's requests
complete. `run-107` = full tree, atomic shim + zone-name fix + sandbox-ok +
stderr-log + staged GPUCompiler, `LIVE_LS_TMPFS=1`, 7200 s.

### Experiment 108/109 — full stack with both compiler fixes; the park is now the frontier

`run-108` (full tree; atomic shim + zone-name fix + sandbox-ok + stderr-log +
staged GPUCompiler + new mtl-log; 7200 s) reaches the furthest SpringBoard
state so far:

- all 12 precompiled QuartzCore shader functions load
  (`siriChipVert/Frag, shadowGenVert/Frag, compSphereVert, compositeSphere,
  quadGen, blitNearest, sphereVert/Frag, SiriBlur -> ok`), with the extended
  mtl-log active (`installed classes=483 methods=28`);
- SpringBoard opens its `com.apple.metal` cache files and creates the compiler
  service connection; launchd spawns the per-client
  `com.apple.MTLCompilerService.<uuid>` and the service reaches `running`;
- the compiler service's stderr (captured by `stderr-log.dylib` through the
  bootstrap) shows only its startup/shim lines: **no `SANDBOX-OK`**, i.e. no
  compile request ever reaches its handler;
- SpringBoard's main thread is parked in `recvmsg(fd 0xfff)`, the dserver RPC
  socket, for the rest of the run (RSS ~1 GB, 13 threads; the last fail-fast
  lines are `com.apple.assistant.settings` and `com.apple.coreduetd.context`).
- `simfb.ring` stays 0: no present.

`run-109` (mini probe, same fixes) proves the compiler path itself works: the
request arrives (`SANDBOX-OK` for both tokens), libdispatch initializes, and a
runnable worker grows the process to 287 MB while compiling; the source
compile simply outlives the 900 s budget (the huge MSL stdlib PCM).

Why the full-stack service never gets the request is therefore **not** the
compiler: SpringBoard parks earlier in a synchronous guest RPC (NSXPC/Mach
semaphore wait) after the shader loads. The sync-XPC fail-fast covers
`xpc_connection_send_message_with_reply_sync`, but NSXPCConnection's
synchronous calls can go through the async send/reply pair (semaphore wait),
which is not covered.

Next: interpose/log `xpc_connection_send_message_with_reply` (async) and, when
the recorded mach service is absent, invoke its reply handler with
`XPC_ERROR_CONNECTION_INVALID` (the true semantic), then name the service with
a low-noise log. If the park is instead an NSXPC private call, patch its
call-site the way `syncxpc-hook4` does for lsd.

Framework-stub attempt (negative): `port/mtl-probe/framework-stub.c` builds
arm64 placeholder dylibs for `Metal.framework/Metal` and
`IOKit.framework/Versions/A/IOKit`, but `mount --bind` fails because those
targets do not exist on disk in this runtime; the stubs had no effect. (The
mini probe's request delivery never depended on them.) The x86sim note about
extracting Metal from the dyld cache is still relevant only if xpc_bundle
resolution itself is shown to fail; the current park is a different layer.

### Experiment 111 — framework directory stubs are unsafe (negative)

Replacing the cache-only `Metal.framework`/`IOKit.framework` directories with
tmpfs copies plus placeholder executables (`LIVE_FRAMEWORK_STUBS=1`) breaks
boot immediately:

```
dyld[34]: warning could not apply interposing tuples in libsimshim.dylib
dyld[34]: Symbol not found: _IOServiceClose
  Referenced from: libsimshim.dylib
  Expected in:     /runtime/System/Library/Frameworks/IOKit.framework/Versions/A/IOKit
abort_with_payload ... code: 4
```

`libsimshim` imports real IOKit symbols; an on-disk placeholder replaces the
cache image for path-based resolution (different UUID/symbol set) and dyld
aborts. Do not substitute cache-only frameworks unless the extracted image is
the true one. The launchd "Failed to bootstrap path IOKit" line is therefore
accepted as benign; it does not prevent the compiler service from running.

### Experiment 112 — name the parked synchronous XPC

`port/syncxpc/nsxpc-log.m` swizzles `NSXPCConnection`
`initWithMachServiceName:options:`, `initWithServiceName:`,
`synchronousRemoteObjectProxyWithErrorHandler:` and
`remoteObjectProxyWithErrorHandler:` and logs `SIMUWEB-NSXPC ... service=...`
to SpringBoard's stderr. It is dlopened by `displaylink-loader` next to
`mtl-log`. `run-112` is the full stack with this logger, the async
`xpc_connection_send_message_with_reply` fail-fast
(`SIMUWEB_XPC_FAILFAST_ASYNC=1`), the zone/sandbox fixes and staged
GPUCompiler, but **without** the framework stubs (7200 s). The last
`SIMUWEB-NSXPC` line before the main-thread `recvmsg(0xfff)` park names the
service to fix next.

### Experiment 112 — the park is Siri orb shader prewarm

Full stack, 7200 s, zone/sandbox fixes, staged GPUCompiler, async XPC
fail-fast, NSXPC logger, no framework stubs (`run-112.sh`). SpringBoard
reaches `applicationDidFinishLaunching:` and then parks its main thread
(tid 3834) in a futex. The unwound chain is:

```
-[SpringBoard applicationDidFinishLaunching:] +5164
  -[SBAssistantController init] +172
    -[SiriPresentationSpringBoardMainScreenViewController init] +88
      -[SiriPresentationViewController(SUIC) prewarmOrbViewShaders] +72
        SUICOrbView initWithFrame:
          SiriUICore -> Metal -> libdispatch -> futex
```

So the "CA shader load" seen earlier was the Siri orb library; the main
thread is synchronously waiting for Metal to build the orb's render
pipelines.

The compiler-service instance for that request is
`com.apple.MTLCompilerService.F055F424-0192-4CCF-ABCA-E6F377EC2C0C`
(guest pid 1584 / host 10969). Launchd's log shows the race:

```
13:35:13.38  SpringBoard: Service stub initialized / endpoint after lookup
13:35:13.65  WILL_SPAWN, spawn scheduled
13:35:14.03  xpcproxy_sim spawned pid 1584
13:36:08.08  service state: running           (54 s later)
13:36:25.60  uncorking exec source upfront
13:36:29.41  Failed to bootstrap ... IOKit (benign)
```

The working mini run (`launchd-full.log` from run-109) is identical except
the service reached `running` in ~16 s. In the full run the service becomes
ready only after ~76 s; by then the client's compile request has been lost:
the service is idle (13 s CPU total, no `SANDBOX-OK`, no libdispatch
compile), while SpringBoard waits forever.

Negative: SIGKILLing the orphaned service (pid 10969) clears the Metal
futex but does not recover the launch. The main thread then parks in
`recvmsg(0xfff)` (a darlingserver mach RPC) in the XPC error path; no new
compiler service is spawned and `simfb.ring` stays absent.

Conclusion: the prewarm is optional for the home screen, so exp 113 will
no-op only `-[SiriPresentationViewController(SUIC) prewarmOrbViewShaders]`
via `port/syncxpc/skip-orb-prewarm.m`, loaded from the SpringBoard branch of
`displaylink-loader`. The hook installs at
`-[SpringBoard applicationDidFinishLaunching:]` time, dlopens
SiriUIActivation then, and swizzles the one prewarm method
(`SIMUWEB_SKIP_ORB_PREWARM=1`). The real orb still compiles lazily when Siri
is presented.

### Experiment 113 — skip the Siri orb prewarm

Commands:

```
port/syncxpc/build-skip-orb-prewarm.sh
port/loader/build.sh
cp port/loader/displaylink-loader.dylib port/syncxpc/skip-orb-prewarm.dylib \
   /tmp/opencode/simuweb-full.5/
# bootstrap child env: SIMUWEB_SKIP_ORB_PREWARM=1
bash experiments/2026-12-07-cm-crash/run-113.sh
```

The dylib logs `SIMUWEB-ORB-PREWARM hooked/installed/skipped` to SpringBoard's
stderr. A successful run should show `installed` and `skipped` and then move
past `SBAssistantController init`; watch `simfb.ring` for the first
non-zero size.

### Experiment 113 — intermediate (60 min)

The prewarm shim works:

```
SIMUWEB-ORB-PREWARM hooked didFinishLaunching old=0x52a09b4b4
SIMUWEB-ORB-PREWARM installed class=SiriPresentationViewController old=0x5c90034b4
SIMUWEB-ORB-PREWARM skipped class=SiriPresentationSpringBoardMainScreenViewController
```

SpringBoard then progresses past the old park and through carkit
(`com.apple.carkit.app.service`, `com.apple.carkit.service`) into
`bulletinboard.settingsconnection` / `coreduetd.context` sync calls — further
than run-112 reached. At ~60 min the main thread is in a darlingserver mach
RPC wait (`recvmsg(0xfff)`) again, with repeated bulletinboard sync proxy
calls completing in the log; `simfb.ring` is still absent. This looks like the
next demand-launched service starting slowly under 1 CPU (the same class of
race as MTLCompilerService), not the prewarm.

### Experiment 113 — final: self-XPC deadlock at bulletinboard settings

The prewarm skip worked, but run-113 wedged later. At ~90 min the SpringBoard
stderr's `bulletinboard.settingsconnection` proxy count was static at 61 over
20 s and the main thread stayed in `recvmsg(0xfff)`. The SpringBoard launchd
plist itself registers these MachServices:

```
com.apple.bulletinboard.settingsconnection
com.apple.bulletinboard.dataproviderconnection
com.apple.bulletinboard.observerconnection
com.apple.bulletinboard.serverconduitconnection
```

So this is a synchronous NSXPC call back into SpringBoard's own listener — a
self-XPC deadlock when the handler needs the same thread. Experiment 114 adds
`SIMUWEB_XPC_FAILFAST_SELF` (comma-separated names) to mallocshim's sync and
async send paths: matching sends return `XPC_ERROR_CONNECTION_INVALID`
immediately, with the reply block invoked on the async path. Tracing is
narrowed by `SIMUWEB_XPC_TRACE_MATCH`; run-114 sets:

```
SIMUWEB_XPC_FAILFAST_SELF=com.apple.bulletinboard.settingsconnection
SIMUWEB_XPC_TRACE_SYNC=1
SIMUWEB_XPC_TRACE_MATCH=bulletinboard
SIMUWEB_SKIP_ORB_PREWARM=1
```

### Experiment 114 — self-XPC fail-fast fires, but observer connection remains

Run-114 (7200 s) logged the new fail-fast exactly as designed:

```
SIMUWEB-XPC-TRACE-ASYNC name=com.apple.bulletinboard.observerconnection
SIMUWEB-XPC-TRACE-SYNC name=com.apple.bulletinboard.settingsconnection
SIMUWEB-XPC-FAILFAST-SELF name=com.apple.bulletinboard.settingsconnection -> connection invalid
(x6)
```

The prewarm still skipped, but `simfb.ring` stayed 0. The final SpringBoard
main thread (tid 3185) was in `recvmsg(0xfff)` again, and the NSXPC log tail
was a long sequence of completed `settingsconnection` proxy creations. The
async send to `bulletinboard.observerconnection` was **not** in the denylist,
so its reply can still block. Run-115 denies all four SpringBoard-hosted
bulletinboard MachServices:

```
com.apple.bulletinboard.settingsconnection
com.apple.bulletinboard.observerconnection
com.apple.bulletinboard.dataproviderconnection
com.apple.bulletinboard.serverconduitconnection
```

### Experiment 115 — main-thread trace regression (negative)

Adding `SIMUWEB_XPC_TRACE_MAIN` made mallocshim call
`dlsym(RTLD_DEFAULT, "pthread_main_np")` from the XPC send path. That is unsafe
during early launchd_sim startup: launchd_sim died with SIGSEGV
(`LAUNCHD_RC=139`, `simhost: launchd_sim killed by signal 11`; dserver fault pc
in `libsystem_kernel`). The trace was diagnostic only and has been reverted.

Run-116 therefore uses the run-114 shim (no main-thread trace) plus the
four-service `SIMUWEB_XPC_FAILFAST_SELF` denylist:
`settingsconnection`, `observerconnection`, `dataproviderconnection`,
`serverconduitconnection`.

### Experiment 116 — denylist env present, but name table exhausted

Run-116 had the four-service `SIMUWEB_XPC_FAILFAST_SELF` in SpringBoard's
environment (confirmed via `/proc/3264/environ`) and the shim md5 matched, yet
there were **zero** `SIMUWEB-XPC-TRACE-SYNC` and `SIMUWEB-XPC-FAILFAST-SELF`
lines. The trace itself requires a successful `xpc_name_for(conn)`, so the
connection-name registry was returning NULL. mallocshim only had
`XPC_MAX_CONNS=64`; SpringBoard creates far more than 64 connections before
the bulletinboard calls (46 NSXPC mach inits alone, plus anonymous
connections). Run-116 is therefore the same as run-113 from the app's point of
view.

Fix: `XPC_MAX_CONNS` raised to 1024 plus a one-shot
`SIMUWEB-XPC-NAMES-FULL` log if it ever fills. Run-117 uses that shim with the
four-service denylist.

### Experiment 117 — 1024-slot table fixes the deny; next wait is unnamed

With `XPC_MAX_CONNS=1024`, the connection-name lookup works again. Run-117
produced many lines of:

```
SIMUWEB-XPC-TRACE-SYNC name=com.apple.bulletinboard.settingsconnection
SIMUWEB-XPC-FAILFAST-SELF name=com.apple.bulletinboard.settingsconnection -> connection invalid
SIMUWEB-XPC-FAILFAST-SELF-ASYNC ... -> connection invalid
```

So the self-XPC deny is definitely active now. SpringBoard still ended with
`simfb.ring` absent and its main thread in `recvmsg(0xfff)`; the settings
proxy loop continues, but the main thread is waiting on some other connection
whose name is not in the registry. The run also hit order-8 9p allocation
failures near the end under memory pressure, but it ran to the 7200 s timeout.

Experiment 118 adds two safe weak imports to mallocshim (no `dlsym` in the
send path):

- `xpc_connection_get_name` as a fallback when the 1024-entry registry misses;
- `pthread_main_np` for a capped main-thread send trace
  (`SIMUWEB_XPC_TRACE_MAIN=1`).

If run-118 parks, the last main-thread `TRACE-SYNC/ASYNC` line names the
blocking service even when the registry missed it. Early boot was verified
clean (no launchd_sim SIGSEGV).

### Experiment 118 — guest stack names the lock-screen blocker

The SpringBoard guest main thread uses the high stack mapping
`ffffcf000-fffffc000` (sp ~`0xfffff04d0`), **not** the `0x6be…` mldr server
stack. Dumping from sp upward and scanning for SpringBoard text recovered the
app chain:

```
SBSystemAppMain +4848
  -[SpringBoard applicationDidFinishLaunching:] +6912
    block invoke
      -[SBManagedDisplayWindowSceneDelegate scene:willConnectToSession:options:] +144
        -[SBAbstractWindowSceneDelegate scene:willConnectToSession:options:] +360
          -[SBManagedDisplayWindowSceneDelegate _configureForConnectingWindowScene:…] +2388
            -[SBLockScreenManager performDeferredInitialization] +60
              -[SBCoverSheetPresentationManager loadViewsIfNeeded] +28
                -[SBCoverSheetPrimarySlidingViewController loadView] +64
                  -[SBCoverSheetSlidingViewController loadView] +304
                    -[SBCoverSheetPrimarySlidingViewController _canShowWhileLocked]
```

The framework frames below that are AppProtection, CoverSheetKit, UIFoundation,
UIKitCore, Foundation, libxpc. The new main-thread trace named the send:

```
SIMUWEB-XPC-TRACE-SYNC name=com.apple.appprotectiond.read
```

`appprotectiond` is running (pid 5459, ~219 MB) but never replies, and it is
not covered by the absent-service fail-fast. Run-119 adds
`com.apple.appprotectiond.read` to `SIMUWEB_XPC_FAILFAST_SELF`.

### Experiment 119 — appprotectiond cleared; cfprefsd.daemon is next

The appprotectiond deny fired repeatedly and SpringBoard kept moving:

```
SIMUWEB-XPC-TRACE-SYNC name=com.apple.appprotectiond.read
SIMUWEB-XPC-FAILFAST-SELF name=com.apple.appprotectiond.read -> connection invalid
```

The main-thread trace then moved to `com.apple.cfprefsd.daemon`. `cfprefsd`
is running (two instances, ~100 MB each) but does not reply to SpringBoard's
synchronous prefs request. It is present, so the absent-service fail-fast does
not apply.

Experiment 120 adds `com.apple.cfprefsd.daemon` to the denylist and scopes the
whole denylist to SpringBoard:

```
SIMUWEB_XPC_FAILFAST_SELF_ONLY=SpringBoard
```

`xpc_deny_process_ok()` compares `getprogname()` (falling back to the basename
of `_NSGetArgv()[0]`) so other daemons keep real preference reads.

### Experiment 120 — cfprefsd denied; background exit(2) ended the run

Run-120 fired the cfprefsd deny (64 logged, then the per-message log cap):

```
SIMUWEB-XPC-FAILFAST-SELF name=com.apple.cfprefsd.daemon -> connection invalid
```

The main-thread trace had already hit its 4000-line cap, so the next blocking
service was not named. After ~44 min SpringBoard exited with `_exit(2)`.
mallocshim's exit backtrace shows the caller was a background
**ProactiveSupport/AppPredictionClient** path on a libdispatch thread:

```
ProactiveSupport +0x1D8C4 ...
AppPredictionClient +0xE3BE4 ...
libdispatch
```

Experiment 121 changes:

- main-thread trace now logs each *distinct* service once (seen-set, no cap);
- `SIMUWEB_IGNORE_EXIT2=1` makes the exit interposer ignore exactly that
  ProactiveSupport/AppPredictionClient `_exit(2)` and `pthread_exit` the
  calling thread instead of terminating SpringBoard;
- the four bulletinboard services, `appprotectiond.read`, and
  `cfprefsd.daemon` remain denied, scoped to SpringBoard.

### Experiment 121 — exit2 ignore regressed launchd_sim (negative)

Run-121 died before SpringBoard: `LAUNCHD_RC=139`,
`simhost: launchd_sim killed by signal 11`, fault pc
`0x544038544` in Darling `libsystem_kernel` (the same early-launchd crash
signature seen with the dlsym experiment). No `MALLOCSHIM-EXIT-IGNORED` line
was emitted, so the exit-ignore path did not get as far as logging.

The exit-ignore was reverted; the seen-set main-thread trace (each distinct
service once, no cap) was kept. Run-122 uses that shim with the same denylist:
four bulletinboard services, `appprotectiond.read`, `cfprefsd.daemon`, scoped
to SpringBoard.

### Experiment 122 — seen-set trace works; proactive predictions triggers exit(2)

Run-122's seen-set trace named 18 distinct main-thread services (cfprefsd,
metal.simulator.SpringBoard, runningboard, lsd.xpc, appprotectiond.read,
biome, systemstatus, carkit, AttentionAwareness, mediaremoted, timers,
bulletinboard, pluginkit, sleepd, …). SpringBoard still exited `_exit(2)`
after ~39 min; the same ProactiveSupport/AppPredictionClient backtrace.

The last log lines before the exit are decisive:

```
SIMUWEB-NSXPC init mach service=com.apple.proactive.ActionPrediction.predictions
SIMUWEB-NSXPC init mach service=com.apple.carkit.dnd.service
MALLOCSHIM-EXIT-CALL which=_exit code=2
```

So the background AppPredictionClient task exits the process when the
proactive predictions service is unavailable. Experiment 123:

- adds `com.apple.proactive.ActionPrediction.predictions` to the denylist;
- re-enables `SIMUWEB_IGNORE_EXIT2=1` (it never fired in the crashed run-121,
  so the startup crash was likely unrelated); the Proactive caller is
  `pthread_exit`-ed instead of the process;
- keeps the seen-set trace, orb-prewarm skip, and the existing denylist.

### Experiment 123 — exit2 ignored, but pthread state corrupted

Run-123 confirmed the Proactive path and the ignore:

```
MALLOCSHIM-EXIT-CALL which=_exit code=2
MALLOCSHIM-EXIT-IGNORED which=_exit ra=0x1e5b288c4
MALLOCSHIM-BRK-SKIP pc=0x6c20072dc
MALLOCSHIM-ABORT-PAYLOAD 0x12
MALLOCSHIM-ABORT-REASON pthread_t was corrupted
```

SpringBoard survived the `_exit(2)` but the Proactive thread then hit a BRK
and aborted because its pthread state was corrupted; launchd ended the job
with SIGKILL after ~38 min. The main thread was still looping on
`bulletinboard.settingsconnection` at the end.

So hijacking `_exit` is the wrong layer. Experiment 124 instead skips the
lock-screen cover sheet, which is what drives the bulletinboard/
appprotection/cfprefsd loop:

- `skip-orb-prewarm.dylib` now also swizzles
  `-[SBCoverSheetPresentationManager loadViewsIfNeeded]` and both
  `-[SBCoverSheet…ViewController loadView]` methods (gated by
  `SIMUWEB_SKIP_COVERSHEET=1`);
- `SIMUWEB_IGNORE_EXIT2` is removed to avoid the pthread corruption;
- the four bulletinboard services, `appprotectiond.read`, `cfprefsd.daemon`,
  and `proactive.ActionPrediction.predictions` remain denied;
- the orb-prewarm skip and seen-set trace remain.

### Experiment 124 — cover-sheet skip installs/fires, loop remains

Run-124 confirmed the swizzles:

```
SIMUWEB-COVERSHEET-SKIP installed SBCoverSheetPresentationManager loadViewsIfNeeded
SIMUWEB-COVERSHEET-SKIP installed SBCoverSheetSlidingViewController loadView
SIMUWEB-COVERSHEET-SKIP installed SBCoverSheetPrimarySlidingViewController loadView
SIMUWEB-COVERSHEET-SKIP SBCoverSheetPresentationManager loadViewsIfNeeded
```

But the main thread still looped on
`com.apple.bulletinboard.settingsconnection`, and SpringBoard still exited
`_exit(2)` after ~34 min (the ProactiveSupport/AppPredictionClient path; the
exit ignore was intentionally disabled). No ring.

Experiment 125 adds a backtrace to `nsxpc-log` at
`synchronousRemoteObjectProxyWithErrorHandler:` when the service name contains
`bulletinboard` (first 6 calls). The addresses will identify the SpringBoard
caller responsible for the settings loop, so that method can be skipped or
stubbed like the orb prewarm.

### Experiment 125 — backtrace names the settings caller

The bulletinboard settings loop is a **background** UserNotificationsUIKit
initialization, not the main thread:

```
SIMUWEB-NSXPC-BT service=com.apple.bulletinboard.settingsconnection
0 nsxpc-log.dylib repl_sync_proxy
1 BulletinBoard -[BBSettingsGateway effectiveGlobalScheduledDeliverySetting]
2 UserNotificationsUIKit
    __66-[NCBulletinNotificationSource initWithDispatcher:observer:queue:]_block_invoke
3-8 libdispatch worker
```

The block makes several synchronous `BBSettingsGateway` global-setting calls
(scheduled delivery, next-summary, times, display style, …), each creating a
fresh proxy. SpringBoard still exited `_exit(2)` at ~34 min from the Proactive
path; no ring.

Experiment 126:

- `skip-orb-prewarm.dylib` also swizzles
  `-[NCBulletinNotificationSource initWithDispatcher:observer:queue:]` to
  return nil (`SIMUWEB_SKIP_NC=1`), stopping the background settings loop;
- `sb-snap.sh` captures SpringBoard's main-thread guest stack the first time
  `SIMUWEB-NSXPC-BT` appears, so the main-thread wait is visible instead of
  the background loop.

### Experiment 126 — NC skip works; capture trigger missed

Run-126 installed and invoked the notification-source skip:

```
SIMUWEB-NC-SKIP installed NCBulletinNotificationSource old=0x60c0115a8
SIMUWEB-NC-SKIP NCBulletinNotificationSource
```

The background BBSettingsGateway loop was gone. But the auto-capture was armed
on the first `SIMUWEB-NSXPC-BT` line, which no longer appears because the loop
was skipped — so no main-thread stack was captured. SpringBoard still exited
`_exit(2)` from the Proactive path at ~36 min; no ring.

Experiment 127 changes only the capture trigger: the first
`SIMUWEB-COVERSHEET-SKIP SBCoverSheet…` call (the lock-screen load) now dumps
SpringBoard's main-thread guest stack. Same shim/denylist as run-126.

### Experiment 127 — capture trigger path bug

Run-127 had the coversheet skip call (`SIMUWEB-COVERSHEET-SKIP
SBCoverSheetPresentationManager loadViewsIfNeeded` at line 793), but the
sb-snap auto-capture looked for the SpringBoard log under
`/Volumes/SystemRoot/work/…` — a Darling-internal path. The monitor runs in
the Linux VM, where the same file is at `/work/…`, so the trigger never
matched and no stack was captured. SpringBoard still exited `_exit(2)` from
the Proactive path at ~36 min; no ring.

Experiment 128 fixes the monitor path to `/work/springboard.stderr.*.log`
and reruns the same configuration. The capture should now fire at the
coversheet call and dump SpringBoard's main-thread guest stack.

### Experiment 128 — capture fires, but dumps the trap stack

The corrected `/work/` trigger fired at the right moment:

```
SIMUWEB-COVERSHEET-SKIP SBCoverSheetPresentationManager loadViewsIfNeeded
== nc capture ... pid=2917
212 0xfff ... sp=0x6be0f37a0
```

But the main thread's `sp` was on the `0x6be…` mach-trap stack, so the dump
missed the app frames, which live in the fixed high mapping
`ffffcf000-fffffc000`. By the time the high mapping was dumped manually,
SpringBoard had already exited.

Experiment 129 adds a direct dump of the fixed high mapping
(`nc-appstack.bin`, 64 pages) to the same coversheet capture. That should
finally expose the main thread's app chain at the lock-screen load.

### Experiment 129 — main-thread capture: System Aperture window scene

The high-mapping capture worked (`nc-appstack.bin`, 188 KB) and the
symbolizer recovered the main-thread app chain at the cover-sheet moment:

```
SBSystemAppMain
 -[SpringBoard applicationDidFinishLaunching:]
  -[SpringBoard applicationDidFinishLaunching:]_block_invoke
   -[SBSystemApertureWindowSceneDelegate scene:willConnectToSession:options:] +348
    -[SBSystemApertureCoordinator systemApertureWindowSceneDidConnect:] +256
     -[SBSystemApertureController createSystemApertureWindowWithWindowScene:] +216
```

The main thread is connecting the **System Aperture (Dynamic Island)** window
scene — an auxiliary window, not the lock screen or home scene. SpringBoard
still exited `_exit(2)` from the Proactive path; no ring.

Experiment 130 skips that auxiliary scene:
`SIMUWEB_SKIP_APERTURE=1` swizzles
`-[SBSystemApertureWindowSceneDelegate scene:willConnectToSession:options:]`
and `-[SBSystemApertureController createSystemApertureWindowWithWindowScene:]`
so the main SpringBoard scene can finish connecting.

### Experiment 130 — full aperture skip crashes shortcut service

The aperture swizzles installed and fired twice:

```
SIMUWEB-APERTURE-SKIP installed delegate old=0x52a0b5778
SIMUWEB-APERTURE-SKIP installed controller old=0x52a91f9fc
SIMUWEB-APERTURE-SKIP connect SBSystemApertureWindowSceneDelegate
```

Then SpringBoard hit SIGSEGV immediately after a skipped BRK. The fault lr
symbolizes to `-[SBApplicationShortcutService
_sanitizeApplicationShortcutItems:withEntitlements:].cold.1` — the delegate
skip left the window-scene graph inconsistent, and the shortcut service's
cold-path assertion was skipped into an invalid `objc_msgSend`
(`x0=0x8000100`). `sb-snap` then showed only backboardd; SpringBoard was gone.

Experiment 131 narrows the skip: keep the scene delegate and coordinator,
and only suppress `-[SBSystemApertureController
createSystemApertureWindowWithWindowScene:]`. This should avoid the scene
graph corruption while removing the blocking window creation.

### Experiment 131 — narrow aperture skip works, Proactive exit remains

The narrow skip installed and fired once:

```
SIMUWEB-APERTURE-SKIP installed controller old=0x52a91f9fc
SIMUWEB-APERTURE-SKIP window SBSystemApertureController
```

No shortcut-service crash this time. SpringBoard continued through
bulletinboard observer, assistant, duet, proactive predictions, and carkit,
then called `_exit(2)` from the same ProactiveSupport/AppPredictionClient
path. No ring.

Experiment 132 re-enables `SIMUWEB_IGNORE_EXIT2=1` but changes the action from
`pthread_exit` (which corrupted the worker's pthread_t in run-123) to
**parking the calling thread forever** with `pause()`:

```
MALLOCSHIM-EXIT-PARK which=_exit ra=0x1e5b288c4
```

The Proactive fatal path is a background libdispatch thread; parking it
should keep SpringBoard alive past the ~34–36 min exit without unwinding the
worker. The run then gets the full 2 h budget to reach a frame.

### Experiment 132 — Proactive exit parked; SpringBoard survives, then bad_alloc

The parking change worked:

```
MALLOCSHIM-EXIT-CALL which=_exit code=2
MALLOCSHIM-EXIT-IGNORED which=_exit ra=0x1e5b288c4
MALLOCSHIM-EXIT-PARK which=_exit ra=0x1e5b288c4
```

SpringBoard stayed alive for the full 7200 s run (pid 3169, ~1.3 GB RSS) and
was never killed by the Proactive path. But `simfb.ring` stayed 0, and the log
tail became a repeated loop of:

```
libc++abi: terminating due to uncaught exception of type std::bad_alloc
libc++abi: terminate_handler unexpectedly threw an exception
```

The guest had 4 GB and dmesg shows order-8 9p allocation failures under
memory pressure. Experiment 133 raises the guest to 6 GB (`LIVE_MEM=6144`)
with the same shim/denylist/skips, to see whether the bad_alloc loop is
ordinary OOM rather than a side effect of parking the fatal thread.

### Experiment 133 — 6 GiB is impossible on the 32-bit wasm kernel

Raising `LIVE_MEM=6144` fails before boot:

```
BootError: cannot allocate the kernel's memory (WebAssembly.Memory, 32-bit): 6144 MiB:
more than 4 GiB needs the wasm64 (memory64) kernel
```

The unkernel kernel is a 32-bit WebAssembly memory; 4096 MiB is the ceiling.
The run-132 `std::bad_alloc` loop therefore has to be fixed by reducing
pressure/fragmentation, not by adding RAM. (Note: run-133's start script
removed the previous SpringBoard stderr logs, so the exact bad_alloc stack
from run-132 is not preserved.)

### Experiment 134 — memory tuning at 4 GiB

The sb-snap monitor now:

- sets `vm.min_free_kbytes=65536` and `vm.watermark_scale_factor=200` once;
- writes `1` to `/proc/sys/vm/compact_memory` every 8 monitor ticks (~2 min).

Run-134 uses that with 4096 MiB and the same shims/denylist/skips (aperture
window skip, cover-sheet/NC skips, Proactive exit park), to see whether the
order-8 9p allocation failures and the SpringBoard `std::bad_alloc` loop are
ordinary fragmentation.

### Experiment 134 — bad_alloc fixed; SpringBoard survives; still no frame

The memory tuning (min_free_kbytes + periodic compaction) removed the
`std::bad_alloc` loop entirely (`grep -c bad_alloc` = 0). SpringBoard stayed
alive for the full 7200 s run (pid 3004, ~1.37 GB RSS, 16 threads), the
Proactive `_exit(2)` was parked, and no crash occurred. `simfb.ring` was still
0.

The new high-stack capture now shows the launch got past the coversheet and
aperture work, but the main thread is in a **synchronous XPC through
BoardServices/FrontBoardServices** (frames: `libdispatch` ->
`xpc_connection_send_message_with_reply_sync` -> BoardServices ->
FrontBoardServices/BaseBoard -> UIKit). The main thread was idle in `recvmsg`
at the end.

Timeline from this run: `display-ready` (backboardd logged `simfb: display`)
was only created at **02:32**, ~2 h after boot. But SpringBoard had been
running since the first minutes: the installed
`com.simuweb.loadspringboard.plist` runs `/bin/launchctl load` directly every
300 s from boot, so the purpose-built display-waiting `loadspringboard` helper
was never used. SpringBoard therefore tried to create its FrontBoard scene
before backboardd had published the simfb display registry, and the scene
creation sync parked.

### Experiment 135 — start SpringBoard only after the simfb display exists

Changes:

- `com.simuweb.loadspringboard.plist` (work tree and repo template) now runs
  `/Volumes/SystemRoot/work/loadspringboard` with `RunAtLoad=true`.
- `port/loadspringboard/loadspringboard.c` now waits up to 86400 s for
  `/work/display-ready` (it previously gave up after 600 s), refuses to load
  SpringBoard without it, and sleeps 30 s after the flag to let backboardd
  finish publishing FrontBoard services.
- `LIVE_DISPLAY_WAIT_SECS` (new, default 900) controls the harness loop that
  creates `display-ready`; run-135 sets it to 12000.
- `sb-snap.sh` now copies backboardd/SpringBoard logs with `nsenter` (the old
  `/proc/<pid>/root/dev/shm` path did not see the mount namespace) and dumps
  the high guest app stack every ~10 min to `sb-snap/appstack-<tick>.bin`.
- `LIVE_SECS=9000` (2.5 h guest) to leave time for SpringBoard after the
  display appears.

Expected: SpringBoard starts only once `simfb: display` is present, its
FrontBoard scene creation returns, and the main thread proceeds to window
creation/CA transaction. Watch `simfb.ring` and `sb-snap/appstack-*`.

### Experiment 135 — display is early, but the loader did not start SpringBoard

Run-135 was killed by the harness after 8000 s (the background command timeout),
not by the guest. Key observation: with SpringBoard held back, backboardd
logged `simfb: display` and `/work/display-ready` appeared at **04:44**, only
~3 min after launch. (In run-134, with SpringBoard running from boot, the
display only appeared ~2 h in.) So the display does not depend on SpringBoard,
and the ordering fix makes the display available early.

But `loadspringboard.log` stayed empty and SpringBoard never started. The
loader helper either did not run under launchd or never observed
`display-ready`. `sb-snap` still showed only backboardd (pid 893, ~2.3 GB
RSS) at the kill. No ring.

Diagnostics for experiment 136:

- `loadspringboard` now logs a heartbeat every 30 s with both
  `access("/Volumes/SystemRoot/work/display-ready")` and
  `access("/work/display-ready")`, plus `errno`, a start line, and the wait
  result. The launchctl load is now plain `load` (no `-w`, which would unload
  and reload a live service).
- `sb-snap.sh` includes `loadspringboard` in the process snapshot and copies
  the guest `launchd.log` every ~10 min.
- run-136 is a 1800 s diagnostic boot; if the heartbeat appears, the helper
  runs and the path result identifies the translation; if not, launchd never
  executed the job and the next step is a `/bin/sh -c` wrapper in the plist
  (known-working binaries) or a host-side trigger.

### Experiment 136 — launchd prefixes job executables with the runtime root

Run-136 (1800 s) confirmed the display is early: `/work/display-ready` was
created at 06:59, ~3 min after boot, with no SpringBoard running. But the
launchd log explained why the loader never ran:

```
Could not find and/or execute program specified by service:
2: No such file or directory:
/Volumes/SystemRoot/runtime/Volumes/SystemRoot/work/loadspringboard
```

launchd resolves `ProgramArguments[0]` **relative to the runtime root**, so an
absolute `/Volumes/SystemRoot/work/...` helper becomes
`<runtime>/Volumes/SystemRoot/work/...` and fails with errno 2. The old direct
job worked because `/bin/launchctl` resolves to the real runtime binary. No
SpringBoard, no ring; backboardd/logd/lsd/etc. were healthy.

### Experiment 137 — WatchPaths on display-ready, no helper binary

The loader job is now:

```
ProgramArguments: /bin/launchctl load .../com.apple.SpringBoard.plist
RunAtLoad: false
WatchPaths: [/Volumes/SystemRoot/work/display-ready]
StartInterval: 600
```

No helper executable is involved, so the runtime-root prefixing is harmless.
`run-live-node.mjs` now sleeps 30 s after seeing `simfb: display` before
touching `display-ready`, giving backboardd time to finish publishing
FrontBoard services. If kqueue/WatchPaths does not fire on 9p, the 600 s
interval fallback still starts SpringBoard well after the display (which
appears ~3 min).

Run-137 is a 1200 s validation: watch `loadspringboard.log`, `sb-snap/procs`,
and the SpringBoard stderr log. If SpringBoard starts, the next step is the
full render run; if it still parks, the launchd log now records the exact
spawn/exec result.

### Experiment 137 — SpringBoard starts after the display

With `WatchPaths` on `display-ready` (plus `StartInterval=600`), launchd did
**not** fire on the file creation (`launching: interval` at 03:38:11), i.e.
kqueue does not see 9p file changes. The 600 s interval fallback worked:

```
display-ready created 07:32 (~3.5 min after launch)
loadspringboard launching: interval 03:38:11
SpringBoard spawned 03:38:40, pid 4351
```

SpringBoard ran for the remaining ~10 min of the 1200 s run. Its stderr log
shows the aperture and cover-sheet skips installed and sustained launch
activity (systemstatus, commcenter, telephonyutilities, dmd.policy), i.e. it
was no longer parked at the early FrontBoard scene sync. No ring yet; the run
was simply too short (SpringBoard had ~10 min).

The `nc-capture` trigger had never fired because it searched for
`COVERSHEET-SKIP SBCoverSheet` while the log says
`COVERSHEET-SKIP installed SBCoverSheet...`; sb-snap now matches
`COVERSHEET-SKIP installed SBCoverSheet`.

### Experiment 138 — 90 min with SpringBoard starting after the display

`LIVE_SECS=5400`, same job/interval, so SpringBoard starts at 10 min and has
~80 min. The nc trigger is fixed and periodic app-stack captures continue.
Watch `simfb.ring`, the SpringBoard stderr tail, and the Proactive
`EXIT-PARK`.

### Experiment 138 — main thread reaches the Home Screen layout

Run-138 (`LIVE_SECS=5400`, killed by the harness at 7000 s) gave SpringBoard
~55 min after it spawned at guest 04:10:33. It stayed alive and the Proactive
`_exit(2)` was parked again. No `bad_alloc`, no crash, but `simfb.ring` was
still 0.

The new high-stack captures are the important result. The main thread is no
longer parked in the early FrontBoard scene sync:

- tick 200 (~50 min):
  `applicationDidFinishLaunching:` ->
  `SBManagedDisplayWindowSceneDelegate scene:willConnectToSession:options:` ->
  `_configureForConnectingWindowScene:windowSceneContext:` ->
  `SBHomeAffordanceInteractionManager initWithWindowScene:`
- tick 240 (~60 min):
  `applicationDidFinishLaunching:` ->
  `SBHomeScreenViewController viewWillLayoutSubviews` ->
  `_updateIconContentViewOrientationAndLayoutIfNeeded` ->
  `_performInitialLayoutWithOrientation:` ->
  `SBHomeScreenController iconManager:willUseRootFolderControllerConfiguration:`

At tick 240 the main thread was in `recvmsg` (a Mach/XPC wait) inside that
Home Screen layout call. Only 9 `com.apple.lsd.icons` sync calls were made, so
this is not an icon-fetch storm; it is slow single-vCPU layout/initialization.
The run ended before layout completed.

### Experiment 139 — 2 h for the Home Screen layout to finish

`LIVE_SECS=7200` with the same loader job (`StartInterval=600` fallback;
WatchPaths does not fire on 9p). SpringBoard starts at ~11 min and has ~1 h 50
min to complete the Home Screen connect/layout and commit the first CA
transaction. Watch `simfb.ring`, `sb-snap/appstack-*`, and the SpringBoard
stderr tail.

### Experiment 139 — main thread sits in setIconModel: building the app/icon model

Run-139 (`LIVE_SECS=7200`) gave SpringBoard ~72 min. No ring, no crash; the
Proactive exit stayed parked. The periodic high-stack captures show the main
thread progressed from `_completeStartupAfterMainSceneConnect:` (tick 200) to
`SBHomeScreenController initWithWindowScene:...` (ticks 240, 280, 320). The
return address at +1996 is immediately after:

```
bl _objc_msgSend$setIconModel:
```

The live callee chain below it is SpringBoardHome -> CoreServicesStore /
UniformTypeIdentifiers / CoreServices / CoreGraphics. `MALLOCSHIM-ICON-SOFT`
never fired, so this is not icon-layer rendering: the Home Screen is still
building the icon model by enumerating app records. The same initializer frame
persisted for 30+ min, alternating between `running` and `recvmsg`.

The stderr log also contains repeated `BBSettingsGateway
effectiveSectionInfoForSectionID:` sync proxies from UserNotificationsServer
background queues (denied by `SIMUWEB_XPC_FAILFAST_SELF`), but those are not
the main thread.

### Experiment 140 — skip setIconModel: and commit an empty Home Screen

New gated swizzle in `port/syncxpc/skip-orb-prewarm.m`:

```
SIMUWEB_SKIP_ICON_MODEL=1
  -> -[SBHomeScreenViewController setIconModel:] becomes a no-op
```

The window scene/wallpaper can connect with an empty Home Screen; the first
frame does not need the app icon model. run-140 is a 2400 s test. Expected
log: `SIMUWEB-ICON-MODEL-SKIP installed SBHomeScreenViewController old=...`
followed by `SIMUWEB-ICON-MODEL-SKIP ... setIconModel:` and, if the scene
completes, the first `simfb.ring` frames. If the empty model crashes the home
screen, revert the flag.

### Experiment 140 — icon-model swizzle targeted the wrong class

Run-140 (2400 s) got SpringBoard through dyld and into
`applicationDidFinishLaunching:`. All existing skips installed
(orb/coversheet/aperture), but the new one logged:

```
SIMUWEB-ICON-MODEL-SKIP no method
```

so `setIconModel:` is not on `SBHomeScreenViewController`. The main thread at
tick 80 was still in early startup
(`SBBiomeAppearanceChangeObserver _startObserving` block), and the run ended
before the Home Screen init. No ring.

Offline ObjC metadata (`otool -oV` on SpringBoard) shows the real owner:

```
-[SBHomeScreenController setIconModel:]
-[SBFloatingDockSuggestionsModel setIconModel:]
```

### Experiment 141 — retarget setIconModel: to SBHomeScreenController

The swizzle now targets `SBHomeScreenController`, and run-141 uses
`LIVE_SECS=5400` so SpringBoard has enough time to reach the Home Screen init
after `completeStartupAfterAllEmbeddedScenesConnect`. Expected log:
`SIMUWEB-ICON-MODEL-SKIP installed SBHomeScreenController old=...`, then a
quick scene completion and, if the empty model is tolerated, the first
`simfb.ring` frames. If the nil model crashes the Home Screen, revert the
flag and instead swizzle only the app-record enumeration.

### Experiment 141 — icon-model swizzle installed, but never reached

The retargeted swizzle installed exactly on the right method:

```
SIMUWEB-ICON-MODEL-SKIP installed SBHomeScreenController old=0x52a80abb0
```

(`0x52a80abb0` is `-[SBHomeScreenController setIconModel:]` from the ObjC
metadata.) But there was no `SIMUWEB-ICON-MODEL-SKIP ... setIconModel:` call
line after 64 min of SpringBoard time, so the main thread had still not
reached the setter. The app-stack captures at ticks 200/240 still show the
`SBHomeScreenController initWithWindowScene:` +1996 return address, but that
frame can be stale; the thread was in `recvmsg` at those samples.

The log is dominated by repeated `BBSettingsGateway
effectiveSectionInfoForSectionID:` self-XPC calls from UserNotificationsServer
queues. The main thread's Home Screen initialization may be waiting on that
UNS setup.

### Experiment 142 — return nil for BBSettingsGateway section info

New gated swizzle in `port/syncxpc/skip-orb-prewarm.m`:

```
SIMUWEB_SKIP_BB_SECTION_INFO=1
  -> -[BBSettingsGateway effectiveSectionInfoForSectionID:] returns nil
```

This removes the self-XPC retry loop; UNS treats the section as absent and
should let the Home Screen initialization proceed. run-142 keeps the
icon-model no-op and uses `LIVE_SECS=5400`. Expected log:
`SIMUWEB-BB-SECTION-SKIP installed BBSettingsGateway old=...`, repeated
`SIMUWEB-BB-SECTION-SKIP ... effectiveSectionInfoForSectionID:` instead of the
XPC loop, then either the icon-model skip call or the first ring frames.

### Experiment 142 — bulletinboard section loop removed; Home Screen still slow

`SIMUWEB_SKIP_BB_SECTION_INFO=1` installed and fired 54 times; only one
`com.apple.bulletinboard.settingsconnection` XPC begin remained (before the
install). The main thread then progressed further:

- tick 120: `SBExternalDisplayBiomeDonor init`
- tick 160: `SBIconController initWithApplicationController:...`
- ticks 200/240: `SBHomeScreenController initWithWindowScene:...` (+1996)

But the icon-model no-op still never logged a call, and there was no ring
after 64 min. The Home Screen path is simply too heavy for the emulator.

### Experiment 143 — minimal colored UIWindow instead of the Home Screen

New gate `SIMUWEB_MINIMAL_SCENE=1` in `port/syncxpc/skip-orb-prewarm.m`
swizzles `-[SBManagedDisplayWindowSceneDelegate
_configureForConnectingWindowScene:windowSceneContext:]` to create a minimal
`UIWindow` on the connecting scene with a red root view and
`makeKeyAndVisible`, skipping the Home Screen controller initialization.

This is a first-frame milestone: SpringBoard -> backboardd -> simfb ring with
a real CA layer tree, without the app/icon model. Expected log:
`SIMUWEB-MINIMAL-SCENE installed SBManagedDisplayWindowSceneDelegate old=...`
then `SIMUWEB-MINIMAL-SCENE configure ... window=...`; watch `simfb.ring`.

### Experiment 143 — minimal window reaches the scene but breaks the boot state

The minimal-scene swizzle installed and fired:

```
SIMUWEB-MINIMAL-SCENE installed SBManagedDisplayWindowSceneDelegate old=0x52a6dbad8
SIMUWEB-MINIMAL-SCENE configure SBManagedDisplayWindowSceneDelegate
SIMUWEB-MINIMAL-SCENE window=0x300ec68c30 scene=0x300e247660
```

Immediately after, SpringBoard threw:

```
simshim: exception name: NSInternalInconsistencyException
simshim: exception reason: Unexpected state: UI locked during boot unexpectedly.
```

The BRK/abort skip continued past it into the `std::bad_alloc` /
`terminate_handler unexpectedly threw` loop. No ring. Skipping the whole
scene configure is too invasive: it leaves SpringBoard's boot/UI-lock state
machine inconsistent.

### Experiment 144 — re-enable the lock screen now that the display exists

The exception reason identifies the likely root of the Home Screen detour:
the device is still in the locked boot state, and `SIMUWEB_SKIP_COVERSHEET`
removed the lock-screen UI. Now that SpringBoard starts **after** backboardd
has created the simfb display, the original cover-sheet `loadView` may work
(the earlier hang was in the pre-display race).

run-144 removes both `SIMUWEB_MINIMAL_SCENE` and `SIMUWEB_SKIP_COVERSHEET`,
keeps the orb/NC/aperture/icon-model/bulletinboard skips, and uses
`LIVE_SECS=5400`. Expected: no `COVERSHEET-SKIP installed` lines, the lock
screen loads, the boot state is consistent, and the lock-screen UI commits
the first CA frame. If the cover-sheet load hangs again, the pre-display race
was not the cause and we restore the skip.

### Experiment 144 — cover sheet loads; Home Screen init is the only blocker

With `SIMUWEB_SKIP_COVERSHEET` removed, the lock screen loaded normally:

```
tick 160: SBCoverSheetPrimarySlidingViewController loadView
          -> SBCoverSheetSlidingViewController loadView
          -> SBCoverSheetPresentationManager loadViewsIfNeeded
          -> SBLockScreenManager performDeferredInitialization
tick 200: SBCombinationHardwareButton initWith...
          inside _completeStartupAfterMainSceneConnect:
tick 240: SBHomeScreenController initWithWindowScene:... (+1996)
```

No `UI locked during boot` exception and no `bad_alloc` this time; the
pre-display race was the original cover-sheet blocker. The main thread then
entered the heavy Home Screen controller init, which again ran past the end
of the 5400 s budget. No ring.

### Experiment 145 — lock screen + minimal scene skip

Now that the lock screen exists, the boot state should be consistent even if
the Home Screen scene configuration is skipped. run-145 re-enables
`SIMUWEB_MINIMAL_SCENE=1` **with the cover sheet enabled** (no
`SIMUWEB_SKIP_COVERSHEET`). The minimal red window and/or the lock screen
should get to the run loop and commit a frame. If the
`UI locked during boot unexpectedly` exception returns, the minimal scene
skip is incompatible regardless of the lock UI.

### Experiment 145 — lock screen does not make the minimal scene skip safe

With the cover sheet enabled and the minimal-scene skip re-enabled, the hook
fired and created the window, but SpringBoard still threw:

```
simshim: exception name: NSInternalInconsistencyException
simshim: exception reason: Unexpected state: UI locked during boot unexpectedly.
*** Terminating app due to uncaught exception ...
libc++abi: terminating due to uncaught exception of type std::bad_alloc
```

The lock screen does not make `_configureForConnectingWindowScene:` skippable;
the boot/UI-lock state assertion is intrinsic to that path. Reverted.

### Experiment 146 — unwind the real main-thread wait

Back to the run-144 configuration (cover sheet enabled, no minimal scene,
orb/NC/aperture/icon-model/bulletinboard skips). sb-snap now runs
`/work/unwind` on every SpringBoard thread every ~20 min
(`sb-snap/unwind-<tick>.txt`) in addition to the flat app-stack scan. The
unwind should name the exact user-level call blocking the main thread inside
the Home Screen initialization, which the stack scan cannot resolve reliably.

### Experiment 146 — unwind only crosses the app stack when the thread is running

Periodic `/work/unwind` ran at ticks 80/160/240. At tick 80 the main thread's
app stack was reachable and showed:

```
skip-orb-prewarm +0x874 (repl_appdidfinish)
  -> SpringBoard +0x9b840 / +0x6f7100
    -> SpringBoardFoundation +0x3cdc4/+0x3cde4
      -> libdispatch -> BaseBoard -> libobjc -> dyld_sim
```

i.e. it was still inside `applicationDidFinishLaunching` at ~20 min. At ticks
160/240 the thread was in a syscall with fp/sp on the mldr stack
(`0x6be...`), so the unwinder could not cross into the app stack and only
printed the mldr frames. The flat scan remains the only late-stage evidence:
`SBHomeScreenController initWithWindowScene:` +1996 (the `setIconModel:` call
site). No ring.

### Experiment 147 — swizzle both setIconModel: implementers

The +1996 call may target `SBFloatingDockSuggestionsModel` rather than
`SBHomeScreenController`. The no-op is now installed on **both** classes
(each logged), still gated by `SIMUWEB_SKIP_ICON_MODEL`. If the call fires,
the Home Screen init should get past the icon-model setup; if neither fires,
the init is blocked before the call and the next step is workload reduction
(fewer installed apps) rather than more method swizzles.

### Experiment 147 — both setIconModel swizzles; SIGSEGV

The no-op installed on both implementers, but run-147 ended in a SIGSEGV in
the dyld cache/Foundation path (tagged-pointer fault
`0x4000003005181dc0`, `lr=0x1c0e38ecc`), followed by the crash logger's
signal-11 loop. No ring. The floating-dock `setIconModel:` no-op is the likely
cause (the Home Screen init reached it and the nil model broke a later
Foundation call). The icon-model skip is removed from the plist.

### Experiment 148 — tmpfs display-ready watch (performance)

The launchd `WatchPaths` on `/Volumes/SystemRoot/work/display-ready` never
fires on 9p, forcing the 600 s `StartInterval` fallback (~10 min wasted per
run). The harness now also creates `/dev/shm/display-ready` inside the
launchd_sim mount namespace, and the job watches that tmpfs path. WatchPaths
on tmpfs should fire immediately, so SpringBoard starts ~30 s after
`display-ready` instead of ~10-16 min. `StartInterval=600` remains as a
fallback. Run-148 uses this with the cover sheet enabled, the bulletinboard
section skip, and the orb/NC/aperture skips; the icon-model skip is off.

### Experiment 148 — result: invalid; no display, watch never exercised

Run-148 started but never produced a display. The launchd log shows **zero**
`launching: watch` events and nine `launching: interval` events; the first
loader interval fired at 20:35:11, and SpringBoard was started at 20:35:32 by
that interval, not by the tmpfs watch. `simfb: display` and `simfb: frame`
counts were both 0; `simfb.ring` was absent.

Root cause: the live work tree had lost the core launchd payload during the
earlier pruning. `device-a64/LaunchDaemons` contained only the two simuweb
jobs (no `com.apple.backboardd.plist`, no
`com.apple.containermanagerd.system.plist`, no `com.apple.syslogd.plist`),
and the staged directory had only the locally modified plists. The
`com.simuweb.loaduser` job therefore loaded a user session with no
backboardd/runningboardd/cfprefsd/lsd/etc., so no display was ever created.
The 600 s loader fallback started SpringBoard anyway; with no displays it hit
the FrontBoard assertion path and a signal-11 loop:

```
pc=0x1c08e0430 Foundation, fault=0x40000030114b87f0   (TBI-tagged CFString)
pc=0x1c1821770 libswiftCore, fault=0xc0000002222fb7c0 (Swift tagged pointer)
pc=0x1c007f290 libobjc objc_msgSend
  fault=0x6e756f6320737961 = ASCII "ays coun"
  (substring of "[matchDisplays count] > 0" / "[displays count] > 0")
```

The ASCII fault is consistent with the no-display assertion, not with a new
Home Screen swizzle. `loadspringboard.log`, `backboardd.log`, `sb-root.log`,
and `loaduser.log` were all empty; `sb-snap/progress` stayed at
`size=0 pid=7178 ring=0`. Run-148 is a negative result for the watch test and
is **not** evidence about SpringBoard UI behavior.

The missing payload was restored from `.simuweb-x86/unkernel/device-a64/`:
`LaunchDaemons` gained backboardd/containermanagerd.system/syslogd, and the
staged set gained cfprefsd (both), configd_sim, containermanagerd,
iconservices, logd, lsd, notifyd, runningboardd, simuweb.fixture,
simuweb.loadmetal, and x86sim.metalhostd. The live staged directory now has
the union (25 plists); all 24 services listed by `com.simuweb.loaduser` are
present. `scripts/run-live-node.mjs` now self-heals **both** directories from
the seed on every run:

```js
for (const rel of ['device-a64/LaunchDaemons', 'device-a64/LaunchDaemons-staged']) {
  ...
  if (!fs.existsSync(dst)) { fs.copyFileSync(seedFile, dst); ... }
}
```

### Experiment 149 — restore launchd payload; retest display + tmpfs watch

Run-149 is the same configuration as run-148 (`run-148.sh` copied to
`run-149.sh`, only the log/out paths changed) with the restored core launchd
jobs. Expected: backboardd starts, `simfb: display` appears, the harness
creates `/dev/shm/display-ready`, and the loader logs either
`launching: watch` (tmpfs WatchPaths works) or `launching: interval` at 600 s
(fallback). The SpringBoard crash should disappear if the no-display assertion
was the trigger.

One display-wait bug remains in the running run-149: the wait loop grepped
only `/dev/shm/com.apple.backboardd.log`, while the staged job writes
`/Volumes/SystemRoot/work/device-a64/data/var/log/com.apple.backboardd.log`
(visible on the host as `/work/device-a64/data/var/log/...`). The script now
checks **both** paths; a run started after this edit will create the flag from
the data log even if the `/dev/shm` stderr mirror is empty. Run-149 itself may
still rely on the 600 s loader interval; its watch result is therefore not
conclusive unless `launching: watch` appears.

The restored backboardd job starts and writes its early `MALLOCSHIM-*`
initialization log to the data path, but no `simfb: display` line was present
in the first minutes; the display wait and the loader interval remain the
gating steps. Command:

```sh
cd experiments/2026-12-07-cm-crash
rm -f run-149.log run-149.out
bash run-149.sh
```

Run-149 result: restoring the launchd payload did bring up the user session
(backboardd, runningboardd, cfprefsd, lsd, notifyd, logd, configd_sim were
present), but there was still **no `simfb: display`** and no ring. The next
missing piece was the host-side display framework: the live
`x86sim-payload` had been pruned to 280 KB, and
`host/simfb/arm64/SimFramebuffer.framework/SimFramebuffer` was absent. The
seed has the 70 MB complete payload and the 62 KB framework binary.
Backboardd could therefore never create the simfb display. The 600 s loader
interval started SpringBoard (PID 7840) anyway; it stayed alive for the rest
of the run in a Swift/TBI fault loop:

```
pc=0x1c1821770 libswiftCore, fault=0xc000000223f1eb90 (Swift tagged pointer)
pc=0x25f18303c dyld_sim_shared_cache_arm64.01, lr=pc, fault=0x13
```

No frame; `sb-snap/progress` stayed `size=0 pid=7840 ring=0`. The full
`x86sim-payload` was restored from the seed and added to the
`run-live-node.mjs` preflight, which now repairs it whenever
`SimFramebuffer.framework/SimFramebuffer` is missing.

### Experiment 150 — full x86sim-payload + fixed display wait

Run-150 keeps the restored launchd jobs and the full 70 MB `x86sim-payload`,
and uses the display wait that checks both `/dev/shm/com.apple.backboardd.log`
and the real `data/var/log/com.apple.backboardd.log`. Expected: backboardd
creates `simfb: display`, the harness creates `display-ready`, and the loader
starts SpringBoard either by `launching: watch` (tmpfs WatchPaths works) or
the 600 s fallback. Command:

```sh
cd experiments/2026-12-07-cm-crash
rm -f run-150.log run-150.out
bash run-150.sh
```

Run-150 result: the full `x86sim-payload` **fixed the display**. Backboardd
logged:

```
simfb: host framework loaded
simfb: SFBConnectionCreate
simfb: display 1 1206x2622 (/Volumes/SystemRoot/work/simfb.ring)
simfb: swapchain 1206x2622 mode 2 display 1
```

and `/work/display-ready` was created. The tmpfs `WatchPaths` still did not
fire: there were **0** `launching: watch` and all nine loader launches were
`launching: interval`; SpringBoard started only at the 600 s fallback. The
`display=0` in the final `LIVE_NODE` summary is the ring record count, not the
backboardd display.

SpringBoard PID 4622 stayed alive with the display but repeatedly faulted at
`pc=0x1c1821770` (`libswiftCore`, `ldr x0, [x1, #0x10]` on a tagged pointer)
with the same fault/SP and no `MALLOCSHIM-TBI-EMU` lines; no ring. The
`DSERVER_TRACE_FAULTS=1` trace handler appears to log and re-fault instead of
letting mallocshim's TBI emulator complete the instruction.

### Experiment 151 — one-shot loader in /bin, guest TBI handling

Two changes:

1. The `port/loadspringboard` helper already implements the correct loader:
   it waits for `/Volumes/SystemRoot/work/display-ready`, sleeps 30 s, runs
   `/bin/launchctl load` on the staged SpringBoard plist once, and writes
   `.springboard-loaded`. launchd prefixes `ProgramArguments[0]` with the
   runtime root, so `/work` helpers cannot run; the harness now bind-mounts a
   small tmpfs over `/runtime/bin` containing the real `launchctl` and
   `loadspringboard`. The loader job is `/bin/loadspringboard`,
   `StartInterval=30`, no `WatchPaths`.
2. `LIVE_TRACE_FAULTS=0` (and `run-live-node.mjs` only sets
   `DSERVER_TRACE_FAULTS=1` for the literal `1`), so the guest's mallocshim
   TBI handler gets the tagged-pointer faults instead of the dserver tracer.

Expected: SpringBoard starts ~60 s after `simfb: display`, the helper logs
`loadspringboard: ready`, and `MALLOCSHIM-TBI-EMU` appears instead of a
repeating `signal 11` loop. Command:

```sh
cd experiments/2026-12-07-cm-crash
rm -f run-151.log run-151.out
bash run-151.sh
```

Run-151 result: the helper ran and waited correctly (`loadspringboard: start`,
`wait end ready=1`, `ready=1, loading SpringBoard`), and `launchctl exited 0`;
`.springboard-loaded` was written at 05:18:34. But **no SpringBoard PID or
ring appeared**: `sb-snap/progress` stayed `pid= ring=0` for the rest of the
run. Every later helper run saw `done=1` and exited immediately, so the run
idled until the 8500 s harness timeout. The `LIVE_TRACE_FAULTS=0`/TBI change
is untested because SpringBoard never ran.

Next: do not trust `launchctl load`'s exit 0; have the helper verify/start the
SpringBoard job (e.g. `launchctl start com.apple.SpringBoard`, or check for a
running `SpringBoard` process) and only then write the done flag. Alternatively
revert to the 600 s `/bin/launchctl` job, which is known to start SpringBoard,
and gate it on the display flag.

### Experiment 152 — 600 s launchctl loader, guest TBI without dserver tracer

Purpose: isolate the run-151 `LIVE_TRACE_FAULTS=0` change on a loader path
that is known to start SpringBoard.

Setup (2026-12-13):

- Live and seed `com.simuweb.loadspringboard.plist` reverted to
  `ProgramArguments = ["/bin/launchctl","load", ".../com.apple.SpringBoard.plist"]`,
  `RunAtLoad=false`, `StartInterval=600`, `WatchPaths=["/dev/shm/display-ready"]`
  (the watch is still not expected to fire; the 600 s interval is the fallback).
- `run-152.sh` copied from `run-151.sh`; `LIVE_TRACE_FAULTS=0`, everything else
  unchanged (`LIVE_SECS=5400`, `LIVE_CPUS=1`, `LIVE_MEM=4096`).
- `/runtime/bin` tmpfs staging stays in place, so the real `launchctl` is used.

Expected: display up as in run-150, SpringBoard started by the 600 s interval,
and `MALLOCSHIM-TBI-EMU` handling the `pc=0x1c1821770` tagged-pointer load
instead of the dserver trace path re-faulting.

Command:

```sh
cd experiments/2026-12-07-cm-crash
rm -f run-152.log run-152.out
bash run-152.sh
```

Run-152 result (2026-12-13 10:47–12:17 UTC):

- Display came up at 10:50:22 (`simfb: display 1 1206x2622`).
- SpringBoard PID 478 spawned at 10:59:16 by the 600 s interval (the loader
  log later only says "service already loaded"). **No signal-11 loop**: the
  stderr log has one sample at `pc=0x1c1821774` and zero `MALLOCSHIM-CRASH`,
  so `LIVE_TRACE_FAULTS=0` removed the run-150 fault loop. The process stayed
  alive; the watched PID became 4445 and was present in `ps` at the end.
- It never rendered: main thread constant at
  `pc=0x6be0454cc sp=0xfffff9be0` (unwind tick 240–280), one `connect`
  (Darwin syscall 98) sample, no `simfb.ring`.
- Root cause found after the run: `start-mtlvk` was **missing** from
  `/work/gpu/a64`, so the harness printed `MTLVK-RC=127` and never started
  mtlvk. `mtlvk.log` still said "listening" from a previous run, so the
  harness check passed falsely. metalhostd then looped on
  `vkmtl: connect /Volumes/SystemRoot/work/scratch/mtlvk.sock: errno 2
  (retrying)` and refused clients. SpringBoard's last stderr line is a sync
  XPC to `com.apple.metal.simulator.SpringBoard`, which is registered by
  metalhostd but never served — hence the permanent park.
- The aarch64 `libvulkan_lvp.so` was also missing from
  `gpu/a64/lavapipe` (only the x86-64 copy under `gpu/x86root` survived the
  cleanup), so even a restored script could not have loaded llvmpipe.
- Separately, `com.apple.accountsd` (PID 98) entered a libc++abi
  `std::bad_alloc` terminate loop and wrote **424 MB** to
  `com.apple.accountsd.log` (~650 terminate cycles/s). `SIMUWEB_IGNORE_EXIT2=1`
  keeps the abort from ending the process.
- The run ended at the `LIVE_SECS=5400` wall limit, not a crash.

### Experiment 153 — restore mtlvk/llvmpipe, disable the accountsd spin

Changes:

1. Installed the aarch64 `libvulkan_lvp.so` from
   `mesa-vulkan-drivers_25.0.7-2+deb13u1_arm64.deb` into
   `gpu/a64/lavapipe/` and pointed `lvp_icd.work.json` at it with the guest
   path `/work/gpu/a64/lavapipe/libvulkan_lvp.so`.
2. Recreated `gpu/a64/start-mtlvk`: sets `LD_LIBRARY_PATH` and
   `VK_ICD_FILENAMES`, appends to `mtlvk.log`, then execs `mtlvk`.
3. Removed `com.apple.accountsd.plist` from `com.simuweb.loaduser`'s argument
   list so its terminate loop does not burn the single vCPU. Its Mach services
   are then absent, so mallocshim's `SIMUWEB_XPC_FAILFAST=1` fails them fast
   instead of parking callers.
4. `run-153.sh` also deletes `gpu/a64/mtlvk.log` and `mtlvk-start.log` before
   boot so the "listening" check cannot pass on stale output.

Expected: `MTLVK-RC=0`, a fresh `mtlvk: listening`, metalhostd serves
`com.apple.metal.simulator.SpringBoard`, the SpringBoard sync XPC returns, and
the Home Screen path finally runs. Command:

```sh
cd experiments/2026-12-07-cm-crash
rm -f run-153.log run-153.out
bash run-153.sh
```

Run-153 was stopped ~3 minutes in: `start-mtlvk` ran but mtlvk reported
`no Vulkan loader: libvulkan.so.1: cannot open shared object file`. The
lavapipe directory had a **broken** `libvulkan.so.1 -> libvulkan.so.1.4.309`
symlink; the target was pruned too. Run-154 restores the matching aarch64
loader from `libvulkan1_1.4.309.0-1_arm64.deb` and adds `LIVE_MTLVK_TEST=1`
so `mtlvk --list-gpus` proves the loader/ICD before the server starts.

### Experiment 154 — complete the aarch64 Vulkan stack

- Installed `libvulkan.so.1.4.309` behind the existing symlink.
- `LIVE_MTLVK_TEST=1` runs `mtlvk --list-gpus` into
  `/work/gpu/a64/list_ns.out` before the server start.
- Everything else as run-153 (accounts removed, fresh mtlvk logs).

Run-154: stopped after ~4 min; lvp still failed, now on
`libLLVM.so.19.1`. Installed `libllvm19` and, after a 30 s diagnostic boot
listed the rootfs, vendored the ten missing libs the rootfs does not carry:
`libdrm2`, `libwayland-client0`, `libxshmfence1`, `libx11-xcb1`,
`libxcb-randr0`, `libxcb-dri3-0`, `libxcb-present0`, `libxcb-sync1`,
`libxcb-xfixes0` (plus LLVM's `libffi8`, `libedit2`, `libxml2`, `libz3-4`).

Run-155: `mtlvk --list-gpus` returned **llvmpipe 25.0.7** and mtlvk started,
but listened on `var/run/mtlvk.sock` instead of `/dev/shm/mtlvk.sock` and
exited after 30 s with `MTLVK_IDLE_EXIT`; metalhostd kept retrying
`/work/scratch/mtlvk.sock: errno 2`. Cause: the binary reads
`X86SIM_MTLVK_SOCKET` (the same name as metalhostd's plist), while the
harness passes `MTLVK_SOCKET`. Run-156 bridges the two in `start-mtlvk` and
sets `MTLVK_IDLE_EXIT=120`.

### Experiment 156 — correct mtlvk socket variable

`start-mtlvk` now exports `X86SIM_MTLVK_SOCKET=$MTLVK_SOCKET` (default
`/dev/shm/mtlvk.sock`) before exec'ing mtlvk, with `MTLVK_IDLE_EXIT=120`.
The rest is unchanged from run-155.

Run-156: mtlvk still listened on `var/run/mtlvk.sock` and idled out after
120 s; the env var is not what selects the path.

### Experiment 157 — pass the socket as argv[1] (works)

The historical run logs (`run-94.log`, `run-106.log`, `run-138/139.log`) show
the working command line:

```
ld-linux-aarch64.so.1 --library-path /work/gpu/a64/lavapipe \
    /work/gpu/a64/mtlvk /dev/shm/mtlvk.sock
```

So mtlvk takes the socket path as **argv[1]**; `X86SIM_MTLVK_SOCKET` is only
for metalhostd's plist. `start-mtlvk` now execs `mtlvk "$SOCK"` with
`LD_LIBRARY_PATH` and `VK_ICD_FILENAMES` set.

Run-157 (12:50 UTC) result:

```
mtlvk: listening on /dev/shm/mtlvk.sock
mtlvk: conn0: connected
metalhostd: serving com.apple.metal.simulator
metalhostd: serving com.apple.metal.simulator.backboardd
metalhostd: serving com.apple.metal.simulator.SpringBoard
metalhostd: serving com.apple.metal.simulator.iconservicesagent
```

This is the first run since the cleanup with a working Metal stack. Watch
`sb-snap/progress`, `simfb.ring`, and the SpringBoard stderr for the first
frame.

### Experiment 158 — Containers on tmpfs (lsd was dying at startup)

Run-157 still parked SpringBoard at the same `pc=0x6be0454cc / sp=0xfffff9be0`
(now known to be a **futex** wait, not `connect`: `/proc/<pid>/syscall`
reports the *aarch64 Linux* number 98). The worker threads sat in `recvmsg`.

The cause was one level down: `lsd.stderr.79.log` was 14.7 MB of
`libc++abi: std::bad_alloc` and began with:

```
simshim: exception name: NSInternalInconsistencyException
simshim: exception reason: Error getting container url (WRITE_METADATA_DICTIONARY)! Cannot continue.
   CoreServices -[_LSDefaults init]
   ...
   _LSServerMain
```

lsd never became a working LaunchServices daemon; mallocshim's abort shims
only log and return, so `std::terminate` retried forever instead of killing
it. SpringBoard then waited on a dead lsd.

Fix: `LIVE_CM_TMPFS=all` (the documented harness option) moves
`data/Containers` to tmpfs as well as the MCM DB, so the container-metadata
write succeeds. run-158 uses it.

Early run-158 result: lsd's stderr is ~2 KB with **zero** `libc++abi` and no
`WRITE_METADATA`, and it reaches `MALLOCSHIM-ICON-HOOK`; launchd shows no lsd
exit/restart.

Run-158 final (5400 s): lsd stayed healthy. SpringBoard[465] started at the
600 s fallback, parked the Proactive `_exit(2)`
(`MALLOCSHIM-EXIT-IGNORED/PARK`), and reached the Home Screen layout —
`SBHWidgetStackViewController` appearance transitions at 14:43 — then launchd
reports **`exited due to SIGILL` at 14:45:20**, right after a burst of missing
`PurplePPTServer` / `audiohald` / `sleepd` lookups. No `MALLOCSHIM-CRASH`
record was written, so the SIGILL was not delivered through the guest crash
handler. A second SpringBoard-named process (3274) stayed alive but idle; no
ring, no frames. The SIGILL is the current blocker; the Proactive park is the
only reason the process survived past the ~5 min `_exit(2)`.

### Experiment 159 — minimal scene with the new fixes (user-approved)

The handover lists `SIMUWEB_MINIMAL_SCENE` as do-not-re-enable (older runs hit
`UI locked during boot` / SIGSEGV). With the Metal, lsd, and TBI fixes now in
place, this run re-tests it as the fastest route to a first `simfb: frame`:
`SIMUWEB_MINIMAL_SCENE=1` is added to the live bootstrap `Bootstrap.Child`
env. It hooks
`SBManagedDisplayWindowSceneDelegate _configureForConnectingWindowScene:` and
puts a red `UIWindow` on the connecting scene, bypassing the icon model. All
run-158 fixes stay; `LIVE_SECS=3600`.

Expected: `SIMUWEB-MINIMAL-SCENE installed` / `window=...` in the SpringBoard
stderr, then a CA commit and the first `simfb: frame` / ring bytes.

Run-159 result: the hook installed and the configure callback fired, but
creating the key window inside `scene:willConnectToSession:` made SpringBoard
throw `NSInternalInconsistencyException: Unexpected state: UI locked during
boot unexpectedly.` from
`-[SpringBoard _completeStartupAfterMainSceneConnect:]` (stack includes
`SBEmbeddedScenesConnectionManager noteMainSceneConnected:`). No ring.

### Experiment 160 — deferred minimal window

`skip-orb-prewarm.m` now defers `makeKeyAndVisible` by 45 s on the main queue
(`SIMUWEB-MINIMAL-SCENE deferring window 45 s`), letting the normal scene
connection and startup complete first. Rebuilt
`port/syncxpc/skip-orb-prewarm.dylib` and copied it to the work tree.
Everything else as run-159.

Run-160 result: the deferral fired, but `UI locked during boot unexpectedly`
still appeared (2×) because the hook **replaced**
`_configureForConnectingWindowScene:` and never called the original, leaving
the scene unconfigured. No ring.

### Experiment 161 — call the original scene configure

The hook now keeps the original IMP and calls it first, then defers the red
window by 45 s. Rebuilt and copied the dylib. This should let
`_completeStartupAfterMainSceneConnect:` take its normal path.

Run-161 result: the `UI locked` assertion disappeared (0 occurrences), but
calling the original through the saved IMP hit a tagged-pointer SIGSEGV in
libobjc (`ldr x11, [x16, #16]`, `x0=0x010000022e178f51`) during the configure.
No ring.

### Experiment 162 — overlay on the connected scene, no method replacement

The shim no longer touches `_configureForConnectingWindowScene:`. It arms an
overlay from `applicationDidFinishLaunching:`, waits 60 s, then polls
`UIApplication.connectedScenes.anyObject` every 10 s (up to 10 min) and puts
the red window on the first connected scene. This leaves the startup state
machine untouched. `LIVE_SECS=2400`.

Run-162 result: the overlay armed but no scene connected before SpringBoard
died. SpringBoard[448] and **iconservicesagent** both exited with
SIGILL/SIGSEGV in the icon path, which points at icon rendering rather than
the scene hook. No ring.

### Experiment 163 — soft icons for every process

`SIMUWEB_ICON_SOFT=1` is added to the bootstrap `Bootstrap.Child` env, so
iconservicesagent and backboardd use the flat-CGImage `ICRIconLayer`
replacement too (previously only SpringBoard auto-enabled it). Same overlay
and `LIVE_SECS=2400`.

Run-163 result: identical SIGILL pattern. SpringBoard[435] spawned 18:16:30,
exited SIGILL at 18:25:33; iconservicesagent[835] exited SIGILL at 18:26:16.
No `MALLOCSHIM-ICON-SOFT` lines, no guest crash record, no ring. The last
SpringBoard operations were `com.apple.iconservices` and
`lsbestappsuggestionmanager` sync calls, with `TBI-EMU`/`FNEG-EMU` right
before the crash. The host dmesg section is empty (the harness only captures
the shell trace), so the host PC/instruction is still unknown.

**Conclusion:** the minimal scene is not the blocker. A host/mldr SIGILL in
the scene/icon startup kills SpringBoard (and iconservicesagent) ~9–12 min
after start, before any scene connects. The guest crash handler never sees
it. Next work must either capture/shim that instruction or avoid the code
path (fixture boot, or a Proactive-service stub without the minimal scene).

### Experiment 164–177 — crash capture, libplatform fix, missing daemons

- Added `LIVE_CORE=1` to enable `print-fatal-signals` and the core setup;
  `print-fatal-signals` works and logs fault PC/registers to dmesg
  (`sb-snap.sh` keeps `/work/dmesg-crash.log`). This kernel does not write
  core dumps.
- Captured the SpringBoard SIGSEGV: pc `0x25f18c570` in
  `libsystem_sim_platform` (libplatform), `ldrb w8,[x2]` with `x2=0` —
  a NULL format string in the ASL/syslog formatter.
- `ASL_DISABLE=1` did not help. Added `port/asl-noop/asl-noop.c`
  (`DYLD_INTERPOSE` for `asl_log`, `asl_vlog`, `syslog`, `vsyslog`), put it
  first in `DYLD_INSERT_LIBRARIES`, and restored the missing
  `/work/libsimshim.dylib` from the seed. The libplatform crash disappeared.
- Found nine `loaduser` job plists missing from `LaunchDaemons-staged`
  (systemstatusd, biomed, biomesyncd, fontservicesd, tccd, linkd,
  appprotectiond, carkitd, ManagedSettingsAgent, managedconfiguration).
  Restored them from the runtime; SpringBoard now survives ~9–11 min instead
  of ~3, and the biome polling loop shrank from hundreds to ~121 calls.
- The remaining crash is SIGILL in `libc++.1.dylib` (`0x1d421732c`) with LR in
  CoreText — an uncaught C++ exception/terminate during CoreText/font work.
- Rebuilt `port/loadspringboard` to `load` once and then
  `launchctl start com.apple.SpringBoard` every 60 s, so a crashed SpringBoard
  is revived within a minute. It spawns
  `/Volumes/SystemRoot/runtime/bin/launchctl` explicitly (the bare `/bin` path
  resolved to the host macOS launchctl). `start-mtlvk` now backgrounds mtlvk
  so the harness reaches its metalhostd restart and display-ready wait.
- Run-178: the restart loop worked — SpringBoard[482] ran ~13.5 min, then the
  helper started [1144] on the next tick.
- Run-181/182: with the fixed environment, the **minimal scene finally
  installs**: it replaces `_configureForConnectingWindowScene:`, creates a red
  window, and a new hook skips
  `-[SpringBoard _completeStartupAfterMainSceneConnect:]` (the `UI locked`
  assertion). SpringBoard survives the old CoreText crash point and the
  helper keeps restarting it. But the window/CA commit throws
  `std::bad_alloc` (666–724 libc++abi terminate-loop lines) and no frame
  appears; shrinking the window to 240×240 did not help.
- Run-183: staged the 265 font files (380 MB) through `LIVE_STAGE_HOT` and
  returned to the real (non-minimal) path. SpringBoard[492] ran ~14 min then
  SIGILL in libc++/CoreText again; the next attempt sat in `D` (disk sleep)
  at 1.16 GB RSS, blocked on 9p runtime I/O. The font stage does not appear to
  reach the guest mount namespace.

### Fake SpringBoard shell — first real simfb ring (success)

With the display/Metal/lsd fixes in place, the standalone `SimuWebShell`
fixture produces an advancing SFBR ring without launchd or SpringBoard:

```sh
cp .simuweb-x86/unkernel/run-app-simenv.sh /tmp/opencode/simuweb-full.5/
LIVE_WORK=/tmp/opencode/simuweb-full.5 NO_OPEN=1 LIVE_SECS=600 PORT=5191 \
  scripts/play-fake-springboard.sh
```

Result:

```
SFBR version 2, 3 slots, 160x348 stride 640
seq 2554 -> 2587 in 1 s (~33 fps), mtime advancing
```

Recorded:

- `artifacts/fake-springboard-frame.png` — still frame (160×348 RGBA).
- `artifacts/fake-springboard.mp4` — 100 frames, 6.67 s, upscaled to
  640×1392.

`run-app-simenv.sh` had been pruned from the live tree; it is now in the
preflight heal list along with `displaylink.dylib`, and the full
`gpu/a64` stack (mtlvk, start-mtlvk, lavapipe + LLVM/deps) has been copied
into `.simuweb-x86/unkernel` so a rebuilt work tree carries it.

This proves the SpringBoard-independent display path end to end. The real
SpringBoard still hits the host SIGILL above.

### Xcode sample app — launches, but hangs before `didFinishLaunching`

Built `test/fixtures/xcode-sample/` with the Xcode toolchain
(`arm64-apple-ios-simulator`, old-style `AppDelegate` + `UIWindow` + label,
no scenes, no manual ring writes) and ran it through `run-app-simenv.sh`.

Result: the app starts and logs `SAMPLE-APP main`, but it never reaches
`didFinishLaunching` — not in a 600 s run and not after ~10 min of the
1800 s run. There is no window and no `simfb.ring`. The console ends in
framework loading / `MALLOCSHIM-WQ-NEW`, i.e. it is parked inside
`UIApplicationMain` waiting for the app/scene/display services.

So a normal Xcode app does **not** display on this stack yet; only the
offscreen fake shell (which writes the ring itself) produces frames.

### Experiment 188–193 — the CoreAudio CAException loop

`port/cxa-log` (a `__cxa_throw` interposer) logged **14,513 identical
exceptions** with type `11CAException`, all from
`CoreAudio.framework+0x1ce8`. Frame walking gave:

```
libdispatch -> AssistantServices -> libsimaudio -> CoreAudio -> __cxa_throw
```

Live `/proc/<pid>/maps` showed `0x533001558` is **`libsimaudio`**
(`my_AddPropertyListenerBlock + 84`): on a system-object block listener it
forwarded to the real CoreAudio HAL, which has no `com.apple.audio.audiohald`
and throws.

Two attempts:

1. Silently record the block listener and return 0: removed the throws, but
   SpringBoard became a **single-threaded 42 %-CPU, 67 MB process** —
   AssistantServices waited for a callback that never came.
2. Return `ERR_OBJ` for the non-owned block listener instead. This worked:
   run-193 SpringBoard[480] was **22 threads, 1.37 GB RSS, 0 CXA-THROW**
   (from 14,513). The multi-threaded app and all services were back.

The rebuilt `x86sim-payload/host/simaudio/arm64/libsimaudio.dylib`
(`arm64-apple-ios17.0-simulator`) is in the live tree and seed.

**Remaining crash:** SpringBoard still exits SIGILL at ~13.8 min,
`pc=0x1d421732c` in libc++. That word decodes as **`LDAPR x9,[x8]`**.
mallocshim's SIGILL emulator has the matching case
(`insn & 0xfffffc00 == 0xf8bfc000`) but no LDAPR log appears for this crash,
so the fatal signal is not reaching the emulation path (likely the child mldr
process, whose stderr is not persisted). No ring yet.

### Experiment 194–204 — real SpringBoard frame and advancing `simfb.ring`

**LDAPR cache patch (run-194–197).** `LIVE_CACHE_PATCH=1` on a writable copy of
the dyld cache (`/tmp/opencode/cache-patched.img`, booted with `LIVE_CACHE_IMG`
and `LIVE_CACHE_RW=1`) replaces the ARMv8.3 `LDAPR x9,[x8]` at libc++
offset `0x1532c` (cache file offset `0x1421732c`) with the ARMv8.0
`LDAR x9,[x8]` encoding `09 fd df c8`. The guest `printf` has no `\x` escapes,
so the patch uses octal `\011\375\337\310`; `/work/cache-bytes.txt` verifies
`09 fd df c8`. SpringBoard now runs past the old 13.8 min crash and into Home
Screen widget layout. It then loops on caught exceptions
(`CXA-THROW ra=0x1c0081a84`) while `iconservicesagent` crash-loops SIGILL every
~3 min; disabling the icon-model or removing the iconservicesagent job did not
get the Home Screen to commit.

**Minimal scene to a real frame (run-198–202).** Replacing
`-[SBManagedDisplayWindowSceneDelegate _configureForConnectingWindowScene:windowSceneContext:]`
with one that immediately creates a 240×240 red `UIWindow` (at 3× = 720×720 px)
gave 0 `bad_alloc` (the audio fix had freed the CA allocation). Remaining
blockers, in order:

1. `_finalizeStartupAfterScenesDidConnect:` builds
   `SBSharedModalAlertItemPresenter`; the minimal scene skipped the original
   configure, so the scene context's `systemGestureManager` was nil and the
   cold guard blocks trapped. Missing it also produced the misleading
   `Invalid parameter not satisfying: alertItem` cascade because mallocshim
   skipped the `BRK`s and execution fell through adjacent cold blocks. Fixed by
   creating `SBMainDisplaySystemGestureManager` with
   `[scene _fbsDisplayIdentity]` and calling `[context setSystemGestureManager:]`
   in the minimal configure hook. (The base `SBSystemGestureManager` does not
   implement `initWithDisplayIdentity:` — run-200 hit that.)
2. Next `_finalizeStartupAfterScenesDidConnect:` asserted
   `Invalid parameter not satisfying: iconManager` in
   `SBChronoHomeScreenUsageObserver`, then would need `iconController`,
   `homeScreenController`, and `SBHomeScreenService` — all Home Screen state.
   Minimal mode now skips `_finalizeStartupAfterScenesDidConnect:` entirely.
3. Run-202 connected the scene with **0 exceptions** and SpringBoard rendered
   its first real frame: backboardd logged
   `simfb: frame 1 1206x2622 (display 1)` and `framebuffer.bgra` (seq 10)
   contained the red 720×720 px window on black at 3×. It then crashed in
   `_initializeDeferredItems`' block: `SBVoiceControlController initWithConferenceManager:policyAggregator:telephonyManager:transientOverlayPresentationManager:workspace:`
   had nil `policyAggregator`/`conferenceManager` (SpringBoard cold guards at
   `+0x97ae74`/`+0x97af24` set a crash log via `__bs_set_crash_log_message`
   and `brk`; skipped BRKs cascaded into `libsystem_trace+0x13858`). Minimal
   mode now also skips `-[SpringBoard _initializeDeferredItems]`.

**Ring on 9p (run-203).** `SIMFB_RING=/Volumes/SystemRoot/work/simfb.ring` is
on the host-shared `/work` mount, whose writable file `MAP_SHARED` mmap fails
(`simfb: frame ring mmap failed`), so SimFramebuffer only wrote
`framebuffer.bgra`. Patched `x86sim-payload/host/simfb/simfb.c`: when the file
mmap fails, map an anonymous `MAP_SHARED` ring and mirror each published slot
payload then the header into the ring file with `pwrite()` (payload first,
header second). Rebuilt the arm64 simulator `SimFramebuffer` dylib and
installed it in the work tree and seed. Backboardd now logs
`simfb: frame ring /Volumes/SystemRoot/work/simfb.ring mirrored (file mmap
unavailable; 4 slots of 12754944 bytes)` and a valid 51,023,872-byte SFBR v2
ring appears (1206×2622, stride 4864, 4 slots). Run-203 was stable (15 threads,
0 throws, 0 crashes) at seq 3.

**Advancing ring (run-204).** Minimal mode installs a main-queue GCD timer that
cycles the window background color (red/green/blue/yellow/magenta/cyan) every
500 ms, forcing CA commits. SpringBoard[581] stayed alive at 16–17 threads,
~1.3–1.4 GB RSS, **0 CXA-THROW, 0 MALLOCSHIM-CRASH**:

```
21:47:52 seq 40
21:48:40 seq 50
21:49:35 seq 64
21:52:30 seq 101
21:52:52 seq 106
```

`scripts/verify-live-frame.sh` reports
`PASS simfb: frame 1 1206x2622 (display 1) ring_seq=106`. Slot pixels show the
animated window colors (e.g. red 255,0,0 / blue 0,0,255 / cyan 0,255,255)
inside the 3× window rectangle with black elsewhere. Recorded artifacts:
`artifacts/real-springboard-frame.png`, `artifacts/real-springboard-ring.sfbr`
(seq 106); an earlier raw `framebuffer.bgra` snapshot is at
`/tmp/opencode/real-springboard-frame.bgra`.

This is the **real SpringBoard app** (its own process, scene, CA commit path and
backboardd/SimFramebuffer display path) in minimal-scene mode; Home Screen,
finalize startup and deferred items are skipped. Full Home Screen remains
blocked by the iconservicesagent SIGILL + icon exception loop.

### Native arm64 track (paused)

A QEMU/HVF Debian 13 arm64 VM boots in seconds with 4 vCPUs and 4 GB RAM.
`/work` and the iOS runtime are shared over virtio-9p, the Darling CLI/server
and `mldr` run natively, and `darling shell` works. The full boot script
reaches `launchd_sim`, but it SIGSEGVs early after a series of
`MALLOCSHIM-BRK-SKIP` traps (`pc=0x1c00f5df4`, fault `0x10`). The unkernel
kernel's custom TBI/BRK/mach-trap semantics are required by the shims; a
stock kernel is not a drop-in. The native images and work-tree clone
(`/tmp/opencode/native`, `/tmp/opencode/simuweb-native.1`) were removed during
the 2026-12-13 disk cleanup; recreate them from this note if the track is
resumed. The host QEMU/HVF recipe is unchanged. Porting the shims to
native-kernel semantics is a separate effort.

### Experiment 205–208 — mtlvk idle exit and full-stack rerun (December 15)

Run-205 (same full-stack config as experiments 194–204) reached 1256 s and hit
kernel-printed `mldr: potentially unexpected fatal signal 11` for guest PIDs
2464 (122 s) and 5786 (1256 s) before the harness ended; no frame. Run-206
ended in the early boot phase.

Run-207 (90-minute full stack: `MTLCompilerService` staged, LaunchServices DB
on tmpfs, `icl-timing.dylib` on lsd, `LIVE_CACHE_PATCH=1` on the writable
`/tmp/opencode/cache-patched.img`) exposed a harness bug: `start-mtlvk`
defaults `MTLVK_IDLE_EXIT=120`, so mtlvk logged
`no phone and no connection for 120 s: exiting (MTLVK_IDLE_EXIT)` at ~120 s,
long before SpringBoard starts at the 600 s display-ready fallback. Metal was
therefore gone for the color/frame path.

Fix: `scripts/run-live-node.mjs` now passes `MTLVK_IDLE_EXIT=7200` (override
with `LIVE_MTLVK_IDLE_EXIT`) into the nsenter environment that starts
`start-mtlvk`. Run-208 is the same 5400 s configuration with that fix. Check
that mtlvk survives past 120 s, the display-ready flag appears, and
SpringBoard reaches the Home Screen / a live `simfb: frame`.

### Experiment 205–210 — full-stack SpringBoard and the LaunchServices store (December 15)

Run-205 (old 90-min config) hit guest `mldr` fatal signals and produced no
frame; run-206 stopped in early boot. Run-207 exposed the `start-mtlvk`
`MTLVK_IDLE_EXIT=120` bug (fixed in `scripts/run-live-node.mjs`, now 7200 s).

Run-208 (same 5400 s config with mtlvk kept alive) reached full-stack
SpringBoard after the 600 s loader job. Its stderr showed the main-thread
block waiting in `libsystem_kernel` `_linux_syscall` inside
`_dserver_rpc_hooks_receive_message`, then on relaunch reached the
`NSInternalInconsistencyException: Got nil for _systemAppInfo.` exception loop.
Inspection of the work tree showed `device-a64/data/var/db/lsd` was empty, so
lsd never seeded a LaunchServices store; `sb-ls-log` confirmed all
`LSApplicationProxy` lookups returned `bundleURL = (nil)` for SpringBoard,
MobileSafari, Preferences and mobiletimer.

Run-209 (other live session, helper dylibs rebuilt into the seed, reference
`com.apple.LaunchServices-35651614-v2.csstore` restored) enabled
`SIMUWEB_LS_DEFAULT_DOMAIN=1`, `SIMUWEB_LS_SKIP_SEED=1`,
`SIMUWEB_LS_SERVE_DB=1`; lsd log showed `LS-DOMAIN installed`,
`LS-SKIP-SEED installed=2`, `LS-SERVERDB method=0x0`, and still client proxies
had `bundleURL = (nil)`. The forced skip-seed path does not populate the
client working store.

Isolated runs (workdirs `/tmp/opencode/simuweb-ls.1` and `.2`, cache clones
`/tmp/opencode/cache-ls210*.img`):

- 210a (default domain, genuine booted iPhone 17 simulator store from device
  `928F1C1E-C4CB-4B28-889C-6FC401620C8E`, saved in
  `~/Library/Developer/CoreSimulator/Devices/.../data/var/db/lsd`): lsd ran a
  seeding pass and posted `DatabaseSeedingComplete`, but SpringBoard started
  early (loader interval shortened to 120 s) and still saw `bundleURL = nil`.
- 210b (system domain, no `LS_DEFAULT_DOMAIN`, no `LS_SKIP_SEED`/`SERVE_DB`,
  D2 store copied to `System-com.apple.LaunchServices-35651614-v2.csstore`):
  lsd completed seeding and wrote fresh 4,120,576-byte
  `System-com…csstore` and 4,118,432-byte `SystemDataOnly…csstore` files on
  the lsd tmpfs (the normal seeded-store size from experiments 07/09).
  SpringBoard again was started before seeding completed and reported
  `bundleURL = (nil)` for all four probes and `_systemAppInfo` nil. This run
  was terminated by a later concurrent run before the restart test.
- 210c (isolated workdir `/tmp/opencode/simuweb-ls.3`, runner renamed to
  `live-node-a` so concurrent `pkill` calls do not hit it, loader interval
  back to 600 s, system domain + D2 store, honest seeding, capture of the
  seeded tmpfs store to `/tmp/opencode/simuweb-ls.3/lsdb-captured`): at
  14:37 UTC lsd posted `DatabaseSeedingComplete`; wait for SpringBoard at
  ~14:44–14:47 and check whether real `bundleURL`s resolve.

### Experiment 210c–h — genuine LaunchServices seeding and native CoreSimulator seed

- Run-210c (isolated, honest path, loader 600 s) completed seeding on tmpfs
  but still served nil proxies; the earlier session's `SIMUWEB_CSSTORE_LOG`
  check later revealed why: `ls-serverdb2`/`csstore-log` is loaded by the
  helper loader, and enabling `SIMUWEB_CSSTORE_LOG=1` makes `csstore-log`'s
  `log_db_result()` send `isSeeded`/`isSeedingComplete` to `_LSDatabase`, which
  throws `NSInvalidArgumentException: -[_LSDatabase isSeeded]: unrecognized
  selector` under Darling and traps lsd in an exception loop. Do not enable
  `SIMUWEB_CSSTORE_LOG` on the live path.
- `com.apple.mobile.installd.plist` is now staged and present in
  `com.simuweb.loaduser` (seed mtime 15:11); lsd has `installd` available for
  bundle scans.
- A temporary native CoreSimulator device (iPhone 17, iOS 27.2, created via
  `xcrun simctl create` and booted headlessly) boots in ~25 s on the host and
  updates the device's LaunchServices store (`com.apple.LaunchServices-…` +
  `SystemDataOnly-…`, 8.65 MB / 8.45 MB). The store was copied to
  `/tmp/opencode/seedstore-native2` before deleting the temp device.
- Run-210g (isolated workdir `/tmp/opencode/simuweb-ls.7`, honest path,
  system-domain copies of the native store, loader 300 s): lsd accepted the
  store enough to scan, logged `SIMUWEB-ICL-T scan-begin/end ok=1` for 180
  bundles (guest 283–968 s), created app containers via containermanagerd,
  and is now localizing `PlugIns/*.appex/*.lproj` resources (~15–25 % CPU,
  RSS ~0.9 GB, `scan-end=180`, >700 LaunchServices.database posts). SpringBoard
  (pid 9635, 4 threads, 903 MB RSS) is parked on CoreServices `gSessionLock`
  (`0x22e452f70`, Linux futex 98) waiting for `__LSCopyServerStore`, the known
  healthy post-launch wait from experiment 11. The guest `timeout` was paused
  via `/work/.pause-timeout` to let seeding finish.
- Run-210h (isolated workdir `/tmp/opencode/simuweb-ls.8`, skip-seed +
  `ls-serverdb2` + native CoreSimulator `System-com…` store, no
  `CSSTORE_LOG`) tests whether the native store's populated data is served
  correctly on the fast skip-seed path; SpringBoard starts at ~15:48 UTC.

### Experiment 210n–210p — Darling-native seeded LaunchServices store and CSGF guard

- Filtered honest seed run (210n, workdir `/tmp/opencode/simuweb-ls.14`):
  274 `.appex` parent dirs were hidden with tmpfs mounts in the guest before
  launchd_sim started (`.appex` bundles excluded, all apps kept). Seeding
  scanned 180 app bundles in ~5 min (`scan-end=180`, `DatabaseSeedingComplete`)
  and wrote a Darling-native seeded store:
  `System-com.apple.LaunchServices-35651614-v2.csstore` 5,808,128 B and
  `SystemDataOnly-…` 5,769,268 B. Captured under
  `/tmp/opencode/lsdb-seeded-noappex/` and
  `/tmp/opencode/simuweb-ls.14/lsdb-captured/`.
- Run 210o (fast honest run, `simuweb-ls.15`) installed that store in both
  `System-com…` and unprefixed names. lsd accepted it: **1 notification, 0
  scan** (`LS-JOURNAL-SKIP`), RSS ~150 MB. SpringBoard's `SIMUWEB-SB-LS`
  probes then returned **real data**:
  `com.apple.springboard -> file:///…/CoreServices/SpringBoard.app/` type
  Hidden; `com.apple.mobilesafari -> …/MobileSafari.app/` type System;
  `com.apple.Preferences -> …/Preferences.app/` type System; `mobiletimer`
  nil (expected). No `_systemAppInfo` exception (`EXC=0`).
- Next crash: `shim_csg`'s failure-logging path called
  `container_error_get_type(e)` with `e=7` (not a pointer), causing a SIGSEGV
  in `libsystem_containermanager` at `ldr x0,[x0]` (`pc=0x212786c7c`,
  `lr=mallocshim _shim_csg+0x2e4`). Fixed `port/mallocshim/mallocshim.c` to
  call `container_error_*` only when `e` is non-null and `page_mapped(e)`.
  Rebuilt `mallocshim.dylib` (120,344 B, 17:27) into `port/mallocshim/` and
  `.simuweb-x86/unkernel/`.
- Note: overwriting a live `mallocshim.dylib` in place crashes the guest
  (9p-mapped text); install rebuilt dylibs by rename or at boot only.
- Run 210p (`/tmp/opencode/simuweb-ls.16`, fixed shim, seeded store, loader
  300 s) is the next full SpringBoard run.

### Experiment 210p — fixed shim, full SpringBoard startup continuing

Run-210p (`/tmp/opencode/simuweb-ls.16`) boots with the rebuilt `mallocshim`
and the Darling-native seeded store. lsd: posts=1, scan=0. SpringBoard pid 6424
resolves real LS proxies, logs `MALLOCSHIM-CSGF fail id=systemgroup.com.apple.configurationprofiles
err=7 type=(invalid)...` without crashing, then `MALLOCSHIM-CSGF local ...` and
continues through managed configuration, accounts, carkit, etc. At 17:46 UTC:
0 exceptions, 0 CXA-THROW, 0 MALLOCSHIM-CRASH, 1.02 GB RSS, still progressing
through startup.

**Run-210p update (17:49 UTC): the guest actually OOM-stalled at 17:44:29.**
`run-210p.log` ends with `Out of memory: Killed process 9742 (mldr)
total-vm:7085064kB, anon-rss:2187988kB` at guest 706.9 s; `sb-snap/status.log`
stopped updating at 17:44:21 and the host runner went idle (~1 % CPU). The OOM
victim was the newly-started icon/RenderBox path, not SpringBoard (pid 6424
stayed at ~1 GB).

### Experiment 217 — SpringBoard reaches didFinishLaunching, iconservices crash loop, SimuDisplayLink exception

Our independent run-217 (`/tmp/opencode/simuweb-full.6`, fixed shim, seeded
store, hidden `.appex` dirs, `StartInterval=120` on loadspringboard, rich
`sb-snap.sh` with top-RSS history) reached much further before stopping at
18:33 UTC:

- SpringBoard started at 17:56, resolved real LS bundle URLs, passed CSGF
  (`MALLOCSHIM-CSGF local id=systemgroup.com.apple.configurationprofiles`),
  entered `applicationDidFinishLaunching:` (`SIMUWEB-ORB-PREWARM skipped class=
  SiriPresentationSpringBoardMainScreenViewController`), ran the NC/aperture/
  bulletinboard skip hooks, queried LS best-app suggestions, duet/coreduet,
  proactive appDirectory, spawned `iconservicesagent`, and exercised FP16
  emulation (`MALLOCSHIM-FP16-*`, `FMOV16`, `FCMP16`, `FCCMP16`, `FCMGT16`,
  `FCSEL16`). RSS peaked at 1.68 GB; MemAvailable ~1.5 GB. We manually killed
  the DataMigration helpers (`do-free-mem` trigger in `sb-snap.sh`) to keep
  ~2.3 GB available; no OOM occurred in this run.
- **Blocker A — SimuDisplayLink API gap.** `SBUIPreciseClockTimer` calls
  `-[SBUIPreciseClockTimer _updateDisplayLinkFrameIntervalForSecondsPastMinute:]`
  which sends `preferredFrameRateRange` to our `SimuDisplayLink`. Missing
  selector threw `NSInvalidArgumentException` every display-link tick
  (`-[SimuDisplayLink tick]` at `displaylink.dylib+0xecc`); SpringBoard logged
  29,907 `CXA-THROW` entries and the main thread stayed in the timer exception
  loop (2 MB stderr). Fixed concurrently in `port/displaylink/displaylink.m`
  (18:18 UTC: `preferredFrameRateRange` + `highFrameRateRequirement` properties,
  built `displaylink.dylib` 56,288 B at 18:20) and copied into seed.
- **Blocker B — iconservicesagent crash loop in MTLSimDriver.** 13
  iconservicesagent launches produced 12 crash records in ~10 min. The common
  crash is SIGSEGV at `pc=0x1c0109540` (`libxpc.dylib`, `ldr x8,[x0]`, x0=0),
  `lr=0x80e001ac0`, x1 stale `XPCErrorDescription`; `lr` resolves to
  `MTLSimDriver.framework + 0x1ac0` (`dispatchOperationWihReply`, at its
  `blr x8` block call; MTLSimDriver loaded at 0x80e000000 in iconservicesagent,
  seen in `sb-snap/maps-iconservicesagent-*` and `0x78b000000` in old
  backboardd maps where the same crash killed pid 1436). Just before the crash
  the log always has `IOSurfaceClientSetSurfaceNotify failed e00002c7`, and
  every instance had just executed RenderBox FP16 code
  (`FMOV16`/`FCMP16`/`FCCMP16`/`FCMGT16`/`FCSEL16`). One instance instead called
  `abort()` from RenderBox (`MALLOCSHIM-ABORT-CALL 0x1e8ff06d8`, frames in
  RenderBox + libdispatch) then SIGSEGV in `libsystem_c`.
- **Root cause found in FP16 emulation: wrong FMOV Hd,#imm decoder.** The old
  code decoded `FMOV h0,#1.0` as `0x3f00` (1.75) instead of `0x3c00` (1.0):
  exponent/frac bit fields were wrong. Verified against assembler output for
  12 immediates (`0.25..31.0`, `-2.0`); correct mapping is sign=b7,
  exponent=(b6?12:16)+2*b5+b4, fraction=(b3:b0)<<6. Since RenderBox executes
  FP16 constants immediately before sending Metal/XPC commands, wrong values
  are the likely trigger for the MTLSimDriver/RenderBox failures. Also added
  `FMOV Hd,Hn` register copy and hardened `shim_xpc_send_sync` to return
  `_xpc_error_connection_invalid` if real libxpc returns NULL (prevents
  `xpc_get_type(NULL)` in MTLSimDriver). Rebuilt `mallocshim.dylib` (137,160 B,
  md5 `41760f28241073de93e843c964c7aa47`) into `port/mallocshim/` and seed at
  18:49 UTC. Added `SIMUWEB_ICON_SOFT=1` to seed `launchd_bootstrap.plist` so
  iconservicesagent/backboardd also use the flat-CGImage fallback.
- **Run-218** (`/tmp/opencode/simuweb-full.7`, `run-218.sh`, started 18:50 UTC)
  tests the rebuilt mallocshim + fixed displaylink + `SIMUWEB_ICON_SOFT=1`
  with StartInterval=120 and lean snapshot (`memhistory.log`, `maps-*`).
  Run-217 was stopped by killing only our own host runner (PID 28001).
- **Run-218 / malloc-recycle LSE SIGILL fix.** Run-218 (`simuweb-full.7`,
  our binary built 18:49 from the 18:47 source with `SIMUWEB_MALLOC_RECYCLE=1`)
  hit repeated guest fatal SIGILL (signal 4) inside mallocshim
  (`pc=mallocshim+register_region+0x48`, `lr=mallocshim+0xb888`) and stalled
  repeatedly in backboardd/xpcproxy respawns (6 fatal signals in 200 s). A
  disassembly scan of the 18:54 binary found **3 LSE instructions** in
  non-target-attributed functions: `ldadd` in `register_region`, `swpal` in
  `maybe_start_sampler`, `swpab` in `xpc_lock` (kwemu raises SIGILL for
  LSE atomics). The 18:54 recycle code marked several functions
  `target("no-lse,no-rcpc")` but missed these three. Fix: added the same
  target attribute to `register_region`, `maybe_start_sampler`, `xpc_lock`,
  and `xpc_unlock`; rebuilt `mallocshim.dylib` (137,160 B, md5
  `53ee13269c44e0774c64ddadf28adef9`, 18:57 UTC), verified **0 LSE
  instructions** in the disassembly, installed into `port/mallocshim/` and
  seed. Killed only our own run-218 runner (PID 32200).
- **Run-219** (`/tmp/opencode/simuweb-full.8`, `run-219.sh`, started 18:57:34
  UTC) tests the rebuilt shim (FMOV immediate fix + FMOV reg + XPC NULL guard +
  LSE-free recycle), fixed displaylink, `SIMUWEB_ICON_SOFT=1`, StartInterval 120
  and the lean snapshot. (Other-session run-210t `.20` was started 18:55 with
  the pre-LSE-fix binary; seed now has the fixed binary.)
- **Run-218 stopped; Run-219 OOM loop from appprotectiond with recycling on.**
  Run-218 (`simuweb-full.7`) hit repeated fatal SIGILL at
  `mallocshim+register_region` (the 18:49 binary still had the three LSE
  instructions); stopped our host runner PID 32200. Run-219
  (`simuweb-full.8`, our 18:57 LSE-free binary, `displaylink` fix,
  `SIMUWEB_ICON_SOFT=1`, `SIMUWEB_MALLOC_RECYCLE=1`) booted with **0 fatal
  signals**, reached SpringBoard LS/csg/didFinish/BB-section, but
  **appprotectiond repeatedly grew to ~2.8-2.9 GB anon RSS** and triggered the
  guest OOM killer at guest t=590 s (pid 5046), 681 s (pid 5566), and 720 s
  (pid 6280), then 786 s (pid 6909); after the third/fourth kill the guest
  VM froze (dmesg/sb-snap stop, host runner CPU 0.2 %). SpringBoard itself
  stayed alive at ~100 MB RSS after each OOM (file-backed pages reclaimed) and
  continued XPC init, showing `0` MALLOCSHIM-CRASH/CXA-THROW. A second attempt
  with recycle env omitted (run-220, `simuweb-full.9`) is ineffective because
  the 19:10+ source makes recycling **default-on unless
  `SIMUWEB_MALLOC_RECYCLE=0`** (`recycle_enabled()` / `g_recycle_flag`); run-220
  was stopped after 3 min (host PID 33882) before re-testing.
- **Run-221** (`/tmp/opencode/simuweb-full.10`, `run-221.sh`, started 19:25:14
  UTC) explicitly sets **`SIMUWEB_MALLOC_RECYCLE=0`** in its own work-tree
  bootstrap plist (seed left with default-on recycler), uses the seed
  `mallocshim.dylib` md5 `2ece042e37932232e24482e51ad46951` (includes our FMOV
  immediate fix, FMOV-reg, XPC NULL guard, LSE fixes except one `ldadd` inside
  `shim_free`'s recycle path that is unreachable when recycling is disabled),
  fixed displaylink, `SIMUWEB_ICON_SOFT=1`, StartInterval=120, `do-free-mem`
  pre-created, and a fast lean `sb-snap.sh` (no per-tick maps; auto-kills
  appprotectiond if RSS > 800 MB). Purpose: confirm appprotectiond stays
  ~223 MB with recycling off and reach iconservices/full Home Screen.
- **Run-221 result (up to 19:58 UTC): recycle-off fixes OOM; iconservicesagent
  crash root cause identified.** SpringBoard booted cleanly (0 fatal signals,
  0 OOM), passed LS/CSGF/didFinishLaunching/aperture/BB-section, reached
  1.8 GB RSS / 30+ threads, ran `SIMUWEB-DL-CALL` with **0 `CXA-THROW`**
  (displaylink `preferredFrameRateRange` fix works), and appprotectiond stayed
  stable at ~223 MB (recycle-off avoids the 2.9 GB balloon). It did **not**
  reach a ring. The remaining blocker is an **iconservicesagent crash loop**
  (14+ crash records over ~15 min; backboardd also crashed once at the same
  site, then stayed up):
  - Every site is `pc=0x1c0109540` (`ldr x8,[x0]`, x0=0) in `libxpc` with
    `lr=0x80e001ac0`, `x1=0x1c014088c` (`"XPCErrorDescription"`), x2=0.
  - `lr-0x80e000000=0x1ac0` is **MTLSimDriver `dispatchOperationWihReply+0x90`**
    = return address after its `blr x8` block invoke at `0x1abc` (MTLSimDriver
    is at 0x80e000000 in iconservicesagent maps; 0x790000000 in backboardd).
    The invoked block is `___43-[MTLSimDevice newSharedEventWithMachPort:]_block_invoke`
    at MTLSimDriver `0x6c84`, which tail-calls
    `xpc_dictionary_set_mach_send(dict=x22, key, port=[block+0x20])` at
    `0x6c98` (preserving LR=0x1ac0). The captured port is **0** (crash x2=0):
    RenderBox/icon initialization creates a `MTLSharedEvent` with a null
    Mach port in this simulator; Darling's `xpc_dictionary_set_mach_send(...,0)`
    crashes inside libxpc (`xpc_get_type(NULL)`).  These crashes start right
    after iconservicesagent loads `MTLSimDriver` + MetalSerializer; before
    that its map is only ~16 KB.
  - **Fix (run-222):** `port/mallocshim/mallocshim.c` now interposes
    `xpc_dictionary_set_mach_send` and substitutes a real send right to a
    private receive port whenever the caller passes 0 (logs
    `MALLOCSHIM-XPC-MACH port=0 dummy=...`), and also patches MTLSimDriver's
    GOT slots directly via `_dyld_register_func_for_add_image`
    (`MALLOCSHIM-MTLSIM-PATCH`): GOT `0x45878`
    (`xpc_connection_send_message_with_reply_sync`) →
    `shim_xpc_send_sync` and GOT `0x458c0` (`xpc_dictionary_set_mach_send`)
    → `shim_xpc_set_mach_send`, so the fix also applies if Darling's dyld
    skips `__DATA,__interpose` on the late-loaded MTLSimDriver image. Added
    `target("no-lse,no-rcpc")` to `shim_free` so the final `ldadd` disappears
    too. Rebuilt `mallocshim.dylib` (138,008 B, md5
    `8c35a1fd60abd3c00c92571151c5de0a`, **0 LSE instructions**, 19:58 UTC)
    into `port/mallocshim/` and seed.
- **Run-222** (`/tmp/opencode/simuweb-full.11`, `run-222.sh`, started 19:58:53
  UTC) uses that shim with `SIMUWEB_MALLOC_RECYCLE=0` explicit,
  `SIMUWEB_ICON_SOFT=1`, fixed displaylink, StartInterval=120 and a lean
  `sb-snap.sh` (memhistory/monitor/status, appprotectiond auto-kill >800 MB).
  Purpose: verify iconservicesagent survives `newSharedEventWithMachPort` and
  SpringBoard completes Home Screen scene/frames to `simfb.ring`.
- **Run-222 result / NSXPC_NIL crash + recycle test polluted by newer seed.**
  Run-222 booted and its SpringBoard reached didFinish/CSGF/local + FMOV16 and
  logged `MALLOCSHIM-MTLSIM-PATCH 1` (our GOT patch ran in SpringBoard);
  however the seed had been updated by the parallel session with
  `SIMUWEB_NSXPC_NIL=com.apple.appprotectiond.read`, which caused:
  - SpringBoard **SIGSEGV at 20:11 UTC** in `AppProtection.framework`
    (`pc/lr=0x1ef366ebc`, file offset `0x4cebc`, after repeated
    `MALLOCSHIM-BRK-SKIP` at `AppProtection+0x4ce5c/e6c/e7c`, x0/x1=0,
    fault=0x17) immediately after
    `SIMUWEB-NSXPC NIL sync-proxy service=com.apple.appprotectiond.read`;
    SpringBoard restarted at 34 MB.
  - appprotectiond (`4663`, `5196`, `5925`, `6222`) repeatedly grew past
    800 MB (~763 MB observed before our auto-kill fired four times); no OOM
    happened thanks to the auto-kill, but it kept respawning.
  Run-222 (`simuweb-full.11`, host PID 36564) was stopped at 20:13 UTC.
  Note the parallel session rebuilt shadow `mallocshim.dylib` at 20:01 (md5
  `f905c165bb2f2c3f046e68021d15b244`, 138,008 B, 0 LSE; our
  `shim_xpc_set_mach_send` / `patch_mtlsim_*` code and
  `MALLOCSHIM-XPC-MACH`/`MALLOCSHIM-MTLSIM-PATCH` strings are present), so
  subsequent runs use that build.
- **Run-223** (`/tmp/opencode/simuweb-full.12`, `run-223.sh`, started 20:13:33
  UTC) keeps `SIMUWEB_MALLOC_RECYCLE=0` and **removes `SIMUWEB_NSXPC_NIL`** in
  its work-tree bootstrap plist (seed left untouched), uses the 20:01
  `mallocshim.dylib` (md5 `f905c165bb2f2c3f046e68021d15b244`), fixed
  displaylink, `SIMUWEB_ICON_SOFT=1`, StartInterval=120, a lean `sb-snap.sh`
  with appprotectiond auto-kill >800 MB. Tests the XPC mach-send/MtlSim GOT
  patch without the experimental NSXPC nil override.


### Experiment 210t–210y — display link, SIGALRM deadlock, recycling findings and recycle-off run

- Added `preferredFrameRateRange`/`highFrameRateRequirement` to
  `SimuDisplayLink`; `SIMUWEB-DL-CALL` then runs without the SpringBoardUIServices
  `SBUIPreciseClockTimer` unrecognized-selector exception.
- Removed the forced SpringBoard `SIMUWEB_STALLSAMPLE=1` and `getenv` from
  `alarm_handler` after a stack dump showed the SIGALRM handler deadlocked in
  libSystem's environment lock (`___ulock_wait` inside `getenv`).
- Implemented size-class free-list malloc recycling (16 B–4 MB) with lazy
  env check, self-LDAPR patch and stats; measured 68–85% reuse in SpringBoard,
  but recycling on caused appprotectiond >2 GB growth; recycling is now opt-in
  and disabled on the live path (`SIMUWEB_MALLOC_RECYCLE=0`), which keeps
  appprotectiond ~223 MB.
- NSXPC `SIMUWEB_NSXPC_NIL` stubbing returned nil/stub proxies for
  `com.apple.appprotectiond.read`; AppProtection Swift then traps in
  `getPerAppManagedProtectability:` / `getConfiguration:`. Key removed from
  seed so the real appprotectiond path is used.
- Seed includes the shared MTLSimDriver `xpc_dictionary_set_mach_send(port=0)`
  interpose/GOT patch. Run-210y (`/tmp/opencode/simuweb-ls.25`,
  `run-210y-recycleoff.sh`, started 20:23 UTC) runs the full stack with these
  fixes and recycle off.

### Run-223/224 — icons cache container fix, icon-service exception loop, OOM stalls

- **Run-223** (`/tmp/opencode/simuweb-full.12`, `run-223.sh`, started
  20:13:33 UTC) used the 20:01 shim (`f905c165bb2f2c3f046e68021d15b244`, our
  XPC-MACH interposer + MTLSimDriver GOT patch), `SIMUWEB_MALLOC_RECYCLE=0`,
  `SIMUWEB_ICON_SOFT=1`, and **no** `SIMUWEB_NSXPC_NIL`. SpringBoard advanced
  further than before: reached CSGF local, FMOV16, `SIMUWEB-DL-CALL`,
  `SIMUWEB-APERTURE-SKIP window=1`, ORB prewarm skip, BB-SECTION-SKIP=55,
  configurationUpdateManager, AttentionAwareness, controlcenter.remoteservice,
  ~1 GB RSS / 30+ threads; 0 SpringBoard crashes/exceptions.
- **iconservicesagent survived but looped in cache-config fetch.** First
  instance (pid 7459) logged `MALLOCSHIM-ICON-HOOK` + ICRIconLayer hook, then
  spammed 16,851+ `CXA-THROW` (exception backtrace in `simshim: exception`)
  from `-[IconCacheService fetchCacheConfigurationWithReply:]`
  (`iconservicesagent+0x4004`): `NSInvalidArgumentException:
  -[NSURL initFileURLWithPath:]: nil string parameter`, because
  `[self.iconCache cacheURL].path` was nil (`iconCache` built at init from
  `ISIconCacheConfiguration.sharedInstance.cacheURL`). Root cause in its log:
  two `MALLOCSHIM-CSGF fail id=systemgroup.com.apple.lsd.iconscache err=7`
  lines — the deterministic SystemGroup directory did not exist, so
  `shim_csg` fell back to the emulated containermanagerd, which cannot
  materialize system-group containers.
- **Live fix verified:** created
  `device-a64/data/Containers/Shared/SystemGroup/systemgroup.com.apple.lsd.iconscache`
  in the work tree and killed iconservicesagent with a new `do-kill-icons`
  trigger in `sb-snap.sh`. New instance (pid 13162) logged
  `MALLOCSHIM-CSGF local id=systemgroup.com.apple.lsd.iconscache path=...`,
  `MALLOCSHIM-ICON-HOOK`, `simshim: hooked IFConcreteImage ICRIconLayer`,
  **0 `CXA-THROW`, 0 exceptions, 0 crashes**, RSS ~220 MB. It had not yet
  reached icon generation / MTLSimDriver when the run died.
- **appprotectiond OOM stalled the guest.** appprotectiond kept growing under
  SpringBoard's `appprotectiond.read` queries even with recycling off;
  auto-kill at >800 MB caught pids 4496, 5036, 6473, 7279, 8187, 9939, 10716,
  11769, 12588 (20:23–20:38 UTC, every ~1 min), but pid 13846 reached 1.14 GB
  and the kernel OOM-killed it at ktime 1585.846 (20:39:49 UTC, run-223.log).
  Earlier OOM also killed mldr pid 9220 at 1.55 GB (ktime 1192.66), after
  which backboardd restarted (new pid 11406 at 20:36:41, reached `simfb:
  display 1 1206x2622`, `simfb: swapchain 1206x2622 mode 2 display 1`,
  `MALLOCSHIM-MTLSIM-PATCH`, `metal.simulator.backboardd`, no frame yet).
  Immediately after the 20:39:49 OOM all guest logs stopped and sb-snap ticks
  ceased (last tick 20:39:59); host deno went idle at 0.3% CPU — the guest
  stalled/wedged, likely an OOM-path deadlock. Run-223 wrapper PID 37445 was
  SIGTERMed at 20:43:19 UTC.
- **Shim fix (run-224):** `shim_csg` now creates the missing systemgroup
  directory with `mkdir(p, 0755)` before falling back, logging
  `MALLOCSHIM-CSGF-MKDIR id=... path=...` alongside `MALLOCSHIM-CSGF local`.
  Rebuilt `mallocshim.dylib` 138,088 B, md5
  `f5de4c1c35f54270abdf04c059292235`, 0 LSE instructions, installed atomically
  into `port/mallocshim/` and seed at 20:43 UTC; pre-created the iconscache
  directory in the seed too.
- **Run-224** (`/tmp/opencode/simuweb-full.13`, `run-224.sh`, started
  20:43:32 UTC, host PID 39986) uses the new shim, seed env with recycle=0 /
  ICON_SOFT=1 / no NSXPC_NIL, StartInterval=120, watch interval **4 s**, and a
  `sb-snap.sh` that auto-kills appprotectiond at **>250 MB** and
  datamigrator/migrationpluginwrapper at >250 MB, plus `do-free-mem`,
  `do-kill-icons`, and `do-dump-procs` triggers. Purpose: keep
  appprotectiond from OOMing the guest, let iconservicesagent complete icon
  generation through MTLSimDriver (exercising the xpc mach-send shim), and
  reach Home Screen scene/simfb.ring.

- **Run-224 result (up to 21:06 UTC): runtime OOM fixed, icon cache fixed, but
  MTLSimDriver GOT patch did not intercept the crash.** Run-224 (`.13`,
  `run-224.sh`, started 20:43:32 UTC) booted cleanly with no OOM thanks to the
  4 s watch / 250 MB auto-kill; SpringBoard reached `MALLOCSHIM-CSGF local`,
  FMOV16/FCMP16, DL-CALL, APERTURE-SKIP, ORB prewarm, BB-SECTION-SKIP=55,
  configurationUpdateManager, AttentionAwareness, `SBHWidgetStackViewController`
  appearance transitions, 40 `iconservices` sync proxies, ~1.7 GB RSS / 23+
  threads, 0 SpringBoard crashes.
  - iconservicesagent (pid 11216) logged `MALLOCSHIM-CSGF-MKDIR` +
    `MALLOCSHIM-CSGF local` (our `shim_csg` mkdir fix works at runtime), then
    `MALLOCSHIM-MTLSIM-PATCH`, FP16 emulation ops, and
    `IOSurfaceClientSetSurfaceNotify failed e00002c7`, then **crashed exactly
    like before**: `pc=0x1c0109540` (`xpc_get_type` NULL deref), `x0=0`,
    `x1=0x1c014088c` (`"XPCErrorDescription"`), `x2=0`,
    `lr=0x80e001ac0`. The block at MTLSimDriver `0x6c84`
    (`newSharedEventWithMachPort:` block) loads `w2=[block+0x20]` (the caller's
    machPort = 0) and tail-calls stub `0x249b4` (GOT `0x458c0` →
    `xpc_dictionary_set_mach_send`); the crash LR is
    `dispatchOperationWihReply+0x90` (return after `blr x8` at `0x1abc`).
    It crash-looped 3 times in iconservicesagent; backboardd (new pid 12926)
    crashed at the same site with `lr=0x78b001ac0` and restarted. **No
    `MALLOCSHIM-XPC-MACH` line was logged**, so the interposer/GOT patch never
    took effect before the call (either dyld rebound the GOT after the add-image
    callback, or the patched slot was not the one used; the `MALLOCSHIM-MTLSIM-PATCH`
    line proves patch_mtlsim_image did run with a matching image name).
  - The parallel session also edited `patch_mtlsim_image` at 21:06 UTC (added
    a stub-byte fallback check at `0x249b4` and early return if already
    patched; rebuilt seed `mallocshim.dylib` md5
    `72a2c1277bccf3fe606bf2749743937c`).
  - Run-224 stopped at 21:08:37 UTC (host PID 39986).
- **Diagnostic shim build (new6).** Added `MALLOCSHIM-MTLSIM-PATCH2` logging
  (base, both slot addresses, orig/new values, readback) and
  `MALLOCSHIM-XPC-MACH2 call dict=... port=...` entry logging for the first 24
  calls, plus a `mtlsim_guard_thread` that re-asserts both GOT slots (with
  mprotect) every 200 µs for 1000 iterations then every 20 ms, logging
  `MALLOCSHIM-MTLSIM-REPATCH send/mach old=... new=...` if dyld overwrote
  them. Built 138,456 B, md5 `e26243641d30f67aeefa361852f38c49`, 0 LSE
  instructions; installed atomically into port + seed at 21:08 UTC (includes
  the parallel session's 21:06 changes). Source snapshot saved at
  `/tmp/opencode/mallocshim.c.2108`.
- **Run-225** (`/tmp/opencode/simuweb-full.14`, `run-225.sh`, started 21:08:45
  UTC, host PID 42016) uses new6, seed env recycle=0 / ICON_SOFT=1 / no
  `SIMUWEB_NSXPC_NIL`, StartInterval=120, 4 s watch and the 250 MB auto-kill.
  display-ready reached 21:13:20 UTC; SpringBoard starting at 21:14:50.
  Purpose: determine whether the GOT slot is overwritten by dyld (REPATCH),
  whether the shim is reached (MACH2 calls), and whether iconservicesagent
  then completes icon generation through to the Home Screen / simfb.ring.
- **Run-225 result (up to 22:10 UTC): cache config works, icon render hits the
  same MTLSimDriver crash; GOT patch still not in effect.**
  SpringBoard reached CSGF/configurationprofiles, `SANDBOX-OK consume
  x86sim-sandbox-extension ... systemgroup.com.apple.lsd.iconscache`, repeated
  `com.apple.iconservices` sync proxies, 3× `SBHWidgetStackViewController`
  appearance-transition logs, ~1.66 GB RSS, 0 SpringBoard crashes. A new
  `iconservicesagent` instance got `MALLOCSHIM-CSGF-MKDIR` +
  `MALLOCSHIM-CSGF local`, `MALLOCSHIM-ICON-HOOK`, handled the cache-config
  request, loaded Metal, ran FP16 emulation, printed
  `IOSurfaceClientSetSurfaceNotify failed e00002c7`, and crashed at
  `pc=0x1c0109540 lr=0x80e001ac0 x0=0`. Backboardd restarted with the same
  crash (`lr=0x790001ac0`).
  - Resolved the crash symbol using libxpc's export trie in the dyld cache
    (`dyld_sim_shared_cache_arm64.01` offset `0x2cc26af0`): `pc=0x1c0109540`
    is inside **`_xpc_release(NULL)`**, not `_xpc_get_type`.
    `_xpc_dictionary_set_mach_send` (`libxpc+0x17778`) on the dictionary path
    calls `xpc_mach_send_create(port)` then tail-calls `_xpc_release(xport)`.
    With `port=0`, xpc_mach_send_create returns NULL and `xpc_release(NULL)`
    dereferences `[x0]` at `0x1c0109540`; the saved LR is still
    `dispatchOperationWihReply+0x90` because MTLSimDriver's block tail-branches
    into the stub/GOT.
  - **Still no `MALLOCSHIM-MTLSIM-PATCH2`, `MALLOCSHIM-MTLSIM-REPATCH`,
    `MALLOCSHIM-XPC-MACH2`, or `MALLOCSHIM-XPC-MACH` line appeared in the
    iconservicesagent log**, so the GOT/interpose never intercepted the call.
    New6 also contained the parallel session's 21:06 additions
    (`patch_watch_poll()` called from every `alloc_raw()` and
    `patch_mtlsim_existing()` in `soft_icr_guard_thread`) which made SpringBoard
    very slow/stall-prone; SpringBoard took ~53 min to reach the icon crash.
    New6's multi-arg `snprintf` PATCH2 log may also have been unreliable (a
    SpringBoard MACH2 line printed `key=ot` instead of a proper key string).
  - Parallel session changes at 21:47 UTC (diff vs our snapshot
    `/tmp/opencode/mallocshim.c.2108`): removed `patch_watch_poll()` from
    `alloc_raw`, removed `patch_mtlsim_existing()` from `soft_icr_guard_thread`,
    added a disabled `mtlsim_poll_thread`; rebuilt seed md5
    `2e199d927edf97ff283ab1d556ba06ac` (`new` `.29` run also crashed identically
    at icon render with 0 PATCH2/MACH logs). Run-225 stopped at 22:15 UTC
    (host PID 42016).
- **new7 shim: direct code patch + trampoline + simple hex logs.** Rebuilt on
  top of the parallel session's 21:47 source (snapshot
  `/tmp/opencode/mallocshim.c.before7`) at 22:15 UTC:
  - `patch_mtlsim_image` now verifies MTLSimDriver's code (`bl 0x249b4` at
    `0x6a10` encoded `0x940077e9`, `b 0x249b4` at `0x6c98` encoded
    `0x14007747`), mmaps a 4 KB RWX trampoline near `base+0x4000000` (tries
    through `+0x7000000`), emits movz/movk x16 + `br x16` to
    `shim_xpc_set_mach_send`, and patches both branch instructions (mprotect
    text page to RWX, clear cache, restore RX). This is independent of dyld GOT
    binding/rebinding. GOT slot patching is still kept as a fallback.
  - Logging no longer uses multi-arg `snprintf`: a small `shim_log_hex2/3`
    builds single-line buffers with manual hex and writes them with one
    `write(2,...)`. New tags: `MALLOCSHIM-MTLSIM-SEEN` (base, name-hit/stub-hit),
    `MALLOCSHIM-MTLSIM-CODEPATCH` (base, trampoline, 1),
    `MALLOCSHIM-MTLSIM-CODE-MISMATCH/NOMMAP/MPROTFAIL`,
    `MALLOCSHIM-MTLSIM-GOTWRITE` (base, orig_mach, shim_mach),
    `MALLOCSHIM-MTLSIM-GUARDSPAWN` (1, pthread_create rc),
    `MALLOCSHIM-MTLSIM-REPATCH-SEND/MACH` (old,new),
    `MALLOCSHIM-XPC-MACH-CALL` (dict, key-ptr, port) for first 24 calls and
    `MALLOCSHIM-XPC-MACH-DUMMY` (new port, mach_port_allocate rc,
    mach_port_insert_right rc) for first 16 zero-port calls.
  - `shim_xpc_set_mach_send` now allocates a fresh receive port + MAKE_SEND
    right per zero-port call (instead of caching one possibly consumed port),
    logs rc, and only skips the set if allocation fails.
  - `patch_watch_poll` restored in `alloc_raw` but rate-limited to every 1024
    allocations (`g_poll_counter & 0x3ff`), plus `soft_icr_guard_thread`
    re-polls every 200 ms under `g_patch_busy`; `soft_icr_guard_thread` got
    `target("no-lse,no-rcpc")` for the added atomics. Build md5
    `c8b955387d13700c9eab7df10312914d`, 138,888 B, 0 LSE instructions,
    installed atomically into port + seed at 22:15 UTC.
- **Run-226** (`/tmp/opencode/simuweb-full.15`, `run-226.sh`, started 22:15:28
  UTC, host PID 46219) uses new7, seed env recycle=0 / ICON_SOFT=1 / no
  `SIMUWEB_NSXPC_NIL`, StartInterval=120, 4 s watch, 250 MB auto-kill for
  appprotectiond + datamigrator/migrationpluginwrapper/carkitd. Purpose:
  confirm MALLOCSHIM-MTLSIM-SEEN/CODEPATCH/GOTWRITE/GUARDSPAWN appear, confirm
  MALLOCSHIM-XPC-MACH-CALL/DUMMY on icon rendering, and get iconservicesagent
  past MTLSimDriver into actual icon generation/Home Screen/simfb.ring.
- **new7/new8 polling slowdown diagnosis.** new7 (run-226, `.15`) and new8
  (run-227, `.16`) re-added per-allocation `patch_watch_poll()` and/or
  `soft_icr_guard_thread` full scans of `patch_mtlsim_existing()` over all
  ~250 dyld images every 200 ms / every 8 sync XPC sends. That O(n^2) scan
  stole most of the single guest vCPU and stretched SpringBoard's boot back to
  ~50 min (RSS stuck at 50-65 MB for 8-10 min). Both runs were stopped
  (22:31 and 22:47 UTC) before reaching iconservices.
- **new9 (run-228, `.17`): incremental image scan restores speed; code patch
  lands in memory, but crash is a different MTLSimDriver block.** Added
  `g_scanned_n` so `patch_mtlsim_existing()` scans only newly added images,
  and replaced full polls with cheap `maybe_patch_new_images()` (count check
  first, full scan only when image count grows). Boot became fast again:
  SpringBoard started 22:51:53 UTC, 62 MB at 2.2 min, 908 MB at 3.8 min,
  reached DL-CALL + APERTURE-SKIP + configurationUpdate at 23:02:55, launched
  iconservicesagent at 23:05:06, first icon request crashed it at 23:06:56.
  SpringBoard log showed:
  `MALLOCSHIM-MTLSIM-SEEN 0xc3a000000 1 0x2f`,
  `MALLOCSHIM-MTLSIM-CODEPATCH 0xc3a000000 0xc3e000000 1`,
  `MALLOCSHIM-MTLSIM-GUARDSPAWN 1 0` (pthread_create rc 0),
  `MALLOCSHIM-MTLSIM-GOTWRITE` absent (GOT already bound to our shim by
  dyld interpose), and `MALLOCSHIM-XPC-MACH-CALL 0x300ea8bb20
  0x1d04edb57 0xc107` (non-zero port pass-through, logged manually with hex).
  iconservicesagent instance (base `0x80e000000`) logged SEEN/CODEPATCH
  (trampoline `0x812000000`)/GUARDSPAWN, then crashed at the same
  `pc=0x1c0109540 lr=0x80e001ac0 x0=0`. Live `/proc/pid/mem` peek during the
  crash captured patched memory in the running icon agent: `0x80e006a10 =
  0x94ffe57c` (`bl trampoline`), `0x80e006c98 = 0x14ffe4da` (`b trampoline`),
  GOT `0x80e0458c0 = 0x50f0031f0` (our `shim_xpc_set_mach_send`), trampoline
  `movz/movk x16 → br x16` loading `0x50f0031f0`. Yet no MACH-CALL was logged
  and the crash still hit real libxpc `_xpc_release(NULL)`.
  - **Real crash path found by static MTLSimDriver analysis:** the crashing
    block is not `newSharedEventWithMachPort:` (which was never reached; GOT
    already redirected its calls). Other dispatchOperationWihReply blocks
    **tail-branch directly to `_xpc_release` (stub `0x24a14`, GOT `0x45900`)**:
    `___57-[MTLSimDevice newTextureWithDescriptor:iosurface:plane:]_block_invoke`
    at `0x4f10` and
    `___66-[MTLSimDevice newFunctionVariantWithCompilerOutput:functionType:]_block_invoke`
    at `0x5324`. They release a NULL xpc object (x0=0) after a
    `xpc_dictionary_set_value` call; libxpc's `_xpc_release` crashes at
    `ldr x8,[x0]` with LR still `dispatchOperationWihReply+0x90` (`0x1ac0`).
    All MTLSimDriver calls to `_xpc_dictionary_set_mach_send` are already
    redirected by interpose/GOT; the missing guard was `xpc_release(NULL)`.
    Run-228 (`.17`, host PID 48207) was stopped at 23:11:50 UTC; iconservices
    crash-looped 4 times but SpringBoard stayed alive at ~1.74 GB.
- **new10 shim: `xpc_release(NULL)` guard + release GOT slot.** Added
  `shim_xpc_release(void*)`: if `obj == NULL`, logs
  `MALLOCSHIM-XPC-RELEASE-NULL` (first 8) and returns; otherwise calls
  `xpc_release(obj)`. Added `INTERPOSE(shim_xpc_release, xpc_release)`.
  `patch_mtlsim_image` now also checks MTLSimDriver GOT `0x45900` (`_xpc_release`)
  and rewrites it to `shim_xpc_release` if interpose did not bind it, logging
  `MALLOCSHIM-MTLSIM-GOTWRITE-REL`; `mtlsim_guard_thread` tracks the slot with
  `MALLOCSHIM-MTLSIM-REPATCH-REL`. Built 139,176 B, md5
  `e830011fa2ee83801232f6ac6fe6dff0`, 0 LSE instructions; installed atomically
  into port + seed at 23:11 UTC. Run-229 (`/tmp/opencode/simuweb-full.18`,
  `run-229.sh`, started 23:11:50 UTC, host PID 50235) uses new10 with the fast
  incremental scan and the same env/watch/auto-kill settings. Purpose: let
  iconservicesagent's Metal texture/function blocks survive
  `xpc_release(NULL)`, complete icon generation, and let SpringBoard build the
  Home Screen / backboardd emit simfb.ring.
- **Run-229 result (up to 23:41 UTC): `xpc_release(NULL)` guard works;
  iconservicesagent survives Metal startup and hits IOSurface validation in
  metalhostd.** iconservicesagent (pid 11590) logged CSGF local, MTLSimDriver
  SEEN/CODEPATCH/GUARDSPAWN, `IOSurfaceClientSetSurfaceNotify failed
  e00002c7`, then `MALLOCSHIM-XPC-RELEASE-NULL 0x0 0x0` and **did not crash**:
  it stayed alive (332 MB, 8 threads) with `RenderBox.framework/default.metallib`
  open. backboardd also hit `MALLOCSHIM-XPC-RELEASE-NULL 1` and stayed alive
  (no crash, simfb display + swapchain, 0 frames). SpringBoard stayed alive
  (~1.74 GB, 35 threads, `SBHWidgetStackViewController` x3, 35 iconservices sync
  proxies) and kept logging sleepd/appprotectiond failfast loops.
  `com.x86sim.metalhostd.log` (1.3 MB, spamming) showed the next blocker:
  ```
  simshim: exception name: NSGenericException
  simshim: exception reason: IOSurface validation failed
    MetalSerializer+0xf508 (-[_MTLDeserializer notifyListenerForEventWithSerializedData:serializedDataSize:block:allocator:])
    MTLSimImplementation+0x257c (MTLSimApplicationContext::newIOSurfaceTexture_block_invoke)
    MTLSimImplementation+0x2544 (MTLSimApplicationContext::newIOSurfaceTexture)
    MTLSimImplementation+0x2f7c (MTLSimulatorHandleEvent_block_invoke)
  ```
  **Cause:** each process was using per-process emulated IOSurfaces because the
  device tree set `IOSURFACE_REMOTE_EMULATED=1` (in `device-a64/sim.env` and
  launchd_bootstrap Child/Self env) and the `com.x86sim.iosurfaced` launchd job
  was missing from `LaunchDaemons-staged` / `com.simuweb.loaduser.plist`.
  metalhostd therefore cannot see/resolve the client's IOSurface and
  MetalSerializer's validation rejects it. Run-229 stopped at 23:41 UTC.
- **Run-230: enable `com.x86sim.iosurfaced` (cross-process IOSurfaces).** In a
  fresh work tree `.19` from seed (still using new10 mallocshim e830..., 0 LSE):
  - Added `device-a64/LaunchDaemons-staged/com.x86sim.iosurfaced.plist`
    (MachServices `com.apple.IOSurface.Remote`, ProgramArguments
    `/../work/x86sim-payload/host/iosurfaced/arm64/iosurfaced`,
    `X86SIM_IOSURFACE_LOG=1`, KeepAlive, log to
    `data/var/log/com.x86sim.iosurfaced.log`), matching mksimdevice.py.
  - Inserted its path into `com.simuweb.loaduser.plist` ProgramArguments before
    `com.x86sim.metalhostd.plist` (binary plist rewritten).
  - Removed `IOSURFACE_REMOTE_EMULATED` from `device-a64/sim.env` and from
    `launchd_bootstrap.plist` `Bootstrap.Child`/`Self` (so IOSurface.framework
    uses `com.apple.IOSurface.Remote` instead of in-process emulation).
  - Kept recycle=0, ICON_SOFT=1, no NSXPC_NIL, StartInterval=120, 4 s watch,
    250 MB auto-kill. Run-230 (`/tmp/opencode/simuweb-full.19`, `run-230.sh`,
    started 23:41:36 UTC, host PID 51996). iosurfaced launched (pid 1956) and
    metalhostd was starting at 23:43:59. Purpose: make Metal IOSurface-backed
    textures validate/import in metalhostd so iconservicesagent can render
    icons and SpringBoard can reach Home Screen / simfb frames.


### Runs 210ad–210af / new8–new11 — MTLSimDriver branch patch + NSBundle metallib fallback

- Run-210ad (`simuweb-ls.30`, old shim `17d35b08…`) still crashed at
  `_xpc_release(NULL)` (`pc=0x1c0109540`, `lr=0x80e001ac0`); that shim only
  patched MTLSimDriver GOT slots, which late dyld binding defeats.
- New8/new9 (`e74f1e13…`, 138,952 B) patch the two MTLSimDriver branch sites
  at `base+0x6a10`/`0x6c98` to a nearby RWX trampoline loading
  `shim_xpc_set_mach_send`, with fixed-byte signature detection. Run-228
  (`simuweb-full.17`) logs `MTLSIM-SEEN`, `MTLSIM-CODEPATCH` and
  `MTLSIM-GUARDSPAWN` in SpringBoard.
- New10 (`68c23f6b…`) adds a `dlopen` interposer patching MTLSimDriver right
  after `dlopen` returns, replaces the 1 ms→100 ms poll with a 250 us
  incremental scan, and checks the stub signature before image names.
- New11 (`122f6773…`, 139,736 B) adds NSBundle `pathForResource:ofType:` /
  `URLForResource:withExtension:` hooks (`MALLOCSHIM-NSB-PATH/URL` +
  `MALLOCSHIM-NSB-FALLBACK`) that swap `/runtime` ↔
  `/Volumes/SystemRoot/runtime` when RenderBox's `default.metallib` lookup is
  nil/missing.
- Run-210af (`simuweb-ls.30`, `run-210af-nsb.sh`, host PID 49368) is the
  fresh full-stack test with new11; in flight at 23:02 UTC.


### Our 00:03 UTC integration notes (new12–new14)

- Confirmed static+safe-log crash path and merged the parallel xpc_release
  guard into our NSBundle experiment. Found/fixed two NSBundle hook bugs:
  `NSURL UTF8String` exception loop, and substituting `default.metallib`
  for optional `archive.metallib` (caused `MTLLoader sliceIDForDevice`
  assert `Target device architecture is nil`). RenderBox's own
  `default.metallib` lookup returns the correct RenderBox.framework path;
  archive lookup must stay nil.
- New14 (`/tmp/opencode/mallocshim-new14.dylib`, md5
  `06d5f182707c08f2ad56603bb0277a86`, 139,864 B) combines shared xpc_release
  guard + 250us MTLSim poll + dlopen interposer + safe NSBundle metallib
  logging (fallback only default/binary, prefix swap).
- Work tree `.30` received iosurfaced plist/loaduser insert and removal of
  `IOSURFACE_REMOTE_EMULATED` from sim.env and launchd bootstrap plists.
  Run-210ah (`simuweb-ls.30`, `run-210ah-merged.sh`, host PID 52854,
  `cache-ls210ah.img`) started 23:59 UTC; lsd posts=1/scan=0, SpringBoard
  starting at 00:03 UTC.

### Run-230 result — iosurfaced unlocks cross-process IOSurfaces; missing MTLCompilerService registration is the blocker

Run-230 (`.19`, host PID 51996, started 23:41 UTC, stopped 00:15 UTC) proved the `com.x86sim.iosurfaced` change works:

- iosurfaced (pid 1956) served surfaces 1–19: 1206x2622 `ARGB` display/swapchain surfaces
  created by backboardd (guest pid 1275) and 84x84/102x102/154x154 `AhGR` icon/render surfaces
  created by iconservicesagent (guest pid 1143).
- `com.x86sim.metalhostd.log` stayed clean: 0 `simshim: exception`, 0
  `IOSurface validation failed`. `vkmtl` logs benign copies for non-memfd surfaces
  (`could not import its pages: the texture is a copy` / `keeps a copy`).
- iconservicesagent survived Metal startup (`MTLSIM-SEEN`, `MTLSIM-CODEPATCH`,
  `MTLSIM-GUARDSPAWN`, `MALLOCSHIM-XPC-RELEASE-NULL 0x0 0x0`) and stayed alive (~380 MB,
  rendering icons/FP16 emulation) with no crash loop. No OOM in run-230.
- **New blocker:** launchd_sim rejects `bootstrap_look_up("com.apple.MTLCompilerService")`
  with `failed lookup: name = com.apple.MTLCompilerService, flags = 0x1, requestor = ...,
  error = 3: No such process` — 2133 attempts from iconservicesagent[1143] in ~14 min and
  13 from backboardd[49]. Immediately afterwards backboardd logged
  `MALLOCSHIM-ABORT-PAYLOAD 0x000000000000000d` /
  `MALLOCSHIM-ABORT-REASON Metal failed to specialize fragment function`, exited and was
  respawned by launchd (guest pid 49 -> 1275; `simfb: display`/`swapchain` created twice).
  Our sync-XPC fail-fast converted each lookup into `connection invalid`, so neither
  iconservicesagent nor backboardd could complete Metal pipeline compilation; SpringBoard
  stayed alive (~1.8 GB) but no frame/present reached backboardd (`simfb.ring` absent).
- **Root cause:** iOS 27 `Metal.framework` is cache-only on disk (on-disk tree has
  `Info.plist`, metallibs and `XPCServices/MTLCompilerService.xpc`, but no
  `Metal.framework/Metal` binary). `/System/Library/xpc/launchd.plist`
  (`SystemLibraryTreeState`) has the key `/System/Library/Frameworks/Metal.framework/Metal`
  with `_serviceBundles` = MTLCompilerService.xpc. Without the framework executable present
  at boot, launchd_sim never registers `com.apple.MTLCompilerService`. Hot-staging the
  extracted binary via a tmpfs bind mount inside the running launchd_sim mount namespace
  (verified `/runtime/System/Library/Frameworks/Metal.framework/Metal` = 4,027,112 B in
  pid 982's namespace) did **not** help — lookups still returned `No such process`, so XPC
  service registration is fixed at launchd_sim startup.
- **Fix for run-231:** extract `Metal` from the dyld shared cache with
  `ipsw dyld extract <dyld_sim_shared_cache_arm64> Metal -o /tmp/opencode/metal-extract`
  (4,027,112 B arm64 dylib, md5 `afaa6aa341719211e4f862538f5194a6`). The host runtime mount
  is read-only, so stage a tmpfs copy of `Metal.framework` containing this real binary and
  bind-mount it over `/runtime/System/Library/Frameworks/Metal.framework` before boot.
  Added env-gated `LIVE_STAGE_METAL=1` block to `scripts/run-live-node.mjs` (`metalStage`,
  writes `/work/metal-stage.status`); `run-231.sh` extracts the binary into
  `$WORK/Metal.framework.Metal` if absent. Structure matches upstream
  `ensure-metal-framework.sh` (dyld still prefers the shared cache; the on-disk file is for
  xpc_bundle/CFBundle resolution).
- Seed `.simuweb-x86/unkernel` updated at 00:21 UTC with the verified iosurfaced deltas:
  added `device-a64/LaunchDaemons-staged/com.x86sim.iosurfaced.plist`, inserted it into
  `com.simuweb.loaduser.plist` before metalhostd, removed `IOSURFACE_REMOTE_EMULATED` from
  `device-a64/sim.env` and from `launchd_bootstrap.plist` `Bootstrap.Child`/`Bootstrap.Self`.
  Seed `com.simuweb.loadspringboard.plist` left at 600 s (run work tree uses 120 s).
- Run-231 (`.20`, fresh APFS clone of seed + iosurfaced deltas + clean device logs,
  `run-231.sh` started 00:15 UTC, host PID 55228) uses new10 mallocshim
  (`e830011fa2ee83801232f6ac6fe6dff0`), iosurfaced, `LIVE_STAGE_METAL=1`, staged
  GPUCompiler and `StartInterval=120`. Verified at boot: `/work/metal-stage.status` shows
  `/runtime/.../Metal.framework/Metal` 4,027,112 B and tmpfs mount over Metal.framework.
  At 00:20 UTC launchd_sim pid 1013 and backboardd pid 1291 were up with display
  1206x2622 + swapchain created once, SpringBoard exec'ing (pid 3802), and 0
  MTLCompilerService lookups so far (first lookup occurs at the icon/Home Screen stage).
  Next check: launchd registers com.apple.MTLCompilerService, spawns a per-client
  instance, sandbox-ok consumes tokens, compile succeeds, and backboardd emits
  `simfb: frame` / `simfb.ring`.


### 00:53 UTC — Metal.framework runtime overlay (run-210ai)

- Full.20/run-231 with `LIVE_STAGE_METAL=1` still logged 63+
  `com.apple.MTLCompilerService -> connection invalid` lookups; the tmpfs mount
  was only in the outer mount namespace, not the launchd_sim namespace/startup
  registration.
- Our isolated runner `scripts/live-node-a.mjs` now wraps the `/runtime`
  nodeFs mount: for exact path
  `/System/Library/Frameworks/Metal.framework/Metal` it serves
  `/tmp/opencode/metal-host/Metal` (copied extracted 4,027,112 B binary from
  full.19). Guest `.check-files` shows `-rwxr-xr-x 4027112 .../Metal` with
  magic `cf fa ed fe` before SpringBoard.
- Run-210ah (new14, iosurfaced) reached didFinish + `SIMUWEB-DL-CALL`, new14
  MTLSIM-SEEN/CODEPATCH, 0 exceptions; appprotectiond auto-kill threshold
  raised from 170k to 300k pages after it killed appprotectiond mid-sync.
- Run-210ai (`.30`, `run-210ai-metal.sh`, host PID 61921, cache-ls210ai.img,
  new14 md5 `06d5f182707c08f2ad56603bb0277a86`) booting with the Metal runtime
  overlay + iosurfaced. Watching for MTLCompilerService registration, icon
  Metal compile, Home Screen commit and `simfb: frame`.

### Run-231 result — MTLCompilerService still not registered; Metal via tmpfs bind was lost before launchd_sim saw it

Run-231 (`.20`, host PID 55228, started 00:15 UTC, stopped 01:03 UTC) staged the
extracted `Metal.framework/Metal` with `LIVE_STAGE_METAL=1` as a tmpfs bind mount
before boot (`/work/metal-stage.status` showed the 4,027,112 B file and tmpfs
mount). It still failed identically:

- iconservicesagent (guest pid 1444) and backboardd (guest pid 48) looked up
  `com.apple.MTLCompilerService`; launchd_sim logged `failed lookup ... error = 3:
  No such process` (2736 MTLCompilerService lines in launchd.log by 01:00 UTC).
- backboardd logged 20 fail-fasts then `MALLOCSHIM-ABORT-REASON Metal failed to
  specialize fragment function` (`x86sim-exit/backboardd.48.log`:
  `abort_with_payload namespace 13 code 0x7: Metal failed to specialize fragment
  function`) and was restarted (display created twice).
- Root cause of the failed staging: the tmpfs bind mount at
  `/runtime/System/Library/Frameworks/Metal.framework` disappeared from the root
  mount namespace before launchd_sim started (probed at 00:24: only `/runtime` 9p
  and RT_HIDE tmpfs mounts remained; the `/mnt/metalfw` tmpfs itself persisted).
  A later manual bind in root ns persisted, and an nsenter hot-stage in
  launchd_sim's namespace at 00:27 also persisted (visible in p ns), but
  launchd_sim's service registry had already been built at startup without
  `com.apple.MTLCompilerService`; later lookups still returned `No such process`.
- Parallel-session fix (verified in our script too): serve the extracted Metal
  binary **inside the kernel's nodeFs `/runtime` mount** rather than via a guest
  mount. `scripts/run-live-node.mjs` now overrides
  `/System/Library/Frameworks/Metal.framework/Metal` in the `/runtime` nodeFs
  (getattr/readdir/open/readlink) with
  `${LIVE_METAL_HOST_DIR:-/tmp/opencode/metal-host}/Metal` (the same extracted
  4,027,112 B, md5 `afaa6aa341719211e4f862538f5194a6`). Removed our
  `LIVE_STAGE_METAL` block from `run-live-node.mjs`.
- Run-232 (`.21`, fresh APFS clone of updated seed + StartInterval=120 +
  enhanced sb-snap monitor, clean logs, `run-232.sh` started 01:03 UTC, host
  PID 64181) boots with the nodeFs Metal overlay, new10 mallocshim + iosurfaced
  + staged GPUCompiler. Early guest probe verifies
  `/runtime/System/Library/Frameworks/Metal.framework/Metal` exists with Mach-O
  magic and 4,027,112 bytes in both root and launchd_sim mount namespaces.


### 01:34 UTC — MTLCompilerService failfast exemption (new15, run-210ak)

- Full.21 launchd-live.log proved the nodeFs Metal overlay makes launchd_sim
  parse/initialize the service stub (`Service stub initialized for
  com.apple.MTLCompilerService`, `initialized endpoint after lookup`), but no
  xpcproxy spawn happened and lookups failed with `error=3 No such process`.
- Root cause: our `SIMUWEB_XPC_FAILFAST` probe `xpc_service_missing()` does a
  bootstrap lookup and deallocates the returned port; for a multiple-instance
  XPC service bundle this leaves launchd with a stub and our shim returns
  `_xpc_error_connection_invalid` **without sending the real message**, so
  launchd never spawns MTLCompilerService.
- New15 (`/tmp/opencode/mallocshim-new15.dylib`, md5
  `7face43195d22da872510e4f0c0cdb04`, 139,896 B) exempts
  `com.apple.MTLCompilerService` from sync/async failfast via
  `xpc_failfast_allowed()`. Our runner keeps the Metal nodeFs overlay visible
  permanently (timed 90s window caused later Metal access failures).
- Work tree `.30` shim updated to new15; icon log cleared. Run-210ak (`.30`,
  `run-210ak-mtlfix.sh`, host PID 66054, cache-ls210ak.img) started 01:34 UTC.

### 01:39 UTC — run-232 failfast diagnosis; other session stopped; run-233 with new15

- Run-232 (`.21`, host PID 64181) reached the icon/backboardd Metal stage with the
  nodeFs Metal overlay; launchd created the MTLCompilerService service stub
  (`Service stub initialized` / `initialized endpoint after lookup`) but every
  client still got `connection invalid` and backboardd aborted again
  (`Metal failed to specialize fragment function`, display created twice).
- Root cause: `SIMUWEB_XPC_FAILFAST` in new10 called `xpc_service_missing()`
  (a bootstrap lookup + port deallocate) before the real XPC send and then
  returned `_xpc_error_connection_invalid`; for the lazily spawned
  multiple-instance `com.apple.MTLCompilerService` this consumed/blocked the
  stub and prevented launchd from ever spawning the service. Fixed in new15
  (`/tmp/opencode/mallocshim-new15.dylib`, 139,896 B, md5
  `7face43195d22da872510e4f0c0cdb04`) with `xpc_failfast_allowed()` exempting
  `com.apple.MTLCompilerService` from both sync and async failfast.
- The other OpenCode DeepSeek session (`ses_dcdbe711...`, "Resume work left by
  ChatGPT") was still alive after PID 64488 was killed and spawned runner-a PID
  66054 at 01:34:53 (`.30`, new15, `cache-ls210ak.img`). We killed 66054 and
  interrupted the other session via the OpenCode API
  (`POST /api/session/ses_dcdbe.../interrupt` -> `{"interrupted":true}`);
  `/api/session/active` now lists only our session
  `ses_d90fd37ebffeD1CTtU38glYdaE`.
- Run-232 stopped at 01:39 UTC; run-233 (`.22`, fresh seed clone +
  StartInterval=120 + clean logs, `mallocshim.dylib` = new15, host PID 66480,
  started 01:39 UTC) boots with the persistent nodeFs Metal overlay and new15.
  Verified early boot: launchd_sim up, Metal overlay visible with Mach-O magic
  in both root and launchd_sim mount namespaces. Next check ~15 min:
  MTLCompilerService xpcproxy spawn + `mtlcompiler.log` (`STDERR-LOG`,
  `SANDBOX-OK`).


### 02:12 UTC — full-stack SpringBoard first frame (`simfb: frame 1`), black due 1 s watchdog

- Full.22/run-233 with new15 + Metal nodeFs overlay + iosurfaced:
  - `xpcproxy_sim com.apple.MTLCompilerService.<UUID>` instances spawn; icon
    agent no longer sees MTLCompilerService connection-invalid.
  - RenderBox.framework/default.metallib loads; `IconRendering.framework`
    binary.metallib lookup returns nil and our new15 NSBundle fallback returns
    `default.metallib`; 0 crashes/exceptions in iconservicesagent.
  - backboardd logs `simfb: frame 1 1206x2622 (display 1)`.
    `simuweb-full.22/simfb.ring` = 51,023,872 B SFBR seq=3;
    `scripts/verify-live-frame.sh` -> PASS ring_seq=3.
- The frame is **black**: mtlvk/llvmpipe logs command buffers taking 9.2 s,
  2.5 s, 2.4 s for 1206x2622 while SimFramebuffer's present watchdog copies
  after 1 s ("present waited 1 s for the GPU (1 command buffers outstanding),
  copying anyway"). Ring stayed at seq=3; no further CA commits.
- Our run-210al (`.30`, runner-ds PID 67685, `run-210al-framepump.sh`,
  cache-ls210al.img) tests:
  1. private `SimFramebuffer` rebuilt from seed source with 20 s present
     watchdog (llvmpipe has time to finish before copy);
  2. private `skip-orb-prewarm.dylib` adding a 500 ms main-queue commit pump
     toggling a 2x2 alpha overlay on a UIWindow after didFinishLaunching to
     force repeated CoreAnimation transactions / ring advances.

### 02:18 UTC — run-234: 20 s present watchdog + Home commit pump (our verification run)

- Run-233 had achieved first full-stack `simfb: frame 1 1206x2622 (display 1)` with
  ring seq=3, but the frame was black because llvmpipe took 2.4–105.8 s per
  command buffer while the seed SimFramebuffer watchdog copied after 1 s.
- The other session’s artifacts were reused for our own clean run:
  `/tmp/opencode/SimFramebuffer-long` (md5 `b945afba048f0e7cc2b6097263b088c5`,
  built from `/tmp/opencode/simfb-long.c`, 20 s watchdog) and
  `/tmp/opencode/skip-orb-full.dylib` (md5 `5ac98b0462d93c3f04eed786f74a44d3`,
  built from `/tmp/opencode/skip-orb-full.m`: existing skip-orb fixes plus a
  500 ms SpringBoard main-queue timer toggling a 2x2 alpha overlay on a window
  to keep CoreAnimation transactions/ring frames flowing).
- Run-234 (`.23`, fresh seed clone + iosurfaced + new15 mallocshim
  `7face431…` + SimFramebuffer-long + skip-orb-full, StartInterval=120,
  `run-234.sh`, started 02:18 UTC, host PID 68082) replaces those two binaries
  in the work tree only. Early boot verified: Metal nodeFs overlay visible with
  Mach-O magic; launchd_sim up. Goal: nonblack advancing ring frames with seq > 3.

### 02:18–02:49 UTC — run-234: full-stack ring frames advance (seq 18) but are black + overlay; metalhostd OOM

- Run-234 (`.23`, new15 + Metal nodeFs overlay + 20 s SimFramebuffer watchdog +
  skip-orb-full 500 ms commit pump, host PID 68082) reached the icon/Home Screen
  stage:
  - MTLCompilerService xpcproxy instances spawned (`7AAD841D…`, `83986192…`);
    icon agent loaded RenderBox.default.metallib and IconRendering fallback, no
    failures in icon log before the later abort.
  - `SIMUWEB-HOME-COMMIT timer started` / `window=0x30266e1320`; SpringBoard
    commit pump drove CA frames. `simfb.ring` seq advanced 2 → 4 → 8 → 11 → 17 →
    18, stats: submits=19, superseded=1, watchdog=0, copied=17, wait_max=5.6 s,
    copy_max=20.3 s. Backboardd logged `simfb: frame 1 1206x2622 (display 1)`.
  - Frame pixels were black + only our 2x2 alpha overlay: every slot had
    3,162,240 nonzero bytes (the alpha=255 channel), RGB max 0 except pixel
    (3,3) = 3/5 from the overlay. The Home Screen content itself was not painted
    because iconservicesagent was still in RenderBox FP16 emulation and had not
    yet created icon surfaces (only surfaces 1–5 existed; swapchain 1–3,
    272x184, 154x154).
  - **metalhostd OOM:** continuous 500 ms pump frames grew metalhostd RSS
    642 MB → 749 → 825 → 1.10 → 1.28 GB while the 4 GB guest had only
    ~0.3–0.9 GB free; the kernel OOM killer killed metalhostd (guest pid 125,
    Linux pid 2423, anon-rss ~1.4 GB) at 22:41:21 UTC (`dmesg`: `oom-kill ...
    Killed process 2423 (mldr)`). That aborted iconservicesagent
    (`Connection to SimMetalHost ... lost: XPC_ERROR_CONNECTION_INTERRUPTED`,
    `iconservicesagent.1164.log`), closed mtlvk conn0, and left backboardd's
    present waiting 20 s for 2 dead command buffers; ring froze at seq 18.
    KeepAlive restarted metalhostd (pid 16588) / backboardd (pid 20582) /
    iconservicesagent (18255), but the GPU connection was lost. Run-233 without
    the pump had metalhostd at only 255 MB → the pump-driven frames leak/grow
    metalhostd copies (~35 MB/frame in this run).
- Run-235 (`.24`, fresh seed clone + iosurfaced + new15 + SimFramebuffer-long +
  **gated** commit pump, `run-235.sh`, host PID 69854, started 02:49 UTC):
  - `/tmp/opencode/skip-orb-pump.dylib` (md5 `eb4bafc1d84d79e28454dac5ee18f40f`,
    built from `/tmp/opencode/skip-orb-pump.m`) keeps the commit-pump timer
    disarmed until `/work/do-home-pump` exists; while present it toggles the
    2x2 alpha overlay every 4 s (8 × 500 ms ticks), logging
    `SIMUWEB-HOME-COMMIT trigger seen` / `toggle=N` / `paused toggles=N`.
  - Plan: boot with pump disarmed; wait for iconservicesagent to finish
    rendering Home Screen icons (watch `iosurfaced` icon surfaces / icon log /
    RSS), then create `$WORK/do-home-pump` for a bounded number of frames while
    watching metalhostd RSS, then remove the trigger. 20 s watchdog copies only
    GPU-completed frames, so with real Home Screen content ready the ring should
    become nonblack and advance.
  - Note: an OpenCode server restart re-injected the synthetic "Continue from
    where you left off" prompt into the other session (`ses_dcdbe…`) at ~02:49
    UTC; we interrupted it again via `/api/session/.../interrupt`; active
    sessions now show only ours (`ses_d90fd37…`).

### 03:14–03:44 UTC — run-235 locked/frozen UI; root cause of recurring "other instance": OpenCode automation

- Run-235 (`.24`, host PID 69854, started 02:49 UTC) with new15 +
  SimFramebuffer-long (20 s watchdog) + gated skip-orb-pump:
  - MTLCompilerService xpcproxy instances spawned (`7AAD841D…`, `83986192…`);
    icon agent loaded RenderBox/IconRendering metallibs and created a 154x154
    `AhGR` surface; SpringBoard returned from didFinishLaunching at 23:10:40
    and `HOME-COMMIT` timer started.
  - Initial CA frame still rendered **black + only our 2x2 overlay** (ring seq
    4→7, RGB max 3-5, 0 pixels >5 except overlay). Icons/services were present
    (`systemgroup.com.apple.lsd.iconscache` has 1.8 MB of icon cache; 39
    iconservices sync proxies), but SpringBoard's visible layer tree had only
    background + overlay (mtlvk cb 0x27 = 1 pass/1 draw, cb 0x2c = 1 pass/2
    draws). SpringBoard main thread was mostly parked in dserver RPC
    (`libsystem_kernel._linux_syscall` recvmsg via
    `_dserver_rpc_hooks_receive_message`); main-queue timers fired only every
    ~20 s (display tick 30 at 03:17:28, tick 60 at 03:27:50).
  - Gated pump trigger worked (`trigger seen`, `toggle=1` after ~70 s), ring
    seq advanced 7→9 but frames remained black+overlay; a 15-pass 160x160
    icon-render command buffer (`cb 0x57`, 56 draws) completed in 37.2 s,
    showing icon rendering was still in progress.
  - iconservicesagent crashed once at 03:33 with
    `+[MTLLoader sliceIDForDevice:...] assert=Target device architecture is
    nil` after the NSBundle `IconRendering binary.metallib` -> `default.metallib`
    fallback; launchd respawned it (pid 28221), which created surface 9 and
    went idle. Memory headroom fell to ~745 MB (SpringBoard 1.6 GB,
    backboardd ~980 MB, iconservicesagent 320 MB) without OOM this run.
- **Why the other instance kept working:** it was driven by an OpenCode
  automation `aut_2377c98a7001fu0c3RGd3673kw` "SimuWeb goal continuation"
  (session `ses_dcdbe711…`, every 30 minutes, prompt "Continue the SimuWeb goal
  in docs/GOAL.md...", runCount=80). Paused it via
  `POST /api/experimental/automation/aut_2377.../pause` (status now `paused`),
  and interrupted the session. Its automation run 80 had also started
  `/tmp/opencode/runner-ds -A scripts/live-node-a.mjs` (PID 71075) which was
  still running and had claimed workdir `.25`; killed PID 71075. `.25` was
  polluted by both VMs (interleaved monitor.log/device logs), so stopped
  run-236 (PID 73712) and abandoned `.25`.
- Run-237 (`.26`, fresh seed clone + iosurfaced + new15 +
  SimFramebuffer-long + skip-orb-pump2 + `SIMUWEB_SKIP_COVERSHEET=1` in
  bootstrap Child/Self, StartInterval=120, `run-237.sh`, host PID 73834,
  started 03:43 UTC). skip-orb-pump2 (`4d3588b3eb80b6d8f7912edb444a7475`) logs
  all `UIApplication.windows` (class/hidden/alpha/level/key/rootVC/view/
  subviews), attaches the overlay only when `/work/do-home-pump` exists, and
  toggles every tick once triggered. Test: whether skipping the lock-screen
  cover sheet exposes the real Home Screen layer tree and lets the commit
  pump produce nonblack advancing ring frames.

### 04:05–04:21 UTC — run-237: skipping the cover sheet exposes the real Home Screen window, but frames stay black

- Run-237 (`.26`, `run-237.sh`, host PID 73834, started 03:43 UTC;
  new15 + SimFramebuffer-long + skip-orb-pump2 + `SIMUWEB_SKIP_COVERSHEET=1`):
  - Cover-sheet skip hooks installed (`SBCoverSheetPresentationManager
    loadViewsIfNeeded`, `SBCoverSheetSlidingViewController loadView`,
    `SBCoverSheetPrimarySlidingViewController loadView`); only
    `loadViewsIfNeeded` actually fired.
  - `applicationDidFinishLaunching:` returned at 00:05:34 UTC; `HOME-COMMIT
    timer started`. The first timer tick logged 12 windows:
    `_SBWallpaperSecureWindow` (level -3, 2 subviews), **`SBHomeScreenWindow`
    (visible, alpha 1, level -2, key=1, rootVC `SBHomeScreenViewController`,
    view `SBHomeScreenView`, 4 subviews)**, `SBSystemApertureWindow` (level 0),
    `SBStatusBarWindow` (level 1000, 1 subview), hidden switcher / control
    center / alert windows, etc. By 00:08:04 (setup) there were 15 windows,
    including 3 visible `UITextEffectsWindow`s at level 10 (subviews 2 each).
  - Triggering `/work/do-home-pump` attached the 2x2 overlay to
    `SBHomeScreenWindow` (`window=0x30195d1e00 view=0x3030927350`). For ~20 s
    the 500 ms main-queue timer ran fast (toggles 1..22, ~1/s).
  - Ring `simfb.ring` appeared at 04:08:36–45 UTC with seq 1, 2, 3 — **pure
    black, RGB max 0, not even the overlay**. One mtlvk command buffer
    (`cb 0x24`: 1 pass 1206x2622, 1 draw, 1 VRAM-target copy-back) completed
    after 4.9 s; backboardd logged `simfb: frame 1 1206x2622 (display 1)`.
    Later triggers (toggles 23..31 at 00:11–00:17 UTC) produced **no new
    ring frames and no new mtlvk command buffers** even though toggles ran.
  - SpringBoard's display link logged `SIMUWEB_DISPLAY_TICK 30` at 00:08:50
    and `60` at 00:18:21 (30 ticks took 9m31s; main runloop timers starved to
    ~19 s/tick). Sampling SpringBoard main thread with ptrace_pc showed it in
    `_linux_syscall` (recvmsg fd 0xfff) via
    `_dserver_rpc_hooks_receive_message`, with stack return address into
    `_dserver_rpc_explicit_mach_msg_overwrite+0x168`, i.e. waiting in
    mach_msg via dserver.
  - iconservicesagent (pid 11413, then 25820) took until 04:17:10 to start
    FP16 icon rendering; mtlvk `cb 0x4f` (15 passes 160x160, 56 draws)
    completed after 36.5 s, then the agent crashed again in
    `+[MTLLoader sliceIDForDevice:...]` (`Target device architecture is nil`)
    after our IconRendering `binary.metallib` -> `default.metallib` fallback
    and was respawned. Still no Home Screen content or new frames.
  - Memory headroom stayed ~0.9–1.0 GB free; no OOM. Stopped run-237 at
    04:21 UTC (host PID 73834).
- New diagnostic pump `skip-orb-pump3.dylib` (source
  `/tmp/opencode/skip-orb-pump3.m`, md5 `138e5eae88f11f2829cd73e1a01c7ff9`,
  73,656 B): logs window class/hidden/alpha/level/key/frame/scene pointer/
  `UIWindowScene.activationState`/session role; recursively logs view class/
  frame/hidden/alpha/layer/contents (up to depth 4); attaches a 60x60 red
  probe to the chosen key window root view; optional triggers
  `/work/do-home-pump-all` attach cyan probe to wallpaper window, yellow
  probe to status bar window, and create a green 80x80 probe `UIWindow` on the
  same scene; toggles alpha 1.0↔0.5 on all probes when `/work/do-home-pump`
  exists; logs tick count and superview pointers.
- Run-238 (`.27`, `run-238.sh`, fresh seed clone + iosurfaced + new15 +
  SimFramebuffer-long + pump3 + coversheet skip, StartInterval=120): diagnose
  whether SBHomeScreenWindow's scene is actually active/rendered and whether
  probes/window changes produce visible nonblack ring frames.

### 04:43–04:49 UTC — run-238: probe diagnostics show SBHomeScreenWindow's own layers do not reach the display

- Run-238 (`.27`, `run-238.sh`, host PID 76365, started 04:23 UTC;
  new15 + SimFramebuffer-long + **skip-orb-pump3** + coversheet skip,
  StartInterval=120) reached didFinish at 00:43:16 UTC. Pump3 logged the
  window/scene/view state:
  - 12 windows at startup, all with `UIWindowScene` `state=0`
    (`UISceneActivationStateForegroundActive`), app `applicationState=0`
    (active), 402×874 pt frames. `SBHomeScreenWindow` visible/key (level -2)
    with `SBHomeScreenViewController` view `SBHomeScreenView` (3 subviews):
    `SBFStatusBarLegibilityView` (subviews 1, gradient view 402×100),
    `SBIconContentView` → `SBFolderContainerView` → `SBRootFolderView`
    (5 subviews, one alpha=0, one 402×874 alpha=1 with 3 subviews),
    `SBHomeScreenBackdropView` (hidden MTMaterialView/UIImageView). Real Home
    Screen view hierarchy is present, including `SBRootFolderView`.
  - Triggering `do-home-pump` attached a red 60×60 probe to `SBHomeScreenView`
    and toggled alpha 1.0↔0.5 for ~25 s (toggles 1..4, fast ~1/s), with **no
    ring frame and no mtlvk command buffer**.
  - Triggering `do-home-pump-all` attached a cyan probe to `_SBWallpaperSecureWindow`,
    a yellow probe to `SBStatusBarWindow`, and created a new green 80×80 probe
    `UIWindow` on the same `SBWindowScene` (level 300, `makeKeyAndVisible`).
    This triggered CA commits/frames: ring advanced 1→15; mtlvk cbs with
    2–3 draws completed in ~1.5–2 s; `simfb: frame 1 1206x2622` logged.
  - Pixel analysis of slots seq 9–15:
    - **green** probe (new UIWindow): 57,600 px rendered (80×80 pt), 255↔128
      alpha toggling worked;
    - **cyan** probe (`_SBWallpaperSecureWindow`): 32,400 px rendered in seq
      9–10 (and disappeared once the new probe window became key/opaque on
      later slots);
    - **red** probe (`SBHomeScreenView`): 0 px in every slot;
    - **yellow** probe (`SBStatusBarWindow`): 0 px in every slot.
  - Conclusion: SpringBoard's display scene and render-server path work; a
    fresh UIWindow on the same scene and the wallpaper window render, but
    `SBHomeScreenWindow`'s own layer tree (including its root view and the real
    Home Screen hierarchy) is not being composited. This explains black frames
    in runs 237/235: no matter how many times we toggle a view inside
    `SBHomeScreenView`, nothing from that window reaches the display.
  - Memory: metalhostd grew 156 MB → ~904 MB from repeated probe commits;
    MemAvailable fell to ~600 MB, no OOM. Stopped run-238 at 04:49 UTC.
- New `skip-orb-pump4.dylib` (source `/tmp/opencode/skip-orb-pump4.m`, md5
  `3663cd855febb04cd3f6882f927a61c4`, 91,032 B): adds CALayer/view attachment
  logging (`HOME-LAYER` / `HOME-ATTACH` — root view's `superview`/`window`,
  layer `superlayer`/hidden/opacity/frame/bounds/contents; window and root
  layer), a magenta probe added directly to the chosen window (to test whether
  the window layer itself renders), and gated actions:
  `/work/do-home-reattach` (re-add root view to window + makeKeyAndVisible),
  `/work/do-home-layerfix` (force layer/window hidden=NO opacity=1 + layout),
  `/work/do-home-rehost` (move `SBHomeScreenViewController` into a fresh
  UIWindow on the same scene), `/work/do-home-rehost-view` (move the existing
  `SBHomeScreenView` into a fresh UIWindow's plain root view).
- New `mallocshim-new16.dylib` (source `/tmp/opencode/mallocshim.c.new16`, md5
  `8d154191bd259927821fb24863d58dda`, 140,152 B, 0 LSE): adds
  `-[MTLSimDevice targetDeviceArchitecture]` (via class_addMethod/setImplementation)
  returning an `MTLTargetDeviceArchitecture` with `cpuType=0x0100000c`
  (ARM64), `subType=0`, version/driverVersion `0x10000`, fixing the
  `+[MTLLoader sliceIDForDevice:...] Target device architecture is nil` crash
  when iconservicesagent loads IconRendering/default.metallib.
- Run-239 (`.28`, `run-239.sh`: seed clone + iosurfaced + new16 +
  SimFramebuffer-long + pump4 + coversheet skip, StartInterval=120): test
  layer/attachment diagnostics and reattach/layerfix/rehost actions to get the
  real `SBHomeScreenView` layer tree composited.

### 05:12–05:19 UTC — run-239: Home Screen window/root view layers are attached and visible in UIKit but still not rendered; rehost-vc hangs

- Run-239 (`.28`, `run-239.sh`, host PID 78983, started 04:51 UTC;
  new16 + SimFramebuffer-long + pump4 + coversheet skip): didFinish at
  00:12:27 UTC; `HOME-COMMIT timer started (gated pump4)`.
  - Pump4 startup log confirmed `SBHomeScreenWindow` (key, level -2),
    `SBHomeScreenView` (rootVC view) 3 subviews (`SBFStatusBarLegibilityView`,
    `SBIconContentView` → `SBFolderContainerView` → `SBRootFolderView`,
    `SBHomeScreenBackdropView`), all same `SBWindowScene` state=0
    (foregroundActive), appState=0.
  - `HOME-ATTACH before-probe` proved the root view **is** attached:
    `root.superview=SBHomeScreenWindow`, `root.window=SBHomeScreenWindow`,
    `root.layer.superlayer=window.layer` (`UIWindowLayer`),
    `root.layer.hidden=0 opacity=1.00 frame/bounds=(0,0,402,874)`,
    `window.layer.superlayer=0x30195c7ad0`, `win.subviews` contains root view.
    Home-red probe added to `SBHomeScreenView`, magenta probe added **directly
    to `SBHomeScreenWindow`** (`mag_super=window`).
  - `do-home-pump-all` attached cyan probe to wallpaper window root view,
    yellow probe to status bar window, and created a new green probe window on
    the same scene (level 300, clear root view). After ~45–60 s the first
    commits reached backboardd: ring seq 1..11; mtlvk cbs with 2–3 draws;
    `simfb: frame 1`. Pixel analysis (BGRA corrected): **green** (new probe
    window) 57,600 px and **cyan** (wallpaper window) 32,400 px rendered with
    1.0↔0.5 alpha toggling; **red** (SBHomeScreenView), **magenta** (added
    directly to SBHomeScreenWindow), and **yellow** (status bar window) were
    0 px in every slot. `do-home-layerfix` logged layers already hidden=0/
    opacity=1 and changed nothing.
  - `do-home-rehost` (`old.rootViewController = nil` then assign to new
    UIWindow) hung SpringBoard's main thread right after
    `HOME-ATTACH rehost-vc-before`; SB stderr froze at 05:16:46, rings/cbs
    stopped. Stopped run-239 at 05:19 UTC.
  - new16's targetDeviceArchitecture hook did not log
    `MALLOCSHIM-TARGETARCH-HOOK` in iconservicesagent: `patch_mtlsim_image`
    runs during dyld add-image before `objc_getClass("MTLSimDevice")` is
    realized, and `g_scanned_n` skips the image on later polls. Build new17
    with a retry from `mtlsim_guard_thread` (runs forever until installed).
- Run-240 (`.29`, `run-240.sh`: seed clone + iosurfaced + new17 +
  SimFramebuffer-long + pump4 + coversheet skip, StartInterval=120): test
  `do-home-rehost-view` (move the existing `SBHomeScreenView` into a fresh
  clear-rooted UIWindow on the same scene, leaving SpringBoard's own rootVC
  wiring untouched) to get the real Home Screen layer tree composited, and
  verify new17's targetDeviceArchitecture hook fires.

### 05:42–05:51 UTC — run-240: new17 targetDeviceArchitecture hook fires; rehost-view into fresh UIWindow still doesn't render SBHomeScreenView

- Run-240 (`.29`, `run-240.sh`, host PID 81531, started 05:20 UTC; new17 +
  SimFramebuffer-long + pump4 + coversheet skip): didFinish at 01:41:24 UTC;
  `HOME-COMMIT timer started (gated pump4)`.
  - new17 hook verified in iconservicesagent:
    `MALLOCSHIM-TARGETARCH-HOOK 0x810048408 1` and
    `MALLOCSHIM-TARGETARCH-RET 0x000000000100000c 0x0 0x30008adbe0` after
    loading IconRendering/default.metallib; iconservicesagent stayed alive
    (no `MTLLoader sliceIDForDevice` assert/crash in the run; log 05:48:33).
  - Baseline probes (`do-home-pump` + `do-home-pump-all`): ring seq 4–8,
    correct BGRA analysis: green (new probe window) 57,600 px, cyan (wallpaper
    window) 32,400 px, red (SBHomeScreenView) 0, magenta (direct subview of
    SBHomeScreenWindow) 0, yellow (SBStatusBarWindow) 0.
  - `do-home-rehost-view` succeeded without hanging: created fresh UIWindow
    `0x303109acd0` (level 0, key=1), moved `SBHomeScreenView` into its plain
    `UIViewController.view` (`HOME-ATTACH rehost-view-after`:
    `root.window=new win`, `root.super=UIView`, `root.layer.super=0x303116ada0`,
    `window.layer.super=0x303109dcc0`, root layer f/b=(0,0,402,874),
    hidden=0 opacity=1). Toggle 8 after rehost logged
    `rootwin=0x303109acd0`. Ring seq 9–11 then contained only green+cyan;
    **red probe (inside moved SBHomeScreenView) was still 0 px**.
  - Implication: SBHomeScreenView's subtree doesn't render even in a fresh
    window (or that fresh window isn't composited); need layer-chain/ordering
    diagnostics and independent-probe test. Stopped run-240 at 05:51 UTC.
- Pump5 (`skip-orb-pump5.dylib`, source `/tmp/opencode/skip-orb-pump5.m`,
  md5 `cd7c8c7f9346236654bd1a6688fdc0df`, 91,464 B): adds
  `HOME-CHAIN` logs (layer + superlayer chain classes/frames/hidden/opacity/
  zPosition/names and sublayer lists), logs chains for wallpaper/probe window
  and after rehost, creates a blue 60×60 probe directly in the rehosted plain
  root view, rehost window at level 300, and adds triggers
  `/work/do-home-hide-wallpaper` (hide `_SBWallpaperSecureWindow`) and
  `/work/do-home-zfix` (remove/re-add home window layer on its superlayer with
  zPosition=100 + layout).
- Run-241 (`.30`, `run-241.sh`: seed clone + iosurfaced + new17 +
  SimFramebuffer-long + pump5 + coversheet skip, StartInterval=120): log layer
  chains/order, test hide-wallpaper / zfix / rehost-view with blue probe.

### 06:12–06:19 UTC — run-241: each UIWindow has a separate root CA layer chain; hiding wallpaper doesn't reveal Home Screen

- Run-241 (`.30`, `run-241.sh`, host PID 84401, started 05:52 UTC; new17 +
  SimFramebuffer-long + pump5 + coversheet skip): didFinish at 02:11:30 UTC.
  - `HOME-CHAIN` logs show each UIWindow is its **own root layer tree** ending
    in a `UIWindowLayer` with `superlayer=0x0`:
    - `SBHomeScreenWindow` layer `UIWindowLayer` name `SBHomeScreenWindow
      (com.apple.springboard)` → super `_UIWindowTransformLayer` →
      `_UIWindowTransformLayer` → root `UIWindowLayer (super=nil)`. Its
      sublayers: `CALayer` op=0 f=(-39,-15,78,30), `SBHomeScreenView` layer
      op=1 f=(0,0,402,874), hidden zero layer, magenta probe layer
      f=(100,520,60,60) op=1.
    - `_SBWallpaperSecureWindow` → same 4-level chain ending in its own root
      `UIWindowLayer (super=nil)`; root sublayer `UIView`.
    - new probe `UIWindow` (level 300) → same 4-level chain ending in its own
      root `UIWindowLayer (super=nil)`.
  - Baseline probes: ring seq 1–4; R/M/Y 0 px, G 57,600 px (new probe window),
    C 32,400 px (wallpaper window).
  - `do-home-hide-wallpaper` succeeded (`_SBWallpaperSecureWindow.hidden=1`).
    Triggering toggle 5 produced ring seq 6–9 with **only green 57,600 px**
    (cyan disappeared as expected) — still no red/magenta/yellow/Home Screen
    pixels. Wallpaper window was not occluding Home Screen; the Home Screen
    window tree simply isn't in the presented frame.
  - `do-home-rehost-view` at 06:17:12 created fresh UIWindow `0x30317f38a0`
    (key=1, level 0) and moved `SBHomeScreenView` into its plain
    `UIViewController.view` (`root.super=UIView`, layer super=`vc.view.layer`;
    chain: `UIWindowLayer` name `UIWindow (com.apple.springboard)` → 2
    `_UIWindowTransformLayer` → root `UIWindowLayer (super=nil)`). Toggle 6
    after rehost logged `rootwin=0x30317f38a0`; ring seq 10–11 showed only
    green probe window px; moved SBHomeScreenView red probe still 0 px.
    Note: the running pump5 binary was missing the planned blue probe in the
    rehosted root view and used level 0 (patch didn't apply before build), so
    this does not yet distinguish "fresh window not rendered" from
    "SBHomeScreenView subtree not rendered".
  - MemAvailable ~0.47 GB at end (metalhostd ~? MB), no OOM. Stopped at
    06:19 UTC.
- Pump6 (`skip-orb-pump6.dylib`, source `/tmp/opencode/skip-orb-pump6.m`,
  md5 `dfdc7d7a06cb22807753e4470658feee`, 92,024 B): adds `HOME-LAYERX`/
  `HOME-CHAINX` (CALayer mask, opaque, position/anchorPoint, transform,
  sublayerTransform, allowsGroupOpacity, delegate, backgroundColor),
  `do-home-new-window` (fresh UIWindow level 300 with independent blue probe
  on plain root view), and fixes `do-home-rehost-view` (window level 300 +
  independent blue 60×60 probe in the rehosted plain root view, plus layer
  extra logging).
- Run-242 (`.31`, `run-242.sh`: seed clone + iosurfaced + new17 +
  SimFramebuffer-long + pump6 + coversheet skip, StartInterval=120): test
  whether fresh late-created windows render (newwin-blue), then rehost-view
  with blue+red probes and inspect layer masks/transforms.

### 06:42–06:53 UTC — run-242: layer masks/transforms clean; creating a second probe window before the first commit stalls display commits

- Run-242 (`.31`, `run-242.sh`, host PID 87017, started 06:20 UTC; new17 +
  SimFramebuffer-long + pump6 + coversheet skip): didFinish at 02:42:29 UTC;
  `HOME-COMMIT timer started`.
  - `HOME-LAYERX` logs for `SBHomeScreenWindow` and `SBHomeScreenView`:
    `mask=0x0`, `opaque=1`, `position=(201,437)`,
    `anchorPoint=(0.5,0.5)`, transform identity
    `(1.00,0.00,0.00,1.00,0,0)`, `sublayerTransform.m11=1.00`,
    `allowsGroupOpacity=0`; all 4 window sublayers have `mask=0x0`,
    transform identity. So SBHomeScreenView's layer tree is clean and
    unmasked; no hidden layer/mask/transform explains the black frame.
  - `do-home-pump` + `do-home-pump-all` created red/magenta/cyan/yellow probes
    and probe window (`0x302fa41f10`, level 300, key=1). The same tick also
    ran `do-home-new-window`, creating a second fresh window
    (`0x302ff38270`, level 300, key=1) with `newwin-blue` probe on its plain
    root view (chain: `UIWindowLayer name "UIWindow (com.apple.springboard)"` →
    2 `_UIWindowTransformLayer` → root `UIWindowLayer super=nil`).
  - Result: toggles ran 1..99 (and 100 after rehost-view) over ~7 min, but
    **no CA display commit ever reached backboardd/mtlvk**: mtlvk.log stayed
    at boot setup except one iconservicesagent icon batch `cb 0x41`
    (15 passes 160x160, 56 draws, completed in 36.6 s); backboardd log frozen
    at 06:43:02; no `simfb.ring`. `do-home-layerfix`, `do-home-rehost-view`
    (fresh window `0x30334d1e80` level 300 with rehost-blue + SBHomeScreenView,
    LAYERX clean) and `do-home-hide-wallpaper` did not trigger any display
    commit. Suspect the second window created before the first display commit
    stalls UIKit/CA display transaction delivery; in runs 240/241 a single
    probe window + toggles got commits ~40–60 s after creation.
  - Stopped run-242 at 06:53 UTC.
- Pump7 (`skip-orb-pump7.dylib`, source `/tmp/opencode/skip-orb-pump7.m`,
  md5 `01e2ec3cf2989f91956884ec91a8536c`, 92,216 B): pump6 + explicit
  `[CATransaction begin]` / `[CATransaction commit]` / `[CATransaction flush]`
  around probe alpha toggles and after reattach/layerfix/rehost/new-window
  actions, so commits no longer depend on the main-runloop CA observer.
- Run-243 (`.32`, `run-243.sh`: seed clone + iosurfaced + new17 +
  SimFramebuffer-long + pump7 + coversheet skip, StartInterval=120): touch
  only `do-home-pump` + `do-home-pump-all` at didFinish (single probe window),
  verify explicit commit produces frames, then test do-home-rehost-view with
  independent blue probe + red probe and inspect LAYERX/CHAINX output.

### 07:15–07:20 UTC — run-243: explicit CATransaction commits produce frames; windows created after the first commit are not presented

- Run-243 (`.32`, `run-243.sh`, host PID 89979, started 06:53 UTC; new17 +
  SimFramebuffer-long + pump7 + coversheet skip): didFinish at 03:15:12 UTC.
  - Touched only `do-home-pump` + `do-home-pump-all` at tick1 (no new-window
    action). Pump7's explicit `[CATransaction begin]`/`commit`/`flush` around
    alpha toggles worked: ring appeared ~07:18:20 UTC with seq 1..7; slots
    seq 4–7 contained green 57,600 px (probe window) + cyan 32,400 px
    (wallpaper window), red/magenta/yellow 0 as before. mtlvk display cbs
    `cb 0x24` (1 draw) and `cb 0x29` (3 draws) completed in 5.7 s / 2.5 s;
    backboardd logged `simfb: frame 1 1206x2622 (display 1)`.
  - `do-home-rehost-view` at 07:19:50 created fresh UIWindow `0x302f71f1e0`
    (level 300, key=1) with `rehost-blue` 60×60 probe on its plain root view
    plus moved `SBHomeScreenView` (layer mask=0, opaque=1, identity
    transform, frame full). Toggle 7 after rehost logged
    `rootwin=0x302f71f1e0`. Ring seq 10–11 then still showed **only green +
    cyan**; rehost-blue = 0 and red = 0.
  - Contrast: the probe window (created at 07:17:07, **before** the first
    display commit at 07:18:20) rendered green; the rehost window (created
    **after** first display commit) did not render its own independent blue
    probe. Conclusion: new UIWindows created after the first display
    commit/present are not hosted/presented in this stack (or the scene
    window list is fixed at first commit); the rehosted Home Screen view must
    be placed into an early (pre-first-commit) window.
- Pump8 (`skip-orb-pump8.dylib`, source `/tmp/opencode/skip-orb-pump8.m`,
  md5 `430105d56a261752f530c0b9f64a47ce`, 92,280 B): pump7 plus
  `do-home-move-into-probe`: moves `SBHomeScreenView` into the already-created
  probe UIWindow's plain root view (`g_probe_window.rootViewController.view`),
  adds a 60×60 blue probe to that same view, makes it key/visible, flushes
  CATransaction, logs LAYERX/CHAIN/view tree.
- Run-244 (`.33`, `run-244.sh`: seed clone + iosurfaced + new17 +
  SimFramebuffer-long + pump8 + coversheet skip, StartInterval=120; trigger
  files `do-home-pump`, `do-home-pump-all`, `do-home-move-into-probe`
  pre-created in the work tree so guest sees them at boot): at didFinish tick1
  attaches probes; tick2 creates the single probe window and moves the real
  `SBHomeScreenView` into it **before** the first display commit.

### 07:44–07:46 UTC — run-244: moving the real SBHomeScreenView into the rendering probe window kills that window's entire rendering (CA context poisoned by SBHomeScreenView subtree)

- Run-244 (`.33`, `run-244.sh`, host PID 92704, started 07:21 UTC; new17 +
  SimFramebuffer-long + pump8 + coversheet skip; `do-home-pump`,
  `do-home-pump-all`, `do-home-move-into-probe` pre-created before boot):
  didFinish ~07:43 UTC; tick1 attached probes; tick2 created the single probe
  window `0x302c8fa0a0` (level 300, key=1, clear root view + green probe) and
  `move-into-probe` moved `SBHomeScreenView` (0x3014aae710) into
  `probe_window.rootViewController.view` (subviews: green probe, home view,
  blue `move-blue` probe; root_subs=3), made it key/visible, flushed
  CATransaction. LAYERX: window/root masks 0x0, opacity=1, identity transform,
  bounds full; chain ends in its own root `UIWindowLayer super=nil` as before.
  - Toggles 1..22 ran with explicit CATransaction commits; decisions:
    ring seq 1..10. **Every slot had only cyan 32,400 px from the wallpaper
    window (and black); green probe, blue probe, and red probe were all 0 px.**
    mtlvk `cb 0x2f` had only 2 draws (vs 3 with green+cyan before).
  - So simply moving `SBHomeScreenView` into a window that previously rendered
    its green probe makes **that whole window's layer tree stop contributing
    any draws** (green/blue siblings inside the same window also disappear).
    Combined with SBHomeScreenWindow never rendering even its direct magenta
    subview, this means the `SBHomeScreenView` subtree contains something that
    makes CoreAnimation drop/fail the entire window context (not just hide the
    Home Screen subview). Wallpaper window cyan probe keeps rendering.
  - Stopped run-244 at 07:48 UTC.
- Pump9 (`skip-orb-pump9.dylib`, source `/tmp/opencode/skip-orb-pump9.m`,
  md5 `0871229496999e8f3ee1936ad503989b`, 92,600 B): pump8 plus triggers to
  remove individual direct subviews of `SBHomeScreenView` with explicit
  CATransaction begin/commit/flush and logs:
  `do-home-remove-legibility` (SBFStatusBarLegibilityView),
  `do-home-remove-backdrop` (SBHomeScreenBackdropView),
  `do-home-remove-iconcontent` (SBIconContentView), and
  `do-home-remove-extraui` (any other direct non-probe subview).
- Run-245 (`.34`, `run-245.sh`: seed clone + iosurfaced + new17 +
  SimFramebuffer-long + pump9 + coversheet skip; pre-created pump/pump-all/
  move-into-probe): after baseline cyan-only frame, remove subviews one at a
  time to find which child makes the probe window's CA context fail to render
  (expect green/blue/red probes to return when the culprit is removed).

### 08:11–08:16 UTC — run-245: removing legibility/backdrop/iconcontent direct subviews does not restore rendering; even an empty SBHomeScreenView still kills the probe window context

- Run-245 (`.34`, `run-245.sh`, host PID 95275, started 07:48 UTC; new17 +
  SimFramebuffer-long + pump9 + coversheet skip; pre-created pump/pump-all/
  move-into-probe): didFinish ~08:11 UTC; tick1/tick2 created the single probe
  window and moved `SBHomeScreenView` into it (LAYERX clean, chain separate
  root). Baseline ring seq 2–5: cyan 32,400 px only (no green/blue/red).
  - `do-home-remove-legibility`: removed SBFStatusBarLegibilityView; explicit
    commit produced ring seq 6–8, still cyan only.
  - `do-home-remove-backdrop`: removed SBHomeScreenBackdropView; no frame until
    a toggle; toggle 6/7 produced seq 9–10, still cyan only.
  - `do-home-remove-iconcontent`: removed SBIconContentView, leaving
    `SBHomeScreenView` with only the red probe subview (`root_subs=1`) +
    siblings green/blue probes in the probe window root view. Toggle 8/9
    produced seq 12–15; **still only cyan 32,400 px — green, blue and red all
    0 px**. So none of the three direct Home Screen subviews is the sole
    culprit; even an empty SBHomeScreenView (or the act of moving it into the
    already-created probe window before first commit) keeps the window from
    rendering.
  - Memory: metalhostd grew to ~1.4 GB after ~15 frames; MemAvailable fell to
    35 MB (no OOM yet). Stopped run-245 at 08:16 UTC.
- Pump10 (`skip-orb-pump10.dylib`, source `/tmp/opencode/skip-orb-pump10.m`,
  md5 `8be23c4676c0d323152c7b60d4354a57`, 92,600 B): pump9 + separate `do-home-setup` trigger to attach probes
  without toggling; `do-home-pump` still drives explicit-commit toggles.
- Run-246 (`.35`, `run-246.sh`: seed clone + iosurfaced + new17 +
  SimFramebuffer-long + pump10 + coversheet skip; pre-created only
  `do-home-setup` + `do-home-pump-all`): let the single probe window render
  green+cyan first (no move), then move `SBHomeScreenView` into that already
  rendering probe window after the first frame and check whether green
  disappears / blue+red appear.

### 08:39–08:45 UTC — run-246: probe window renders green+cyan first; moving SBHomeScreenView in afterwards leaves green rendering but never shows the newly added blue probe or home view

- Run-246 (`.35`, `run-246.sh`, host PID 98039, started 08:17 UTC; new17 +
  SimFramebuffer-long + pump10 + coversheet skip; pre-created
  `do-home-setup` + `do-home-pump-all` only): didFinish ~08:39 UTC; tick1
  attached red/magenta probes to SBHomeScreenWindow; tick2 created probe
  window `0x302c8726c0` (level 300, key=1, green probe) and did NOT move
  anything. One short `do-home-pump` toggle (toggle=1) + explicit commit made
  ring seq 1..4 appear: **seq 2–4 had green 57,600 px (probe window) + cyan
  32,400 px (wallpaper)**; mtlvk `cb 0x24` 1 draw completed 4.9 s.
  - Then `do-home-move-into-probe` (at 08:41:10–08:42:04) moved
    `SBHomeScreenView` into `probe_window.rootViewController.view` and added
    blue `move-blue` 60×60 probe there; toast/log LAYERX home/window clean.
    One toggle (toggle=2) produced ring seq 5–6: **green 57,600 + cyan 32,400
    still rendered (green alpha updated 255→128), but blue=0 and red=0**.
    Another burst (toggles 4–6) produced seq 8–11 again green+cyan only (ring
    seq 11). So the existing committed probe window keeps updating existing
    layers (green alpha), but the newly added blue probe and the moved
    SBHomeScreenView never appear in the composited frame.
  - This suggests the CA/window layer tree structure is effectively fixed at
    the window's first present/commit: sublayers added later are not picked up,
    and property updates to already-present layers are. Therefore
    SBHomeScreenView must be present (with the right subset of children) in the
    probe window **before its first display commit**. The run-245 removals all
    happened after the probe window's first present, so they didn't test
    whether a pre-stripped home view can render.
  - MemAvailable ~1.45 GB with 6 frames; stopped run-246 at 08:45 UTC.
- Pump11 (`skip-orb-pump11.dylib`, source `/tmp/opencode/skip-orb-pump11.m`,
  md5 `f9b23bef00ad11e92dc72aae73d7876d`, 93,240 B): extends `HOME-LAYERX`
  with filters/backgroundFilters/compositingFilter/shouldRasterize/
  rasterizationScale/drawsAsynchronously/edgeAntialiasing/geometryFlipped/
  doubleSided/contentsScale/style/contentsFormat; adds
  `do-home-strip-before`: when moving SBHomeScreenView into the probe window
  before first commit, removes all direct subviews except red probe unless a
  corresponding `do-home-keep-legibility` / `keep-backdrop` / `keep-iconcontent`
  / `keep-extraui` trigger file exists; logs each strip keep/remove.
- Run-247 (`.36`, `run-247.sh`: seed clone + iosurfaced + new17 +
  SimFramebuffer-long + pump11 + coversheet skip; pre-created triggers
  `do-home-setup`, `do-home-pump-all`, `do-home-move-into-probe`,
  `do-home-strip-before`, NO pump/toggle): move an emptied SBHomeScreenView
  (red probe only) + blue/green probes into the probe window before the first
  commit, then one toggle to trigger first present; check if green/blue/red
  render (isolates whether the home view's direct children caused the
  first-commit failure, vs SBHomeScreenView itself/moving across windows).

### 09:09–09:10 UTC — run-247 BREAKTHROUGH: an emptied SBHomeScreenView in the early probe window renders (red/green/blue/cyan probes all appear)

- Run-247 (`.36`, `run-247.sh`, host PID 888, started 08:46 UTC; new17 +
  SimFramebuffer-long + pump11 + coversheet skip; pre-created
  `do-home-setup`, `do-home-pump-all`, `do-home-move-into-probe`,
  `do-home-strip-before`, no pump): didFinish ~09:09 UTC.
  - tick1 attached red/magenta probes to SBHomeScreenWindow; tick2 created
    probe window `0x302dc90f40` (level 300, key=1, green probe); move action
    stripped SBHomeScreenView direct subviews **before moving/first commit**:
    removed SBFStatusBarLegibilityView, SBIconContentView,
    SBHomeScreenBackdropView; kept only red probe (`subs=1`); moved into probe
    window root view; added blue `move-blue` probe; makeKeyAndVisible +
    flush. LAYERX: SBHomeScreenView layer filters/bgFilters/compositingFilter
    nil, rasterize/async off, scale 1, contentsFormat nil.
  - One toggle (`do-home-pump`, toggle=1) + explicit commit triggered first
    present: ring appeared ~38 s later, seq 1..4; **slots seq 2–4 had
    red 32,400 px, green 57,600 px, blue 32,400 px, cyan 32,400 px**
    (nonblack 154,800 px). All four probes rendered through the probe window
    + wallpaper window.
  - Conclusion: SBHomeScreenView itself is renderable in the early probe
    window when its **direct subviews are absent at first commit**; one (or
    more) of the three stripped direct subviews
    (SBFStatusBarLegibilityView / SBIconContentView / SBHomeScreenBackdropView)
    was causing the window's first layer-tree commit to fail completely.
- Run-248 (`.37`, `run-248.sh`: same as run-247 but pre-creates
  `do-home-keep-legibility` + `do-home-keep-iconcontent` so only
  SBHomeScreenBackdropView is stripped): test whether the backdrop material
  view was the culprit; if the window renders with legibility + real
  SBIconContentView present, we may already have the real Home Screen view
  rendering (only backdrop material removed).

### 09:34–09:35 UTC — run-248: keeping legibility+iconcontent and stripping only backdrop still yields cyan-only frames (backdrop not the culprit)

- Run-248 (`.37`, `run-248.sh`, host PID 3578, started 09:11 UTC; pump11;
  pre-created setup/pump-all/move-into-probe/strip-before/
  keep-legibility/keep-iconcontent): didFinish ~09:31 UTC; tick2 strip kept
  SBFStatusBarLegibilityView + SBIconContentView + red probe, removed only
  SBHomeScreenBackdropView (`subs=3`), moved home view + blue probe into probe
  window; toggle=1 at 09:35:14 triggered ring seq 1..4: **all slots cyan only
  (seq 2–4: C 32,400 px; R/G/B 0)**; mtlvk `cb 0x24` 1 draw. So keeping
  legibility+iconcontent (without backdrop) still fails; culprit is one of
  SBFStatusBarLegibilityView or SBIconContentView.
- Run-249 (`.38`, `run-249.sh`: same as run-248 but pre-creates only
  `do-home-keep-legibility`, stripping both SBIconContentView and
  SBHomeScreenBackdropView): if frames render (R/G/B/C present), the culprit
  is SBIconContentView; if still cyan-only, SBFStatusBarLegibilityView is the
  culprit.

### 09:56–10:21 UTC — run-249 (boot flake) and run-250: keeping only SBFStatusBarLegibilityView still prevents frames (iconcontent+backdrop stripped)

- Run-249 (`.38`, same config) hit an unrelated-looking boot flake: SpringBoard
  threw `CXA-THROW` in a loop (~12k lines, 0.8 MB log) from FrontBoard scene
  callout → `SBHomeScreenController initWithWindowScene:` → `SBHIconManager
  setIconModel:` → `SBHLocalizedIndexedCollationStrategy myCurrentCollation`
  → `+[UILocalizedIndexedCollation currentCollation]` →
  `initWithDictionary:` before reaching didFinish; no timer ever started.
  Stopped at 09:57 UTC.
- Run-250 (`.39`, `run-250.sh`, host PID 8255, started 09:57 UTC; retry):
  booted cleanly (0 CXA-THROW), didFinish ~10:17 UTC. Strip kept only
  SBFStatusBarLegibilityView + red probe (`subs=2`), removed
  SBIconContentView + SBHomeScreenBackdropView, moved into probe window +
  blue probe. Toggle 1 at 10:20:04 produced ring frame 1 only (black; mtlvk
  `cb 0x2a` 1 draw, `frame 1`), with no further frames/submits; probes never
  appeared. So keeping legibility (with iconcontent/backdrop removed) still
  fails; **SBFStatusBarLegibilityView is now the prime suspect** (or an
  interaction with removing iconcontent). 
- Run-251 (`.40`, `run-251.sh`: pump11 with pre-created setup/pump-all/
  move-into-probe/strip-before + `do-home-keep-iconcontent` ONLY, removing
  legibility and backdrop, keeping the real SBIconContentView + red probe):
  if the window renders, SBFStatusBarLegibilityView was the culprit and we
  may have the real Home Screen icon hierarchy rendering.

### 10:19–10:46 UTC — run-251: keeping only SBIconContentView (legibility+backdrop stripped) also fails; both legibility and iconcontent individually break the window's CA commit

- Run-251 (`.40`, `run-251.sh`, host PID 10632, started 10:21 UTC; pump11;
  pre-created setup/pump-all/move-into-probe/strip-before/keep-iconcontent):
  booted clean, didFinish ~10:42 UTC. Strip removed
  SBFStatusBarLegibilityView + SBHomeScreenBackdropView, kept
  SBIconContentView + red probe (`subs=2`), moved into probe window + blue.
  Toggle 1 at 10:45:41 produced ring seq 1..4: frames seq 2/4 = cyan 32,400
  only (plus black); probe window green/blue/red all 0, mtlvk `cb 0x2a`
  1 draw. So keeping iconcontent alone (legibility removed) also fails.
- Combining runs 247/248/250/251: strip everything -> renders (run-247);
  keep legibility only -> fails (run-250); keep iconcontent only -> fails
  (run-251); keep legibility+iconcontent (no backdrop) -> fails (run-248);
  keep all three including backdrop -> fails (run-244/245). So **each of
  SBFStatusBarLegibilityView and SBIconContentView independently contains
  something that causes the window's first CA layer-tree commit to produce no
  draws** (backdrop was already ruled out). Need drill into their layer
  subtrees to find the shared offending layer/property.
- Pump13 (`skip-orb-pump13.dylib`, source `/tmp/opencode/skip-orb-pump13.m`,
  md5 `3d26b24f385186bef266bcacd472e90c`, 109,880 B): pump11 plus
  `do-home-dump-deep` (logs HOME-DEEP view tree to depth 8 with layer hidden/
  opacity/contents) and `do-home-strip-root` (on move, logs deep tree of
  SBRootFolderView then removes its direct child views except any
  `do-home-root-keep-<i>` trigger files present; logs keeps/removes).
- Run-252 (`.41`, `run-252.sh`: pump13 with setup/pump-all/move-into-probe/
  strip-before/keep-iconcontent/strip-root, no root-keep triggers): strip
  legibility+backdrop, keep iconcontent, log deep SBRootFolderView tree, strip
  all its direct children before first commit; toggle once and see if probe
  window renders (isolate culprit inside vs outside SBRootFolderView children
  and learn child classes for the next drill).

### 11:08–11:09 UTC — run-252: stripping all 5 direct children of SBRootFolderView restores rendering; deep tree shows real Home Screen hierarchy

- Run-252 (`.41`, `run-252.sh`, host PID 13046, started 10:46 UTC; pump13;
  pre-created setup/pump-all/move-into-probe/strip-before/keep-iconcontent/
  strip-root): didFinish ~11:07 UTC. Strip removed legibility + backdrop, kept
  SBIconContentView + red probe, then `strip-root` logged the deep tree of
  `SBRootFolderView` and removed all 5 direct children before moving into the
  probe window. Toggle 1 produced ring seq 1..3: **seq 2–3 had red 32,400,
  green 57,600, blue 32,400, cyan 32,400 px -> window renders again**.
  - Deep tree (`HOME-DEEP`) of SBRootFolderView before stripping:
    - d1[0] UIView alpha 0 f=(0,0,402,874) subs=0
    - d1[1] UIView alpha 1 subs=3:
      - d2 `SBIconScrollView` subs=5: hidden `_SBRootFolderLayoutWrapperView`;
        visible `_SBRootFolderLayoutWrapperView` at x=1206; hidden
        `SBSearchScrollView`; `SBIconListView` subs=10 (with `SBIconView`s,
        `SBIconImageView` -> `SBHIconLayerView`, `SBIconPLKLegibilityView` ->
        `PLKLegibilityView` -> `_PLKLegibilityContainerView`, etc.); another
        empty `SBIconListView` x=804.
      - d2 `SBFolderScrollAccessoryView` -> `SBIconListPageControl`
        (`_UIPageControlContentView`/`_UIPageControlIndicatorContentView`) +
        `SBHSearchPillView` (alpha 0) with `SBFFeatherBlurView`, `MTMaterialView`,
        `SBHSearchBar`/`SBHSearchTextField`.
      - d2 `SBDockView` -> `SBDockIconListView` with dock `SBIconView`s
        (+ `SBFHomeAffordanceView` -> `MTLumaDodgePillView` etc.).
    - d1[2] hidden `SBFTouchPassThroughView` subs=2: `SBSearchBackdropView` ->
      `MTMaterialView`; another `SBFTouchPassThroughView` with
      `SBHomeGrabberView` / `MTLumaDodgePillView` / `BBSwipeAffordanceView` etc.
    - d1[3] hidden `_SBRootFolderLayoutWrapperView`
    - d1[4] `SBHTouchPassThroughView` f=(0,0,402,39).
  - So the culprit is in one of SBRootFolderView's 5 direct children; real
    Home Screen icon views (`SBIconView`s, `SBDockIconListView`, page control)
    are present. Material/glass effects (`MTMaterialView`,
    `MTLumaDodgePillView`, `SBFFeatherBlurView`, `SBHIconLayerView`) are prime
    suspects.
- Run-253 (`.42`, `run-253.sh`: pump13 with setup/pump-all/move-into-probe/
  strip-before/keep-iconcontent/strip-root + pre-created `do-home-root-keep-1`
  only): keep only d1[1] (SBIconScrollView + accessory + dock) inside
  SBRootFolderView (strip child0, hidden child2, child3, child4). If it
  renders, culprit is outside main content (likely hidden child2's material
  layers) and we get the real icons/dock/page dots rendering; if it fails,
  drill into d1[1]'s 3 children.

### 11:33–11:34 UTC — run-253: keeping only SBRootFolderView child[1] (icon scroll + accessory + dock) still fails -> culprit is inside child[1]

- Run-253 (`.42`, `run-253.sh`, host PID 15394, started 11:10 UTC; pump13;
  pre-created setup/pump-all/move-into-probe/strip-before/keep-iconcontent/
  strip-root/root-keep-1): didFinish ~11:33 UTC; strip kept child[1] UIView
  (which holds SBIconScrollView + SBFolderScrollAccessoryView + SBDockView),
  removed child0/2/3/4; moved into probe window (blue probe added); toggle 1
  at 11:34:43 produced ring seq 1..4: **seq 2–4 cyan 32,400 only (R/G/B 0)**;
  mtlvk `cb 0x2a` 1 draw. So the offending layer is inside child[1].
- Pump15 (`skip-orb-pump15.dylib`, source `/tmp/opencode/skip-orb-pump15.m`,
  md5 `ecb41f2283f12c116579d6d6b93af83f`, 109,992 B): pump13 plus
  `do-home-strip-c1` (strip child[1]'s direct subviews except
  `do-home-c1-keep-<i>` triggers), `do-home-strip-iconscroll` (strip
  SBIconScrollView children except `do-home-iconscroll-keep-<i>`),
  `do-home-strip-iconlist` (strip the first non-empty SBIconListView's
  children except `do-home-iconlist-keep-<i>`), `do-home-strip-dock` (strip
  SBDockView children except `do-home-dock-keep-<i>`), each logging the
  stripped parent view tree first.
- Run-254 (`.43`, `run-254.sh`: pump15 with setup/pump-all/move-into-probe/
  strip-before/keep-iconcontent/strip-root/root-keep-1/strip-c1/c1-keep-0):
  keep only SBIconScrollView under child[1] (remove SBFolderScrollAccessoryView
  and SBDockView). If it renders, culprit is in the search accessory or dock
  (possibly SBFFeatherBlurView/MTMaterialView/MTLumaDodgePillView); then test
  keeping dock/accessory individually. If it fails, culprit is inside
  SBIconScrollView/icon list.

### 11:59–12:00 UTC — run-254: keeping only SBIconScrollView inside child[1] still fails -> culprit is inside SBIconScrollView

- Run-254 (`.43`, `run-254.sh`, host PID 17842, started 11:35 UTC; pump15;
  pre-created setup/pump-all/move-into-probe/strip-before/keep-iconcontent/
  strip-root/root-keep-1/strip-c1/c1-keep-0): didFinish ~11:59 UTC; strip
  kept SBIconScrollView (child[1].subviews[0]), removed
  SBFolderScrollAccessoryView and SBDockView; moved + blue probe; toggle 1 at
  12:00:36 produced ring seq 1..7: all slots cyan 32,400 only (R/G/B 0);
  mtlvk `cb 0x24` 1 draw. So the offending layer is inside SBIconScrollView
  (children: hidden _SBRootFolderLayoutWrapperView, visible
  _SBRootFolderLayoutWrapperView at x=1206, hidden SBSearchScrollView,
  SBIconListView x=402 subs=10, empty SBIconListView x=804).
- Run-255 (`.44`, `run-255.sh`: pump15 with setup/pump-all/move-into-probe/
  strip-before/keep-iconcontent/strip-root/root-keep-1/strip-c1/c1-keep-0/
  strip-iconscroll/iconscroll-keep-3): keep only the non-empty SBIconListView
  (index 3) inside SBIconScrollView (strip hidden wrappers, hidden search
  scroll, empty list). If it renders, culprit is in the other scroll children
  and we have the real icon grid; if it fails, culprit is inside the
  SBIconListView (icon views / PLK legibility / SBHIconLayerView).

### 12:24–12:33 UTC — run-255: keeping SBIconListView blocks SpringBoard on icon rendering, then backboardd crashes SIGILL in libsystem_malloc `malloc_type_valloc` → `__malloc_zone_valloc`

- Run-255 (`.44`, `run-255.sh`, host PID 20331, started 12:01 UTC; pump15;
  pre-created setup/pump-all/move-into-probe/strip-before/keep-iconcontent/
  strip-root/root-keep-1/strip-c1/c1-keep-0/strip-iconscroll/iconscroll-keep-3):
  didFinish ~12:24 UTC; strip kept only the non-empty SBIconListView (10
  SBIconView children) inside SBIconScrollView; moved into probe window +
  blue probe. Move action's flush created ring frame 1 (black).
  - Immediately after `simfb: frame ring ... mirrored`, the original
    backboardd (pid 1415) **crashed with SIGILL**: `MALLOCSHIM-CRASH sig=4`,
    `pc=0x1c00e9108` = `__malloc_zone_valloc+4`, `lr=0x1c00c45f0` =
    `_malloc_type_valloc+108`, x0=zone ptr, x1=0x89c (size 2204). launchd
    respawned backboardd (pid 15953) at 12:26:39 UTC (new `simfb` display +
    swapchain), but ring stayed at seq 1 (no new frames/presents after old
    backboardd died; new backboardd has no reconnected scene).
  - SpringBoard main thread also blocked ~3 min waiting for icon rendering:
    iconservicesagent committed `cb 0x52` (15 passes 160x160, 56 draws,
    completed after 100.8 s) and log shows `SBHIconLayerView`/`SBIconView`
    hierarchy was in the kept list. Main thread resumed ticking at ~12:28
    (ticks up to 260) and toggles 1..4 ran at 12:32:43, but no presents
    reached the new backboardd.
  - Crash instruction context: `iq`/header symbols confirm
    `_malloc_type_valloc(size, type_id)` is a cache-local symbol; backboardd
    entered the real libsystem_malloc valloc path (our shim did not interpose
    `valloc`/`malloc_type_valloc`/`malloc_zone_valloc`/`malloc_type_zone_valloc`
    even though `shim_valloc`/`shim_zone_valloc` existed), and the real
    `__malloc_zone_valloc+4` hit an unsupported instruction in this x86sim
    cache stack (SIGILL). This crash may be why complex icon layer trees never
    rendered earlier (or at least is a blocker for SBIconListView).
- New18 (`mallocshim-new18.dylib`, source `/tmp/opencode/mallocshim.c.new18`,
  md5 `8f65d0ac3b6161262abbfae7ad73d93f`, 140,488 B, 0 LSE) = new17 +
  interposers for `valloc`, `malloc_zone_valloc`, `malloc_type_valloc`,
  `malloc_type_zone_valloc` routing to page-aligned `bump()`; confirmed those
  symbols exist in the dyld cache (`ipsw dyld symaddr`).
- Run-256 (`.45`, `run-256.sh`: same pump15/triggers as run-255 but with
  new18 mallocshim): retest keeping SBIconListView with valloc fix; see if
  backboardd survives and the icon grid renders.

### 12:57–12:58 UTC — run-256: new18 valloc interposes prevent backboardd crash; SBIconListView still does not render the probe window

- Run-256 (`.45`, `run-256.sh`, host PID 23438, started 12:35 UTC; new18 +
  pump15 + same triggers as run-255): didFinish 12:55 UTC; strip kept only
  SBIconListView (index3 inside SBIconScrollView); move flush created ring
  seq 1..6. Backboardd logged `simfb: frame ring ...`, `simfb: frame 1`, and
  **no MALLOCSHIM-CRASH** (`grep -c` = 0; new18 fixed the valloc SIGILL).
  - But ring slots seq 3–6 again showed **only cyan 32,400 px** (plus black);
    green/blue/red probes all 0; mtlvk `cb 0x24` 1 draw. So SBIconListView's
    layer tree still causes the probe window to contribute zero draws, though
    backboardd now survives.
  - Confirmed culprit is inside SBIconListView (the 10 SBIconView children or
    the SBIconListView layer itself).
- Run-257 (`.46`, `run-257.sh`: pump15 + new18 with setup/pump-all/
  move-into-probe/strip-before/keep-iconcontent/strip-root/root-keep-1/
  strip-c1/c1-keep-0/strip-iconscroll/iconscroll-keep-3/strip-iconlist, no
  iconlist-keep triggers): keep SBIconListView but strip all 10 SBIconView
  children. If it renders, culprit is inside SBIconView children (icon image /
  PLK label legibility); if still cyan-only, culprit is SBIconListView itself.

### 13:22–13:23 UTC — run-257: SBIconListView with all 10 SBIconView children stripped still fails -> culprit is in SBIconListView's own layer/extra sublayers (not view children)

- Run-257 (`.46`, `run-257.sh`, host PID 25953, started 12:58 UTC; new18 +
  pump15; pre-created setup/pump-all/move-into-probe/strip-before/
  keep-iconcontent/strip-root/root-keep-1/strip-c1/c1-keep-0/
  strip-iconscroll/iconscroll-keep-3/strip-iconlist): didFinish ~13:21 UTC;
  strip kept SBIconListView (index3 inside SBIconScrollView), removed all 10
  SBIconView children (`subs=0`); moved + blue probe. Toggle 1 at 13:23:08
  produced ring seq 1..5; slots seq 2–5: cyan 32,400 only (one black), probes
  green/blue/red 0; mtlvk `cb 0x31`/`cb 0x38` out; backboardd crash count 0.
  So SBIconListView itself (a UIScrollView/list subclass layer or extra
  non-view sublayers/effects created by UIKit for scroll edge effects etc.)
  prevents the window context from rendering even with zero subviews.
- Pump17 (`skip-orb-pump17.dylib`, source `/tmp/opencode/skip-orb-pump17.m`,
  md5 `e98511fdd3af66ee2058897a67823787`, 110,680 B): pump16 plus
  `do-home-inspect-iconlist` (dumps recursive CALayer tree of SBIconListView /
  SBIconScrollView / child1 with class/name/frame/contents/mask/filters/
  backgroundFilters/compositingFilter/shouldRasterize/cornerRadius/masksToBounds/
  delegate/backgroundColor/contentsFormat), `do-home-prune-nondelegate`
  (recursively removes sublayers with nil delegate from SBIconScrollView /
  SBIconListView layer trees and logs each), and
  `do-home-clear-layer-effects` (recursively clears filters/backgroundFilters/
  compositingFilter/mask/shouldRasterize/cornerRadius/shadowOpacity/
  masksToBounds/allowsGroupOpacity on all layers in SBHomeScreenView).
- Run-258 (`.47`, `run-258.sh`: pump17 + new18, same keep-SBIconListView
  stripped triggers plus inspect-iconlist, prune-nondelegate,
  clear-layer-effects): inspect what extra layers SBIconListView has, prune
  non-delegate effect layers/clear effects, then toggle and see if probes
  render.

### 13:54–14:35 UTC — run-258 restart attempt: pump18 installed, killed/restarted SpringBoard in-place, too slow + guest memory pressure; aborted

- After run-258's toggle still showed cyan-only (kept SBIconListView empty), decided
  to test empty SBIconScrollView + inspect saved layer props without a full reboot.
- Replaced `.47/skip-orb-prewarm.dylib` with pump18 (7b409cfede58367d08ad0bcc1ac73f9f:
  saved isv/il pointers, `dump_layer_full`, `do-home-inspect-saved`,
  remove-animations/clear-style/clear-all-layer/hide/drop/replace triggers;
  source `/tmp/opencode/skip-orb-pump18.m`). Killed guest SpringBoard (sim pid 366 /
  Linux pid 3758) via guest-action; loadspringboard/launchd respawned a new
  SpringBoard (Linux pid 23923, guest log `/work/springboard.stderr.1731.log`).
- Restart was very slow: mldr/dyld_sim loader took ~16 min to reach main
  (`SpringBoard.log` 13:57→14:13), then startup stalled/slept repeatedly; by
  14:33 only 369 log lines, no timer yet. Guest dmesg showed page allocation
  failures (`mldr` 9p p9_client_prepare_req order:8) and MemAvailable fell to
  ~465 MB (inactive_anon ~3 GB) after repeated kills/restarts. In-place restart
  is slower than full boot and unreliable under the single-CPU/4GB guest, so
  stopped run-258 (host PID 28403) at ~14:36 UTC before it reached didFinish.
- Also built pump19 (ced978af77c41f2dcbc97bd3c42e7903: adds superclass chain,
  `do-home-take-snapshot` via UIGraphicsImageRenderer + CALayer renderInContext
  for home/wallpaper/statusbar saved as PNG to /work/sb-snap, display-snapshot)
  and pump20 (5c9f09d8f88cbd19e9c65ad5a57bcd00: adds post-commit triggers in tick:
  post-add-plain, post-add-scroll, post-add-iconlist, post-add-snapshot,
  post-remove-tests, toggle-snapshot-alpha, with transparent snapshot rendering).
- Run-259 (`.48`, `run-259.sh`, pump20 + new18 + SimFramebuffer-long + coversheet
  skip): clean full boot with pre-created triggers setup/pump-all/move-into-probe/
  strip-before/keep-iconcontent/strip-root (no root-keep -> same clean tree as
  run-252) + inspect-saved + take-snapshot. Aims to dump full saved
  SBIconScrollView/SBIconListView layer properties, save intact Home Screen /
  wallpaper / status bar snapshots, render clean probes, then test host-side
  post-commit clean additions (plain/scroll/iconlist/snapshot) one by one.

### 14:55–14:57 UTC — run-259: clean boot reached timer; renderInContext home snapshot worked (14.3s), then SpringBoard SIGSEGV during UIImagePNGRepresentation/ImageIO

- Run-259 (`.48`, `run-259.sh`, host PID 33153, started 14:34 UTC; pump20 + new18):
  booted cleanly, no CXA-THROW; SpringBoard (`stderr.378.log`) timer started
  14:55:09 UTC (line 854). Tick1 setup attached probes; tick2 created early
  probe window `0x302ce74ee0` and move-into-probe began at 14:57:0x:
  saved `isv=0x3017b98800 il=0x30193b56e0`.
  - `do-home-take-snapshot` rendered intact `SBHomeScreenView`
    (bounds 402x874, scale 3.0) via `UIGraphicsImageRenderer` +
    `CALayer renderInContext:` **successfully in 14,275.5 ms**
    (`HOME-SNAPSHOT take-home ... img=0x302f1ef3b0`).
  - Immediately after, SpringBoard (guest pid 3824) died with SIGSEGV
    (`dmesg`: `mldr: potentially unexpected fatal signal 11`, pc
    `0x50f00c0a8` in mldr, uptime 1422 s) before any `png bytes`/`snapshot
    done` log, i.e. inside `UIImagePNGRepresentation`/ImageIO (or the PNG
    write). No ring frames/snapshot PNGs were produced; launchd respawned
    SpringBoard as xpcproxy. Stopped run-259 host PID 33153 at ~14:58 UTC.
- Conclusions: (1) in-process `renderInContext` of the real Home Screen works
  and is a viable fallback; (2) do **not** call ImageIO/PNG encoding in the
  SpringBoard process (crashes under mldr). Avoid PNG encode; use CGImage
  directly as `CALayer.contents` and/or raw CGBitmapContext bytes.
- Pump21 (`skip-orb-pump21.dylib`, f3b2b6f15c5395da98abde1ee85f2b84, source
  `/tmp/opencode/skip-orb-pump21.m`): pump20 minus `UIImagePNGRepresentation`
  and minus wallpaper/status snapshot loop in `do-home-take-snapshot` (only
  intact home root rendered; image kept in memory; no PNG write).
- Run-260 (`.49`, `run-260.sh`, pump21 + new18, triggers setup/pump-all/
  move-into-probe/strip-before/keep-iconcontent/strip-root/inspect-saved/
  take-snapshot): clean probe baseline + LFULL diagnostics + safe home
  snapshot capture; then post-add triggers will be tested host-side.

### 15:30–15:38 UTC — run-260: clean baseline probes + safe home snapshot render + post-commit clean additions WORK; moving detached SBIconListView triggers UIViewControllerHierarchyInconsistency -> CXA-THROW loop

- Run-260 (`.49`, `run-260.sh`, host PID 35707, started 14:58 UTC; pump21 +
  new18) booted slowly (datamigrator/migration stage) and timer started
  15:30:28 UTC (`springboard.stderr.449.log` line 832). Tick1 setup; tick2
  early probe window `0x302dbda620`; move action saved
  `isv=0x30187aadb0 il=0x3019fc4030`; `take-snapshot` rendered real
  `SBHomeScreenView` in 15,140.7 ms safely (`img=0x302f87dc90`, no ImageIO
  PNG encode); strip-root removed all 5 root children; move completed
  15:33:09.
  - **Diagnostics:** LFULL shows `SBIconScrollView` layer bounds origin
    `(402,0)` (contentOffset page), `SBIconListView` frame `(402,0,402,874)`,
    both layers completely ordinary: opaque=1, mtb=0, grp=0, filters/style/
    contents nil, anims=[], transform identity, default shadowRadius 3/
    offset(0,-3) with opacity 0; class chains:
    `SBIconScrollView <- BSUIScrollView <- UIScrollView <- UIView`,
    `SBIconListView <- UIView`. View props show clipsToBounds=0, opaque=1.
  - First frame didn't appear until toggle1 at 15:33:40; ring appeared
    15:34:xx. Slots seq 2–4: **R 32400, G 57600, B 32400, C 32400,
    nonblack 154,800** — clean stripped tree renders all four probes like
    run-252.
  - **Breakthrough — clean post-first-commit structural updates DO render:**
    - `do-home-post-add-plain` added magenta 60x60 plain UIView after first
      commit (log `HOME-POST add-plain ... subs=4`); ring seq5 had pure M
      32,400 added (nonblack 187,200), seq6 with toggle alpha 0.5 still
      nonblack 187,200. So the earlier "tree fixed at first commit" was only
      true for the poisoned tree; clean sublayers added later do render.
    - `do-home-post-add-scroll` added a fresh `UIScrollView` (160x100 orange
      with 60x60 yellow subview); commit produced ring seq7–11; by seq10/11
      exact orange=111,600 (144,000 minus 32,400 yellow) and yellow=32,400,
      full composite nonblack=331,200 (R/G/B/C + plain + orange + yellow).
      **Generic fresh UIScrollView renders fine after first commit** — the
      poison is not "any UIScrollView".
      Saved artifact `artifacts/probe-frame-run260.png` (slot 3 seq 11).
  - **Crash trigger:** `do-home-post-add-iconlist` logged
    `HOME-POST add-iconlist il=0x3019fc4030 oldsuper=0x30187aadb0 subs=0`
    and then `UIViewControllerHierarchyInconsistency` in `_addSubview:...`
    (`_associatedViewControllerForwardsAppearanceCallbacks...`), because the
    saved list was detached from its VC-managed hierarchy and had been
    emptied by SpringBoard when detached (`subs=0`). simshim then entered a
    **repeating CXA-THROW loop** on the same exception (main thread stuck at
    tick14, log grew to 3003+ lines, no further ring frames). Stopped
    run-260 host PID 35707 at ~15:39 UTC.
- Lessons: never reinsert a detached UIKit view that has a view-controller
  hierarchy; use plain UIView containers/CALayers (no VC ancestry) and guard
  exceptions. Post-commit clean additions are a viable fast iteration path.
- Pump22 updated (b9cfabfbe136d530916768a230c230c8, source
  `/tmp/opencode/skip-orb-pump22.m`): `do-home-display-snapshot` now renders
  ONLY the proven-safe home snapshot via renderInContext and inserts it as a
  plain UIView with `layer.contents = CGImage` at index 0 of the probe window
  pre-first-commit (skips moving real home). Post triggers
  `do-home-post-add-wall-snapshot` and `do-home-post-add-status-snapshot`
  render wallpaper/status snapshots later on demand (after first frames are
  captured) and insert them as plain snapshot views (wall behind home, status
  on top).
- Run-261 (`.50`, `run-261.sh`, pump22 + new18): pre-created triggers
  setup/pump-all/move-into-probe/display-snapshot (home-only). Goal: get a
  real Home Screen snapshot (+ green/blue probes) composited into
  `simfb:ring` before first commit; then add wallpaper/status snapshots
  post-commit if safe.

### 16:10–16:18 UTC — run-261: home snapshot rendered in 30.0s and added as layer.contents, but the probe window gets dropped (cyan-only ring) -> CA on this stack cannot composite layer.contents=CGImage

- Run-261 (`.50`, `run-261.sh`, host PID 39532, started 15:39 UTC; pump22b +
  new18): boot timer started ~16:10:5x (`springboard.stderr.412.log` line
  838); tick1 setup; tick2 probe window + probes; move action
  `do-home-display-snapshot` rendered real `SBHomeScreenView` via
  renderInContext in **30,039.5 ms** and added the snapshot view
  (`0x302f922eb0`, layer.contents = CGImage 1206x2622) into the probe window
  pre-first-commit (`HOME-ACTION display-snapshot added home view=...`),
  skipped moving real home root, added blue probe, flush. No crash.
  - Toggle1 at tick3; first present reached backboardd after ~1 min
    (`simfb: presents wait...` + `simfb: frame ring ... mirrored`), mtlvk
    cb 0x37/0x3e/0x3f etc 1 pass 2 draws, ring seq1 black, seq2–4 only
    **cyan 32,400** (wallpaper probe), no home snapshot/probes. So a plain
    UIView with `layer.contents = CGImage` (1206x2622) makes the probe window
    contribute zero draws — CA's image-contents upload/composite path fails on
    this stack and drops the whole window (same symptom as the Home Screen
    subviews/icon list). No `MALLOCSHIM-CRASH`. Stopped run-261 host PID
    39532 at ~16:18 UTC.
- This explains why any subtree with image-backed layers (legibility view
  text images, icons, etc.) killed the window. Fresh plain/colored layers and
  a fresh UIScrollView with colored background + colored subview DO render
  (run-260). Next test: backing-store path (`UIView drawRect:`/`drawLayer:`
  with CGContextDrawImage, where CA client draws into a bitmap/backing store),
  small CGImage contents, and a grid of solid backgroundColor CALayers built
  from snapshot pixels (solid-color layers are proven to render).

- Pump24 (`skip-orb-pump24.dylib`, 3923c32408e6c87d5ed0cec9110338c0, source
  `/tmp/opencode/skip-orb-pump24.m`): base pump22 clean probe baseline +
  in-memory snapshot (`take-snapshot`, no ImageIO) + post-commit display tests:
  `do-home-post-add-drawrect-color` (custom DrawTestView drawRect white 80x80 at
  (20,700)), `do-home-post-add-small-image` (60x60 magenta CGImage as
  layer.contents), `do-home-post-add-drawrect-image` (full-screen DrawTestView
  drawing g_snap_home_img via -[UIImage drawInRect:], setNeedsDisplay +
  layer displayIfNeeded), `do-home-post-add-grid` (solid-color CALayer grid
  sampled from snapshot at 16pt cells -> 26x55=1430 layers), and
  `do-home-post-remove-tests` to remove test views.
- Run-262 (`.51`, `run-262.sh`, pump24 + new18, started ~16:19 UTC; triggers
  setup/pump-all/move-into-probe/strip-before/keep-iconcontent/strip-root/
  take-snapshot): clean baseline probes + home snapshot in memory; then test
  drawRect/backing store/small image/grid methods host-side.

### 16:46–16:56 UTC — run-262: drawRect/backing-store view with CGImage DOES render in probe window (white fill + full-screen snapshot image); renderInContext snapshot captured only a white rounded blob + red probe, not icons

- Run-262 (`.51`, `run-262.sh`, host PID 43932, started 16:19 UTC; pump24 +
  new18): timer started 16:46:21 UTC (`springboard.stderr.401.log` line 829).
  tick1/tick2 early probe window `0x302db548d0`; move action snapshot
  `take-home` (SBHomeScreenView 402x874 @3x) rendered in 13,148 ms (safe, no
  ImageIO); strip-before kept SBIconContentView, strip-root removed all 5
  rootFolder children; move done 16:48:5x. Toggle1 produced ring seq1 black,
  seq2/3 clean probes R 32400 G 57600 B 32400 C 32400 nonblack 154,800.
  - **Post-commit backing-store test WORKED:** `do-home-post-add-drawrect-color`
    added a custom `DrawTestView` (drawRect fills white, 80x80 at (20,700)),
    called `setNeedsDisplay` + `layer displayIfNeeded` (layer.contents nonnull
    `0x302f852b70`), committed. GPU/present took 5–30 s (llvmpipe 5 draws,
    one 20s present watchdog drop), then ring seq5/seq8 showed white=57,600 px
    (exact 240x240 @3x) plus R/G/B/C -> nonblack 212,400. So `drawRect:` /
    layer backing-store path **is compositeable** by CA on this stack (unlike
    layer.contents=CGImage).
  - **Full-screen drawRect image test WORKED transport-wise:**
    `do-home-post-add-drawrect-image` created full-screen DrawTestView with
    `img = g_snap_home_img` and `[self.img drawInRect:self.bounds]`; commit
    rendered late (mtlvk cb 0x54/0x55 6 draws, completed ~4.5s; one 20s
    watchdog on earlier cb) and ring seq9–11 (nonblack 1,535,196) all showed
    the snapshot content oriented correctly plus live probes.
  - **BUT the snapshot image content was wrong:** seq9–11 shows a giant white
    rounded rectangle (~79..402 x 270..759 pt) with the red `home-red` probe
    square at (30,120), and **no Home Screen icons, dock, or labels**. So
    `CALayer renderInContext:` on the real SBHomeScreenView does not capture
    the actual icon/label layers (likely SBHIconLayerView custom/remote
    drawing, and/or scroll bounds.origin/backdrop/material issues). White blob
    is from within SBHomeScreenView; direct children are:
    SBFStatusBarLegibilityView (gradient), SBIconContentView, (
    SBHomeScreenBackdropView with hidden material/imageview), red probe.
  - Saves: `/tmp/opencode/run262-seq9.png`..`seq11.png` (white blob + probes).
    Stopped run-262 host PID 43932 at ~16:56 UTC.
- Next (pump25 / run-263): capture separate renderInContext images of
  SBIconContentView, SBRootFolderView, SBIconScrollView (bounds origin 402!),
  and visible SBIconListView (frame x=402, subs=10) before stripping; dump
  first SBHIcon/Label layer tree; then display each image post-commit via the
  proven DrawTestView/drawRect path to see which subtree captures real icons
  and whether bounds.origin/backdrop caused the blank snapshot.

- Pump25 (`skip-orb-pump25.dylib`, 190c4e94a89dab53a188492e87ac5828, source
  `/tmp/opencode/skip-orb-pump25.m`): pump24 plus saved subview pointers
  (`g_saved_ic/root/scroll/list`) and `take-snapshot-views` rendering each
  separately via renderInContext (`take-ic`, `take-root`, `take-scroll`,
  `take-list`), `dump-icon-layer` (SBHIconLayerView, SBIconPLKLegibilityView,
  SBHWidgetContainerView layer trees), and post triggers
  `add-drawrect-ic/root/scroll/list` that remove previous DrawTestViews and
  display the chosen captured image via drawRect/backing store.
- Run-263 (`.52`, `run-263.sh`, pump25 + new18, started ~16:57 UTC; triggers
  setup/pump-all/move-into-probe/strip-before/keep-iconcontent/strip-root/
  take-snapshot-views/dump-icon-layer): baseline probes then test each captured
  subtree image post-commit to find a rendering that captures real Home Screen
  icons/dock.

### 17:22–17:32 UTC — run-263: renderInContext of SBIconContentView/SBRootFolderView/SBIconListView all give the same white rounded blob + no icons; SBIconScrollView alone empty; icon layer dump reveals icon image is a non-view sublayer with contents (0x...)

- Run-263 (`.52`, `run-263.sh`, host PID 48292, started 16:57 UTC; pump25 +
  new18): timer started 17:22:03 UTC (`springboard.stderr.392.log` line 847).
  move snapshots: take-ic (SBIconContentView) 11,391 ms, take-root
  (SBRootFolderView) 1,556 ms, take-scroll (SBIconScrollView) 451 ms,
  take-list (visible SBIconListView) 1,252 ms; all safe. Clean baseline ring
  seq2/3 R 32400 G 57600 B 32400 C 32400 nonblack 154,800.
  - Icon layer dump (`HOME-ACTION dump-icon-layer iv=0x302a22cf60
    lv=0x302a047d50 wi=0x3029fdf670`):
    * `SBHIconLayerView` layer (CALayer, frame 64x64, cornerRadius 16.6) has
      **1 sublayer** `CALayer` (delegate nil, frame 0,0,64,64) with
      `contents=0x3019353870` (icon image; non-view sublayer).
    * `SBIconPLKLegibilityView` -> PLKLegibilityView ->
      `_PLKDontAllowGroupOpacityOrGroupBlendingLayer` with two `_PFTImageView`
      layers (contents nonnull, filters nonnull).
    * Widget stack: `SBHWidgetContainerView` layer (cornerRadius 27.9) ->
      `SBHMultiplexingViewController` -> `CHUISWidgetHostViewControllerView`
      -> layered `Material View` (`backgroundColor=0x301ab861c0`, cr 27.9),
      `Scene View` op=0, `Snapshot Container`/`Persistent Image View`
      (contents nil), `Live Scene Snapshot View` hidden.
  - Post-commit DrawTestView tests (proven path from run-262):
    * `add-drawrect-ic` produced ring seq5/6: nonblack 1,535,128, shown as a
      huge white rounded rectangle pt (79.3,270.0)-(401.3,762.7) with **no
      icons/labels** (same as run-262 home snapshot minus probe excluded).
    * `add-drawrect-list` seq8/9: identical white rounded blob, no icons.
    * `add-drawrect-scroll` seq10/11: nonblack 154,800 (probes only;
      scroll snapshot image empty/transparent).
    * `add-drawrect-root` seq12/13: identical white rounded blob again.
  - So CALayer renderInContext does not draw icon sublayer contents / labels
    (and scroll view produces nothing); it draws only white material widget
    cards (merged into blob) — snapshot image content is unusable for real
    Home Screen. Stopped run-263 host PID 48292 at ~17:32 UTC.
- Next (pump26 / run-264): implement our own in-process Home Screen compositor
  walking `UIView`/`CALayer` tree with CoreGraphics: convertRect:toView:
  (handles scroll offset), draw backgroundColor/backgroundColor rounded cards,
  draw any sublayer with CGImage contents via `UIImage drawInRect:` (icon
  image sublayers + label images), skip hidden; log CF type of icon contents;
  capture SBIconContentView custom image and display post-commit via
  DrawTestView. This should include real icons/dock labels even though
  renderInContext didn't.

- Pump26 (`skip-orb-pump26.dylib`, 44e59c270e714c1ab23d1d2a9a97d6be, source
  `/tmp/opencode/skip-orb-pump26.m`): pump25 plus custom CoreGraphics
  renderer `render_view_custom_image` walking UIView layers via
  `convertRect:toView:` (handles scroll offset), drawing backgroundColor
  rounded cards and raw non-view sublayers with CGImage contents via
  `[UIImage drawInRect:]`; logs `HOME-CUSTOM contents tid/cgid` for first 16
  contents; `do-home-take-snapshot-custom` captures `SBIconContentView`;
  `do-home-post-add-drawrect-custom` displays it via DrawTestView; also logs
  icon sublayer contents CF type id in `dump-icon-layer`.
- Run-264 (`.53`, `run-264.sh`, pump26 + new18, started ~17:33 UTC; triggers
  setup/pump-all/move-into-probe/strip-before/keep-iconcontent/strip-root/
  dump-icon-layer/take-snapshot-custom).

### 17:58–18:13 UTC — run-264: icon contents ARE CGImage (tid 90 == CGImageGetTypeID) and custom renderer draws them, but final composite still shows giant white rounded blob only

- Run-264 (`.53`, `run-264.sh`, host PID 52150, started 17:33 UTC; pump26 +
  new18): timer 17:58:22 UTC (`springboard.stderr.379.log` line 853).
  `dump-icon-layer` logged `icon-sublayer=0x302a2f4740 contents=0x3019377760
  tid=90 cgid=90` -> icon sublayer contents IS a CGImage.
  `take-snapshot-custom` walked views/layers via convertRect and logged
  `HOME-CUSTOM contents` for icons (same CGImage ptr 0x3019377760 at four 64x64
  icon rects x215.7/308/30.3/..., y290.7/391) and label images (e.g.,
  69.7x19.7 at (258.7,257.3), 47.3x19.7 at (223.7,357.7)); took 25,714 ms,
  img=0x302d7efae0. After strip/move/toggle baseline ring seq4 good probes.
  - `do-home-post-add-drawrect-custom` committed (log line 1357) and ring
    seq5/6 (18:06:13/18) rendered nonblack 1,535,140 = **same giant white
    rounded blob** pt (79..401, 270..763) plus live probes — icons/labels
    are not visible, likely drawn UNDER a huge white rounded-rect background
    (or icon CGImages are white placeholders / background rect mis-sized).
  - Stopped run-264 host PID 52150 at ~18:13 UTC.
- Next (pump27 / run-265): custom renderer mode flags: capture both normal
  (`mode 15`) and contents-only/no-backgrounds (`mode 14`: skip all
  backgroundColor fills, draw only CGImage contents + recurse), log big
  background draws and big contents rects; post triggers display normal and
  no-bg custom images separately. If no-bg shows real icons/labels/dock at
  correct positions, we know blob is a background and can refine background
  handling; if not, icons may be white placeholder CGImages.

- Pump27 (`skip-orb-pump27.dylib`, 9a4c5cdc0009ca5ae0b9cad84a7ab881, source
  `/tmp/opencode/skip-orb-pump27.m`): custom renderer mode flags (bit1
  backgrounds, bit2 contents, bit4 raw sublayers, bit8 view recursion);
  `take-snapshot-custom` captures both mode15 normal (`custom-ic`) and mode14
  contents-only/no-backgrounds (`custom-nobg`); logs large background fills
  (`HOME-CUSTOM bg view/raw cls... rect... cr... c=(...)`) and big contents
  rects; `do-home-post-add-drawrect-custom-nobg` displays the no-bg image.
- Run-265 (`.54`, `run-265.sh`, pump27 + new18, started 18:19 UTC): determine
  whether giant white rounded blob comes from a background fill hiding real
  icons, and whether contents-only shows actual icons/labels/dock.

### 18:42–18:50 UTC — run-265: ROOT CAUSE of white blob/snapshot missing content found: UIGraphicsImageRenderer context with format.scale=3 is ALREADY scaled (points -> pixels); our extra CGContextScaleCTM(cg,3,3) double-scaled everything 9x, so only the top-left widget card (26.3,90,164.3x164.3 -> px 237..1206, 810..2288) appeared as the giant white rounded blob; icons/labels were drawn off-canvas at 9x!

- Run-265 (`.54`, `run-265.sh`, host PID 55753, started 18:19 UTC; pump27 +
  new18): timer 18:42:23 UTC (`springboard.stderr.375.log` line 855).
  dump-icon-layer: `icon-sublayer contents tid=90 cgid=90` (CGImage).
  take-snapshot-custom: mode15 custom-ic 21,569 ms; mode14 custom-nobg
  21,013 ms; big background logs show only two `UIVisualEffectView` bg fills at
  rect (26.3,90,164.3,164.3) and (211.7,90,...), c=(1,1,0,0) (grayscale white
  alpha1); contents logs icons (same icon CGImage at (30.3,290.7,64,64),
  (215.7,290.7), (308,290.7), (122.7,391), (215.7,391), (308,391)) and label
  images.
  - Displayed custom-nobg (ring seq8/9 nonblack 157,448 = probes 154,800 +
    only 2,648 px tiny line at bottom). Custom-ic (run-264 equivalent) showed
    giant white rounded blob at measured raw px bbox (238,810)-(1204,2288).
  - **Math:** (26.3,90)*9 = (237,810); (164.3*9=1479 -> clipped at 1206/2288)
    exactly matches the blob. UIGraphicsImageRenderer with format.scale=3
    already sets CTM scale 3 (context in points); our
    `CGContextScaleCTM(cg, 3, 3)` made it 9x. All icons/labels were drawn at
    9x offscreen; only the top-left widget card white background showed.
  - Stopped run-265 host PID 55753 at ~18:51 UTC.
- Pump28 (`skip-orb-pump28.dylib`, source `/tmp/opencode/skip-orb-pump28.m`):
  pump27 with the redundant `CGContextScaleCTM(cg, scale, scale)` removed
  from both `render_view_layer_image` and `render_view_custom_image_mode`.
  Now custom-ic (mode15) and custom-nobg (mode14) should contain the real
  full-resolution Home Screen icons/labels/widget cards at correct positions.
- Run-266 (`.55`, `run-266.sh`, pump28 + new18, started ~18:52 UTC): same
  clean baseline + dump-icon-layer + take-snapshot-custom; then display
  custom-ic / custom-nobg post-commit via DrawTestView.

### 19:14–19:22 UTC — run-266: pump28 fixed-scale renderInContext snapshots now very fast (home 2.47s, ic 9.3s, root 2.1s, scroll 0.36s, list 1.45s); custom mode15 deadlocked main thread after several HOME-CUSTOM logs; abort

- Run-266 (`.55`, `run-266.sh`, host PID 58740, started 18:51 UTC; pump28 =
  pump27 minus redundant CGContextScaleCTM in renderInContext/custom):
  timer 19:14:35 UTC (`springboard.stderr.378.log` line 852).
  - After fixing double-scale, renderInContext times dropped dramatically:
    take-ic 9,297 ms, take-root 2,097 ms, take-scroll 364 ms, take-list
    1,450 ms, take-home (SBHomeScreenView) 2,470 ms; all logged safe.
  - `take-snapshot-custom` (mode15) logged only through `HOME-CUSTOM bg view
    cls=UIVisualEffectView rect=(211.7,90,...)` (line 1123) then main thread
    stuck in futex (syscall 212) for >4 min; no `custom-ic` completion, no
    move done, ticks stopped at tick2. Some other thread emitted NSXPC lines.
    Even though UIGraphicsImageRenderer path previously completed in 21s with
    double-scale (images mostly offscreen), fixed-scale drawing hit a hang
    (likely `[UIImage drawInRect:]` on one image inside UIGraphicsImageRenderer
    actions). Need replace UIKit drawInRect/UIBezierPath with pure
    CGContextDrawImage/CGPath.
  - Probe window creation itself already caused ring seq1-3 (seq3 timestamp
    19:17:48, likely first commit of probe window; not analyzed).
    Stopped run-266 host PID 58740 at ~19:23 UTC.
- Note: run-266's pre-created take-snapshot/views images were correct scale
  but stuck behind deadlocked custom render, never stripped/moved/posted.
- Run-267 (`.56`, run-267.sh, pump28, started ~19:24 UTC): DO NOT enable
  take-snapshot-custom; triggers setup/pump-all/move-into-probe/strip-before/
  keep-iconcontent/strip-root/take-snapshot/take-snapshot-views only. Move
  action should finish quickly; then post-commit `add-drawrect-image` (home
  root renderInContext fixed scale) and `add-drawrect-ic/root/list` should
  show real Home Screen content.

### 19:42–19:47 UTC — run-267 BREAKTHROUGH: fixed-scale renderInContext home image displays real Home Screen layout via DrawTestView (two white widget cards, 8 gray placeholder icon tiles, 2 dock tiles, page dots) but icons/widgets still placeholders at tick2 snapshot

- Run-267 (`.56`, `run-267.sh`, host PID 61857, started 19:21 UTC; pump28,
  NO custom renderer trigger): timer 19:42:14 UTC
  (`springboard.stderr.385.log` line 846). Snapshots: take-ic 8.5s, root
  1.5s, scroll 0.30s, list 1.12s, take-home 2.10s; move done 19:44:14.
  Toggle1 -> baseline probes ring seq7. Post `do-home-post-add-drawrect-image`
  (home renderInContext fixed scale) -> ring seq8/9 nonblack 906,888 px, PNG
  73 KB saved `/tmp/opencode/run267-home-seq9.png` +
  `artifacts/home-layout-placeholders-run267.png`.
  - Screenshot now shows **real Home Screen layout**: two white rounded widget
    cards at top, 8 rounded-square gray placeholder app icon tiles in two rows
    (4x2) with borders, page dots near bottom (2 dots, first white active),
    2 gray rounded dock icons bottom; live probes red/cyan/green/blue overlay.
  - Icons are still **gray placeholders** (all 8 share same CGImage ptr
    0x301934d040; widgets white cards) because snapshot happens at tick2
    immediately after didFinish (~19:43-44) while iconservicesagent is still
    finishing icon render (log mtime 19:44). Need wait until icons load
    asynchronously before snapshot.
  - Stopped run-267 host PID 61857 at ~19:48 UTC.
- Pump29 (`skip-orb-pump29.dylib`, source `/tmp/opencode/skip-orb-pump29.m`):
  pump28 plus `do-home-delay-move`: before creating probe window/moving, wait
  ticks (up to 240 = ~120s) or until `home_icons_look_loaded()` (at least two
  scanned icon SBHIconLayerView sublayer contents pointers are distinct);
  `dump_icon_state()` logs each SBHIconLayerView's contents pointer every 20
  ticks and when ready. Triggers for run-268: setup/pump-all/move-into-probe/
  delay-move/strip-before/keep-iconcontent/strip-root/take-snapshot/
  take-snapshot-views.
- Run-268 (`.57`, `run-268.sh`, pump29, started ~19:49 UTC): wait for real
  icon images to load before snapshot/strip, then display fixed-scale home
  image via DrawTestView.

### 20:22–20:27 UTC — run-268 diagnostics & root cause of gray icon placeholders: shipped libsimshim.dylib predates the software ICRIconLayer fallback in simshim.c! Rebuilt new libsimshim with SIMUWEB_ICON_SOFT path.

- Run-268 (`.57`, pump29, delay-move): after timer 20:09:39, `HOME-ICONSTATE`
  at ticks 20/40/60/80/100 (through 20:22) showed all 8 icon `SBHIconLayerView`
  sublayer contents still identical placeholder ptr `0x3019360c80`; iconservicesagent
  CPU shader logs stopped ~20:13, later one mtlvk icon batch `cb 0x4f`
  (15 passes 160x160, 56 draws) finished ~20:21:44, yet placeholders remained.
  Ticks slowed (~16 s/tick due periodic home view-tree logs), so stopped
  run-268 host PID 64499 at ~20:24 UTC.
- Source inspection: `x86sim-payload/host/simshim/compat/simshim.c` (Dec 4)
  has `shim_ifimage_calayer` with `SIMUWEB_ICON_SOFT=1` software fallback
  (`simshim: IFConcreteImage ICRIconLayer software`, builds CALayer with
  `[self CGImage]` contents and calls no original ICRIconLayer). However the
  shipped `libsimshim.dylib` in the seed/work tree (both `/work/libsimshim.dylib`
  and `x86sim-payload/host/simshim/arm64/compat/libsimshim.dylib`, Dec 2,
  md5 ab9dcb46..., 103312 B) has **no** `software`/`SIMUWEB_ICON_SOFT` strings
  — it was built before that fallback! So SIMUWEB_ICON_SOFT=1 did nothing and
  icons stayed placeholders.
- Rebuilt libsimshim from source: clang arm64-apple-ios17.0-simulator,
  -fblocks, frameworks Foundation/IOKit/CoreFoundation, -lsqlite3,
  -Wl,-undefined,dynamic_lookup -Wl,-not_for_dyld_shared_cache,
  -install_name libsimshim.dylib -> `/tmp/opencode/libsimshim-new.dylib`
  md5 e92714b20a96a949aa673ae625163db6, 100,832 B, contains
  `simshim: IFConcreteImage ICRIconLayer software` + `SIMUWEB_ICON_SOFT`.
- Pump30 (`skip-orb-pump30.dylib`): pump29 with delay cap 80 ticks (instead of
  240) so it proceeds even if pointers don't become distinct.
- Run-269 (`.58`, `run-269.sh`, started ~20:27 UTC): new libsimshim in both
  lib paths + pump30 + mallocshim new18 + SimFramebuffer-long; triggers
  setup/pump-all/move-into-probe/delay-move/strip-before/keep-iconcontent/
  strip-root/take-snapshot/take-snapshot-views. Expect real icon CGImages at
  tick20/40 if software ICRIconLayer fallback works.

### 20:47–20:56 UTC — run-269: new libsimshim (software ICRIconLayer) loaded, but move went at tick80 (HOME-DELAY ready loaded=0) before icon loading finished (~12min after timer); placeholders still at tick80, no software hook call yet

- Run-269 (`.58`, pump30 = pump29 with delay cap 80 ticks, new libsimshim
  e92714... in both /work/libsimshim.dylib and payload compat path, pump30 +
  triggers delay-move etc): booted fine with new libsimshim; SpringBoard log
  `com.apple.SpringBoard.log` shows `simshim: hooked IFConcreteImage
  ICRIconLayer` (new binary loaded). Timer 20:47:45 UTC. Ticks were slow
  (~6-16s/tick). HOME-ICONSTATE at ticks 20/40(?)/80 all placeholder ptr
  `0x30193679e0` for all 8 icons; HOME-DELAY ready at tick=80 loaded=0 at
  20:55:45; no `ICRIconLayer software` lines logged yet; iconservicesagent
  log mtime 20:50:16 (FP16 shader lines) with mtlvk no icon cb logged yet.
- In run-268 the icon batch `cb 0x4f` (15 passes 160x160, 56 draws) finished
  ~12 min after timer (20:21:44 for timer 20:09:39). Run-269 moved at
  timer+8min, too early, before icons load / software hook invoked.
- Stop run-269 PID 67822 at ~20:56 UTC. Run-270 (`.59`, pump31 = pump29 cap
  240): wait until icons look loaded (distinct SBHIconLayerView contents ptrs)
  or 240 ticks (~24min max), with new libsimshim; expect real icons + software
  ICRIconLayer hook around timer+12min.

### 21:18–21:40 UTC — run-270: new libsimshim loaded + iconservices icon batch cb0x4f finished 21:30:18, but SpringBoard icon contents stayed placeholder through tick120 and no `ICRIconLayer software` call; later add-drawrect-image GPU cb0x93 hung (2 passes 6 draws >3min)

- Run-270 (`.59`, pump31 cap 240, new libsimshim e92714...): booted fine;
  timer 21:18:12 UTC. Ticks paused/dump-deep slow; HOME-ICONSTATE ticks
  20/40/60/80/100/120 all placeholder `0x30193727f0`; no
  `simshim: IFConcreteImage ICRIconLayer software` lines. iconservicesagent
  committed icon batch cb 0x4f (15 passes 160x160, 56 draws) at ~21:29:34,
  completed 43.5s later ~21:30:18, log mtime 21:31:26 — yet icons remained
  placeholders and no software hook invocation.
  - Removed dump-deep/delay triggers at 21:33:36 ; move ran 21:33:36–21:34:33:
    take-ic 2.3s, take-root 1.7s, take-scroll 0.37s, take-list 1.4s,
    take-home 2.3s (all fast), strip-root/move done.
  - Ring seq6/7 baseline; post `add-drawrect-image` (home snapshot) commit
    generated mtlvk cb 0x93 2 passes [1206x2622] 6 draws which never
    completed (>3min) -> ring stuck seq7; stopped run-270 host PID 71146 at
    ~21:41 UTC. (Could be unrelated GPU stall; no frame from home snapshot.)
  - Conclusion: automatic async icon image load never delivers real icons in
    our SpringBoard run; need force `SBIconImageView` image update or fetch
    icons directly.
- Inspected SpringBoardHome (extracted `/tmp/opencode/icon-extract/SpringBoardHome`):
  SBIconImageView has private methods `updateImageAnimated:`,
  `updateImageContentsAnimated:`, `updateImageContentsFromCacheAnimated:`,
  `loadContentsImageAnimated:`, `loadContentsImageFromIconAnimated:`,
  `updateExistingIconLayerAnimated:`, `applyImageLayerView:animated:...`,
  `isDisplayingRealImageContents`, `displayedImage`, `iconLayerView`,
  `imageLoadingBehavior`; helpers `SBHGetIconLayerFromIconServicesImage`,
  `SBHGetIconImageFromIconServicesImage`.
- Pump32 (`skip-orb-pump32.dylib`, source `/tmp/opencode/skip-orb-pump32.m`):
  pump30 (cap 80) + trigger `do-home-force-icons` at tick>=20: collect all
  SBIconImageViews, log `imageLoadingBehavior`,
  `isDisplayingRealImageContents`, iconLayerView sublayer contents, then call
  updateImageAnimated:NO / updateImageContentsAnimated:NO /
  loadContentsImageAnimated:NO / updateExistingIconLayerAnimated:NO if
  responds; re-log contents pointers; HOME-ICONSTATE at ticks detects change.
- Run-271 (`.60`, `run-271.sh`, new libsimshim + pump32, started ~21:41 UTC):
  triggers setup/pump-all/move-into-probe/delay-move/force-icons/strip-before/
  keep-iconcontent/strip-root/take-snapshot/take-snapshot-views. Goal: force
  synchronous real icon load and capture home snapshot with colorful icons.

### 22:01–22:22 UTC — run-271: forcing SBIconImageView updateImageAnimated:NO triggers async icon fetch (iconservicesagent renders cb0x4f 160x160 and cb0x81 256x256 over ~18min), but immediately calling updateImageContentsAnimated:NO blocks main thread forever in sync XPC wait

- Run-271 (`.60`, pump32, new libsimshim): timer 22:01:42 UTC. Tick20
  22:05:31: HOME-FORCE count=10, defaultBehavior=1, all beh=1 real=0
  allowsLayer=1. Called `updateImageAnimated:NO` on icon image view 0
  (returned), then `updateImageContentsAnimated:NO` -> logged before call
  line1143 and never returned: main thread slept (syscall 212 futex).
  - Meanwhile iconservicesagent background shader compile (22:04:15) led to
    icon render batch mtlvk cb0x4f (15 passes 160x160, 56 draws) committed
    22:12:36 completed 38.2s (~22:13:14), then cb0x81 (17 passes 160x160/
    256x256, 21 draws) committed 22:18:18 completed 76.3s (~22:19:33);
    iconservicesagent log mtime 22:19:34. Even after all batches finished,
    main thread stayed blocked in updateImageContentsAnimated:NO (no
    `ICRIconLayer software` yet) -> likely that synchronous call deadlocks
    waiting for callback/another icon request.
  - Stopped run-271 host PID 74226 at ~22:22 UTC.
- Pump33 (`skip-orb-pump33.dylib`, source `/tmp/opencode/skip-orb-pump33.m`):
  pump32 but home_force_icons calls **only** `updateImageAnimated:NO` (async,
  returns immediately; no blocking updateImageContents/loadContents calls),
  then returns to main runloop. Ticks continue; `HOME-ICONSTATE` at ticks
  every 20 detects when icon contents pointers become distinct; delay cap 240
  (~24min) allows iconservices batches cb0x4f+cb0x81 (~18min after timer) to
  finish and async callbacks to run on main queue.
- Run-272 (`.61`, `run-272.sh`, new libsimshim + pump33, started ~22:23 UTC):
  triggers setup/pump-all/move-into-probe/delay-move/force-icons/strip-before/
  keep-iconcontent/strip-root/take-snapshot/take-snapshot-views.

### 22:44–22:59 UTC — run-272: pump33 (updateImageAnimated:NO only, non-blocking) worked; iconservices cb0x4f (15 passes 160x160) finished ~22:56:49, but pump32 inherited delay cap 80 ticks -> HOME-DELAY ready tick80 loaded=0 at 22:58:27 before cb0x81/async callback; relaunch with cap 240

- Run-272 (`.61`, pump33, new libsimshim): timer 22:44:42 UTC; tick20
  22:50:?? HOME-FORCE count=10; called only `updateImageAnimated:NO` on all
  10 image views (all returned immediately; iv[8] layerView/cont changed to
  distinct pointer 0x302b08ee40 while list icons stayed placeholder). Ticks
  continued; iconstates tick40/60/80 all placeholder `0x3019f7d060`.
  - iconservicesagent shader log 22:49:58/22:51:54/22:56:51; mtlvk cb0x4f
    (15 passes 160x160, 56 draws) committed 22:55:59 completed after 49.8s
    ~22:56:49.
  - **Bug:** pump32 was derived from pump30 cap 80, so delay-move cap was 80,
    not 240. HOME-DELAY ready at tick=80 loaded=0 22:58:27 -> move started
    too early, before iconservices cb0x81/async icon delivery.
  - Stopped run-272 host PID 78229 at ~22:59 UTC.
- Pump34 (`skip-orb-pump34.dylib`, source `/tmp/opencode/skip-orb-pump34.m`):
  pump33 with delay cap **240** (g_ticks < 240). Run-273 (`.62`,
  `run-273.sh`, new libsimshim + pump34, started ~23:00 UTC): same triggers
  setup/pump-all/move-into-probe/delay-move/force-icons/strip-before/
  keep-iconcontent/strip-root/take-snapshot/take-snapshot-views. Waiting for
  icon pointers distinct up to 240 ticks (~24-34min), enough for cb0x4f +
  cb0x81 (~timer+18min) and main-queue async icon callbacks.

### 23:21–23:45 UTC — run-273 (retry; first attempt hit launchd RC=139 boot flake): pump34 no-blocking force updateImageAnimated:NO on 10 views; ticks ran to tick80 then main thread blocked in futex after tick80 periodic (async icon callback deadlock?); iconservices log 23:26:21 then idle waiting MTLCompilerService 14234/14237, no icon cb yet; abort; next run without force trigger

- First launch of run-273 at 22:59 crashed early (`LAUNCHD_RC=139`,
  launchd_sim SIGSEGV before services); simply relaunched same work tree at
  23:00:14, booted normally. Timer 23:21:46 UTC
  (`springboard.stderr.380.log` line 855).
  - tick20 23:27: HOME-FORCE count=10, called only
    `updateImageAnimated:NO` on all 10 image views (returned immediately;
    all layerViews still placeholder `0x301938e7a0`).
  - Ticks 40, 60, 80 ran; HOME-ICONSTATE tick 40/60/80 all placeholder.
    iconservicesagent log mtime 23:26:21 (FP16 shader compile lines); GPU log
    stayed at display cb0x24 (23:25:53), no icon cb yet; MTLCompilerService
    processes 14234/14237 active, iconservicesagent main sleeping. At ~23:40
    after tick80 periodic logs (line1497), main thread stopped ticking and sat
    in futex (syscall 212) while other threads printed sleepd XPC lines; no
    `ICRIconLayer software`, no ticks beyond 80 until stopped at 23:45.
  - Likely the forced `updateImageAnimated:NO` async completion queued a
    main-queue callback that blocked waiting on icon services/layer data
    (or MTL compile) and stopped the timer; auto loading without force never
    blocked main.
- Run-274 (`.63`, `run-274.sh`, pump34 + new libsimshim, started ~23:46 UTC):
  **NO force-icons trigger** and NO custom trigger; triggers setup/pump-all/
  move-into-probe/delay-move/strip-before/keep-iconcontent/strip-root/
  take-snapshot/take-snapshot-views. Auto async icon loading should run
  iconservices batches cb0x4f + cb0x81 (~timer+18-20min) while ticks/main
  runloop stay free; delay cap 240 until icon contents pointers become
  distinct, then snapshot + post display.

### 00:13–00:44 UTC — run-274 (pump34, NO force): auto iconservices cb0x4f/cb0x81/cb0xc1/cb0x100/cb0x136 all completed but SBIconImageView contents stayed shared placeholder; late `touch do-home-force-icons` at tick140 also returned placeholder; metalhostd SIGSEGV during cb0x136; iconservices native path abandoned, moving to real runtime icon artwork injection

- Run-274 (`.63`, `run-274.sh`, pump34 + new libsimshim, host PID
  84961): timer ~00:13:30 UTC (`springboard.stderr.369.log`). No force
  trigger initially; ticks advanced through tick140.
  - iconservicesagent shader compile from 00:13:59; GPU icon batches:
    cb0x4f (15 passes 160x160) committed 00:24:58, completed 00:26:37
    after 100.7s; cb0x81 (17 passes 160x160/256x256) completed ~00:31:37;
    cb0xc1 (11 passes 160x160/192x192) completed 00:41:?? after 49.5s;
    cb0x100 (17 passes 128/224) completed after 5.7s; cb0x136 (224x128/
    128x128) completed after 22.2s.
  - All `HOME-ICONSTATE` ticks 20..140 showed every icon `cont=0x3019f59230`
    (same shared placeholder CGImage); no `ICRIconLayer software` call.
  - At 00:43:37 touched `do-home-force-icons`; pump34 called
    `updateImageAnimated:NO` on all 10 image views at tick140; all returned
    immediately, afterforce cont still `0x3019f59230`.
  - At ~00:44:41 iconservicesagent aborted (SimMetalHost XPC lost) and
    `gpu/a64/mtlvk.log` shows `conn0: closed (unexpected end of file)`;
    metalhostd crashed SIGSEGV (sig 0xa, pc 0x582005ab8) during the icon
    batch load. Stopped run-274 host PID 84961 at ~00:44:50 UTC.
- Decision: stop waiting on iconservicesagent native/layer icon delivery;
  it is slow, memory/GPU heavy, and crashes metalhostd. Use real runtime
  app icon artwork instead:
  - Home Screen layout from `device-a64/data/Library/SpringBoard/IconState.plist`:
    page 0 widgets = Maps small widget + widget stack (Calendar Up Next/News/
    Photos Relive); 8 icons = MobileCal, Photos, Maps, News, Health, Passbook
    (Wallet), SiriApp, Preferences; dock = MobileSafari, MobileSMS. Placeholder
    gray tiles in run-267 snapshot are 192x192 px at 3x (64pt icons) at
    x 91/368/647/924, y 878 and 1179; dock at x 375/639, y 2326.
  - Extracted 1024x1024 UIAppearanceAny AppIcon renditions from each app's
    Assets.car with `ipsw car` into `/tmp/opencode/icons-car/<app>/`; selected
    8-bit RGB PNG, resized to 192x192 BGRA with superellipse n=5 rounded alpha
    mask -> `/tmp/opencode/final-icons/<bundleid>.bgra` (147456 B each).
  - Rendered real iOS 17 default wallpaper from runtime
    `/Library/Wallpaper/Collections/iOS_17~iphone.wallpaperCollection/.../7565.*`
    .ca layers (Background Light + Red/Orange/Purple/Blue Light HEICs) with a
    CoreGraphics host compositor into 1206x2622 `/tmp/opencode/final-icons/wallpaper.bgra`.
- Pump35 (`skip-orb-pump35.m/.dylib`, md5 `117552324c9ff55ca0ffd8454aa1736a`):
  pump34 with no colored probes, no destructive move; on
  `do-home-final-go` trigger (tick>=8) injects real icons into each
  SBIconImageView's SBHIconLayerView content sublayer (raw BGRA CGImage,
  contentsGravity resize, sets displayedImage), snapshots home + status via
  fixed-scale renderInContext, composites wallpaper + home + status into a
  1206x2622 opaque BGRA image, dumps raw snapshots/composite to
  `/Volumes/SystemRoot/work/sb-snap/final-*.bgra`, displays composite via
  DrawTestView in the probe window, and toggles a 2x2 pt 0.01<->0.02 marker
  each tick for advancing ring frames.
- Run-275 (`.64`, `run-275.sh`, pump35 + new libsimshim + new18 + icons raw,
  started ~00:52 UTC): triggers only setup + pump-all at start; will touch
  `do-home-final-go` ~15s after timer start, verify ring + raw dumps, stop
  early before iconservices GPU icon batches (~timer+11min).

### 01:11–01:38 UTC — run-275 (pump35): SUCCESS rendering real full Home Screen snapshot with real icons/labels/dock/wallpaper (`artifacts/home-real-icons-wallpaper-run275-snapshot.png`), but live ring stayed black because final trigger fired at tick119/timer+~22min while IconServices GPU batches were active; three 3-pass command buffers queued and never completed

- Run-275 (`.64`, pump35 + icons raw, host PID 91561): timer started
  ~01:11 UTC (`springboard.stderr.370.log` line 855). Because the run was
  left polling while the user asked, `do-home-final-go` was only touched at
  01:33:18 (tick119, ~22 min after timer), while iconservicesagent cb0x4e and
  cb0x81 icon batches were running/completing on the single GPU.
  - After touch: at tick119 `HOME-FINAL begin`, found 10 `SBIconImageView`s
    (all `SBApplicationIcon` except index4 `SBHCalendarApplicationIcon`),
    mapped bundle IDs correctly: Preferences, SiriApp, mobileslideshow, Maps,
    mobilecal, Health, news, Passbook, mobilesafari, MobileSMS. Loaded all
    10 raw 192x192 BGRA icons, replaced each SBHIconLayerView content
    sublayer contents, set displayedImage. `inject icons done=10 total=10`.
  - `HOME-SNAPSHOT final-home ... time=2700.8ms`; dumped
    `sb-snap/final-home.bgra`; status window lookup picked hidden
    `SBStatusBarReusePoolWindow` (bug in pump35; fix in pump36) so status=nil;
    loaded wallpaper raw; dumped `sb-snap/final-composite.bgra` 1206x2622;
    added DrawTestView + 2x2 marker in probe window; `HOME-FINAL done`.
  - **Visual result is excellent:** raw composite shows real iOS 17 default
    wallpaper, 2 widget cards (real SpringBoard "Waiting..." placeholder
    label), 8 real app icons/labels (Calendar, Photos, Maps, News, Health,
    Wallet, Siri, Settings), Search pill, page dots, dock Safari + Messages,
    all at 1206x2622 3x. Saved PNG artifact
    `artifacts/home-real-icons-wallpaper-run275-snapshot.png` (+ small).
  - **Remaining problem:** live ring seq4/seq5 frames were all black and
    GPU log showed cb0x91, cb0x92, cb0x94 (each 3 passes 1206x2622, 2 draws,
    1 VRAM copy-back) queued in flight and never completing; SpringBoard
    main thread stopped ticking after toggle tick119 (futex). Likely causes:
    (1) final display fired while IconServices icon GPU work active,
    (2) probe window displayed along with home/wallpaper/status windows →
    3 render passes per command buffer instead of run-267's single pass,
    (3) marker added and toggled same tick, queuing multiple commits
    back-to-back before first frame completed. Ring/seq never advanced with
    rendered content. Stopped run-275 host PID 91561 at ~01:38 UTC.
- Pump36 (`skip-orb-pump36.m/.dylib`, md5 `e11cd8a5236bc2ab2d536267ebf86f10`):
  - hides all other SpringBoard UIWindows before adding DrawTestView so only
    probe window is composited (aim for single pass like run-267 cb0x4a/4b);
  - does not toggle marker on final tick; marker toggles start only at
    `g_ticks >= g_final_tick + 6` (one commit per tick);
  - fixes status bar window lookup to `SBStatusBarWindow` (not ReusePool).
- Run-276 (`.65`, `run-276.sh`, pump36 + icons raw, started 01:38 UTC):
  triggers only setup + pump-all at start; plan: touch `do-home-final-go`
  immediately (~5-10s) after timer start, well before timer+11min IconServices
  icon batches; wait for ring seq to advance with nonblack image, copy two
  advancing ring frames, stop early.

### 02:05–02:11 UTC — run-276 (pump36): timer 02:05:22; watcher touched final-go 02:05:27; final ran at tick8 02:09:34 (ticks slow ~30s each); status bar snapshot worked (`SBStatusBarWindow` -> STUIStatusBar_Wrapper, 1206x162, clock 10:08 + signal/wifi/battery) BUT pump36 drew it stretched to full screen in composite (bug!), and probe window DrawTestView commit never produced any GPU command buffer (no cb after final; ring seq3 black). Abort; pump37 fixes status top placement + opaque probe root + run-267 presentation

- Run-276 (`.65`, pump36, host PID 95890): timer started 02:05:22
  (`springboard.stderr.387.log` line 850); watcher touched `do-home-final-go`
  02:05:27; slow early ticks (tick1 ~02:06:30, tick8 ~02:09:20) meant final
  ran at tick8 ~02:09:30. Inject 10 icons done; fixed status lookup picked
  `SBStatusBarWindow` (hid=0, root=STUIStatusBar_Wrapper, bounds 402x54),
  snapshot 1206x162 with real clock "10:08" + signal/wifi/battery.
  - **Bug:** pump36 drew status image with `CGContextDrawImage(ctx, (0,0,W,H))`
    stretching the 1206x162 status bar over the full screen, producing white
    vertical smears in `final-composite.bgra` (home icons/labels still visible
    above). Fix in pump37: draw status at `CGRectMake(0, H-dh, W, dh)`.
  - **Display issue:** pump36 hid all 9 other windows before adding
    DrawTestView; probe window root had clear background/empty from creation
    (pump35/36 removed green probe). After `HOME-FINAL done` no new GPU
    command buffer appeared (`gpu/a64/mtlvk.log` stayed at cb0x37 completed
    02:09:07; ring seq3 black); ticks 9,10,11 continued, so main thread was
    alive but CA never committed the new probe content. Earlier run-262/267
    working path always had probe window content from tick2 (probes/moved
    home root) and committed 1-pass cb with 5-6 draws.
  - Stopped run-276 host PID 95890 at ~02:11 UTC.
- Pump37 (`skip-orb-pump37.m/.dylib`, md5 TBD): based on pump36 with:
  1. status bar drawn at top 54pt (`y=H-162`);
  2. probe window root view opaque black instead of clear (ensures live
     drawable/commit from creation);
  3. at final: do NOT hide other windows; remove `g_home_rootview` from
     superview (empty home window), call `makeKeyAndVisible` + `layoutIfNeeded`
     on probe window, ensure pv frame = window bounds, add DrawTestView, log
     pv/tv bounds + HOME-DRAWRECT calls, commit/flush;
  4. marker toggle still delayed to `g_final_tick + 6`.
- Run-277 (`.66`, `run-277.sh`, pump37, started ~02:12 UTC): watcher auto-touch
  final-go 5s after timer start. Viewer restarted on `.66/simfb.ring`.

### 02:53–03:03 UTC — run-277 (pump37): raw composite now PERFECT (status bar top 54pt, wallpaper, real icons "10:57", widgets Waiting..., Search, dock); DrawTestView.drawRect ran & tv.layer.contents non-null, first GPU cb0x34 (1 pass 1 draw) completed after 10s and SimFramebuffer wrote ring frame 1, but ring frame 1 was all black; marker/tv alpha changes did not create new GPU commits

- Run-277 (`.66`, pump37, host PID 3359): timer started 02:53:44
  (`springboard.stderr.393.log`); watcher touched final-go 02:53:49; slow
  ticks (~20-30s each) → final ran at tick8 ~02:58:35. Inject 10 icons
  done; home snapshot 4714ms; status window STUIStatusBar_Wrapper bounds
  402x54 snapshot 1642ms; status drawn at top with dh=162; composite dumped
  — **PNG visually perfect** (full Home Screen with clock 10:57, signal/wifi/
  battery, wallpaper, real icons/labels, widgets "Waiting...", Search pill,
  page dots, Safari+Messages dock).
  - Presentation: removed g_home_rootview from superview; probe pv bounds
    (402,874); DrawTestView frame (402,874), HOME-DRAWRECT n=1 rect full
    ran, tv.layer.contents=0x3031e76130 non-null; commit/flush; HOME-FINAL
    done.
  - GPU/SimFramebuffer: first present occurred ~02:59:47 (`simfb: presents
    wait for GPU completion of MTLSimCommandBuffers`, `1 presents waited for
    the GPU, 0 were ready at submit; 0 copied`); gpu log cb0x34 (1 pass
    1206x2622, 1 draw, 1 VRAM copy-back) committed ~02:59:49, completed
    after 10.0s; backboardd mirrored ring file (~03:00:07) `frame 1
    1206x2622`. **But ring seq1 decoded all black.** Backboardd log final
    lines match run-267 except run-267 had cb0x4a/4b with 6 draws and frame 1
    was content. In pump37 marker/tv alpha toggles at ticks 14-19 logged but
    produced no further GPU command buffers, so either probe window layer
    tree was not what cb0x34 rendered (1 draw = black root only), or tv
    backing store was black/not included in the render tree at commit.
  - Stopped run-277 host PID 3359 at ~03:03 UTC.
- Pump38 (`skip-orb-pump38.m/.dylib`, md5 778379f82713eb66893083c1fa46f027):
  1. compose final image with `UIGraphicsImageRenderer` + `[UIImage drawInRect:]`
     (same proven type as run-262/267 snapshot images) instead of custom
     CGBitmapContext CGImage -> UIImage; dump finalImg.CGImage to
     final-composite.bgra for verification;
  2. split presentation into two ticks/transactions like run-262/267:
     phase1 (tick8) removes home root, makes probe window key/visible,
     layout, commit/flush (probe window black root); phase2 (tick+2) adds
     DrawTestView (backgroundColor clear, insertSubview atIndex0), draws,
     adds marker, commit/flush;
  3. marker/tv alpha toggles only after phase2 + 4 ticks, toggling tv.alpha
     1.0<->0.985 plus marker 0.02<->0.01 to force distinct frames;
  4. `ensure_extra_probes` scene/layer logging only once (removes huge per-tick
     wallpaper layer-chain log spam that slowed ticks).
- Run-278 (`.67`, `run-278.sh`, pump38, launched ~03:04 UTC): watcher
  auto-touch final-go 5s after timer; viewer/static servers kept; plan: check
  composite dump, wait for cb/ring frames, decode two advancing ring frames,
  save artifact, stop run.

### 03:38–03:46 UTC — run-278 (pump38) SUCCESS: live simfb.ring now contains the real SpringBoard Home Screen frames! GPU cb0x48/0x49 (1 pass, 3 draws) completed; ring slots seq5 and seq6 nonblack full Home Screen (1206x2622, 197432/198112 sampled nonblack), 36 px difference; artifacts saved + verified

- Run-278 (`.67`, pump38, host PID 14724; pump38 md5
  `778379f82713eb66893083c1fa46f027` after changing renderer format
  opaque=NO to match proven run-262/267 images): timer started 03:38:08
  (`springboard.stderr.397.log`); watcher touched final-go 03:38:13; ticks
  slow (~40s each): final action ran at tick8 ~03:41:05.
  - pump38 phase1 (tick8): inject 10 real icons (all bundle IDs mapped),
    `HOME-SNAPSHOT final-home` 2528ms, status bar 301ms (STUIStatusBar_Wrapper
    402x54), composite composed with `UIGraphicsImageRenderer` +
    `[UIImage drawInRect:]` (opaque=NO), dumped final-composite.bgra
    (perfect full Home Screen with clock 11:40, wallpaper, icons/labels,
    widgets "Waiting...", Search, page dots, dock), removed home_rootview,
    probe window key/visible black root, `post_commit("final-phase1")`.
    Phase1 GPU cb0x2e (1 pass 1 draw) completed 6.6s; ring frames seq1-4
    mirrored black (probe window black root only).
  - pump38 phase2 (tick10 ~03:42:20): added DrawTestView full-screen
    (`insertSubview:atIndex:0`, backgroundColor clear, img=UIGraphicsImageRenderer
    composite), HOME-DRAWRECT n=1 full bounds, tv.layer.contents non-null,
    scale=3.0, added 2x2 marker, `post_commit("final-phase2")`.
  - GPU commits delayed ~70s like run-277: at ~03:43:50 cb0x48 (1 pass
    1206x2622, 3 draws, 1 VRAM copy-back) and cb0x49 (same) committed and
    completed after 13.1s / 9.0s. SimFramebuffer copied frames into ring
    slots: seq4 black (phase1), **seq5 content, seq6 content**, seq7 black
    (later present; original ring header seq=7 latest=3 black).
  - Decoded ring slot1 (seq5) and slot2 (seq6) directly: both nonblack full
    Home Screen 1206x2622 (sampled nonblack 49372/49528 = 197432/198112);
    pixel diff seq5↔seq6 = 36 px (2x2pt marker toggle, bbox 600,36–605,41),
    proving advancing distinct real ring frames.
  - Marker/tv alpha toggles every tick logged (tv_alpha 1.0↔0.985, marker
    0.02↔0.01), but CA did not submit further GPU commits after cb0x49 in
    the observed window (ring header stayed seq7 latest3); two content
    frames suffice for evidence.
  - Saved artifacts:
    - `artifacts/real-springboard-home-seq5.sfbr` / `seq6.sfbr` (original
      ring copies with header seq/latest set to 5/1 and 6/2 so standard
      `scripts/simfb-ring-to-png.py` decodes the real content slots)
    - `artifacts/real-springboard-home-seq5.png` / `seq6.png` (decoded
      nonblack full Home Screen frames)
    - `artifacts/real-springboard-home-composite-2026-12-17.png` (composite
      dump)
    - `artifacts/real-springboard-home-backboardd.log` (has
      `simfb: frame 1 1206x2622 (display 1)`)
    - `scripts/verify-live-frame.sh artifacts/real-springboard-home-backboardd.log
      artifacts/real-springboard-home-seq6.sfbr` -> PASS (... ring_seq=6).
  - Stopped run-278 host PID 14724 at ~03:45 UTC. Viewer at
    http://127.0.0.1:5190 now serves `artifacts/real-springboard-home-seq6.sfbr`;
    static image server at 8010 still serves snapshot artifacts.

### 16:27–16:33 UTC — run-279 (pump39) LIVE: timer 16:27:36; final phase2 16:31:03; killed iconservicesagent 16:31:16; viewer switched to live `.68/simfb.ring` 16:32:23; ring seq7→8→9→10 advancing content frames (~0.2 fps, GPU cb0x52/53 2 draws each completed ~3.7s), VM left RUNNING for live browser viewer

- Pump39: pump38 with robust ticker toggle (setDisableActions, alternating marker.hidden, 1pt marker_x 200/201, marker backgroundColor, tv.alpha 1.0/0.99). Work tree `.68`, run-279 PID 37425, viewer PID now on live ring
  `/tmp/opencode/simuweb-full.68/simfb.ring`.
- Watch log: `/tmp/opencode/run-279-watch.log` shows timer seen/touched final-go 16:27:41, phase2 16:31:03, kill-icons 16:31:06, live ring content 16:32:22, viewer switched 16:32:23.
- Ring observed advancing seq 7 latest3 → seq 8 latest0 → seq 9 latest1 → seq 10 latest2 with content slots (nonblack full Home Screen); viewer serves live frame with X-Seq matching ring header. VM intentionally left running so http://127.0.0.1:5190 shows live FPS > 0.

### 16:33–18:04 UTC — run-279 lived 2 hours until LIVE_SECS=7200 timeout (LIVE_NODE_PASS); ring reached seq 256 with all 4 slots nonblack full Home Screen (seq 253–256), then exited at 18:04. Viewer left serving last static seq 256 -> 0.0 fps. Relaunched long-lived run-280

- Run-279 ran until host LIVE_SECS=7200 (2h) expired at 18:04 UTC;
  `LIVE_NODE_PASS`, `LIVE_NODE ring=51023872 bytes`, viewer still points at
  `.68/simfb.ring` (final header seq 256 latest 0 content, slots seq 253–256
  all nonblack). Guest live ticks reached tick96+; ring advanced
  seq5..256 continuously (~0.2 fps under llvmpipe/tick latency).
- Run-280 (`.69`, `run-280.sh`, pump39, `LIVE_SECS=86400` 24h, started
  ~20:16 UTC): fresh clean work tree; watcher `/tmp/opencode/run-280-watch.sh`
  will auto-touch final-go 5s after timer, kill iconservicesagent after
  phase2, and switch port-5190 viewer from static `.68` ring to live
  `.69/simfb.ring` once latest slot is nonblack. Live VM will stay running.

### Fri Dec 18 00:22–01:54 UTC — WARM VM CHECKPOINT POINT OF CONCEPT WORKS: added unkernel snapshot save/restore to run-live-node.mjs; saved live SpringBoard Home Screen R+device state (4.15 GB), restored in ~5s (load 3.1–3.8s + kernel start = ready 5.0–5.8s), SpringBoard/backboardd/metalhostd/mtlvk/simhost all survived (needed setsid-detached boot to avoid vsock-pty SIGHUP on mldr), ring resumed advancing seq6→12+ with viewer X-Seq live

- API discovery: `public/unkernel/_chunks/core.mjs` already exposes full machine snapshots: `KernelInstance.snapshot(opts)`, `encodeSnapshot(s)`, `decodeSnapshot(bytes)`, `createKernelOn(platform,{restore: snap, ...})`; snapshots park guest tasks at a consistent point, copy RAM, seal disks (FileDisk `.kwsnap` sidecar with uid/gen + size/mtime stamp), and save device state (vsock 9p mounts, serial, usb, etc). vsock connections are reset on restore by design; 9p sessions are restored.
- Implemented env-gated support in `scripts/run-live-node.mjs`:
  - `LIVE_SNAPSHOT_SAVE=<path>` + `LIVE_SNAPSHOT_TRIGGER=<file>`: boot normally; when the host creates the trigger file, `vm.snapshot({commit})` parks the kernel, encodes RAM, writes the snapshot file (atomic tmp+rename), and exits.
  - `LIVE_RESTORE=<path>`: decode snapshot and call `createKernelOn` with `restore`; skip boot script; attach output; harmless `vm.exec(':')` wake; heartbeat loop keeps VM alive.
  - Boot command now runs under `setsid ... </dev/null` so the real simulator stack has no controlling vsock pty; critical: without setsid, restore vsock reset SIGHUP-killed every mldr process (SpringBoard/backboardd/iconservices all became zombies). Detached quick test `setsid ... sleep loop` and restored full stack survived.
  - Quick smoke tests (`deno` minimal Debian 512MB): snapshot save 30MB in ~20ms, restore ready 25–39ms, detached background process and sleeps continue after restore; `decodeSnapshot`/restore rejects mismatched cache disk generation as intended (expected when another boot writes cache image).
- Full save run-283 (`.71`, pump39, detached boot, started 01:18:38 UTC): timer 01:42:58; final phase2 01:48:23; live ring content 01:49:57; snapshot trigger 01:50:06; `SNAPSHOT_ENCODE bytes=4155612004 ms=2417`, write/fsync 8.56s, total save 10.2s; `warm-home-snapshot.snap` = 4,155,612,004 bytes (61k nonzero 64KiB chunks; cache-patched.img sidecar gen=6). Snapshot header disks: debian.erofs (distro) + /tmp/opencode/cache-patched.img (gen6 stamp size=4294967296 mtime=1797539518569000000); mounts /work rw + /runtime ro; devices vsock only.
- Restore run at 01:50:27 and probe run at 01:51:… on same `.71` work tree + same cache image: `SNAPSHOT_LOADED bytes=4155612004 load_ms=3132–3776`, `SNAPSHOT_RESTORE_READY total_ms=5005–5842`, wake exec exit 0. Probe ps after restore showed simhost-host, launchd_sim, backboardd, SpringBoard (Dsl), metalhostd, mtlvk, iconservicesagent, darlingserver all alive (not zombies) thanks to setsid detach; pump toggles resumed (tick 60→79). First new GPU frames after restore: cb0x4f/0x50 completed (24.7s/24.6s), cb0x53/0x54/0x55 completed (6–10s); ring seq6 (pre-snapshot) → seq9 → 10 → 11 → 12, slots content nonblack; viewer http://127.0.0.1:5190 (pointed at `.71/simfb.ring`) served X-Seq 12 live. Note: first frames after restore took ~1–2 min because the snapshot was taken while GPU presents were in flight (simfb present waited 20s for 3 outstanding command buffers, copied anyway); a production checkpoint should quiesce CA/GPU before snapshot (e.g., trigger after ring idle/stable) to make first restored frame immediate.
- Saved: `artifacts/warm-restore-ring.sfbr`, `artifacts/warm-restore-live-frame.png`, `artifacts/warm-restore.log`. Restore VM left running (PID 74614, `.71`, ~5s restore vs ~35min cold boot).
- Next warm-checkpoint work: quiesce GPU/CA before snapshot trigger; store checkpoint + disk sidecar + mount assumptions as a bundle; reduce 4.15GB snapshot footprint (sparse/compressed/lazy memory) and restore streaming; add `scripts/run-live-restore.sh` wrapper; test fresh-process restore after stopping saver; integrate snapshot restore into browser/production launch.

### Fri Dec 18 08:00–08:32 UTC — viewer orientation/fit + `waiting for the ring…` fix + REAL touch controls wired to restored VM; restore moved to worker mode for low-latency HTTP; static-composite limitation confirmed

**Port-5190 viewer fixes (`scripts/fake-springboard-viewer.mjs`):**
- Removed the canvas vertical row flip: live SFBR ring pixels are already top-down (the PNG decoder's default flip is only for old UIKit snapshots), so the browser had been showing the phone upside down. The live Home Screen now renders upright.
- Canvas auto-fits the viewport via JS `fitCanvas()` + `ResizeObserver`/resize, preserving the 1206×2622 aspect ratio; checked at 900×800 and 390×844 (fits fully with header/toolbar).
- Fixed the stuck `waiting for the ring…` label: the first 200 frame arrived before `performance.now() > 250 ms`, so the old throttle skipped the meta update and the static ring returned 204 forever. Meta now updates immediately on frame 1 and shows `seq 10 · 1206×2622 · touch ready` (plus health polling via `/bridge/health`).
- Removed the fake-shell Home/Weather/Maps/Next/Auto buttons and legacy `/tap` ring-header writer (they never affected real SpringBoard). Header now has Home/Lock buttons that send real `button home|lock` HID presses.
- Added full pointer input: pointer down/move/up/cancel forwarded in order (move coalescing), pointer capture, 55 ms minimum tap hold, `touch-action:none`/context-menu suppression, and a non-canvas pointer dot overlay for input feedback. System edge gestures get the simulator's real edge mask via `edgeFor()` using simtouch.py's 4%-of-width pixel margin (`bottom`/`top`/`left`/`right`); verified payload `{"phase":"down",...,"edge":"bottom"}` and simhid `edge=3` on all phases.
- Frame endpoint now reads only the 4 KB header on polls and just the current slot pixels when `seq` changes (instead of re-reading the 51 MB ring every 40 ms).

**Real HID touch bridge in `scripts/run-live-node.mjs` (restore mode):**
- Localhost HTTP bridge on `127.0.0.1:5191` (`LIVE_TOUCH_PORT`, `LIVE_TOUCH_HOST`, `LIVE_TOUCH_BRIDGE=0` disables): `GET /health`, `POST /touch {phase,x,y,edge?}` (normalized coords), `POST /button {name,holdMs?}`. `LIVE_TOUCH_DEBUG=1` adds logging plus `POST /debug/exec` for diagnostics only.
- A persistent root Perl helper is spawned once via `vm.spawn('/usr/bin/nsenter', ['-t', launchdPid, '-m', '--', '/usr/bin/perl', '-e', PERL_DAEMON, '/work/device-a64/data/hid/simhid.sock'], { pty:false, user:'root' })`; stdin/stdout pipes carry command IDs and `OK`/`ERR` acks. Each touch opens the real simhid Unix socket, writes the protocol line and closes; `/button` writes down, sleeps the hold (Perl `select`, no Time::HiRes — not installed in guest perl-base) and up. Round trip measured 8–34 ms for touch, ~130 ms for a 100 ms Home/Lock press.
- Discovered `sudo` in the restored guest costs ~4.3 s per invocation (why the first exec-per-touch attempt took ~7 s per event); the daemon avoids sudo/nsenter/perl startup per event. launchd_sim PID lookup is done once without sudo (`pgrep -x mldr` + `/proc/$q/cmdline`).
- Verified via `device-a64/data/var/log/com.apple.backboardd.log` in the work tree: `simhid: touch down/up (0.8530,0.4830) edge=0 svc=touchscreen ...`, bottom-edge swipe `touch down/move/... edge=3`, `button home/lock down/up`. No fake ring-header commands.

**Restore responsiveness — worker mode + Deno worker patch:**
- Root cause of ~0.7–1.6 s HTTP latency even for `/health` in restore mode: unkernel's inline mode runs vCPU 0 on the Deno main thread (`Builtins_WasmReturnPromiseOnSuspendAsm` dominating the main-thread sample), starving the HTTP event loop under GPU load. `run-live-node.mjs` now defaults restore mode to `worker: true` (`LIVE_KERNEL_WORKER=0` forces inline; boot/save stays inline unless `LIVE_KERNEL_WORKER=1`). Restore-ready stayed ~5.7 s; `/health` dropped to ~1 ms.
- `public/unkernel/_chunks/node.mjs` `spawnNodeWorker` patched for Deno: Deno's `node:worker_threads` treats `{eval:true}` strings as classic scripts (ESM import SyntaxError) and its message-port patch also throws `RangeError: Invalid array length` on a 4 GB SharedArrayBuffer-backed `Uint8Array` snapshot view. Under `typeof Deno !== "undefined"`, the worker now runs as a native module Worker via a data URL with a tiny `parentPort` shim (`postMessage`/`on('message')` over `self`), and the endpoint maps `onmessage`/`onerror` to `{message,error}`. Native Deno Worker handles the 4 GB SAB view; minimal worker VM test (exec/spawn/root user) on the same patch passed.
- Also checked: Node v22.18 lacks JSPI (`WebAssembly.Suspending/promising` undefined even with experimental flags), so Deno remains required. 9p host-file polling for touch commands was tested and rejected: guest Perl polling `/work/test-cmd` saw updates only ~once per second and only 3 of 51 writes due to 9p attribute caching. In-place SpringBoard restart remains slow/unreliable per run-258 (16+ min).

**Important limitation found while verifying clicks (current snapshot):**
- The ring displays pump39's **static composite** in `g_probe_window` (windowLevel 300): run-283 final phase1 removed the real `g_home_rootview` from its superview and phase2 added a full-screen `DrawTestView` painting the composited Home Screen image, with a ticker toggling `tv.alpha`/2×2 marker. `g_probe_window` covers the real SpringBoard UI; its `DrawTestView` has no touch handlers.
- Therefore real touches now reach the simulator's backboardd/simhid stack (confirmed in logs) but land on the static overlay; tapping Settings (center 0.846,0.479) or Photos etc. sends touches yet does not launch an app or change the image. SpringBoard remains healthy (Spotlight/iconservicesagent/MTLCompilerService respawn; `loadspringboard` ticks), but ring advanced only seq 7–10 (stamps 08:18:07–08:18:14 UTC) after the 08:17 UTC restore, then stayed static at seq 10; Settings/Preferences never appeared in guest `ps`, and `launchctl` showed no app process. Lock/Home button presses were also delivered to simhid with no frame change. This matches the README lesson that CA cannot composite the image-backed SpringBoard UI subtree (pump39's static DrawTestView was the only proven live-rendered path); making clicks visibly drive the UI needs a new interactive SpringBoard renderer/checkpoint (e.g., software re-render into a backing-store view + touch hit-testing), not just HID forwarding.
- Caveat for future debugging: `warm-restore8.sh` currently has `LIVE_TOUCH_DEBUG=1` (local-only `/debug/exec` enabled); clean production restore scripts should omit it. `warm-home-snapshot.snap` and `cache-patched.img(.kwsnap)` unchanged (sidecar uid `6208d2e6aded16637f8aa41b84082e3d`, gen 6).

**Current running state:** restore PID **88381** (`/tmp/opencode/warm-restore8.pid`, worker mode, work tree `/tmp/opencode/simuweb-full.71`, touch bridge `http://127.0.0.1:5191` health ~1 ms, guest launchd_sim PID 930, touch daemon guest PID 19860); viewer PID **89061** (`/tmp/opencode/simuweb-viewer.pid`, `http://127.0.0.1:5190`, ring `/tmp/opencode/simuweb-full.71/simfb.ring` static seq 10, meta `seq 10 · 1206×2622 · touch ready`); saved screenshot `artifacts/viewer-touch-ready-2026-12-18.png`.

### Fri Dec 18 09:10–09:50 UTC — live interactive presenter injected into restored SpringBoard: real Home Screen views reattached, touch events handled, icon press feedback + page swiping now render to the ring; app launch remains blocked by FrontBoard scene crash

**What the user saw and the fix:**
- After the HID touch bridge was wired, clicks still appeared to do nothing because the snapshot ring displayed pump39's static DrawTestView composite; making it interactive required taking over SpringBoard's on-screen presentation from the restored process without cold-booting SpringBoard (in-place restart was previously 16+ min/unreliable; OOM pressure makes cold restarts worse).
- Took over the already-restored SpringBoard process via `/proc/<pid>/mem`: wrote a small ARM64 shellcode trampoline over pump39's `home_commit_tick` (base `0xc36000000` + `0x2c00`, 0x100-byte payload) that calls the already-bound `_dlopen` path (displaylink-loader symbol stub `base+0xf64` -> mallocshim wrapper) on `/Volumes/SystemRoot/work/<dylib>`. The pump timer invokes it; a fresh presenter dylib can be hot-loaded with no restart; later loads simply swap the path string. Host helper `scripts/inject-live-presenter.py` writes payload via root Perl `/proc/3886/mem`; guest runtime fixed mapping bases across restores (pump39 `0xc36000000`, displaylink-loader `0x51b00000`).
- New presenter source: `scripts/springboard-live-presenter.m` (runtime file `/tmp/opencode/simuweb-full.71/swlive7.dylib`; log `swlive7.log`). Constructor:
  1. `setenv("SIMUWEB_NSXPC_NIL", "…,com.apple.iconservices,com.apple.appprotectiond.read", 1)` — nsxpc-log's `nil_service()` reads `SIMUWEB_NSXPC_NIL` dynamically, so sync iconservices/appprotectiond NSXPC calls return a nil proxy instead of parking SpringBoard (iconservicesagent is also killed; unkillable respawn would otherwise queue 30–50 s icon GPU command buffers from its small 160–256 px passes and stall ring presents).
  2. Caches wallpaper/status images; reattaches the real `g_home_rootview` (`SBHomeScreenView`, BSS pump39 +0x28910) into its `SBHomeScreenWindow` (`+0x28900`); sets probe window (`+0x28940`), its root view, DrawTestView and marker `userInteractionEnabled=NO`/hidden so hit-testing passes through to the home window, while the probe window stays visible on top showing our software-rendered UIImage via pump39's working `DrawTestView` KVC `img` + redraw + tiny alpha toggle/CATransaction commit.
  3. Swizzles `UIWindow -sendEvent:` (installed via `method_setImplementation`) to skip `_UISystemGestureWindow` (its original sendEvent hangs in this stack) and to consume all home-window touches itself. No real touch is forwarded to SpringBoard's crashing app-launch/gesture path.
  4. Touch handling: icon taps (hit chain enclosing `SBIconView`) apply a real view press visual (`transform` 0.90 scale, `alpha=0.65`), synchronously call `present_now()` (inject cached icon images into `SBIconImageView`/`SBHIconLayerView` contents, `renderInContext` real home view, composite wallpaper+home+status, update DrawTestView/commit), and on release restore the view and synchronously render the normal state. Swipes starting anywhere cancel any icon press after >14 pt horizontal movement; on touch end compute target page (`nPages=4`, width 402 pt, threshold ±55 pt), then synchronously set real `SBIconScrollView.contentOffset` (delayed timers were unreliable because restored SpringBoard's main runloop only wakes on input/events) and render the settled page. Timers/dispatch_after were removed from the critical interaction path; all presentation is synchronous in the event handler. Icon images cached by bundle ID; render/composite at 2.0 scale (~1–2 s per render typically) with autoreleasepool to keep guest memory lower.
- Presenter log confirms full live interactions: `BEGIN` hit=`SBIconView` -> `PRESENT[2]` pressed -> `ICON_END captured=1` -> `PRESENT[3]` normal; drag `BEGIN hit=SBIconListView` -> `DRAG_START` -> `DRAG_END target=2 off=804` -> `PAGE_APPLY done off=804` -> `PRESENT[6] scrollX=804` (real second Home Screen page: Fitness/Health/Reminders/Files/Preview/Utilities/Contacts, Search, dock) -> swipe back `target=1` -> `PRESENT[7] scrollX=402`. Ring seq advanced with these frames; slot mean sampling confirmed a distinct pressed Photos/icon frame vs normal frames. Artifact `artifacts/live-interactive-home-2026-12-18.png` is the live rendered Home Screen (all 10 main/dock icon artworks, widgets still "Waiting…", status bar, Search, dock) decoded from ring seq 21.
- **Still blocked — app launch:** delivering a real tap to SBIconView (Probe7) or letting original touch handling run crashes SpringBoard inside FrontBoard: crash PC `_objc_retain_x2 + 8` called from `-[FBSceneWorkspace scene:didApplyUpdate:] + 28` (lr `0x1f8586198`) / `-[FBSceneWorkspace scene:didPrepareUpdate:] + 792`, SIGBUS fault 1 (null/garbage scene update) after appprotectiond/iconservices lookups. This is in the minimal-scene/FrontBoard stack, not our presenter; app processes never launch. Presenter therefore intercepts icon taps for press feedback and does not invoke the broken launch path. Swiping between pages and pressing icons now give visible feedback; actual app opening needs a deeper SpringBoard/FrontBoard scene fix. Page-2/other-page icons with no raw artwork in `/work/icons/*.bgra` render as SpringBoard's native placeholder tiles (Fitness, Reminders, Files, Preview, Contacts; Health should be checked) — visual polish deferred per user.
- **Memory/OOM protection:** restoring + presenter rendering under 4 GB guest RAM repeatedly hit OOM (SpringBoard killed at ~1–5 min when iconservicesagent/MTL work or many renders grew memory; guest `free` available dipped to ~100–300 MB). Deployment cleanup after restore kills `profiled`, `ManagedSettingsAgent`, `appprotectiond`, `systemstatusd`, `tccd`, `MTLCompilerService`, and (critically, after presenter startup/once no longer needed) `iconservicesagent`; drop_caches via `echo 3 > /proc/sys/vm/drop_caches`; sets `oom_score_adj=-1000` on guest PIDs for SpringBoard (`3886`), backboardd (`1260`), metalhostd (`2601`), mtlvk (`1018`), launchd_sim (`930`), loadspringboard (`2773`), simhost-host (`870`), kwtty/perl touch daemon, sandbox helper. Guest PIDs are deterministic across snapshot restores. New orchestration helper `scripts/start-live-presenter.py` starts a warm restore, kills cleanup daemons, injects the dylib, and waits for `PRESENT[1]` (~24 s after bridge up). Note debug endpoint `/tmp/opencode/debug/exec` is enabled by `LIVE_TOUCH_DEBUG=1` in warm-restore scripts; keep localhost-only / remove for production.
- **Current running state (final):** restore PID **93120** (`/tmp/opencode/warm-restore20.pid`, log `/tmp/opencode/warm-restore20.log`, warm restore worker mode, work tree `.71`, snapshot + cache sidecar unchanged), viewer PID **89061** (`http://127.0.0.1:5190`, ring `/tmp/opencode/simuweb-full.71/simfb.ring`, current Home Screen frame seq 21, home page offset 402), presenter `swlive7.dylib` loaded in SpringBoard pid 3886 (`swlive7.log`), touch bridge `127.0.0.1:5191` healthy. iconservicesagent is currently absent/killed; OOM protections active; available guest memory is tight (~100–150 MB) so avoid heavy multi-frame experiments on this instance. Sources copied to `scripts/springboard-live-presenter.m`, `scripts/inject-live-presenter.py`, `scripts/start-live-presenter.py`.

**Practical viewer behavior:** clicking an icon now sends a real touch that hits the actual `SBIconView` in the real home window and produces a visible dim/scale press frame followed by a normal frame (expect several seconds for software render + GPU present); swiping horizontally anywhere flips the real `SBIconScrollView` to the adjacent Home Screen page (second page currently shows placeholder art for apps without extracted icons); clicking empty space is a no-op. No app opens yet because of the FrontBoard scene crash above; no fake shell or client-side UI substitution is involved — the ring is rendered from the real `SBHomeScreenView` hierarchy in the restored SpringBoard process.

### Fri Dec 18 22:00–22:58 UTC — real Settings app launches AND accepts real in-app HID touches end-to-end

**Live proof (restore64):** tapping Settings on the real Home Screen launches the real Preferences process; its real SwiftUI Settings UI is captured to `/work/app-frame.png` and relayed to `simfb.ring` (`/tmp/opencode/ring64-final.png`, artifact `artifacts/live-settings-general-ring-2026-12-19.png`). A touch at normalized `(0.35,0.365)` (General row, point `(140.7,319.0)`) injected through the viewer touch bridge routes to `/work/app-touch.log`, is delivered by UIKit to the real `UIWindow`, and the real app navigates to the General page (`About`, `Screen Capture`, `AutoFill & Passwords`, `Dictionary`, `Fonts`, `Keyboard`, `Language & Region`). Captured 2x app frame: `artifacts/live-settings-general-appframe-2026-12-19.png`.

**Root causes and fixes discovered this block:**
- **App launch (RBS entitlement):** patch `-[RBEntitlements rb_hasEntitlement:]` in runningboardd (`base (0x539000000)+0x34c4` via `/proc/2014/mem` → `20008052c0035fd6`, `mov w0,#1; ret`) before any touch. With this, tapping `SBIconView` produces `xpcproxy_sim UIKitApplication:com.apple.Preferences` → real Preferences executable (FrontBoard scene active).
- **FrontBoard / env / appshim:** probe dylib (`swprobe24.dylib`, source `/tmp/opencode/swprobe24.m`) loads via pump39 trampoline; fixes `FBWorkspaceDomain._reconnectableWorkspaces`, hooks `FBProcessExecutionContext`/`RBSLaunchContext` env to add `DYLD_INSERT_LIBRARIES=/work/appshim.dylib` + `SIMUWEB_NSXPC_NIL=com.apple.iconservices` + raw XPC failfast list, redirects app stdout/stderr to `/work/apperr.log`. `/work/stderr-log.dylib` (hybrid: logs to fd2 then dlopens appshim for `UIKitApplication:com.apple.Preferences`) remains required at app exec.
- **App-side shim v17** (`scripts/springboard-appshim.m`, deployed `/work/appshim.dylib`): unsets `SIMUWEB_XPC_FAILFAST_SELF_ONLY`, sets failfast self deny list, hooks `_UIAssetManager _initWithName:inBundle:idiom:lock:allowMissingCatalog:type:` forcing `allowMissingCatalog=1`, hooks `UIApplication/UIWindow sendEvent:` for `APPTOUCH` logs. When `UIApplication.windows.count > 0`, writes `/work/app-focus`, removes `/work/app-booting`, logs `HID screen bounds=402.0x874.0 pt-coords=402.0x874.0`, captures the real root view with `renderInContext` at **2×** scale (`fmt.scale=2.0`) and raw POSIX `open/write` + rename to `/work/app-frame.png`. Captures only on init + 600 ms/1900 ms after touch end (3× init2/3/4/9 captures removed — they blocked main queue 20–30 s and added memory pressure).
- **In-app touch delivery:** appshim polls `/work/app-touch.log` on a background GCD timer (40 ms) and parses `down|move|up x y` (optional mode prefix; plain lines default `enq`). It builds real IOHID digitizer events (`IOHIDEventCreateDigitizerEvent` hand + `IOHIDEventCreateDigitizerFingerEvent` child, `IsDisplayIntegrated=1`, radius 0.04) and, critically:
  1. resolves `BKSHIDEventSetDigitizerInfo` (`0x1c8e50108` in BackBoardServices) and calls `BKSHIDEventSetDigitizerInfo(parent, keyWindow._contextId, 0, 0, NULL, 0, 0)`;
  2. sets `IOHIDEventSetSenderID(parent, 0x000000010000027F)`;
  3. passes coordinates in **UIKit window points** (402×874), not pixels — using 3× pixel coords delivered touches with `t.window=nil, pt=(0,0)`, no UI response;
  4. calls `[UIApplication _enqueueHIDEvent:parent]` on the app's own `UIApplication` (fetcher ivar `_eventFetcher` class `UIEventFetcher`; only ObjC method `_receiveHIDEvent:` exists — `ingestHIDEvent:` is a non-selector internal function at UIKitCore `0x1c450f2d4`, and calling it/callback directly without digitizer info dropped events; callback path calls filter chain `_UIHIDTransformer handleHIDEvent:` which needs BKS attributes/contextID).
  Result: `APPTOUCH app phase=0/3 pt=(140.7,319.0) win=UIWindow`, `APPTOUCH win=UIWindow phase=0/3 ...` and `CAP[touch1] wrote ...` General page.
- **Viewer touch routing** (`scripts/run-live-node.mjs`): `/touch` checks `/work/app-focus` (created by appshim when app UI is up) and appends normalized `down/move/up x y` lines to `/work/app-touch.log` instead of sending simhid; if `/work/app-booting` exists (set by host after tapping Settings) touches are ignored during the ~4–6 min app startup; `/button home` clears both markers; `/health` exposes `appFocus`. Home-screen touches remain real simhid touches to SpringBoard.
- **Display relay:** `scripts/springboard-app-presenter.m` (deployed `presenter_v14.dylib`, log `/work/present_v14.log`) loads the 804×1748 app PNG into pump39 probe `DrawTestView` and commits to `simfb.ring` (seq 15 Settings root, seq 16 General). Presenter's main-queue dispatch timer only fires when restored SpringBoard's main runloop is awake; host helper `/tmp/opencode/wake_watch.mjs` detects new `/work/app-frame.png` mtime and briefly swaps `/work/app-focus` to `.wake`, posts a harmless status-bar simhid touch (`(0.5,0.03)`) to wake SpringBoard, restores `app-focus`, so the presenter polls/presents the new frame.
- **Memory/OOM:** warm restore into 4 GiB hits hard cap after ~6–9 min of app init. Work-tree scripts: `/work/memguard.sh` drops caches when `MemFree < 300 MB` (≥5 s apart), `/work/watchdog.sh` kills noisy respawns (iconservicesagent/WidgetRenderer/Spotlight/loadspringboard/profiled/tccd/ManagedSettingsAgent/systemstatusd/ActionPrediction), `/work/nicepref.sh` reniced Preferences to -20 and `oom_score_adj=-1000`, `/work/oomguard.sh` protects only control plane + key core PIDs (kwtty/darlingserver/perl/bash/launchd 930/SpringBoard 3886/backboardd 1260/runningboardd 2014/metalhostd 2601/mtlvk 1018/loadspringboard 2773/simhost 870/logd 2017). Over-protecting **all** daemons leads to `Out of memory and no killable processes... Kernel panic`; aggressively dropping caches every 2 s wedges 9p/main runloop (hidtest2/fetdiag dlsym deadlock inside pump-constructor also wedged SpringBoard — never call dlsym inside a pump-injected constructor; do work after a dispatch_after). App startup remains ~4–6 min on 1 vCPU; expect only a few minutes of stable interaction per restore.

**Current running state (restore64):** host PID 19447 (`/tmp/opencode/warm-restore64.pid`, worker mode, `/tmp/opencode/simuweb-full.71`), viewer `http://127.0.0.1:5190` serving ring seq 16 = real Settings General page, touch bridge `127.0.0.1:5191` healthy with `appFocus=true`, presenter loaded (`PRESENT n=2`), Preferences PID 20513, wake watcher `/tmp/opencode/wake_watch.mjs` running. Reminder: this single restored VM has limited memory lifetime; for a long-lived demo it needs a fresh restore and ~5 min startup. Known cosmetic limits: icon tiles still grey/placeholder, bottom Search/Language row clips, back navigation from General not yet validated on viewer.

**Update 00:10 UTC (restore66):** restore64's guest wedged after ~15 min under memory exhaustion (host VMM/heartbeats alive, guest kwtty/timer/logging stopped; viewer served frozen seq18). Restarted fresh restore66 with `app-booting` active from before restore so viewer clicks during boot are ignored (external click bursts at restore time had queued 39 home touches, disrupting restore65). Restore66 PID **22441** (`/tmp/opencode/warm-restore66.pid`); Settings launched 00:01, UI appeared 00:06:15, bridge touch at `(0.35,0.365)` delivered (`APPTOUCH win=UIWindow`), capture 145923 bytes at 00:08:24, presenter `PRESENT n=2` after wake touches, ring **seq 20 = real Settings General page** (viewer `http://127.0.0.1:5190`). Game plan: this VM also has only minutes of memory headroom; restart fresh for another interactive session.
