#!/usr/bin/env bash
# Build the m-protocold Windows executable.
#
# Wraps `make windows` so the canonical build (including the `gen` prereq
# that runs tools/mapgen to produce internal/{memmap,lookups}/default.json
# from maps/*.yaml) always runs. See CLAUDE.md "Map embedding contract".
#
# Output: bin/m-protocold.exe (relative to repo root).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

echo "[build] make windows"
make windows

OUT="bin/m-protocold.exe"
if [[ ! -f "$OUT" ]]; then
  echo "[build] expected $OUT to exist after make windows" >&2
  exit 1
fi

echo "[build] OK -> $REPO_ROOT/$OUT"
ls -lh "$OUT"
