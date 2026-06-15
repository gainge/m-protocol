#!/usr/bin/env bash
# PostToolUse(Edit|Write) lint hook. Reads the hook JSON on stdin, pulls the
# edited file path, and applies per-language correctness checks:
#
#   *.go            gofmt -w   — format-on-save, silent, never blocks. Touching
#                                only edited files gradually cleans the tree
#                                without the big-bang reformat a blanket gofmt
#                                gate would force.
#   web/**/*.js     node --check — syntax check. Exits 2 (blocking) on failure
#                                so the agent fixes the syntax error inline
#                                instead of discovering it at runtime.
#
# Anything else is a no-op. gofmt/node absence is tolerated silently so the hook
# never wedges an environment that lacks them.
set -uo pipefail

f="$(jq -r '.tool_input.file_path // empty')"
[[ -z "$f" || ! -f "$f" ]] && exit 0

case "$f" in
  *.go)
    command -v gofmt >/dev/null 2>&1 && gofmt -w "$f" 2>/dev/null
    exit 0
    ;;
  */web/*.js|web/*.js)
    command -v node >/dev/null 2>&1 || exit 0
    if ! out="$(node --check "$f" 2>&1)"; then
      echo "node --check failed for $f:" >&2
      echo "$out" >&2
      exit 2
    fi
    exit 0
    ;;
esac
exit 0
