#!/usr/bin/env bash
# Experiment 08 (Phase 2 end-to-end): full stack, genuine LaunchServices
# seeding and SpringBoard _systemAppInfo.
#
# Changes vs experiment 06 (which met Phase 1):
#   1. port/ls-container gated build: SIMUWEB_LS_SEED_CONTAINER and
#      SIMUWEB_LS_DBWAIT_PATCH are NOT set, so lsd resolves its user container
#      through containermanagerd and __LSDatabaseWaitForSeeding reads the real
#      flag. Journal-recovery skip still on (separate issue).
#   2. mallocshim rebuilt from the pre-atomic source with one passive change:
#      the crash handler prints a 12-frame fp chain. Needed because dserver
#      does not trace every fatal SpringBoard signal.
# Everything else matches run-06 (CM references DB on tmpfs, mtlvk display,
# delayed SpringBoard at 300 s).
#
# Experiment 07 already showed lsd writing a fresh csstore with both
# workarounds off; this run is the client-side proof (SpringBoard must not
# raise "Got nil for _systemAppInfo" and must get past SBApplicationController).
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-full.2
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-08.log
OUT=$EXP/run-08.out

ls -la "$WORK/device-a64/data/var/db/lsd" > "$EXP/run-08-lsd-before.txt" 2>&1

export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=1
export LIVE_SECS=1500
export LIVE_HOLD=0
export LIVE_WATCH=1
export LIVE_WATCH_SECS=13
export LIVE_DIAG=0
export LIVE_TRACE_FAULTS=1
export LIVE_DSERVER_LOG=""
export LIVE_DSERVER_LEVEL=Error
export LIVE_MTLVK_SERVER=1
export LIVE_CONSOLE=/dev/shm/live-console.log
export LIVE_CACHE_IMG="$PWD/.simuweb-x86/unkernel/cache.img"
export LIVE_LOG="$LOG"

exec bash scripts/run-live-node.sh
