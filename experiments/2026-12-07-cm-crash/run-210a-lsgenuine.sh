#!/usr/bin/env bash
# Experiment 210a (isolated): test the genuine booted iPhone 17 simulator LaunchServices
# store (device 928F1C1E, Dec 13) on the honest seeded path (no SKIP_SEED/SERVE_DB,
# LS_DEFAULT_DOMAIN=1 so lsd reads the unprefixed store) with loadspringboard StartInterval=120.
#
# Experiment 24 showed the recreate commands are all delivered and answered
# (user containermanagerd init/exec/exec-end matched for every lsd send), at a
# rate of roughly 5-7 bundles/minute early in the scan. The previous "stall"
# is therefore more likely a slow LaunchServices rebuild scan than a lost XPC
# reply. This run gives the scan enough wall time to finish and adds
# icl-timing.dylib to lsd to measure where each bundle's time goes.
#
# Config otherwise identical to experiment 10/11/24: atomic allocator, gated
# ls-container (genuine LS path), installd present, MCM references DB on tmpfs,
# CoreTelephony "no CommCenter" patch, display up.
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/tmp/opencode/iosruntime/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-ls.1
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-210a.log
OUT=$EXP/run-210a.out

rm -rf "$WORK/sb-snap" "$WORK/simfb.ring" "$WORK/display-ready" "$WORK/.springboard-loaded" "$WORK/.kill-sb-once"
rm -f "$WORK"/loadspringboard.log "$WORK"/containermanagerd.stderr.*.log "$WORK"/containermanagerd_system.stderr.*.log \
      "$WORK"/lsd.stderr.*.log "$WORK"/installd.stderr.*.log \
      "$WORK"/springboard.stderr.*.log \
      "$WORK"/com.apple.accountsd.log "$WORK"/gpu/a64/mtlvk.log "$WORK"/gpu/a64/mtlvk-start.log "$WORK"/launchd-full.log "$WORK"/mtlcompiler.log

export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=1
export LIVE_MEM=4096
export LIVE_LS_TMPFS=1
export LIVE_CM_TMPFS=all
export LIVE_SECS=1800
export LIVE_DISPLAY_WAIT_SECS=600
export LIVE_HOLD=0
export LIVE_WATCH=1
export LIVE_WATCH_SECS=15
export LIVE_DIAG=0
export LIVE_MTLVK_TEST=1
export LIVE_TRACE_FAULTS=0
export LIVE_CORE=1
export LIVE_DSERVER_LOG=""
export LIVE_DSERVER_LEVEL=Error
export LIVE_MTLVK_SERVER=1
export LIVE_STAGE_GPUCOMPILER=1
export LIVE_CONSOLE=/dev/shm/live-console.log
export LIVE_CACHE_IMG=/tmp/opencode/cache-ls210.img
export LIVE_CACHE_RW=1
export LIVE_CACHE_PATCH=1
export LIVE_LOG="$LOG"

exec bash scripts/run-live-node.sh
