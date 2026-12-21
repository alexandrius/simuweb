#!/usr/bin/env bash
# Experiment 01: full stack boot with darlingserver fault tracing.
# One variable vs. run 15: DSERVER_TRACE_FAULTS + dserver stderr logging.
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-cmdiag.1
LOG=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash/run-01.log
OUT=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash/run-01.out

# Clean stale evidence out of the clone (keep shims, plists, payload).
rm -rf "$WORK/sb-snap" "$WORK/simfb.ring" "$WORK/display-ready" "$WORK/.springboard-loaded"
rm -f "$WORK"/containermanagerd.stderr.*.log "$WORK"/lsd.stderr.*.log \
      "$WORK"/springboard.stderr.*.log "$WORK"/launchd-full.log

export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=1
export LIVE_SECS=420
export LIVE_HOLD=0
export LIVE_WATCH=0
export LIVE_DIAG=0
export LIVE_TRACE_FAULTS=1
# Enables DSERVER_LOG_STDERR=1 DSERVER_LOG_LEVEL=Debug (empty category = all).
export LIVE_DSERVER_LOG=""
export LIVE_CONSOLE=/dev/shm/live-console.log
export LIVE_CACHE_IMG="$PWD/.simuweb-x86/unkernel/cache.img"
export LIVE_LOG="$LOG"

exec bash scripts/run-live-node.sh
