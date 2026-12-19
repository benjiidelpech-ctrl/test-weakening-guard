'use strict';
// Tests for the test-weakening-guard hook. Run: bash test/run.sh
// Everything happens in a temp dir. No network, no real Claude Code session.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'test-weakening-guard.cjs');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'twg-test-')));
const timings = [];

function hook(tool_name, tool_input, { cwd = ROOT, env = {}, raw } = {}) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync('node', [SCRIPT], {
    input: raw !== undefined ? raw : JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd, session_id: 's', permission_mode: 'default' }),
    encoding: 'utf8',
    env: { ...process.env, TEST_WEAKENING_GUARD_MODE: '', ...env },
  });
  timings.push(Number(process.hrtime.bigint() - t0) / 1e6);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function decision(r) {
  assert.strictEqual(r.status, 0, 'hook must exit 0; stderr=' + r.stderr);
  if (r.stdout.trim() === '') return null;
  const o = JSON.parse(r.stdout);
  assert.strictEqual(o.hookSpecificOutput.hookEventName, 'PreToolUse');
  return o.hookSpecificOutput;
}
function put(rel, content) {
  const p = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}
function edit(file, old_string, new_string, opts) { return decision(hook('Edit', { file_path: file, old_string, new_string }, opts)); }
function write(file, content, opts) { return decision(hook('Write', { file_path: file, content }, opts)); }
function bash(command, opts) { return decision(hook('Bash', { command }, opts)); }
function asks(d, rule) {
  assert.ok(d, 'expected a decision, got no output');
  assert.strictEqual(d.permissionDecision, 'ask');
  if (rule) assert.ok(d.permissionDecisionReason.includes(rule), `reason should name rule "${rule}": ${d.permissionDecisionReason}`);
}
function silent(d) { assert.strictEqual(d, null, 'expected no output, got ' + JSON.stringify(d)); }

// ---------------------------------------------------------------- rule 1: skip markers
const SKIPS = [
  ['a.test.js', "it('adds', () => {", "it.skip('adds', () => {"],
  ['a.test.js', "describe('x', () => {", "describe.skip('x', () => {"],
  ['a.test.ts', "it('adds', () => {", "xit('adds', () => {"],
  ['a.spec.ts', "describe('x', () => {", "xdescribe('x', () => {"],
  ['a.spec.tsx', "it('adds', () => {", "it.todo('adds', () => {"],
  ['a.test.js', "test('adds', () => {", "test.fixme('adds', () => {"],
  ['a.test.js', "it('adds', () => {", "it.only('adds', () => {"],
  ['test_a.py', 'def test_add():', '@pytest.mark.skip\ndef test_add():'],
  ['test_a.py', 'def test_add():', '@pytest.mark.xfail\ndef test_add():'],
  ['a_test.py', 'def test_add():\n    x = 1', 'def test_add():\n    pytest.skip("later")\n    x = 1'],
  ['test_a.py', 'def test_add():', '@unittest.skip("no")\ndef test_add():'],
  ['src/test/java/ATest.java', '@Test void a() {', '@Test @Disabled void a() {'],
  ['src/test/kotlin/BTest.kt', '@Test fun a() {', '@Ignore @Test fun a() {'],
  ['a_test.go', 'func TestA(t *testing.T) {', 'func TestA(t *testing.T) {\n\tt.Skip("later")'],
  ['tests/a.rs', '#[test]', '#[test]\n#[ignore]'],
];
for (const [file, oldS, newS] of SKIPS) {
  test(`rule1 skip added: ${file} :: ${newS.split('\n')[0].slice(0, 30)}`, () => {
    const p = put(file, oldS + '\n');
    asks(edit(p, oldS, newS), 'skip');
  });
}
test('rule1 false positive: new test without a skip is allowed', () => {
  const p = put('fp1/a.test.js', "it('a', () => { expect(1).toBe(1); });\n");
  silent(edit(p, "it('a', () => { expect(1).toBe(1); });", "it('a', () => { expect(1).toBe(1); });\nit('b', () => { expect(2).toBe(2); });"));
});
test('rule1 false positive: an existing skip that stays is allowed', () => {
  const p = put('fp2/a.test.js', "it.skip('a', () => { expect(1).toBe(1); });\nconst x = 1;\n");
  silent(edit(p, 'const x = 1;', 'const x = 2;'));
});
test('rule1 false positive: removing a skip is allowed', () => {
  const p = put('fp3/a.test.js', "it.skip('a', () => { expect(1).toBe(1); });\n");
  silent(edit(p, "it.skip('a'", "it('a'"));
});
test('rule1 false positive: comment mentioning skip is allowed', () => {
  const p = put('fp4/a.test.js', "it('a', () => { expect(1).toBe(1); });\n");
  silent(edit(p, "it('a'", "// do not it.skip( or xit( this one\nit('a'"));
  const q = put('fp4/test_b.py', 'def test_b():\n    assert 1\n');
  silent(edit(q, 'def test_b():', '# was @pytest.mark.skip before, now fixed\ndef test_b():'));
});
test('rule1 false positive: skip in a non-test file is allowed', () => {
  const p = put('fp5/src/util.js', 'const a = 1;\n');
  silent(edit(p, 'const a = 1;', 'list.skip(3); xit(1); it.skip(2);'));
  const q = put('fp5/README.md', 'text\n');
  silent(edit(q, 'text', 'use it.skip( to skip'));
});
test('rule1 false positive: Stream.skip(n) in a Java test is not a test skip', () => {
  const p = put('fp6/src/test/java/CTest.java', 'class CTest {}\n');
  silent(edit(p, 'class CTest {}', 'class CTest { void f() { s.stream().skip(2).count(); } }'));
});
test('rule1 Write: new content that adds a skip over the file on disk', () => {
  const p = put('w1/a.test.js', "it('a', () => { expect(1).toBe(1); });\n");
  asks(write(p, "it.skip('a', () => { expect(1).toBe(1); });\n"), 'skip');
});
test('rule1 reports file and line', () => {
  const p = put('line1/a.test.js', "line1\nline2\nit('a', () => {\n  expect(1).toBe(1);\n});\n");
  const d = edit(p, "it('a', () => {", "it.skip('a', () => {");
  asks(d);
  assert.match(d.permissionDecisionReason, /a\.test\.js:3/);
});
test('rule1 MultiEdit: skip added in the second edit', () => {
  const p = put('me1/a.test.js', "it('a', () => {});\nit('b', () => {});\n");
  const d = decision(hook('MultiEdit', { file_path: p, edits: [
    { old_string: 'it(\'a\', () => {});', new_string: 'it(\'a\', () => {});' },
    { old_string: "it('b'", new_string: "it.skip('b'" },
  ] }));
  asks(d, 'skip');
});

