# Live simulator handover (updated 2026-12-21, browser-native path documented)

**2026-12-21 browser-native update:** see `docs/HANDOVER_BROWSER_NATIVE.md` for
the per-tab browser path (`public/live.html` + `scripts/live-browser-server.mjs`),
v16 Settings snapshot, the 9p/snapshot `drop_caches` trap, real compositor
presentation via `scripts/springboard-scenehost.m` (verified for UIKit/SwiftUI
demo apps; real Settings still composites black), and the attrapp minimal
home-screen findings. The controller notes below remain the server-side
fallback/reference.

**2026-12-20 SMP/v15 update:** both `scripts/demo-app-runner.mjs` and
`scripts/live-controller.mjs` default to the 4-vCPU work tree
`/tmp/opencode/simuweb-smp4`, final warm snapshot
`/tmp/opencode/warm-home-snapshot-smp4v15.snap`, cache
`/tmp/opencode/cache-smp4v15.img` (+ `.kwsnap`), `LIVE_CPUS=4` (old `.71`
1-vCPU tree/snapshot/cache-patched remain untouched as fallback). The v15
snapshot was saved after the home-final glass shader compile completed (with
SpringBoard briefly SIGSTOPped during the drain and resumed before save), so
restores pay no 140–160 s LLVM compile; early cold-boot `fixldapr2` patching +
`dyld_sim` bind remove LDAPR trap storms; `nsxpc-log.dylib` stubs the missing
`com.apple.sleepd.sleepserver` retry loop and rate-limits hot-path logging;
staged `loadspringboard`/`loaduser` plists are one-shot (`RunAtLoad`, no
`StartInterval`). Guest cleanup uses stop-only `quiesce.sh`/`watchdog.sh`
(never kills MTLCompilerService), neutralizes the 500 ms `home_commit_tick`,
resolves SpringBoard/RunningBoard/launchd PIDs dynamically, and truncates (not
unlinks) existing springboard stderr logs. See `docs/HANDOVER_DEMO_APPS.md` for
the full LDAPR/darlingserver/Metal perf pass, v15 measurements, `fixldapr2`
details, and caveats.

The live simulator runs the **real Settings (Preferences) app** in the restored
warm snapshot under a host controller that auto-recovers from wedges/crashes,
with an honest self-reloading viewer. A previous iteration temporarily
bind-mounted a fake lightweight UIKit demo over Preferences; that has been
removed (no fake rows, no disabled animations, no fake "Battery" page).

## Run it

```sh
cd /Users/alex/Development/SimuWeb
node scripts/live-controller.mjs            # viewer http://127.0.0.1:5190
# log: /tmp/opencode/live-controller.log
# state: /tmp/opencode/simuweb-smp4/controller-state.json
```

Optional flags: `--work DIR`, `--rebuild`, `--no-viewer`, `--once`,
`--max-age-min N`, `--probe-settle-ms N`. Stop with SIGTERM to
`/tmp/opencode/live-controller.pid`.

Controller bring-up per generation:
1. Prep WORK (`/tmp/opencode/simuweb-smp4`): `app-booting`, clean stale
   frames/logs/flags (`app-self-rendered`, `app-capcfg`, stale `do-home-*`),
   truncate existing `springboard.stderr.*.log` (preserve fd inodes), copy guest
   stop-only loops and `home-frame.png`.
2. Spawn `deno run -A scripts/run-live-node.mjs` (worker mode, 4 CPUs, 4096 MiB,
   bridge 5191, debug exec, v15 snapshot). Wait bridge + touch daemon (~7 s).
3. Cleanup heavy daemons with stop-only quiesce + drop caches; patch dynamic
   RunningBoard entitlement (`RB+0x34c4`); inject `swprobe24.dylib` via pump
   trampoline; wait `P24 ready`, patch `home_commit_tick` to `ret`, and settle
   40 s since injection (min 5 s).
4. Tap Settings icon `(0.846,0.479)` (150 ms), start guest loops, wait launch
   evidence (`apperr.log`) and then `app-ready` + `app-focus` + non-empty
   `app-frame.png`. Phase `ready` once the real Settings root frame exists.
5. Monitor: bridge health, guest shell probe (liveness), app heartbeat
   (background-thread writer incl. `main=/capturing=`), `pgrep` for Preferences
   during launches. On failure set phase `restarting` with reason and restore
   fresh. `app-booting` without `app-focus` (reopen after Home) switches to
   `launching/opening Settings` immediately and does a clean VM restore after
   6 s because background scene resume stalls in this FrontBoard stack.

## Viewer (`scripts/fake-springboard-viewer.mjs`)

- Versioned build embedded as `CLIENT_BUILD`; `/status` returns `viewerBuild`,
  controller state, `/health` and file info; open pages auto-`location.reload()`
  when the build changes (verified ~0.4 s).
- Honest states: `starting / launching / warming / restarting / offline`
  overlays with detail + elapsed; app ready meta; Home shows real Home Screen
  capture `home-frame.png` + banner; never claims touch ready when bridge daemon
  or guest probe is unhealthy.
- `/appframe` serves `app-frame.png` only when `app-focus` exists (ETag/304);
  tap→frame latency shown in meta; `/appframe` 404 triggers status refresh.
- Buttons: Back (`/button back mode=tap` at nav bar `(0.075,0.105)`), Home,
  Lock. Controller supervises/respawns viewer in all phases.
- State bug fixed: when `app-booting` exists while controller phase is not
  `launching`, viewer shows generic `starting the Settings app` instead of
  leaking stale controller detail (e.g. “Settings ready”) or ready-era elapsed.

## Bridge (`scripts/run-live-node.mjs`)

