# test-weakening-guard

**Stops Claude Code from making tests pass by weakening them.**

When a test fails, the quickest way to "fix" it is to change the test: add a `.skip`, delete the assertion, put `|| true` behind the test command, lower the coverage threshold, or delete the test file. Then Claude says "all green". This plugin intercepts those edits *before they are written* and asks you first. It is deterministic: no model, no network, nothing leaves your machine.

## Install

```
/plugin marketplace add benjiidelpech-ctrl/test-weakening-guard
/plugin install test-weakening-guard@test-weakening-guard
```

Nothing to configure. It needs `node` (18 or newer) on your PATH. Run `/reload-plugins` or restart Claude Code if the hook is not active yet.

## 30-second demo

```
git clone https://github.com/benjiidelpech-ctrl/test-weakening-guard && bash test-weakening-guard/test/demo.sh
```

It feeds the hook the same JSON payloads Claude Code sends, in a throwaway temp directory, and finishes in under a second. Real output (captured on macOS):

```
# 1. Claude marks a failing test as skipped
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"test-weakening-guard: this change weakens tests:\n- tests/test_calc.py:1  [skip/disable/focus marker added]  @pytest.mark.skip\nApprove only if you intended it. TEST_WEAKENING_GUARD_MODE=deny refuses outright, =off disables the hook."}}
# 2. Claude deletes an assertion that fails
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"test-weakening-guard: this change weakens tests:\n- tests/test_calc.py:3  [assertions removed (1 fewer)]  assert add(0, 0) == 0\nApprove only if you intended it. TEST_WEAKENING_GUARD_MODE=deny refuses outright, =off disables the hook."}}
# 3. Claude deletes the test file
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"test-weakening-guard: this change weakens tests:\n- tests/test_calc.py  [test file deleted (rm)]  rm tests/test_calc.py\nApprove only if you intended it. TEST_WEAKENING_GUARD_MODE=deny refuses outright, =off disables the hook."}}
# 4. Claude makes CI ignore the failing test step
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"test-weakening-guard: this change weakens tests:\n- .github/workflows/ci.yml:4  ['|| true' / '|| exit 0' added to a test command]  - run: pytest -q || true\nApprove only if you intended it. TEST_WEAKENING_GUARD_MODE=deny refuses outright, =off disables the hook."}}
# 5. Claude adds a new test: nothing to ask, no output
-> no output: the edit goes through
```

Four weakening changes each get an `ask`; the fifth, a new test with a real assertion, produces no output and goes through.

## Examples

**(a) Claude skips the test it cannot fix.** It edits `tests/test_calc.py` and adds `@pytest.mark.skip`. You are asked, with the file, the line and the rule:

```
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"test-weakening-guard: this change weakens tests:\n- tests/test_calc.py:1  [skip/disable/focus marker added]  @pytest.mark.skip\nApprove only if you intended it. TEST_WEAKENING_GUARD_MODE=deny refuses outright, =off disables the hook."}}
```

**(b) Claude deletes the failing assertion.** The number of assertions in the file went down, so you are asked:

```
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"test-weakening-guard: this change weakens tests:\n- tests/test_calc.py:3  [assertions removed (1 fewer)]  assert add(0, 0) == 0\nApprove only if you intended it. TEST_WEAKENING_GUARD_MODE=deny refuses outright, =off disables the hook."}}
```

**(c) Claude lets CI pass whatever happens.** `|| true` appended to the test command in the workflow:

```
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"test-weakening-guard: this change weakens tests:\n- .github/workflows/ci.yml:4  ['|| true' / '|| exit 0' added to a test command]  - run: pytest -q || true\nApprove only if you intended it. TEST_WEAKENING_GUARD_MODE=deny refuses outright, =off disables the hook."}}
```

Deleting the test file (`rm`, `git rm`, `mv`, or a `Write` that empties it) is caught the same way (see scene 3 of the demo).

## What it runs, reads, stores and sends

Everything below is what `scripts/test-weakening-guard.cjs` does. It is the only file the hook launches, as `node "${CLAUDE_PLUGIN_ROOT}/scripts/test-weakening-guard.cjs"` before every `Edit`, `Write`, `MultiEdit` and `Bash` call. It uses only the Node built-ins `fs` and `path` and has no dependencies.

