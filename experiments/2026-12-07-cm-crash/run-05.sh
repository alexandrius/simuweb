#!/usr/bin/env bash
# Experiment 05: same minimal harness as experiment 03/04, one variable:
# the containermanagerd REFERENCES SQLite database directory
# (data/Library/MobileContainerManager) is on tmpfs instead of the 9p work
# export.
#
# Evidence so far (experiments 01-04):
#   - The user containermanagerd dies deterministically in
#     +[MCMSQLiteDB openDBWithURL:queue:error:] (the references.sqlite3 open),
#     at objc_msgSend+0x8 from openDBWithURL's error block
#     (___41+...openDBWithURL..._block_invoke+0x44), receiver ASCII data.
#   - dserver's trace shows SQLITE_IOERR_MMAP (extended errcode 0x150a) on the
#     open, i.e. SQLite's mmap I/O path fails on the 9p export.
#   - A thread-safe (CAS) allocator (experiment 04) did not change the crash,
#     so the unsynchronized bump allocator is not the cause of this crash.
#
# Hypothesis H3: SQLite cannot mmap the references DB (-shm / WAL) on 9p; the
# failed open runs MCM's error block with corrupted state and kills the daemon.
# Work tree: /tmp/opencode/simuweb-cmmin.1 (original mallocshim, racy bump).
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-cmmin.1
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-05.log
OUT=$EXP/run-05.out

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
export LIVE_CM_TMPFS=db
export LIVE_CONSOLE=/dev/shm/live-console.log
export LIVE_CACHE_IMG="$PWD/.simuweb-x86/unkernel/cache.img"
export LIVE_BOOT_SCRIPT=/Volumes/SystemRoot/work/run-launchd-boot-min.sh
export LIVE_LOG="$LOG"

exec bash scripts/run-live-node.sh
