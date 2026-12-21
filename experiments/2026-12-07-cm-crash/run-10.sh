#!/usr/bin/env bash
# Experiment 10: full stack, one variable vs experiment 09: the thread-safe
# (CAS) bump allocator replaces the unsynchronized global bump pointer.
#
# Evidence for the hypothesis: experiment 09's SpringBoard crash released an
# object at 0x3002923e30 whose "isa" was the ASCII text "data-acc". A
# single-threaded probe (run-probe.log) shows +[NSString
# bs_stringWithUTF8String:] is correct and that a copied short string stores
# its characters inline at object+0x10. The crash address is therefore another
# object's character storage, i.e. two live blocks overlap.
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-full.4
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-10.log
OUT=$EXP/run-10.out

ls -la "$WORK/device-a64/data/var/db/lsd" > "$EXP/run-10-lsd-before.txt" 2>&1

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