- `/health`: `appFocus`, `appBooting`, `appReady`, `guestAlive`, `guestFails`,
  `guestProbeMs`, `guestLastOkAt/FailAt/Error` (guest `cat /proc/uptime` every
  2.5 s; two 3.5 s timeouts mark dead).
- App touch/back commands are relayed by the persistent nsenter perl daemon to
  a **tmpfs mailbox** inside launchd_sim namespace:
  `/work/device-a64/data/tmp/simuweb-app-touch.log` (Darwin path
  `/Volumes/SystemRoot/work/device-a64/data/tmp/simuweb-app-touch.log`).
  9p host→guest appends are attribute-cached and stale; tmpfs is coherent
  (~40 ms poll).
- `/touch` at Settings icon `(0.846,0.479)` on Home sets `app-booting` after
  release so extra clicks are ignored.
- `/button back` supports `mode:'tap'` and `mode:'swipe'`.

## App layer

- `scripts/springboard-appshim.m` → `WORK/appshim.dylib` (v19.4): real IOHID
  injection (points 402×874, `_enqueueHIDEvent:`), honest `app-focus` /
  `app-ready` gated on active app + foreground scene, background heartbeat,
  CALayer `renderInContext` capture to `WORK/app-frame.png` at 0.75× default
  (302×656; root layer; `drawViewHierarchyInRect` is black and 7–27 s — never
  use). UIKit/CA animations are left enabled. Touch capture delay 30 ms.
  `mark_ready` clears cached `_eventFetcher`/`_contextId` so touches still work
  after Home → reopen; the v15 snapshot's touch captures measure ~0.74–0.92 s
  push/pop, ~0.2–0.3 s tap.
- `scripts/springboard-swprobe.m` → `WORK/swprobe24.dylib` (P24 ready, env
  hooks, app stderr redirect to `apperr.log`).
- Guest loops `scripts/live-guest/`: `memguard.sh` (gentle drop caches when
  free is low, ≥5 s apart; never calls `compact_memory` — repeated compaction
  under SMP deadlocked the guest), `watchdog.sh` (stop-only quiesce of noisy
  respawns, leaves MTLCompilerService), `oomguard.sh`, `nicepref.sh`. The
  v15 snapshot also carries a cold-boot `fixldapr2 --daemon`; runner/controller
  replace it with the current age-aware binary/args on every restore.
- Builders: `scripts/build-live-dylibs.sh`.

## Real Settings performance (measured, honest)

- Warm snapshot restore ~7 s; probe load ~28 s; settle ~12 s; **real Settings
  launch tap → ready ~4–5 minutes** (SwiftUI process init over 9p on 1 vCPU).
- Real SwiftUI Settings page navigation blocks the app main thread **~20–100 s
  per page** (observed 37–40 s root→General, ~86–103 s Back, ~20–23 s second
  General) because the transition blocks in darlingserver/software compositor
  (`recvmsg(0xfff)`). Viewer shows `waiting for frame…` and updates when the
  real frame arrives. Disabling animations did not fix it; fake static demo did
  but was removed because it was not real Settings.
- Backend capture itself is fast (~0.1–0.7 s render at 1.5×, ~0.1–0.2 s PNG).
- Home returns to Home Screen state; home-resume animations take ~25–35 s to
  settle on software GPU (v15: memory settles ~450–520 MB available, CPU then
  ~4–8%). Reopening a still-alive app resumes in ~2.5 s; a fresh Settings
  process launch stays much slower than the simple UIKitTime demo (see
  `HANDOVER_DEMO_APPS.md` for v15 UIKitTime numbers: 24–29 s cold launch,
  0.74–0.92 s warmed push/pop) and triggers a clean auto-restore if the
  controller deems the scene wedged.

## Traps

- 9p host→guest file updates are attribute-cached (`metatimeout=1000`,
  `cache=0x3`): do not poll host-appended 9p files for low latency; use tmpfs
  mailbox. Guest→host writes are visible promptly.
- Never use `drawViewHierarchyInRect:afterScreenUpdates:` (black + 7–27 s).
- Do not hide window/layer (`hidden`/opacity 0) — breaks HID hit-testing
  (`win=(nil)`).
- SpringBoard background→foreground scene resume stalls ~60 s+ and often dies;
  controller restarts VM cleanly on reopen.
- `pgrep -f Preferences.app/Preferences` self-matches the debug/exec shell; use
  bracket patterns `/Applications/[P]references.app/Preferences`.
- Keep `mallocshim.dylib` md5 `8f65d0ac3b6161262abbfae7ad73d93f`,
  `stderr-log.dylib` hybrid; never kill shared OpenCode PIDs 32002/5142; no
  `LIVE_CPUS>1` or `LIVE_MEM>4096`.

## Key files

- `scripts/live-controller.mjs` — controller/state machine/auto-recovery.
- `scripts/fake-springboard-viewer.mjs` — versioned honest viewer.
- `scripts/run-live-node.mjs` — VM harness + bridge + tmpfs mailbox relay.
- `scripts/springboard-appshim.m`, `scripts/springboard-swprobe.m`,
  `scripts/build-live-dylibs.sh`.
- `scripts/live-guest/*.sh` — guest guards.
- `scripts/test-live-e2e.mjs` — Playwright end-to-end test (coordinates/latency
  thresholds written for the earlier real-Settings run; update for real app).
- WORK `/tmp/opencode/simuweb-full.71`: `controller-state.json`, `app-frame.png`,
  `app-heartbeat`, `apperr.log`, `home-frame.png`; snapshot
  `/tmp/opencode/warm-home-snapshot.snap`, cache `/tmp/opencode/cache-patched.img`.
