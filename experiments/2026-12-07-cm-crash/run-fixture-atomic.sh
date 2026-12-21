#!/usr/bin/env bash
# Fixture regression check after the 2026-12-08 harness changes.
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
WORK=/tmp/opencode/simuweb-full.4
LOG=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash/run-fixture-atomic.log
rm -f "$WORK/simfb.ring" "$WORK/app-frames"
export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK="$WORK"
export LIVE_CPUS=1
export LIVE_SECS=180
export LIVE_HOLD=0
export LIVE_APP=/Volumes/SystemRoot/work/SoftLoopFixture.app/SimuWebLoop
export LIVE_APP_FRAMES=900
export LIVE_BOOT_SCRIPT=/Volumes/SystemRoot/work/run-app-simenv.sh
export LIVE_TRACE_FAULTS=1
export LIVE_LOG="$LOG"
exec bash scripts/run-live-node.sh