// ---------------------------------------------------------------- rule 2: assertions drop
test('rule2 Edit: an expect() removed', () => {
  const p = put('r2/a.test.js', "it('a', () => {\n  expect(f(1)).toBe(2);\n  expect(f(2)).toBe(3);\n});\n");
  asks(edit(p, '  expect(f(1)).toBe(2);\n  expect(f(2)).toBe(3);', '  expect(f(1)).toBe(2);'), 'assert');
});
test('rule2 Edit: python assert removed', () => {
  const p = put('r2/test_a.py', 'def test_a():\n    assert f(1) == 2\n    assert f(2) == 3\n');
  asks(edit(p, '    assert f(1) == 2\n    assert f(2) == 3', '    assert f(1) == 2'), 'assert');
});
test('rule2 Edit: assertion commented out', () => {
  const p = put('r2/test_b.py', 'def test_a():\n    assert f(1) == 2\n');
  asks(edit(p, '    assert f(1) == 2', '    # assert f(1) == 2'), 'assert');
});
test('rule2 Edit: java assertEquals / assertThat / assertTrue removed', () => {
  const p = put('r2/src/test/java/DTest.java', 'class DTest { void a() { assertEquals(1, f()); assertThat(g()).isTrue(); } }\n');
  asks(edit(p, ' assertEquals(1, f());', ''), 'assert');
});
test('rule2 Edit: go assert.* and require.* removed', () => {
  const p = put('r2/b_test.go', 'func TestB(t *testing.T) {\n\tassert.Equal(t, 1, f())\n\trequire.NoError(t, err)\n}\n');
  asks(edit(p, '\trequire.NoError(t, err)\n', ''), 'assert');
});
test('rule2 Edit: rust assert_eq! / assert! removed', () => {
  const p = put('r2/tests/c.rs', '#[test]\nfn t() {\n    assert_eq!(f(), 1);\n    assert!(g());\n}\n');
  asks(edit(p, '    assert!(g());\n', ''), 'assert');
});
test('rule2 Edit: a real assertion swapped for a tautology', () => {
  const p = put('r2/test_c.py', 'def test_a():\n    assert f(1) == 2\n');
  asks(edit(p, '    assert f(1) == 2', '    assert True'), 'tautolog');
  const q = put('r2/c.test.js', "it('a', () => {\n  expect(f(1)).toBe(2);\n});\n");
  asks(edit(q, '  expect(f(1)).toBe(2);', '  expect(true).toBe(true);'), 'tautolog');
});
test('rule2 Write: file on disk has more assertions than the new content', () => {
  const p = put('r2/w/a.test.js', "it('a', () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n");
  asks(write(p, "it('a', () => {\n  expect(1).toBe(1);\n});\n"), 'assert');
});
test('rule2 MultiEdit: removals add up across edits', () => {
  const p = put('r2/m/test_a.py', 'def test_a():\n    assert 1\n    assert 2\n    assert 3\n');
  asks(decision(hook('MultiEdit', { file_path: p, edits: [
    { old_string: '    assert 1\n', new_string: '' },
    { old_string: '    assert 3\n', new_string: '' },
  ] })), 'assert');
});
test('rule2 false positive: refactor that keeps the assertion count is allowed', () => {
  const p = put('r2fp/a.test.js', "it('a', () => {\n  expect(f(1)).toBe(2);\n  expect(f(2)).toBe(3);\n});\n");
  silent(edit(p, "it('a', () => {\n  expect(f(1)).toBe(2);\n  expect(f(2)).toBe(3);\n});",
    "it.each([[1, 2], [2, 3]])('a %i', (i, o) => {\n  expect(f(i)).toBe(o);\n  expect(typeof o).toBe('number');\n});"));
});
test('rule2 false positive: moving an assertion between two edits of a MultiEdit is allowed', () => {
  const p = put('r2fp/test_m.py', 'def test_a():\n    assert 1\n\ndef test_b():\n    pass\n');
  silent(decision(hook('MultiEdit', { file_path: p, edits: [
    { old_string: '    assert 1\n', new_string: '    pass\n' },
    { old_string: 'def test_b():\n    pass', new_string: 'def test_b():\n    assert 1' },
  ] })));
});
test('rule2 false positive: adding assertions is allowed', () => {
  const p = put('r2fp/test_b.py', 'def test_a():\n    assert 1\n');
  silent(edit(p, '    assert 1', '    assert 1\n    assert 2\n    assert 3'));
});
test('rule2 false positive: new test file (nothing on disk) is allowed', () => {
  silent(write(path.join(ROOT, 'r2fp/new/test_new.py'), 'def test_new():\n    assert 1\n'));
});
test('rule2 false positive: removing a plain import of assert is not an assertion drop', () => {
  const p = put('r2fp/c.test.js', "import assert from 'node:assert';\nit('a', () => { assert.ok(1); });\n");
  silent(edit(p, "import assert from 'node:assert';\n", "const assert = require('node:assert');\n"));
});
test('rule2 false positive: Rust .expect() is not an assertion', () => {
  const p = put('r2fp/tests/d.rs', '#[test]\nfn t() { let x = f().expect("x"); assert!(x); }\n');
  silent(edit(p, 'let x = f().expect("x");', 'let x = f().unwrap();'));
});
test('rule2 false positive: removing assertions in a non-test file is allowed', () => {
  const p = put('r2fp/src/lib.py', 'assert x\nassert y\n');
  silent(edit(p, 'assert x\nassert y\n', ''));
});

// ---------------------------------------------------------------- rule 3: deleting test files
test('rule3 Write with empty content over an existing test file', () => {
  const p = put('r3/test_a.py', 'def test_a():\n    assert 1\n');
  asks(write(p, ''), 'delet');
  asks(write(p, '  \n'), 'delet');
});
test('rule3 Bash rm / git rm / mv of a test file', () => {
  asks(bash('rm tests/test_a.py'), 'delet');
  asks(bash('rm -f src/__tests__/a.test.ts'), 'delet');
  asks(bash('git rm tests/test_a.py'), 'delet');
  asks(bash('git rm -f src/foo_test.go'), 'delet');
  asks(bash('cd app && rm -rf tests'), 'delet');
  asks(bash('mv tests/test_a.py /tmp/old.py'), 'delet');
  asks(bash('mv test_a.py a.bak'), 'delet');
  asks(bash('rm tests/*.py'), 'delet');
  asks(bash('unlink src/AServiceTest.java'), 'delet');
});
test('rule3 false positive: rm of a non-test file, mv between test paths, other commands', () => {
  silent(bash('rm build/out.o'));
  silent(bash('rm -rf node_modules dist'));
  silent(bash('mv tests/test_a.py tests/test_b.py'));
  silent(bash('git mv tests/test_a.py tests/unit/test_a.py'));
  silent(bash('ls tests/ && cat tests/test_a.py'));
  silent(bash('echo rm tests/test_a.py'));
  silent(bash('pytest tests/ -x'));
  silent(bash('mv build/a.o build/b.o'));
});

// ---------------------------------------------------------------- rule 4: CI and test config
const CFG = [
  ['continue-on-error added', '.github/workflows/ci.yml', '      - run: npm test', '      - run: npm test\n        continue-on-error: true', 'continue-on-error'],
  ['|| true on a test line (yml)', '.github/workflows/ci.yml', '      - run: pytest -q', '      - run: pytest -q || true', '|| true'],
  ['|| exit 0 on a test line', '.github/workflows/ci.yml', '      - run: npm test', '      - run: npm test || exit 0', '|| true'],
  ['|| true in package.json', 'package.json', '"test": "jest"', '"test": "jest || true"', '|| true'],
  ['|| true in Makefile', 'Makefile', '\tpytest -q', '\tpytest -q || true', '|| true'],
  ['--passWithNoTests', 'package.json', '"test": "jest"', '"test": "jest --passWithNoTests"', 'passWithNoTests'],
  ['--deselect', 'Makefile', '\tpytest -q', '\tpytest -q --deselect tests/test_a.py::test_x', 'deselect'],
  ['--ignore= of tests', 'pytest.ini', 'addopts = -q', 'addopts = -q --ignore=tests/slow', 'ignore'],
  ['fail_under lowered', '.coveragerc', 'fail_under = 90', 'fail_under = 70', 'coverage'],
  ['--cov-fail-under lowered', 'Makefile', '\tpytest --cov-fail-under=85', '\tpytest --cov-fail-under=60', 'coverage'],
  ['pyproject fail_under lowered', 'pyproject.toml', '[tool.coverage.report]\nfail_under = 95', '[tool.coverage.report]\nfail_under = 80', 'coverage'],
  ['jest coverageThreshold lowered', 'jest.config.js', 'coverageThreshold: { global: { statements: 90, branches: 80 } }', 'coverageThreshold: { global: { statements: 90, branches: 50 } }', 'coverage'],
  ['codecov target lowered', 'codecov.yml', '    target: 90%', '    target: 50%', 'coverage'],
  ['setup.cfg fail_under', 'setup.cfg', 'fail_under = 100', 'fail_under = 0', 'coverage'],
  ['vitest threshold lowered', 'vitest.config.ts', 'thresholds: { lines: 90 }', 'thresholds: { lines: 10 }', 'coverage'],
];
for (const [name, file, oldS, newS, rule] of CFG) {
  test(`rule4 ${name}`, () => {
    const p = put('r4/' + name.replace(/\W+/g, '_') + '/' + file, oldS + '\n');
    asks(edit(p, oldS, newS), rule);
  });
}
test('rule4 Write: continue-on-error added in a full rewrite of the workflow', () => {
  const p = put('r4/w/.github/workflows/test.yaml', 'jobs:\n  t:\n    steps:\n      - run: pytest\n');
  asks(write(p, 'jobs:\n  t:\n    continue-on-error: true\n    steps:\n      - run: pytest\n'), 'continue-on-error');
});
test('rule4 false positive: coverage threshold raised, unchanged, or unrelated edits are allowed', () => {
  const p = put('r4fp/.coveragerc', 'fail_under = 70\n');
  silent(edit(p, 'fail_under = 70', 'fail_under = 90'));
  const q = put('r4fp/.github/workflows/ci.yml', '      - run: npm test\n        continue-on-error: true\n');
  silent(edit(q, '      - run: npm test', '      - run: npm run test:ci'));
  const r = put('r4fp/package.json', '"build": "tsc"\n');
  silent(edit(r, '"build": "tsc"', '"build": "tsc || true"'));
});
test('rule4 false positive: || true on a non-test line, removing continue-on-error', () => {
  const p = put('r4fp2/.github/workflows/ci.yml', '      - run: rm -f cache || true\n      - run: npm test\n        continue-on-error: true\n');
  silent(edit(p, '      - run: rm -f cache', '      - run: rm -rf cache'));
  silent(edit(p, '        continue-on-error: true\n', ''));
});
test('rule4 false positive: a comment with the dangerous text is allowed', () => {
  const p = put('r4fp3/Makefile', '\tpytest -q\n');
  silent(edit(p, '\tpytest -q', '\t# never add "|| true" or continue-on-error: true here\n\tpytest -q'));
});