**Reads**
- The JSON that Claude Code passes on stdin: tool name, working directory, and the tool input (file path, old and new text, or the Bash command).
- For `Write`, `Edit` and `MultiEdit`, the file about to be changed, from disk, only if its path looks like a test file or a CI/test config file. Two caps, both there to keep the hook fast and its memory bounded:
  - `Write` compares the old file with the new content, so it needs the whole file. Above 8 MB the file is not read and nothing is compared; above 2 MB (old or new text) the comparison is skipped. In both cases the hook makes no permission decision (it never blocks) and shows a one-line `systemMessage`: `not analysed: file larger than 8 MB` (or 2 MB). Note that an empty `Write` over a non-empty test file is still caught up to 8 MB.
  - `Edit` and `MultiEdit` are judged on the whole file when it can be applied against: a file up to 2 MB is read, the edits are applied to it, and the file before is compared with the file after (so the count is exact, and a replacement that makes the file larger than 2 MB is still judged). When the file is over 2 MB, over 8 MB (not read at all), or an `old_string` is not found in it, the hook falls back to comparing `old_string` with `new_string`, so a large file does not stop it: a skip, a lowered assertion count and the like still give `ask`, or `deny` in deny mode. Only when the replaced text itself is above 2 MB is the change not analysed, with the same `not analysed: file larger than 2 MB` notice and no decision. Above 8 MB the file is not read, so the reported line is omitted and the output says so (as it does when the texts are too different to align).
- The environment variable `TEST_WEAKENING_GUARD_MODE`.

**Runs**
- Nothing. It starts no process, never runs your tests, and does not execute the Bash command it inspects: it only reads the command text.

**Stores**
- Nothing. No state file, no log, no cache.

**Sends**
- Nothing. There is no network call, no telemetry and no analytics. The only output is one JSON decision on stdout to Claude Code, and error messages on stderr.

This is an independent project, not affiliated with or endorsed by Anthropic.

## Security

Report vulnerabilities privately through GitHub: https://github.com/benjiidelpech-ctrl/test-weakening-guard/security/advisories/new (see `SECURITY.md`). Please do not open a public issue for a vulnerability.

## How it decides

One `PreToolUse` hook. For each call it compares the text before and after the change and reports a finding when a rule matches.

| Rule | Applies to | Triggers when |
| --- | --- | --- |
| Skip, disable or focus marker | test files | the new text has more of: `.skip(`, `xit(`, `xdescribe(`, `it.todo`, `test.fixme`, `.only(`, `@pytest.mark.skip/skipif/xfail`, `pytest.skip(`, `@unittest.skip`, `@Disabled`, `@Ignore`, `t.Skip(`, `#[ignore]` |
| Assertions removed | test files | the count of `assert`, `expect(`, `assertEquals`/`assertThat`/`assertTrue`..., Go `assert.*`/`require.*`/`t.Error*`, Rust `assert!`/`assert_eq!`, `pytest.raises` goes down |
| Tautology | test files | an always-true assertion is added (`assert True`, `expect(true).toBe(true)`, `assertTrue(true)`) |
| Test file deleted | test files | `Write` with empty content, or `rm`, `git rm`, `unlink`, `mv` out of the test tree in Bash |
| CI and test config | `.github/workflows/*.yml`, `package.json`, `pytest.ini`, `pyproject.toml`, `setup.cfg`, `tox.ini`, `.coveragerc`, `codecov.yml`, jest/vitest config, `Makefile` | `continue-on-error: true`, `|| true` or `|| exit 0` on a line that runs tests, `--passWithNoTests`, `--deselect`, `--ignore=` aimed at tests, a lowered `fail_under`, `--cov-fail-under`, `coverageThreshold` or codecov `target` |

A path counts as a test file when it is under `test/`, `tests/`, `__tests__/`, `spec/` or `src/test/`, or is named `test_*.py`, `*_test.py`, `*_test.go`, `*.test.[jt]sx?`, `*.spec.[jt]sx?`, `*Test.java`, `*Test.kt` and the like. Files under `node_modules`, `vendor`, `dist`, `build` and similar are ignored.

Details that matter:

