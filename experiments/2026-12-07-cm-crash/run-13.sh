#!/usr/bin/env bash
# Experiment 12: break the post-launch LaunchServices wait.
#
# Experiment 11's all-thread dump proved the shape:
#   SpringBoard main: applicationDidFinishLaunching -> FBSApplicationLibrary
#     _load -> LSApplicationWorkspace addObserver -> DMFSupport
#     reloadAllPolicies -> _LSContextInitCommon+0x100 -> lock(gSessionLock)
#   lsd seeding (tid 3996): _LSServer_LSEnumerateAndRegisterAllBundles ->
#     MILaunchServicesDatabaseGatherer -> dataContainersCreatingIfNeeded ->
#     MIMCMContainer -> container_xpc_send_sync_message
#     (sync XPC to containermanagerd, never replies)
#   lsd server-store (tid 4005): __LSDatabaseWaitForSeeding -> waits for
#     _seedingInFlightCount to reach 0 (it is 2)
#   gSessionLock is held by the thread in __LSCopyServerStore waiting on lsd.
#
# One variable vs experiment 11: the whole Containers tree is on tmpfs, so the
# CM's container creation (plugin/app-extension data containers) does not go
# through 9p metadata writes.
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-full.5
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-13.log
OUT=$EXP/run-13.out

rm -rf "$WORK/sb-snap" "$WORK/simfb.ring" "$WORK/display-ready" "$WORK/.springboard-loaded"
rm -f "$WORK"/containermanagerd.stderr.*.log "$WORK"/lsd.stderr.*.log \
      "$WORK"/springboard.stderr.*.log "$WORK"/launchd-full.log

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
export LIVE_CM_TMPFS=all
export LIVE_CONSOLE=/dev/shm/live-console.log
export LIVE_CACHE_IMG="$PWD/.simuweb-x86/unkernel/cache.img"
export LIVE_LOG="$LOG"

exec bash scripts/run-live-node.sh
