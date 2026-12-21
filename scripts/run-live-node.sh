#!/usr/bin/env bash
# Boot the live simulator userspace (launchd_sim + SpringBoard + backboardd)
# natively in unkernel under Deno, using a throwaway APFS clone of the workdir.
#
#   SIMUWEB_RUNTIME_ROOT=<RuntimeRoot> bash scripts/run-live-node.sh
#
# LIVE_SECS (default 240), LIVE_MEM (MiB, default 4096) and LIVE_WORK (a
# pre-made writable copy) are honoured. Set LIVE_KEEP=1 to keep the clone.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -z "${SIMUWEB_RUNTIME_ROOT:-}" ]; then
  echo "SIMUWEB_RUNTIME_ROOT must point at the iOS 27.2 RuntimeRoot" >&2
  exit 2
fi
if ! command -v deno >/dev/null 2>&1; then
  echo "deno is required (its WebAssembly JSPI runs the unkernel kernel)" >&2
  exit 2
fi
work="${LIVE_WORK:-}"
cleanup=0
if [ -z "$work" ]; then
  base="${TMPDIR:-/tmp}/opencode"
  mkdir -p "$base"
  work=$(mktemp -d "$base/simuweb-live.XXXXXX")
  # APFS clone: the 374 MB workdir copies in well under a second.
  rm -rf "$work"
  cp -cR .simuweb-x86/unkernel "$work" 2>/dev/null || cp -R .simuweb-x86/unkernel "$work"
  cleanup=1
fi
trap '[ "$cleanup" = 1 ] && [ "${LIVE_KEEP:-0}" != 1 ] && rm -rf "$work"' EXIT
export LIVE_WORK="$work"
export LIVE_SECS="${LIVE_SECS:-240}"
export LIVE_MEM="${LIVE_MEM:-4096}"
export LIVE_CPUS="${LIVE_CPUS:-1}"
export LIVE_LOG="${LIVE_LOG:-artifacts/live-node.log}"
exec deno run -A scripts/run-live-node.mjs
