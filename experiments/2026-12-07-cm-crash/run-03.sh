#!/usr/bin/env bash
# Experiment 03: minimal launchd stack that still reproduces the container
# request path: system containermanagerd + user containermanagerd + lsd +
# cfprefsd + notifyd. No backboardd, metalhostd, iconservices, runningboardd,
# installd, configd or SpringBoard, so the single emulated CPU is not
# saturated by unrelated xpcproxy execs.
#
# Work tree: /tmp/opencode/simuweb-cmmin.1
#   device-a64/LaunchDaemons-min/        (system jobs; bootstrap Paths points here)
#   device-a64/data/var/run/launchd_bootstrap_min.plist
#   run-launchd-boot-min.sh
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-cmmin.1
EXP=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash
LOG=$EXP/run-03.log
OUT=$EXP/run-03.out

rm -rf "$WORK/sb-snap" "$WORK/simfb.ring" "$WORK/display-ready"
rm -f "$WORK"/containermanagerd.stderr.*.log "$WORK"/lsd.stderr.*.log \
      "$WORK"/springboard.stderr.*.log "$WORK"/cmmin-loaduser.log

export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=1
export LIVE_SECS=720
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
