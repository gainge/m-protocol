#!/usr/bin/env bash
# Validate Go changes for m-protocol.
#
# Runs five stages:
#   0. make gen                                (YAML → embedded JSON; required
#                                               before any go vet/build because
#                                               internal/{memmap,lookups}/embed.go
#                                               //go:embed default.json files
#                                               that mapgen produces)
#   1. go vet ./...
#   2. go build ./...                          (Linux: exercises stub_other.go)
#   3. GOOS=windows GOARCH=amd64 go build ...  (compiles real windows.go)
#   4. go test ./...                           (Linux test suite)
#
# Bare `go build ./...` on WSL/Linux only validates the stub side of
# internal/osmem; without stage 3 the //go:build windows file in that package
# is never compiled, so syntax/type errors slip through until `make windows`.
# This stage-3 cross-compile is the single biggest source of "worked on Linux,
# blew up on the next `make windows`" regressions in this build-tag layout.
#
# gofmt is intentionally NOT a stage here: formatting is handled incrementally
# by the PostToolUse gofmt hook (scripts/lint-file.sh), so a blanket gofmt gate
# would only fail on pre-existing unformatted files nobody touched this change.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; rm -f "$REPO_ROOT/m-protocold"' EXIT

echo "[0/4] make gen (YAML → embedded JSON)"
make gen

echo "[1/4] go vet ./..."
go vet ./...

echo "[2/4] go build ./... (linux, stub osmem)"
go build ./...

echo "[3/4] GOOS=windows GOARCH=amd64 go build ./cmd/m-protocold (real osmem)"
GOOS=windows GOARCH=amd64 go build -o "$TMP/mp-validate.exe" ./cmd/m-protocold

echo "[4/4] go test ./... (linux test suite)"
go test ./...

echo "validation OK"
