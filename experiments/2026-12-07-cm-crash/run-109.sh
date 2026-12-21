#!/usr/bin/env bash
# Experiment 92: fast Metal compile probe (mini tree, no SpringBoard).
#
# Reproduces SpringBoard's runtime shader compilation without a 40-minute
# boot: launchd_sim + cfprefsd/notifyd + metalhostd + MTLCompilerService +
# MtlProbe (public Metal API: newLibraryWithSource: + pipelines + dispatch).
# The compiler service's stdio goes through a wrapper, and dump-live-tasks.sh
# preserves the full dserver fault log (signals, pc, fault-map).
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-cmmin.1
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-109.log
OUT=$EXP/run-109.out

rm -rf "$WORK/sb-snap" "$WORK/simfb.ring"
rm -f "$WORK"/mtlprobe.log "$WORK"/stall-dump.txt "$WORK"/mtlcompiler.log "$WORK"/dserver-full.log \
      "$WORK"/dserver-faults.log "$WORK"/lsd.stderr.*.log \
      "$WORK"/containermanagerd*.stderr.*.log "$WORK"/cmmin-loaduser.log
chmod +x "$WORK/mtlcompiler-wrap.sh"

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
export LIVE_MTLVK_SERVER=1
export LIVE_STAGE_GPUCOMPILER=1
export LIVE_FRAMEWORK_STUBS=1
export LIVE_CONSOLE=/dev/shm/live-console.log
export LIVE_CACHE_IMG="$PWD/.simuweb-x86/unkernel/cache.img"
export LIVE_BOOT_SCRIPT=/Volumes/SystemRoot/work/run-launchd-boot-min.sh
export LIVE_LOG="$LOG"

exec bash scripts/run-live-node.sh
