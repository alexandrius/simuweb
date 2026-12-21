#!/usr/bin/env bash
# Experiment 06: full stack with the containermanagerd references-DB fix.
#
# Control: run 15 of lab /tmp/simuweb-shellfor.141428 (same full stack):
#   user containermanagerd crash-looped (6x), lsd never finished LS seeding,
#   SpringBoard raised "Got nil for _systemAppInfo".
#
# One causal variable: the references SQLite DB directory is on tmpfs
# (scripts/run-live-node.mjs cmMountDB), because SQLite's mmap I/O fails on the
# 9p export (SQLITE_IOERR_MMAP 0x150a) and MCM's error path SIGSEGVs the daemon.
#
# Acceptance for this run:
#   - user containermanagerd stays alive (0 "exited due to SIGSEGV");
#   - lsd no longer blocks in _container_xpc_send_sync_message/DB seeding;
#   - SpringBoard gets a non-nil _systemAppInfo (no "Got nil" exception);
#   - watch the next wall (BaseBoard +[BSAbstractDefaultDomain initialize]).
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-full.1
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-06.log
OUT=$EXP/run-06.out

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
