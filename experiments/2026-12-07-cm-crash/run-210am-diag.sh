#!/usr/bin/env bash
# Run-210am: isolated fresh workdir .25 with new15 + 20 s SimFramebuffer +
# diagnostic skip-orb-diag (window/scene/subview hierarchy dump + multi-window
# overlay commit pump gated by /work/do-home-pump) + seed cache clone.
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/tmp/opencode/iosruntime/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-full.25
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-210am-diag.log
OUT=$EXP/run-210am-diag.out

rm -rf "$WORK/sb-snap" "$WORK/simfb.ring" "$WORK/display-ready" "$WORK/.springboard-loaded" "$WORK/do-home-pump" "$WORK/do-ui-dump"
rm -f "$WORK"/loadspringboard.log "$WORK"/containermanagerd.stderr.*.log "$WORK"/containermanagerd_system.stderr.*.log \
      "$WORK"/lsd.stderr.*.log "$WORK"/installd.stderr.*.log "$WORK"/springboard.stderr.*.log \
      "$WORK"/com.apple.accountsd.log "$WORK"/gpu/a64/mtlvk.log "$WORK"/gpu/a64/mtlvk-start.log \
      "$WORK"/launchd-full.log "$WORK"/mtlcompiler.log \
      "$WORK"/device-a64/data/var/log/*.log

export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=1
export LIVE_MEM=4096
export LIVE_LS_TMPFS=1
export LIVE_RT_HIDE=1
export LIVE_CM_TMPFS=all
export LIVE_SECS=7200
export LIVE_DISPLAY_WAIT_SECS=1800
export LIVE_HOLD=0
export LIVE_WATCH=1
export LIVE_WATCH_SECS=4
export LIVE_DIAG=0
export LIVE_MTLVK_TEST=1
export LIVE_TRACE_FAULTS=0
export LIVE_CORE=1
export LIVE_DSERVER_LOG=""
export LIVE_DSERVER_LEVEL=Error
export LIVE_MTLVK_SERVER=1
export LIVE_STAGE_GPUCOMPILER=1
export LIVE_CONSOLE=/dev/shm/live-console.log
export LIVE_CACHE_IMG=/tmp/opencode/cache-full25.img
export LIVE_CACHE_RW=1
export LIVE_CACHE_PATCH=1
export LIVE_LOG="$LOG"

exec /tmp/opencode/runner-ds -A scripts/live-node-a.mjs
