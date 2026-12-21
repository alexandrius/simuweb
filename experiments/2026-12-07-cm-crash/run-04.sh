#!/usr/bin/env bash
# Experiment 04: same minimal harness as experiment 03, one variable:
# mallocshim's allocator is the thread-safe (CAS) bump allocator.
#
# Hypothesis H2: the user containermanagerd crash is heap corruption from the
# unsynchronized global bump pointer (port/mallocshim/mallocshim.c before
# commit). Two dispatch workqueue threads allocate concurrently, get
# overlapping ranges, and the daemon later faults on a corrupted object.
#
# Control: experiment 03, same harness, racy allocator, user CM lifetimes
# 44.0 s / 12.8 s / 10.4 s after INIT (three crashes in 90 s).
#
# Success: the user CM stays alive >= 10x the longest control lifetime with
# the same client queries, and no SIGSEGV in launchd's log.
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-cmmin.2
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-04.log
OUT=$EXP/run-04.out

rm -rf "$WORK/sb-snap" "$WORK/simfb.ring" "$WORK/display-ready"
rm -f "$WORK"/containermanagerd.stderr.*.log "$WORK"/lsd.stderr.*.log \
      "$WORK"/springboard.stderr.*.log "$WORK"/cmmin-loaduser.log \
      "$WORK"/cmclient.out.log "$WORK"/cmclient.err.log

export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=1
export LIVE_SECS=600
export LIVE_HOLD=0
export LIVE_WATCH=1
export LIVE_WATCH_SECS=13
export LIVE_DIAG=0
export LIVE_TRACE_FAULTS=1
export LIVE_DSERVER_LOG=""
export LIVE_DSERVER_LEVEL=Error
export LIVE_CONSOLE=/dev/shm/live-console.log
export LIVE_CACHE_IMG="$PWD/.simuweb-x86/unkernel/cache.img"
export LIVE_BOOT_SCRIPT=/Volumes/SystemRoot/work/run-launchd-boot-min.sh
export LIVE_LOG="$LOG"

exec bash scripts/run-live-node.sh
