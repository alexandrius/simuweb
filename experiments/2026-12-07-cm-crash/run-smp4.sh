#!/usr/bin/env bash
# 4-vCPU SMP warm checkpoint capture: same clean cold boot as run-283, on the
# SMP-capable unkernel worker stack with LIVE_CPUS=4.
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/tmp/opencode/iosruntime/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-smp4

rm -rf "$WORK/sb-snap" "$WORK/simfb.ring" "$WORK/display-ready" "$WORK/.springboard-loaded" "$WORK/do-home-final-go" "$WORK/do-kill-icons"
if [ ! -s /tmp/opencode/metal-host/Metal ]; then
  echo "missing /tmp/opencode/metal-host/Metal" >&2; exit 1
fi
rm -f "$WORK"/loadspringboard.log "$WORK"/containermanagerd.stderr.*.log "$WORK"/containermanagerd_system.stderr.*.log \
      "$WORK"/lsd.stderr.*.log "$WORK"/installd.stderr.*.log \
      "$WORK"/springboard.stderr.*.log "$WORK"/simuweb-full.71/springboard.stderr.*.log \
      "$WORK"/com.apple.accountsd.log "$WORK"/gpu/a64/mtlvk.log "$WORK"/gpu/a64/mtlvk-start.log "$WORK"/launchd-full.log "$WORK"/mtlcompiler.log

export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=4
export LIVE_MEM=4096
export LIVE_LS_TMPFS=1
export LIVE_RT_HIDE=1
export LIVE_CM_TMPFS=all
export LIVE_SECS=86400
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
export LIVE_CACHE_IMG=/tmp/opencode/cache-smp4.img
export LIVE_CACHE_RW=1
export LIVE_CACHE_PATCH=1
export LIVE_LOG=/tmp/opencode/warm-snapshot-smp4-live.log
export LIVE_SNAPSHOT_SAVE=/tmp/opencode/warm-home-snapshot-smp4.snap
export LIVE_SNAPSHOT_TRIGGER=/tmp/opencode/warm-snapshot-trigger-smp4
export LIVE_SNAPSHOT_COMMIT_MS=600000
export LIVE_KERNEL_WORKER=1

exec bash scripts/run-live-node.sh
