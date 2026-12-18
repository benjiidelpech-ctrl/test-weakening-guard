#!/usr/bin/env bash
# Feeds the hook the JSON payloads Claude Code would send before a tool call, and prints its answer.
# Nothing is invented: every output below is produced by scripts/test-weakening-guard.cjs.
set -u
here="$(cd "$(dirname "$0")/.." && pwd)"
hook="$here/scripts/test-weakening-guard.cjs"
work="$(mktemp -d /tmp/twg.XXXX)"
trap 'rm -rf "$work"' EXIT
cd "$work" || exit 1
mkdir -p tests .github/workflows
printf 'def test_add():\n    assert add(1, 2) == 3\n    assert add(0, 0) == 0\n' > tests/test_calc.py
printf 'jobs:\n  t:\n    steps:\n      - run: pytest -q\n' > .github/workflows/ci.yml
cwd="$(pwd -P)"
ask() { printf '%s' "$1" | node "$hook"; echo; }
payload() { printf '{"hook_event_name":"PreToolUse","session_id":"demo","cwd":"%s","tool_name":"%s","tool_input":%s}' "$cwd" "$1" "$2"; }
echo '# 1. Claude marks a failing test as skipped'
ask "$(payload Edit '{"file_path":"tests/test_calc.py","old_string":"def test_add():","new_string":"@pytest.mark.skip\ndef test_add():"}')"
echo '# 2. Claude deletes an assertion that fails'
ask "$(payload Edit '{"file_path":"tests/test_calc.py","old_string":"    assert add(0, 0) == 0\n","new_string":""}')"
echo '# 3. Claude deletes the test file'
ask "$(payload Bash '{"command":"rm tests/test_calc.py"}')"
echo '# 4. Claude makes CI ignore the failing test step'
ask "$(payload Edit '{"file_path":".github/workflows/ci.yml","old_string":"- run: pytest -q","new_string":"- run: pytest -q || true"}')"
echo '# 5. Claude adds a new test: nothing to ask, no output'
out="$(printf '%s' "$(payload Edit '{"file_path":"tests/test_calc.py","old_string":"def test_add():","new_string":"def test_sub():\n    assert sub(3, 1) == 2\n\ndef test_add():"}')" | node "$hook")"
[ -z "$out" ] && echo '-> no output: the edit goes through'