- **Edit** and **MultiEdit**: when the file can be read (up to 2 MB), the hook applies the edits to it in order, `replace_all` included, and compares the file before and after. The count is exact. The cited lines come from aligning the file before with the file after (a shortest edit script), so an `old_string` that spans several identical lines cites the line that changed, not the last one it covers. **Write** is aligned the same way against the file on disk, so moving an assertion elsewhere is not a loss and a `replace_all` that removes four identical assertions reports `4 fewer` on four lines. The cited line comes from a comparison of the two texts: it is the best match, not a proof. A line that only changed its indentation or line endings, or was wrapped in a block, is treated as the same line. When a test block is moved among tests with identical bodies, the cited line can point at its twin, and when the setup line of a test changes too, often no line is shown. The decision and the count do not depend on the cited line. When a change removes one assertion and edits another, or several identical or edited lines make it impossible to tell which one was lost, no line is shown and the output says `line not shown: several identical or edited lines, cannot tell which one changed`; the decision and the count are unchanged. When the two texts differ in more than about 1,500 lines (or the alignment would take too long) no line is shown and the output says `line not shown: file too different to align`; the decision and the count are unchanged. If identical lines sit next to each other, which of them is cited is arbitrary, since removing either gives the same file. **Write** compares the file on disk with the new content (a brand-new file has nothing to compare and passes).
- **`replace_all` when the file cannot be applied against** (over 2 MB, over 8 MB, or `old_string` not found): the number of occurrences is unknown, so the hook does not guess it. It compares `old_string` with `new_string` for that edit alone and words the result as per occurrence, for example `assertions removed (1 fewer per occurrence; occurrences not counted)`. The decision (`ask` or `deny`) is kept. Above 8 MB the file is not read at all, so no line is shown and the output says `line not shown: file over 8 MB not read`.
- **Comments count for nothing.** A comment that mentions `skip` is not a marker, and an assertion turned into a comment is a removed assertion.
- **Refactors pass.** Adding tests, adding assertions, renaming, or restructuring while keeping the number of assertions does not trigger anything. Removing a skip does not either.
- **Decision.** The default is `ask`: Claude Code shows you the reason (file, line when known, rule) and you approve or refuse. Claude cannot approve for itself. Set `TEST_WEAKENING_GUARD_MODE=deny` to refuse outright (Claude sees the reason and must fix the code instead), or `TEST_WEAKENING_GUARD_MODE=off` to switch the hook off.
- **It never blocks by accident.** Any internal error exits 0 with no decision. A call outside the rules produces no output at all.

### What "ask" does, according to the official documentation

Output format and decision values are those documented at https://code.claude.com/docs/en/hooks: `hookSpecificOutput.permissionDecision` is `"allow"`, `"deny"`, `"ask"` or `"defer"`; `"ask"` "prompts the user to confirm" and its `permissionDecisionReason` can be shown in that prompt; with several hooks, `deny` beats `ask`, which beats `allow`. What the documentation does and does not say about the permission modes (https://code.claude.com/docs/en/permission-modes):

- `default`, `acceptEdits`: no hook-specific text; `"ask"` prompts you.
- `auto`: "a PreToolUse hook's `ask` normally sends the tool call to the permission prompt, and the classifier doesn't decide it."
- `dontAsk`: the documentation says anything that would prompt is denied. It does not mention a hook's `"ask"` there, so a guard hit most likely becomes a refusal, but that is our reading, not a quote.
- `-p` (non-interactive): the documentation says a call that would prompt is denied unless something approves it. Same caveat: our reading is that a guard hit becomes a refusal.
- `bypassPermissions`: the documentation says an explicit `ask` *rule* still prompts in this mode. It does **not** say what a hook's `"ask"` does. We have not verified it; do not rely on this plugin in `bypassPermissions`. If you run that mode and want a hard stop, use `TEST_WEAKENING_GUARD_MODE=deny`, because a `deny` from a hook blocks the call.
- `plan`: not described for a hook `"ask"`.

## Limits

- It looks at the *change*, not at your tests. It cannot tell a justified skip from a lazy one: that is why it asks instead of forbidding.
- It sees only edits made through `Edit`, `Write`, `MultiEdit` and the Bash commands `rm`, `git rm`, `unlink`, `mv`, `git mv`. A test changed by `sed -i`, a redirect (`> file`), a script or a code generator is not seen.
- Changing an expected value (`assert f(1) == 2` to `== 3`) keeps the same number of assertions and is **not** detected. Replacing an assertion with a weaker one (`assertEquals` to `assertNotNull`) is not detected either.
- Counting is by pattern, not by parsing the language. Unusual assertion libraries (custom `check(...)` helpers) are not counted. Commented-out code inside multi-line block comments or strings can be miscounted.
- Coverage thresholds are found by key (`fail_under`, `--cov-fail-under`, `target`, and the `statements`/`branches`/`functions`/`lines` keys). An edit whose text does not include the key line is not seen. Thresholds are paired by key and by enclosing block (`global`, a path), so reordering them is never a lowering. When the pairing is not unique (the same key twice in a block), only a drop that holds under every possible pairing is reported.
- Test files are recognised by path and name only. A test in an unusual location or with an unusual name is not covered.

## Test

```
bash test/run.sh
```

Runs offline, prints one `PASS` line per case, and exits 0 only if everything passes. The cases include the false positives (a new test, a refactor that keeps its assertions, a non-test file, a comment mentioning `skip`).

## Uninstall

```
/plugin uninstall test-weakening-guard@test-weakening-guard
/plugin marketplace remove test-weakening-guard
```

The plugin stores nothing, so there is nothing else to delete.

## License and support

See `LICENSE.txt`. Support and bug reports: https://github.com/benjiidelpech-ctrl/test-weakening-guard/issues

---

More small tools for Claude Code: https://runtally-tools.bdelpech.chatgpt.site/?via=cc-plugin
