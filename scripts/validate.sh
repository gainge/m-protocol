#!/usr/bin/env bash
# Validate Go changes for m-protocol.
#
# Runs four stages:
#   0. make gen                                (YAML → embedded JSON; required
#                                               before any go vet/build because
#                                               internal/{memmap,lookups}/embed.go
#                                               //go:embed default.json files
#                                               that mapgen produces)
#   1. go vet ./...
#   2. go build ./...                          (Linux: exercises stub_other.go)
#   3. GOOS=windows GOARCH=amd64 go build ...  (compiles real windows.go)
#
# Bare `go build ./...` on WSL/Linux only validates the stub side of
# internal/osmem; without stage 3 the //go:build windows file in that package
# is never compiled, so syntax/type errors slip through until `make windows`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; rm -f "$REPO_ROOT/m-protocold"' EXIT

echo "[0/3] make gen (YAML → embedded JSON)"
make gen

echo "[1/3] go vet ./..."
go vet ./...

echo "[2/3] go build ./... (linux, stub osmem)"
go build ./...

echo "[3/3] GOOS=windows GOARCH=amd64 go build ./cmd/m-protocold (real osmem)"
GOOS=windows GOARCH=amd64 go build -o "$TMP/mp-validate.exe" ./cmd/m-protocold

echo "validation OK"