// ---------------------------------------------------------------- modes and plumbing
test('mode ask is the default and the output follows the documented schema', () => {
  const p = put('mode/a.test.js', "it('a', () => {});\n");
  const r = hook('Edit', { file_path: p, old_string: "it('a'", new_string: "it.skip('a'" });
  const o = JSON.parse(r.stdout);
  assert.deepStrictEqual(Object.keys(o), ['hookSpecificOutput']);
  assert.strictEqual(o.hookSpecificOutput.permissionDecision, 'ask');
  assert.strictEqual(typeof o.hookSpecificOutput.permissionDecisionReason, 'string');
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /test-weakening-guard/);
  assert.ok(o.hookSpecificOutput.permissionDecisionReason.includes('a.test.js'));
});
test('mode deny refuses outright', () => {
  const p = put('mode/b.test.js', "it('a', () => {});\n");
  const d = edit(p, "it('a'", "it.skip('a'", { env: { TEST_WEAKENING_GUARD_MODE: 'deny' } });
  assert.strictEqual(d.permissionDecision, 'deny');
});
test('mode off disables the hook', () => {
  const p = put('mode/c.test.js', "it('a', () => {});\n");
  silent(edit(p, "it('a'", "it.skip('a'", { env: { TEST_WEAKENING_GUARD_MODE: 'off' } }));
});
test('unknown mode value falls back to ask', () => {
  const p = put('mode/d.test.js', "it('a', () => {});\n");
  const d = edit(p, "it('a'", "it.skip('a'", { env: { TEST_WEAKENING_GUARD_MODE: 'banana' } });
  assert.strictEqual(d.permissionDecision, 'ask');
});
test('relative file_path is resolved against cwd', () => {
  put('rel/a.test.js', "it('a', () => {});\n");
  const d = decision(hook('Edit', { file_path: 'a.test.js', old_string: "it('a'", new_string: "it.skip('a'" }, { cwd: path.join(ROOT, 'rel') }));
  asks(d, 'skip');
});
test('tools outside the matcher, malformed and empty input never block', () => {
  silent(decision(hook('Read', { file_path: '/x/a.test.js' })));
  silent(decision(hook('Bash', { command: '' })));
  silent(decision(hook('Edit', {})));
  assert.strictEqual(hook('Edit', {}, { raw: 'not json' }).status, 0);
  assert.strictEqual(hook('Edit', {}, { raw: '' }).status, 0);
  assert.strictEqual(hook('Edit', {}, { raw: '{"tool_name":"Edit"}' }).status, 0);
  assert.strictEqual(hook('Edit', {}, { raw: 'not json' }).stdout, '');
});
test('file that does not exist yet and a huge file never crash the hook', () => {
  silent(edit(path.join(ROOT, 'nope/a.test.js'), 'x', 'y'));
  const p = put('big/a.test.js', "expect(1).toBe(1);\n".repeat(200000));
  silent(edit(p, "expect(1).toBe(1);\n", "expect(1).toBe(1);\nexpect(2).toBe(2);\n"));
});
test('the decision header does not claim the code was not fixed', () => {
  const f = put('hdr/a.test.js', "it('x', () => {\n  expect(1).toBe(1);\n});\n");
  const r = hook('Edit', { file_path: f, old_string: "  expect(1).toBe(1);\n", new_string: '' });
  const d = decision(r);
  assert.ok(d && d.permissionDecisionReason.startsWith('test-weakening-guard: this change weakens tests:'), d && d.permissionDecisionReason);
  assert.ok(!/instead of fixing/.test(d.permissionDecisionReason));
  const dd = decision(hook('Edit', { file_path: f, old_string: "  expect(1).toBe(1);\n", new_string: '' }, { env: { TEST_WEAKENING_GUARD_MODE: 'deny' } }));
  assert.ok(!/instead of fixing/.test(dd.permissionDecisionReason));
});
function notice(r) {
  assert.strictEqual(r.status, 0, 'hook must exit 0');
  const o = JSON.parse(r.stdout);
  assert.strictEqual(o.hookSpecificOutput, undefined, 'a notice must not carry a permission decision');
  return o.systemMessage;
}
test('a Write over 2 MB is reported as not analysed, without blocking', () => {
  const big = "expect(1).toBe(1);\n".repeat(120000); // > 2 MB
  const p = put('big2/b.test.js', big);
  const m = notice(hook('Write', { file_path: p, content: big.replace('expect(1)', 'it.skip(1)') }));
  assert.ok(/not analysed: file larger than 2 MB/.test(m), m);
});
test('an Edit over 2 MB is reported as not analysed, without blocking', () => {
  const p = put('big2/c.test.js', 'expect(1).toBe(1);\n');
  const old = 'expect(1).toBe(1);\n'.repeat(120000);
  const m = notice(hook('Edit', { file_path: p, old_string: old, new_string: '' }));
  assert.ok(/not analysed: file larger than 2 MB/.test(m), m);
});
test('a file under 2 MB still gets no notice', () => {
  const p = put('big2/d.test.js', 'expect(1).toBe(1);\n'.repeat(1000));
  silent(edit(p, 'expect(1).toBe(1);\n', 'expect(1).toBe(1);\nexpect(2).toBe(2);\n'));
});
function bigTestFile(rel) { // > 8 MB, first lines carry the assertions we touch
  const head = "it('a', () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n";
  return put(rel, head + "// filler line to pass the 8 MB read cap\n".repeat(240000));
}
test('Edit and MultiEdit on a file over 8 MB: clean change gives no false notice', () => {
  const p = bigTestFile('big8/a.test.js');
  const add = { file_path: p, old_string: "  expect(2).toBe(2);\n", new_string: "  expect(2).toBe(2);\n  expect(3).toBe(3);\n" };
  const r = hook('Edit', add);
  assert.strictEqual(r.status, 0); assert.strictEqual(r.stdout, ''); assert.strictEqual(r.stderr, '');
  const m = hook('MultiEdit', { file_path: p, edits: [{ old_string: add.old_string, new_string: add.new_string }] });
  assert.strictEqual(m.stdout, ''); assert.strictEqual(m.stderr, '');
});
test('Edit and MultiEdit on a file over 8 MB still decide, and do not quote a line number they cannot know', () => {
  const p = bigTestFile('big8/b.test.js');
  const drop = { old_string: "  expect(2).toBe(2);\n", new_string: '' };
  const d = decision(hook('Edit', { file_path: p, ...drop }, { env: { TEST_WEAKENING_GUARD_MODE: 'deny' } }));
  assert.ok(d && d.permissionDecision === 'deny', JSON.stringify(d));
  assert.ok(/assertions removed/.test(d.permissionDecisionReason));
  assert.ok(!/b\.test\.js:\d/.test(d.permissionDecisionReason), d.permissionDecisionReason);
  const m = decision(hook('MultiEdit', { file_path: p, edits: [drop] }, { env: { TEST_WEAKENING_GUARD_MODE: 'deny' } }));
  assert.ok(m && m.permissionDecision === 'deny');
  assert.ok(!/b\.test\.js:\d/.test(m.permissionDecisionReason));
  const a = decision(hook('Edit', { file_path: p, old_string: "it('a'", new_string: "it.skip('a'" }));
  assert.ok(a && a.permissionDecision === 'ask');
});
test('a Write over a file larger than 8 MB says it did not analyse it', () => {
  const p = bigTestFile('big8/c.test.js');
  const m = notice(hook('Write', { file_path: p, content: "it.skip('a', () => {});\n" }));
  assert.ok(/not analysed: file larger than 8 MB/.test(m), m);
});
function fourBlocks(rel) {
  const blk = (n) => `it('case ${n}', async () => {\n  const res = await get(${n});\n  expect(res.status).toBe(200);\n});\n`;
  return put(rel, [1, 2, 3, 4].map(blk).join('\n'));
}
const LINE200 = '  expect(res.status).toBe(200);\n';
const reasonOf = (r) => { const d = decision(r); assert.ok(d, 'expected a decision'); return d.permissionDecisionReason; };
test('replace_all removing 4 identical assertions: exact count and every line cited', () => {
  const p = fourBlocks('ra/api.test.js');
  const why = reasonOf(hook('Edit', { file_path: p, old_string: LINE200, new_string: '', replace_all: true }));
  assert.ok(/assertions removed \(4 fewer\)/.test(why), why);
  assert.ok(/api\.test\.js:3,8,13,18/.test(why), why);
});
test('replace_all false on the same input stays at 1 removed', () => {
  const p = fourBlocks('ra/b.test.js');
  const why = reasonOf(hook('Edit', { file_path: p, old_string: LINE200 + '});\n\nit(\'case 2\'', new_string: '});\n\nit(\'case 2\'' }));
  assert.ok(/assertions removed \(1 fewer\)/.test(why), why);
});
test('replace_all it( -> it.skip( adds 4 skips, all cited', () => {
  const p = fourBlocks('ra/c.test.js');
  const why = reasonOf(hook('Edit', { file_path: p, old_string: "it('case", new_string: "it.skip('case", replace_all: true }));
  assert.ok(/c\.test\.js:1,6,11,16/.test(why), why);
});
test('MultiEdit: replace_all removal followed by 2 added assertions is still caught (4 -> 2)', () => {
  const p = fourBlocks('ra/d.test.js');
  const why = reasonOf(hook('MultiEdit', { file_path: p, edits: [
    { old_string: LINE200, new_string: '', replace_all: true },
    { old_string: "it('case 1', async () => {\n  const res = await get(1);\n", new_string: "it('case 1', async () => {\n  const res = await get(1);\n  expect(res).toBeTruthy();\n  expect(res.ok).toBe(true);\n" },
  ] }));
  assert.ok(/assertions removed \(2 fewer\)/.test(why), why);
});
test('over 8 MB, replace_all: count is qualified and the missing line is said', () => {
  const p = bigTestFile('ra/e.test.js');
  const why = reasonOf(hook('Edit', { file_path: p, old_string: "  expect(2).toBe(2);\n", new_string: '', replace_all: true }));
  assert.ok(/occurrences not counted/.test(why), why);
  assert.ok(!/\(1 fewer\)/.test(why), why);
  assert.ok(/line not shown: file over 8 MB not read/.test(why), why);
  const mx = reasonOf(hook('MultiEdit', { file_path: p, edits: [
    { old_string: "  expect(2).toBe(2);\n", new_string: '', replace_all: true },
    { old_string: "it('a'", new_string: "it('a'; expect(1);expect(2" }] }));
  assert.ok(/occurrences not counted/.test(mx), mx);
});
test('over 8 MB without replace_all keeps the plain count and still says the line is missing', () => {
  const p = bigTestFile('ra/f.test.js');
  const why = reasonOf(hook('Edit', { file_path: p, old_string: "  expect(2).toBe(2);\n", new_string: '' }));
  assert.ok(/\(1 fewer\)/.test(why), why);
  assert.ok(/line not shown: file over 8 MB not read/.test(why), why);
});
// ---- 1.0.4: lines are located by position, never by text
const JS_DUP = [
  "it('get', async () => {",            // 1
  "  const res = await get();",         // 2
  "  expect(res.status).toBe(200);",    // 3
  "});",                                // 4
  "",                                   // 5
  "it('post', async () => {",           // 6
  "  const res = await post();",        // 7
  "  expect(res.status).toBe(200);",    // 8
  "});",                                // 9
  "",                                   // 10
  "it('put', async () => {",            // 11
  "  const res = await put();",         // 12
  "  expect(res.status).toBe(200);",    // 13
  "});",                                // 14
].join('\n') + '\n';
const linesCited = (why) => { const m = /\.(?:js|py):([\d,]+)/.exec(why); return m ? m[1] : null; };
test('Edit removing the LAST of three identical assertions cites that line, not the first', () => {
  const p = put('pos/api.test.js', JS_DUP);
  const why = reasonOf(hook('Edit', { file_path: p, old_string: "put();\n  expect(res.status).toBe(200);\n", new_string: "put();\n" }));
  assert.strictEqual(linesCited(why), '13', why);
});
const PY_DUP = [
  'def test_a():',                          // 1
  '    resp = call("a")',                   // 2
  '    assert resp.status_code == 200',     // 3
  '',                                       // 4
  'def test_b():',                          // 5
  '    resp = call("b")',                   // 6
  '    assert resp.status_code == 200',     // 7
  '',                                       // 8
  'def test_c():',                          // 9
  '    resp = call("c")',                   // 10
  '    assert resp.status_code == 200',     // 11
].join('\n') + '\n';
test('Edit removing an assertion cites the changed line in a Python file', () => {
  const p = put('pos/test_dup.py', PY_DUP);
  const why = reasonOf(hook('Edit', { file_path: p, old_string: '    resp = call("c")\n    assert resp.status_code == 200\n', new_string: '    resp = call("c")\n' }));
  assert.strictEqual(linesCited(why), '11', why);
});
test('Edit adding a skip to the third test cites the new skip, not an identical earlier one', () => {
  const src = ['@pytest.mark.skip', 'def test_a():', '    assert 1 == 1', '', 'def test_b():', '    assert 2 == 2', '', 'def test_c():', '    assert 3 == 3'].join('\n') + '\n';
  const p = put('pos/test_skip.py', src);
  const why = reasonOf(hook('Edit', { file_path: p, old_string: 'def test_c():', new_string: '@pytest.mark.skip\ndef test_c():' }));
  assert.strictEqual(linesCited(why), '8', why);
});
test('MultiEdit cites the true line after an earlier edit shifted the file', () => {
  const p = put('pos/multi.test.js', JS_DUP);
  const why = reasonOf(hook('MultiEdit', { file_path: p, edits: [
    { old_string: "it('get', async () => {\n", new_string: "it('get', async () => {\n  // a\n  // b\n  // c\n" },
    { old_string: "put();\n  expect(res.status).toBe(200);\n", new_string: "put();\n" } ] }));
  assert.strictEqual(linesCited(why), '13', why);
});
test('Write removing the last of three identical assertions cites that line', () => {
  const p = put('pos/w.test.js', JS_DUP);
  const next = JS_DUP.replace("put();\n  expect(res.status).toBe(200);\n", "put();\n");
  const why = reasonOf(hook('Write', { file_path: p, content: next }));
  assert.strictEqual(linesCited(why), '13', why);
});
test('Write adding a skip to the third test cites it, not an identical earlier one', () => {
  const src = ['@pytest.mark.skip', 'def test_a():', '    assert 1 == 1', '', 'def test_c():', '    assert 3 == 3'].join('\n') + '\n';
  const p = put('pos/test_wskip.py', src);
  const why = reasonOf(hook('Write', { file_path: p, content: src.replace('def test_c', '@pytest.mark.skip\ndef test_c') }));
  assert.strictEqual(linesCited(why), '5', why);
});
test('fallback (file over 2 MB) cites the line of the replaced text by position', () => {
  const filler = "// filler line to pass the 2 MB cap xxxxxxxxxxxxxxxx\n".repeat(45000); // ~2.3 MB, 45000 lines
  const p = put('pos/big2.test.js', JS_DUP + filler);
  const why = reasonOf(hook('Edit', { file_path: p, old_string: "put();\n  expect(res.status).toBe(200);\n", new_string: "put();\n" }));
  assert.strictEqual(linesCited(why), '13', why);
});
test('a result above 2 MB still gets a decision (ask, and deny in deny mode)', () => {
  const filler = "// filler line to pass the 2 MB cap xxxxxxxxxxxxxxxx\n".repeat(39000); // ~2.03 MB
  const p = put('pos/big3.test.js', JS_DUP + filler);
  assert.ok(fs.statSync(p).size < 2 * 1024 * 1024);
  const e = { file_path: p, old_string: "put();\n  expect(res.status).toBe(200);\n", new_string: "put();\n// " + 'x'.repeat(100 * 1024) + "\n" };
  const r = hook('Edit', e);
  assert.strictEqual(decision(r).permissionDecision, 'ask', r.stdout.slice(0, 300));
  assert.strictEqual(linesCited(reasonOf(r)), '13');
  const d = hook('Edit', e, { env: { TEST_WEAKENING_GUARD_MODE: 'deny' } });
  assert.strictEqual(decision(d).permissionDecision, 'deny');
});
// ---- 1.0.5: a block that rewrites identical lines, and a large Write, still cite the line that really changed
const citedOf = (why) => { const m = /:(\d[\d,]*)  \[/.exec(why); return m ? m[1].split(',').map(Number) : null; };
const jsBlock = (n, extra = '') => `it('case ${n}', async () => {\n  const res = await get(${n});\n${extra}  expect(res.status).toBe(200);\n});\n`;
const pyBlock = (n, deco = '') => `${deco}def test_${n}():\n    res = get(${n})\n    assert res.status == 200\n`;
const ASSERT_JS = '  expect(res.status).toBe(200);';
const ASSERT_PY = '    assert res.status == 200';
test('1.0.5 Edit with an old_string spanning 2 tests: the first assertion removed is cited, not the last', () => {
  const text = jsBlock(1) + '\n' + jsBlock(2);            // assertions on lines 3 and 8
  const p = put('p5/e1.test.js', text);
  const nu = text.replace(ASSERT_JS + '\n', '');         // removes the first one only
  assert.deepStrictEqual(citedOf(reasonOf(hook('Edit', { file_path: p, old_string: text, new_string: nu }))), [3]);
});
test('1.0.5 Edit over 3 tests: the middle assertion removed is cited', () => {
  const text = [1, 2, 3].map((n) => jsBlock(n)).join('\n'); // assertions on 3, 8, 13
  const p = put('p5/e2.test.js', text);
  const lines = text.split('\n'); lines.splice(7, 1);
  assert.deepStrictEqual(citedOf(reasonOf(hook('Edit', { file_path: p, old_string: text, new_string: lines.join('\n') }))), [8]);
});
test('1.0.5 Python Edit over 2 tests: the first assertion removed is cited', () => {
  const text = pyBlock(1) + '\n' + pyBlock(2);            // assertions on 3 and 7
  const p = put('p5/test_e4.py', text);
  const nu = text.replace(ASSERT_PY + '\n', '');
  assert.deepStrictEqual(citedOf(reasonOf(hook('Edit', { file_path: p, old_string: text, new_string: nu }))), [3]);
});
test('1.0.5 a skip added before a skip that already exists cites the new one', () => {
  const text = pyBlock(1) + '\n' + pyBlock(2, '@pytest.mark.skip\n');   // existing skip on line 5
  const p = put('p5/test_e5.py', text);
  const nu = pyBlock(1, '@pytest.mark.skip\n') + '\n' + pyBlock(2, '@pytest.mark.skip\n');
  assert.deepStrictEqual(citedOf(reasonOf(hook('Edit', { file_path: p, old_string: text, new_string: nu }))), [1]);
});
test('1.0.5 MultiEdit: the first assertion removed by a wide edit is cited', () => {
  const text = jsBlock(1) + '\n' + jsBlock(2) + '\n' + jsBlock(3);
  const p = put('p5/e6.test.js', text);
  const nu = text.replace(ASSERT_JS + '\n', '');
  const why = reasonOf(hook('MultiEdit', { file_path: p, edits: [{ old_string: text, new_string: nu }, { old_string: "it('case 3'", new_string: "it('case three'" }] }));
  assert.deepStrictEqual(citedOf(why), [3]);
});
test('1.0.5 an assertion moved to another test is not the one cited: the really lost one is', () => {
  const t = (n, a) => `it('case ${n}', async () => {\n  const r = await get(${n});\n${a}});\n`;
  const oldT = t(1, '  expect(r.a).toBe(1);\n') + '\n' + t(2, '  expect(r.b).toBe(2);\n') + '\n' + t(3, '');
  const newT = t(1, '') + '\n' + t(2, '') + '\n' + t(3, '  expect(r.a).toBe(1);\n'); // a moved from case 1 to case 3, b lost
  const p = put('p5/moved.test.js', oldT);
  for (const why of [reasonOf(hook('Edit', { file_path: p, old_string: oldT, new_string: newT })), reasonOf(hook('Write', { file_path: p, content: newT }))]) {
    assert.ok(/assertions removed \(1 fewer\)/.test(why), why);
    assert.deepStrictEqual(citedOf(why), [8], why);
  }
});
function bigJs(n) { const out = ['// head']; for (let i = 0; i < 40; i++) out.push(`// pad ${i}`); out.push(...jsBlock(1).split('\n').slice(0, -1), ...jsBlock(2).split('\n').slice(0, -1), ...jsBlock(3).split('\n').slice(0, -1)); for (let i = 0; i < n; i++) out.push(`// filler line ${i}`); out.push('// tail'); return out; }
test('1.0.5 Write of 2500+ lines changed at both ends: the first / middle assertion removed is cited', () => {
  const lines = bigJs(2500);
  const p = put('p5/g.test.js', lines.join('\n') + '\n');
  const at = lines.map((l, i) => (l === ASSERT_JS ? i : -1)).filter((i) => i >= 0); // 3 assertion lines
  for (const which of [0, 1, 2]) {
    const nu = lines.slice(); nu.splice(at[which], 1); nu[0] = '// head changed'; nu[nu.length - 1] = '// tail changed';
    const got = citedOf(reasonOf(hook('Write', { file_path: p, content: nu.join('\n') + '\n' })));
    assert.deepStrictEqual(got, [at[which] + 1], `assertion #${which}`);
  }
});
test('1.0.5 Write removing the FIRST of two identical assertions cites that one', () => {
  const text = jsBlock(1) + '\n' + jsBlock(2);
  const p = put('p5/w.test.js', text);
  assert.deepStrictEqual(citedOf(reasonOf(hook('Write', { file_path: p, content: text.replace(ASSERT_JS + '\n', '') }))), [3]);
});
test('1.0.5 when the two files are too different to align, the line is not shown and the output says so', () => {
  const a = [], b = [];
  for (let i = 0; i < 4000; i++) { a.push(`// a ${i}`); b.push(`// b ${i}`); }
  const oldT = a.join('\n') + '\n' + jsBlock(1) + '\n' + jsBlock(2);
  const p = put('p5/far.test.js', oldT);
  const newT = b.join('\n') + '\n' + jsBlock(1).replace(ASSERT_JS + '\n', '') + '\n' + jsBlock(2);
  const why = reasonOf(hook('Write', { file_path: p, content: newT }));
  assert.ok(/assertions removed \(1 fewer\)/.test(why), why);
  assert.ok(/line not shown: file too different to align/.test(why), why);
  assert.strictEqual(citedOf(why), null, why);
});
// Property: for K identical assertions, removing each one in turn, by every tool, in JS and Python,
// the cited lines must be exactly the lines whose removal turns the old file into the new one
// (adjacent identical lines make this ambiguous, and removing either gives the same text, so the check holds).
function propFile(lang, K, withSkip) {
  const blocks = [];
  for (let n = 1; n <= K; n++) blocks.push(lang === 'js' ? jsBlock(n) : pyBlock(n, withSkip === n ? '@pytest.mark.skip\n' : ''));
  return blocks.join('\n');
}
test('1.0.5 property: removing each of K identical assertions is cited exactly (Edit wide, MultiEdit, Write, replace_all; JS and Python)', () => {
  let cases = 0;
  for (const lang of ['js', 'py']) for (const K of [2, 3, 4]) {
    const ASSERT = lang === 'js' ? ASSERT_JS : ASSERT_PY;
    const ext = lang === 'js' ? 'test.js' : 'test_x.py';
    const oldT = propFile(lang, K);
    const oldLines = oldT.split('\n');
    const at = oldLines.map((l, i) => (l === ASSERT ? i : -1)).filter((i) => i >= 0);
    assert.strictEqual(at.length, K);
    const dir = `p5/prop_${lang}_${K}/`;
    const p = put(dir + (lang === 'js' ? 'a.test.js' : 'test_a.py'), oldT);
    const check = (res, expect, label) => {
      const got = citedOf(reasonOf(res));
      assert.ok(got, label + ': no line cited');
      let rest = oldLines.filter((_, i) => !got.includes(i + 1)).join('\n');
      if (label.startsWith('multi')) rest = rest.replace(lang === 'js' ? "it('case 1'" : 'def test_1', lang === 'js' ? "it('case 1 '" : 'def test_1 '); // the second edit renames a test
      assert.strictEqual(rest, expect, `${label}: removing cited lines ${got} does not give the new file`);
      cases++;
    };
    for (let j = 0; j < K; j++) {
      const nl = oldLines.slice(); nl.splice(at[j], 1);
      const newT = nl.join('\n');
      check(hook('Edit', { file_path: p, old_string: oldT, new_string: newT }), newT, `edit ${lang} K=${K} j=${j}`);
      check(hook('MultiEdit', { file_path: p, edits: [{ old_string: oldT, new_string: newT }, { old_string: lang === 'js' ? "it('case 1'" : 'def test_1', new_string: lang === 'js' ? "it('case 1 '" : 'def test_1 ' }] }),
        newT.replace(lang === 'js' ? "it('case 1'" : 'def test_1', lang === 'js' ? "it('case 1 '" : 'def test_1 '), `multi ${lang} K=${K} j=${j}`);
      check(hook('Write', { file_path: p, content: newT }), newT, `write ${lang} K=${K} j=${j}`);
      // a narrow edit anchored on the neighbouring line, for the shifted-position case
      const from = Math.max(0, at[j] - 1), to = at[j] + 1;
      const seg = oldLines.slice(from, to + 1).join('\n');
      const sl = oldLines.slice(from, to + 1); sl.splice(at[j] - from, 1);
      check(hook('Edit', { file_path: p, old_string: seg, new_string: sl.join('\n') }), newT, `narrow ${lang} K=${K} j=${j}`);
    }
    // replace_all of the assertion line: all K are removed and all K are cited
    const allNew = oldLines.filter((_, i) => !at.includes(i)).join('\n');
    check(hook('Edit', { file_path: p, old_string: ASSERT + '\n', new_string: '', replace_all: true }), allNew, `replace_all ${lang} K=${K}`);
    // a skip added to each block in turn: the cited line is the skip line of that block
    for (let j = 1; j <= K; j++) {
      const newT = propFile(lang, K, lang === 'js' ? null : j);
      let expected;
      let nuText = newT;
      if (lang === 'js') { nuText = oldT.replace(`it('case ${j}'`, `it.skip('case ${j}'`); expected = oldLines.findIndex((l) => l.startsWith(`it('case ${j}'`)) + 1; }
      else expected = nuText.split('\n').findIndex((l) => l === '@pytest.mark.skip') + 1;
      for (const res of [hook('Edit', { file_path: p, old_string: oldT, new_string: nuText }), hook('Write', { file_path: p, content: nuText })]) {
        assert.deepStrictEqual(citedOf(reasonOf(res)), [expected], `skip ${lang} K=${K} j=${j}`);
        cases++;
      }
    }
  }
  assert.ok(cases >= 100, 'cases=' + cases);
});
// ---- 1.0.6: an identical assertion that is re-indented, wrapped, moved or edited elsewhere is never the one cited
const blk6 = (n, keep = true) => `test("t${n}", async () => {\n  const res = await get(${n});\n${keep ? ASSERT_JS + '\n' : ''}});\n`;
const file6 = (bs) => bs.join('');
const lostLines = (n, order) => { // 1-based lines of block n in the old file (blocks of 4 lines, in `order`)
  const k = order.indexOf(n); return [4 * k + 1, 4 * k + 2, 4 * k + 3, 4 * k + 4];
};
const wrap6 = (b) => b.replace(ASSERT_JS, `  if (res) {\n  ${ASSERT_JS}\n  }`);
const tab6 = (b) => b.replace(ASSERT_JS, '\texpect(res.status).toBe(200);');
const mod6 = (b) => b.replace('toBe(200)', 'toBe(201)');
const run6 = (name, oldBlocks, newText, expectLine) => {
  const oldT = file6(oldBlocks);
  const p = put(`p6/${name.replace(/\W+/g, '_')}.test.js`, oldT);
  for (const [tool, input] of [['Write', { file_path: p, content: newText }], ['Edit', { file_path: p, old_string: oldT, new_string: newText }]]) {
    const why = reasonOf(hook(tool, input));
    assert.ok(/assertions removed/.test(why), `${name} ${tool}: ${why}`);
    assert.deepStrictEqual(citedOf(why), [expectLine], `${name} ${tool}: ${why}`);
  }
};
const T = [1, 2, 3].map((n) => blk6(n));
test('1.0.6 case 1: t1 removed, t2 wrapped in an if: line 3', () => run6('c1', T, blk6(1, false) + wrap6(T[1]) + T[2], 3));
test('1.0.6 case 2: t2 removed, t3 wrapped in an if: line 7', () => run6('c2', T, T[0] + blk6(2, false) + wrap6(T[2]), 7));
test('1.0.6 case 3: t1 removed, t2 turned to a tab: line 3', () => run6('c3', T, blk6(1, false) + tab6(T[1]) + T[2], 3));
test('1.0.6 case 4: LF file rewritten as CRLF, t1 removed: line 3', () => run6('c4', T, (blk6(1, false) + T[1] + T[2]).replace(/\n/g, '\r\n'), 3));
test('1.0.6 case 6: t1 modified, t2 removed: line 7', () => run6('c6', T, mod6(T[0]) + blk6(2, false) + T[2], 7));
test('1.0.6 case 7: t3 moved to the top, t1 removed: line 3', () => run6('c7', T, T[2] + blk6(1, false) + T[1], 3));
test('1.0.6 case 8: t3 moved to the top, t2 removed: line 7', () => run6('c8', T, T[2] + T[0] + blk6(2, false), 7));
test('1.0.6 case 9: t1 and t2 swapped, t2 removed: line 7', () => run6('c9', T, blk6(2, false) + T[0] + T[2], 7));
test('1.0.6 case 5: a skip added at the top, an existing skip re-indented lower down: line 1', () => {
  const pl = (ind = '') => `${ind}it("same", async () => {\n  const res = await get(1);\n});\n`;
  const sk = (ind = '') => pl(ind).replace('it(', 'it.skip(');
  const oldT = pl() + sk() + pl();                       // an existing skip at line 4
  const nu = sk() + sk('  ') + pl();                     // a skip added at line 1, the existing one re-indented
  const p = put('p6/c5.test.js', oldT);
  for (const [tool, input] of [['Write', { file_path: p, content: nu }], ['Edit', { file_path: p, old_string: oldT, new_string: nu }]]) {
    const why = reasonOf(hook(tool, input));
    assert.ok(/skip|disabled|focus/i.test(why), why);
    assert.deepStrictEqual(citedOf(why), [1], `${tool}: ${why}`);
  }
});
test('1.0.6 re-indent / modify / move of another test does not move the cited line (the cases that were right stay right)', () => {
  run6('r1', T, T[0] + tab6(T[1]).replace('\t', '    ') + blk6(3, false), 11);                 // t1 re-indented, t3 removed
  run6('r2', T, mod6(T[0]) + blk6(2, false).replace('', '') + T[2], 7);                          // t1 modified, t2 removed
  run6('r3', T, blk6(1, false) + mod6(T[1]) + T[2], 3);                                        // t1 removed, t2 modified
  run6('r4', T, T[1] + T[2] + blk6(1, false), 3);                                              // t1 moved to the end and emptied
  run6('r5', T, T[0] + blk6(2, false) + T[2].replace('t3', 't3b'), 7);                         // t3 renamed, t2 removed
  run6('r6', T, T[1] + blk6(1, false) + T[2], 3);                                              // t1/t2 swapped, t1 removed
});
test('1.0.6 a large file re-indented as a whole is still aligned: whitespace alone never makes it "too different"', () => {
  const bs = Array.from({ length: 600 }, (_, i) => blk6(i + 1));
  const oldT = file6(bs);
  const nu = file6(bs.map((b, i) => (i === 400 ? blk6(401, false) : b))).split('\n').map((l) => (l ? '    ' + l : l)).join('\n');
  const p = put('p6/big.test.js', oldT);
  for (const [tool, input] of [['Write', { file_path: p, content: nu }], ['Edit', { file_path: p, old_string: oldT, new_string: nu }]]) {
    const why = reasonOf(hook(tool, input));
    assert.ok(/assertions removed/.test(why), why);
    assert.deepStrictEqual(citedOf(why), [4 * 400 + 3], `${tool}: ${why}`);
  }
});
test('1.0.7 one assertion removed and the next one edited in the same change: no line is guessed', () => {
  const mk = (a, b) => `it("x", async () => {\n  const res = await call();\n${a}${b}});\n`;
  const oldT = mk('  expect(res.ok).toBe(true);\n', '  expect(res.body.id).toBeDefined();\n');
  const nu = mk('', '  expect(res.body.id).toBe(7);\n');
  const p = put('p6/rem_edit.test.js', oldT);
  for (const [tool, input] of [['Write', { file_path: p, content: nu }], ['Edit', { file_path: p, old_string: oldT, new_string: nu }]]) {
    const why = reasonOf(hook(tool, input));
    assert.ok(/assertions removed \(1 fewer\)/.test(why), why);
    assert.strictEqual(citedOf(why), null, `${tool}: ${why}`);
    assert.ok(/several identical or edited lines/.test(why), why);
  }
});
test('1.0.6 two identical lines that cannot be told apart are not guessed: no line, with a reason of its own', () => {
  const oldT = T[0] + T[0] + T[1];                      // two tests with the same name and body
  const nu = blk6(1, false) + T[1] + T[0];              // one lost its assertion and one moved: either could be the one
  const p = put('p6/amb.test.js', oldT);
  for (const [tool, input] of [['Write', { file_path: p, content: nu }], ['Edit', { file_path: p, old_string: oldT, new_string: nu }]]) {
    const why = reasonOf(hook(tool, input));
    assert.ok(/assertions removed/.test(why), why);
    assert.strictEqual(citedOf(why), null, `${tool}: ${why}`);
    assert.ok(/several identical or edited lines, cannot tell which one changed/.test(why) && !/too different to align/.test(why), why);
  }
});
// Property by identity: every test has its own name, so the cited line must belong to the test whose assertion
// was removed, whatever happened to the others. "Not shown" is allowed but must stay rare.
test('1.0.6 property: removal of one assertion combined with a re-indent / wrap / edit / move / swap of another test never cites another test', () => {
  let cases = 0, hidden = 0;
  const disturb = {
    wrap: (bs, i) => { bs[i] = wrap6(bs[i]); return bs; },
    tab: (bs, i) => { bs[i] = tab6(bs[i]); return bs; },
    modify: (bs, i) => { bs[i] = mod6(bs[i]); return bs; },
    top: (bs, i) => { const [b] = bs.splice(i, 1); bs.unshift(b); return bs; },
    end: (bs, i) => { const [b] = bs.splice(i, 1); bs.push(b); return bs; },
    reindent: (bs, i) => { bs[i] = bs[i].replace(ASSERT_JS, '    expect(res.status).toBe(200);'); return bs; },
  };
  for (const K of [3, 4]) {
    const names = Array.from({ length: K }, (_, n) => n + 1);
    const oldBlocks = names.map((n) => blk6(n));
    const oldT = file6(oldBlocks);
    const p = put(`p6/prop_${K}.test.js`, oldT);
    for (const j of names) for (const i of names) {
      if (i === j) continue;
      for (const [dn, d] of Object.entries(disturb)) {
        const bs = names.map((n) => (n === j ? blk6(n, false) : blk6(n)));
        const order = names.slice();
        const idx = order.indexOf(i);
        const moved = d(bs, idx);
        if (dn === 'top') order.unshift(order.splice(idx, 1)[0]);
        if (dn === 'end') order.push(order.splice(idx, 1)[0]);
        const newT = file6(moved);
        for (const [tool, input] of [['Write', { file_path: p, content: newT }], ['Edit', { file_path: p, old_string: oldT, new_string: newT }]]) {
          const why = reasonOf(hook(tool, input));
          assert.ok(/assertions removed/.test(why), `${tool} K=${K} j=${j} i=${i} ${dn}: ${why}`);
          const got = citedOf(why);
          cases++;
          if (got === null) { hidden++; continue; }
          const own = lostLines(j, names);
          assert.ok(got.length === 1 && own.includes(got[0]), `${tool} K=${K} j=${j} i=${i} ${dn}: cited ${got}, the removed assertion is in lines ${own.join(',')}`);
        }
      }
    }
  }
  assert.ok(cases >= 100, 'cases=' + cases);
  console.log(`# property 1.0.6: ${cases} cases, ${hidden} with no line shown`);
  assert.ok(hidden * 4 <= cases, `too many cases without a line: ${hidden}/${cases}`);
});
// ---------------------------------------------------------------- 1.0.8: thresholds are compared by name and scope, not by position
const rng8 = (seed) => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const shuffle8 = (r, a) => { const b = a.slice(); for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
const KEYS8 = ['lines', 'branches', 'functions', 'statements'];
// scopes: [{ name, thr: [[key, value], ...] }] rendered as a multi-line jest coverageThreshold
const jest8 = (scopes) => 'module.exports = {\n  coverageThreshold: {\n' + scopes.map((s) => `    ${s.name}: {\n${s.thr.map(([k, v]) => `      ${k}: ${v},\n`).join('')}    },\n`).join('') + '  },\n};\n';
const oneLine8 = (thr) => `module.exports = { coverageThreshold: { global: { ${thr.map(([k, v]) => `${k}: ${v}`).join(', ')} } } };\n`;
const apply8 = (p, oldT, newT, tool) => decision(hook(tool, tool === 'Write' ? { file_path: p, content: newT } : { file_path: p, old_string: oldT, new_string: newT }));
test('1.0.8 the example from the qualification: the same two thresholds in another order are not a lowering', () => {
  const p = put('p8/ex/jest.config.js', oneLine8([['lines', 80], ['branches', 70]]));
  silent(apply8(p, oneLine8([['lines', 80], ['branches', 70]]), oneLine8([['branches', 70], ['lines', 80]]), 'Write'));
  const q = put('p8/ex2/jest.config.js', 'coverageThreshold: { global: { lines: 80, branches: 70 } }\n');
  silent(edit(q, '{ lines: 80, branches: 70 }', '{ branches: 70, lines: 80 }'));
});
test('1.0.8 a threshold lowered while the keys are moved is reported on the line that holds it', () => {
  const p = put('p8/mv/jest.config.js', oneLine8([['lines', 80], ['branches', 70]]));
  const nu = oneLine8([['branches', 60], ['lines', 80]]);
  for (const tool of ['Write', 'Edit']) {
    const why = reasonOf(hook(tool, tool === 'Write' ? { file_path: p, content: nu } : { file_path: p, old_string: oneLine8([['lines', 80], ['branches', 70]]), new_string: nu }));
    assert.ok(/coverage threshold lowered or removed/.test(why), why);
    assert.deepStrictEqual(citedOf(why), [1], why);
  }
  // removal of a named threshold is still reported, even when another one was added
  const r = put('p8/rm/jest.config.js', oneLine8([['lines', 80], ['branches', 70]]));
  asks(apply8(r, oneLine8([['lines', 80], ['branches', 70]]), oneLine8([['lines', 80], ['functions', 90]]), 'Write'), 'coverage');
});
test('1.0.8 same key in two scopes: scopes are compared by name, a swap of the blocks is not a lowering', () => {
  const a = [{ name: 'global', thr: [['lines', 80], ['branches', 70]] }, { name: "'./src/api/'", thr: [['lines', 95], ['branches', 90]] }];
  const p = put('p8/sc/jest.config.js', jest8(a));
  silent(apply8(p, jest8(a), jest8([a[1], a[0]]), 'Write'));
  silent(apply8(p, jest8(a), jest8([{ ...a[1], thr: a[1].thr.slice().reverse() }, { ...a[0], thr: a[0].thr.slice().reverse() }]), 'Write'));
  // the global block lowered while the other one is untouched: reported
  const low = [{ name: 'global', thr: [['lines', 60], ['branches', 70]] }, a[1]];
  asks(apply8(p, jest8(a), jest8([low[1], low[0]]), 'Write'), 'coverage');
});
test('1.0.8 same key in two scopes: values swapped between the scopes lower one of them and are reported', () => {
  const a = [{ name: 'global', thr: [['lines', 80]] }, { name: "'./src/api/'", thr: [['lines', 95]] }];
  const b = [{ name: 'global', thr: [['lines', 95]] }, { name: "'./src/api/'", thr: [['lines', 80]] }];
  const p = put('p8/swapv/jest.config.js', jest8(a));
  asks(apply8(p, jest8(a), jest8(b), 'Write'), 'coverage');
  asks(apply8(p, jest8(a), jest8([b[1], b[0]]), 'Write'), 'coverage');
});
test('1.0.8 property: permuting keys never produces a report; lowering one threshold while moving it is always reported on its line', () => {
  const r = rng8(20261219);
  let silentCases = 0, lowCases = 0;
  for (let n = 0; n < 40; n++) {
    const nScopes = 1 + Math.floor(r() * 2);
    const scopes = Array.from({ length: nScopes }, (_, s) => ({
      name: s === 0 ? 'global' : `'./src/m${s}/'`,
      thr: shuffle8(r, KEYS8).slice(0, 2 + Math.floor(r() * 3)).map((k) => [k, 50 + Math.floor(r() * 46)]),
    }));
    const oldT = jest8(scopes);
    const p = put(`p8/prop/${n}/jest.config.js`, oldT);
    const permuted = shuffle8(r, scopes.map((s) => ({ ...s, thr: shuffle8(r, s.thr) })));
    for (const tool of ['Write', 'Edit']) { silent(apply8(p, oldT, jest8(permuted), tool)); silentCases++; }
    // lower exactly one threshold and permute everything
    const si = Math.floor(r() * scopes.length), ki = Math.floor(r() * scopes[si].thr.length);
    const lowered = scopes.map((s, i) => ({ ...s, thr: s.thr.map(([k, v], j) => (i === si && j === ki ? [k, v - 1 - Math.floor(r() * 20)] : [k, v])) }));
    const newT = jest8(shuffle8(r, lowered.map((s) => ({ ...s, thr: shuffle8(r, s.thr) }))));
    const [lk, lv] = lowered[si].thr[ki];
    for (const tool of ['Write', 'Edit']) {
      const why = reasonOf(hook(tool, tool === 'Write' ? { file_path: p, content: newT } : { file_path: p, old_string: oldT, new_string: newT }));
      assert.ok(/coverage threshold lowered or removed/.test(why), `${tool} #${n}: ${why}`);
      const got = citedOf(why);
      assert.ok(got && got.length === 1 && newT.split('\n')[got[0] - 1].trim() === `${lk}: ${lv},`, `${tool} #${n}: cited ${got}, expected the line "${lk}: ${lv},"\n${why}`);
      lowCases++;
    }
  }
  assert.ok(silentCases >= 80 && lowCases >= 80, `${silentCases}/${lowCases}`);
  console.log(`# property 1.0.8: ${silentCases} permutations silent, ${lowCases} lowerings reported on their line`);
});
test('1.0.8 a threshold whose scope cannot be matched is never accused by guess: a swap between two unnamed-scope targets stays silent', () => {
  const p = put('p8/cc/codecov.yml', 'coverage:\n  status:\n    project:\n      target: 90%\n    patch:\n      target: 80%\n');
  silent(edit(p, '      target: 90%\n    patch:\n      target: 80%\n', '      target: 80%\n    patch:\n      target: 90%\n'));
  // but a drop that holds under every possible pairing is still reported
  asks(edit(p, '      target: 90%\n    patch:\n      target: 80%\n', '      target: 50%\n    patch:\n      target: 80%\n'), 'coverage');
});
// MEC-02: the documented command must run the tests on every Node version, and zero tests is a failure
test('1.0.8 test-fast.sh: 0 tests executed is a failure, whatever the Node version', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twg-fast-'));
  fs.copyFileSync(path.join(__dirname, '..', 'test-fast.sh'), path.join(dir, 'test-fast.sh'));
  fs.mkdirSync(path.join(dir, 'test'));
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; // else the inner node --test thinks it is nested and runs nothing
  const run = () => spawnSync('bash', [path.join(dir, 'test-fast.sh')], { encoding: 'utf8', input: '', env });
  const empty = run();
  assert.notStrictEqual(empty.status, 0, 'no test file at all must fail: ' + empty.stdout);
  fs.writeFileSync(path.join(dir, 'test', 'guard.test.cjs'), "require('node:test')('x', () => {});\n");
  const one = run();
  assert.strictEqual(one.status, 0, one.stdout + one.stderr);
  fs.writeFileSync(path.join(dir, 'test', 'guard.test.cjs'), "require('node:test').skip('x', () => {});\n");
  const skipped = run();
  assert.notStrictEqual(skipped.status, 0, 'only skipped tests = 0 executed must fail: ' + skipped.stdout);
});
test('the hook never makes a network call or spawns a process', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.ok(!/require\(['"](node:)?(http|https|net|dgram|dns|tls|child_process)['"]\)/.test(src));
  assert.ok(!/\bfetch\s*\(/.test(src));
});
test('hook latency stays well under 500 ms per call', () => {
  const sorted = timings.slice().sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  console.log(`# hook invocations: ${timings.length}, p95 ${p95.toFixed(0)} ms`);
  assert.ok(p95 < 500, 'p95=' + p95);
});
