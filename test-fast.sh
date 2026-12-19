#!/usr/bin/env bash
# Fast local check: runs every test, returns its exit code.
# Test files are named explicitly: `node --test test/` fails on Node 22 (a directory is read as a module).
# 0 tests executed is a failure, whatever the exit code of node.
cd "$(dirname "$0")" || exit 2
out="$(mktemp)" || exit 2
trap 'rm -f "$out"' EXIT
files=(test/*.test.cjs)
[ -e "${files[0]}" ] || { echo "test-fast: no test file found in test/" >&2; exit 1; }
node --test --test-reporter=tap "${files[@]}" 2>&1 | tee "$out"
rc=${PIPESTATUS[0]}
[ "$rc" -eq 0 ] || exit "$rc"
awk '/^# pass [0-9]+/ { if ($3 > 0) ok = 1 } END { exit !ok }' "$out" || { echo "test-fast: 0 tests executed" >&2; exit 1; }
