#!/usr/bin/env bash
# Fetch the prebuilt QEMU/WASM AArch64 demo runtime used by SimuWeb Stage 1.
#
# Source: https://github.com/ktock/qemu-wasm-demo (images/raspi3ap)
# The artifacts are not built by this repository. They are pinned by SHA-256
# so a compromised or silently updated demo page cannot change what we run.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/public/qemu"
BASE="https://ktock.github.io/qemu-wasm-demo/images/raspi3ap"

mkdir -p "$DEST"

sha256() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

while read -r name expected; do
  [[ -z "$name" ]] && continue
  target="$DEST/$name"

  if [[ -f "$target" ]] && [[ "$(sha256 "$target")" == "$expected" ]]; then
    printf '  ok       %s\n' "$name"
    continue
  fi

  printf '  download %s\n' "$name"
  tmp="$target.part"
  curl -fL --retry 3 --retry-delay 2 --progress-bar -o "$tmp" "$BASE/$name"
  actual="$(sha256 "$tmp")"
  if [[ "$actual" != "$expected" ]]; then
    rm -f "$tmp"
    printf 'checksum mismatch for %s\n  expected %s\n  actual   %s\n' "$name" "$expected" "$actual" >&2
    exit 1
  fi
  mv "$tmp" "$target"
done <<'EOF'
out.js 88997f526b8ddd53a8c5da9b3ecab052851175e532f89ecb5425aa00e494d7a6
qemu-system-aarch64.wasm b37148882e0b7e6d3ca93072439f5680069c303cbb0ee5b6901b9beb395cde42
qemu-system-aarch64.worker.js 0fe5449bd103bcac7ba9a5adc6a8eb5357d2d260522529dbe90ba95bdca910c2
qemu-system-aarch64.data 05d911da1501810b8a55813e04e8464534113a533a88209343cb6a6d99f9a52e
load.js 640331eab4a3ed289ffd9cb08e37e4be9f803b4f9e83a5f5911c327bb4dbb278
EOF

printf '\nQEMU/WASM demo assets are ready in %s\n' "$DEST"
printf 'Total: %s\n' "$(du -sh "$DEST" | awk '{print $1}')"
