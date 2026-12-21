#!/usr/bin/env bash
# Experiment 02: 900 s full-stack boot with darlingserver fault tracing at
# Error level (run 01's Debug logging slowed the boot so much that the user
# containermanagerd never started inside the 420 s timeout).
#
# Same work tree as experiment 01; stale evidence is removed first.
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-cmdiag.1
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-02.log
OUT=$EXP/run-02.out

rm -rf "$WORK/sb-snap" "$WORK/simfb.ring" "$WORK/display-ready" "$WORK/.springboard-loaded"
rm -f "$WORK"/containermanagerd.stderr.*.log "$WORK"/lsd.stderr.*.log \
      "$WORK"/springboard.stderr.*.log "$WORK"/launchd-full.log

export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=1
export LIVE_SECS=900
export LIVE_HOLD=0
export LIVE_WATCH=1
export LIVE_WATCH_SECS=13
export LIVE_DIAG=0
export LIVE_TRACE_FAULTS=1
export LIVE_DSERVER_LOG=""
export LIVE_DSERVER_LEVEL=Error
export LIVE_CONSOLE=/dev/shm/live-console.log
export LIVE_CACHE_IMG="$PWD/.simuweb-x86/unkernel/cache.img"
export LIVE_LOG="$LOG"

exec bash scripts/run-live-node.sh
