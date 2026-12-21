#!/usr/bin/env bash
# Experiment 281: warm VM checkpoint capture at live Home Screen (pump39 + LIVE_SNAPSHOT_SAVE); trigger after ring content advancing; saves encoded unkernel snapshot + disk sidecar.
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
WORK=/tmp/opencode/simuweb-full.70
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-281.log
OUT=$EXP/run-281.out

rm -rf "$WORK/sb-snap" "$WORK/simfb.ring" "$WORK/display-ready" "$WORK/.springboard-loaded"
# Metal.framework is cache-only on disk; run-live-node.mjs serves this extracted
# image through its nodeFs /runtime overlay so launchd_sim sees the framework
# executable from boot and registers MTLCompilerService.xpc.
if [ ! -s /tmp/opencode/metal-host/Metal ]; then
  mkdir -p /tmp/opencode/metal-host
  if [ -s "$WORK/Metal.framework.Metal" ]; then
    cp "$WORK/Metal.framework.Metal" /tmp/opencode/metal-host/Metal
  else
    rm -rf /tmp/opencode/metal-extract
    mkdir -p /tmp/opencode/metal-extract
    ipsw dyld extract "$RT/System/Library/Caches/com.apple.dyld/dyld_sim_shared_cache_arm64" Metal -o /tmp/opencode/metal-extract >/dev/null
    cp /tmp/opencode/metal-extract/Metal /tmp/opencode/metal-host/Metal
  fi
  chmod 755 /tmp/opencode/metal-host/Metal
fi

rm -f "$WORK"/loadspringboard.log "$WORK"/containermanagerd.stderr.*.log "$WORK"/containermanagerd_system.stderr.*.log \
      "$WORK"/lsd.stderr.*.log "$WORK"/installd.stderr.*.log \
      "$WORK"/springboard.stderr.*.log \
      "$WORK"/com.apple.accountsd.log "$WORK"/gpu/a64/mtlvk.log "$WORK"/gpu/a64/mtlvk-start.log "$WORK"/launchd-full.log "$WORK"/mtlcompiler.log

export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=1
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
export LIVE_CACHE_IMG=/tmp/opencode/cache-patched.img
export LIVE_CACHE_RW=1
export LIVE_CACHE_PATCH=1
export LIVE_LOG=/tmp/opencode/warm-snapshot-save-live.log
export LIVE_SNAPSHOT_SAVE=/tmp/opencode/warm-home-snapshot.snap
export LIVE_SNAPSHOT_TRIGGER=/tmp/opencode/warm-snapshot-trigger
export LIVE_SNAPSHOT_COMMIT_MS=600000

exec bash scripts/run-live-node.sh
