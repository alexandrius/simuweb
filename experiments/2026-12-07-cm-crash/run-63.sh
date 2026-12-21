#!/usr/bin/env bash
# Experiment 25: LaunchServices database on tmpfs (CSStore mmap/write cost).
# Boots lsd + both container managers + installd without SpringBoard; lsd is
# started through start-lsd.sh, which seeds a tmpfs over data/var/db/lsd.
# Measures whether the rebuild rate jumps and whether the genuine store is
# accepted instead of rebuilt.
#
# Experiment 06 (full stack, CM references DB on tmpfs) met Phase 1:
#   - 0 user containermanagerd SIGSEGVs;
#   - lsd's real request was answered:
#     MALLOCSHIM-CSGF ok id=systemgroup.com.apple.lsd
#       path=.../Containers/Shared/SystemGroup/4B67105D-...
#   - no "Got nil for _systemAppInfo" exception.
# But lsd wrote no new csstore during that run, so the seeding flag was never
# observed to clear on its own.
#
# This run removes the two LS workarounds whose dependency (MCM) is now fixed:
#   - SIMUWEB_LS_SEED_CONTAINER is NOT set  -> _LSDefaults.userContainerURL
#     goes to containermanagerd (genuine path)
#   - SIMUWEB_LS_DBWAIT_PATCH is NOT set    -> __LSDatabaseWaitForSeeding reads
#     the real flag at 0x22e453058
# Journal recovery stays skipped (separate dispatch_sync issue).
# sb-snap.sh records the real seeding flag and a new csstore means success.
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-cmmin.1
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-63.log
OUT=$EXP/run-63.out

rm -rf "$WORK/sb-snap" "$WORK/simfb.ring"
rm -f "$WORK"/containermanagerd.stderr.*.log "$WORK"/containermanagerd_system.stderr.*.log \
      "$WORK"/lsd.stderr.*.log "$WORK"/installd.stderr.*.log "$WORK"/lsd-tmpfs.log \
      "$WORK"/springboard.stderr.*.log "$WORK"/cmmin-loaduser.log \
      "$WORK"/cmclient.out.log "$WORK"/cmclient.err.log "$WORK"/mmapprobe.log
# Baseline: list the csstore files so a post-run diff shows new writes.
ls -la "$WORK/device-a64/data/var/db/lsd" > "$EXP/run-63-lsd-before.txt" 2>&1

export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=1
export LIVE_SECS=14400
export LIVE_HOLD=0
export LIVE_WATCH=1
export LIVE_WATCH_SECS=10
export LIVE_LS_TMPFS=1
export LIVE_DIAG=0
export LIVE_TRACE_FAULTS=0
export LIVE_DSERVER_LOG=""
export LIVE_DSERVER_LEVEL=Error
export LIVE_CONSOLE=/dev/shm/live-console.log
export LIVE_CACHE_IMG="$PWD/.simuweb-x86/unkernel/cache.img"
export LIVE_BOOT_SCRIPT=/Volumes/SystemRoot/work/run-launchd-boot-min.sh
export LIVE_LOG="$LOG"

exec bash scripts/run-live-node.sh
