#!/usr/bin/env bash
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK=/tmp/opencode/simuweb-full.5
export LIVE_CPUS=1
export LIVE_SECS=120
export LIVE_HOLD=0
export LIVE_BOOT_SCRIPT=/Volumes/SystemRoot/work/run-xpcprobe.sh
export LIVE_LOG=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash/run-xpcprobe.log
exec bash scripts/run-live-node.sh
