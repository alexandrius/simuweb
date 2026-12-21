#!/usr/bin/env bash
# String-construction probe for the BaseBoard metadata crash (no launchd).
set -euo pipefail
cd /Users/alex/Development/SimuWeb
RT="/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.R0TE6Z/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot"
export SIMUWEB_RUNTIME_ROOT="$RT"
export LIVE_WORK=/tmp/opencode/simuweb-cmmin.1
export LIVE_CPUS=1
export LIVE_SECS=180
export LIVE_HOLD=0
export LIVE_BOOT_SCRIPT=/Volumes/SystemRoot/work/run-probe.sh
export LIVE_LOG=/Users/alex/Development/SimuWeb/experiments/2026-12-07-cm-crash/run-probe.log
exec bash scripts/run-live-node.sh
