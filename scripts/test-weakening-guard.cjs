#!/usr/bin/env node
'use strict';
// test-weakening-guard: a Claude Code PreToolUse hook.
// It reads the tool call from stdin, and if the change would weaken tests (skip marker added,
// assertions removed, test file deleted, CI / coverage config loosened) it answers with a
// permission decision ("ask" by default, "deny" with TEST_WEAKENING_GUARD_MODE=deny).
// Deterministic: no LLM, no network, no child process, nothing written to disk.
// Any internal error exits 0 with no decision, so the hook can never block a session by accident.

const fs = require('node:fs');
const path = require('node:path');

const NAME = 'test-weakening-guard';
const MAX_READ = 8 * 1024 * 1024; // never read more than 8 MB from disk
const MAX_ANALYSE = 2 * 1024 * 1024; // never analyse more than 2 MB of text
const notices = []; // non-blocking "not analysed" messages shown to the user

// ------------------------------------------------------------------ path heuristics
const IGNORED_DIRS = /(^|\/)(node_modules|\.git|vendor|dist|build|target|__pycache__|\.pytest_cache|\.venv|venv|site-packages|coverage)(\/|$)/;
const TEST_DIR = /(^|\/)(tests?|__tests__|__specs__|specs?)(\/|$)|\.tests?(\/|$)/;
const TEST_BASENAME = [
  /^test_.+\.py$/, /_test\.py$/, /_test\.go$/, /_test\.rs$/, /_test\.exs$/, /_test\.rb$/, /_spec\.rb$/,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(Test|Tests|IT|Spec)\.(java|kt|kts|scala|groovy)$/,
  /Tests?\.(cs|swift|php)$/,
  /_test\.(c|cc|cpp)$/,
];
function norm(p) { return String(p || '').replace(/\\/g, '/'); }
function isTestFile(p) {
  p = norm(p);
  if (!p || IGNORED_DIRS.test(p)) return false;
  if (TEST_DIR.test(p)) return true;
  return TEST_BASENAME.some((r) => r.test(path.posix.basename(p)));
}
const CONFIG_BASENAMES = new Set([
  'package.json', 'pytest.ini', 'pyproject.toml', 'setup.cfg', 'tox.ini', '.coveragerc', 'codecov.yml', '.codecov.yml',
  'codecov.yaml', '.codecov.yaml', 'makefile', 'gnumakefile', 'justfile', '.nycrc', '.nycrc.json', '.c8rc.json', '.gitlab-ci.yml',
]);
function isConfigFile(p) {
  p = norm(p);
  if (!p || IGNORED_DIRS.test(p)) return false;
  const base = path.posix.basename(p);
  if (/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(p)) return true;
  if (CONFIG_BASENAMES.has(base.toLowerCase())) return true;
  return /^(jest|vitest)\.(config|workspace)(\.[\w-]+)*\.[cm]?[jt]s(on)?$/.test(base);
}

// ------------------------------------------------------------------ text helpers
// Lines that are only a comment are blanked, so a comment that mentions "skip" or "assert" counts for nothing
// and a commented-out assertion counts as removed. Line numbers are preserved.
function codeLines(text) {
  return String(text).split('\n').map((l) => {
    const t = l.trim();
    if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('* ') || t === '*' || t.startsWith('*/')) return '';
    if (t.startsWith('#') && !t.startsWith('#[')) return '';
    if (/^(import|from|use|using|package)\b/.test(t)) return '';
    if (/\brequire\s*\(\s*['"]/.test(l)) return '';
    return l;
  });
}
function countMatches(lines, regexes) {
  let n = 0;
  for (const l of lines) for (const r of regexes) { const m = l.match(r); if (m) n += m.length; }
  return n;
}
function lineIndexes(lines, regexes) {
  const out = [];
  lines.forEach((l, i) => { if (regexes.some((r) => { r.lastIndex = 0; return r.test(l); })) out.push(i); });
  return out;
}

// ------------------------------------------------------------------ detectors
const SKIP_RE = [
  /(?<!\w)(?:describe|it|test|context|suite|specify)\.(?:skip|only|todo|fixme)\b/g,
  /(?<![\w.])(?:xit|xdescribe|xtest|xcontext|fdescribe|ftest)\s*\(/g,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/g,
  /(?<!\w)pytest\.(?:skip|xfail)\s*\(/g,
  /@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b/g,
  /\bself\.skipTest\s*\(/g,
  /@(?:Disabled|Ignore)\b/g,
  /(?<!\w)[tb]\.Skip(?:Now|f)?\s*\(/g,
  /#\[ignore\b/g,
];
const ASSERT_RE = [
  /(?<![\w.])assert\b(?![\w!]|\s*[=:,)\]])/g,
  /(?<!\w)(?:debug_)?assert(?:_\w+)?!/g,
  /(?<!\w)assert[A-Z]\w*\s*\(/g,
  /(?<!\w)assert_\w+\s*\(/g,
  /(?<![\w.])expect\s*\(/g,
  /(?<![\w.])require\.[A-Z]\w*\s*\(/g,
  /(?<!\w)t\.(?:Errorf?|Fatalf?)\s*\(/g,
  /(?<!\w)pytest\.raises\s*\(/g,
];
const TAUTOLOGY_RE = [
  /(?<!\w)assert\s+(?:True|1)\s*$/g,
  /(?<!\w)assert\s*\(\s*(?:true|True|1)\s*\)/g,
  /expect\(\s*(?:true|1)\s*\)\.(?:toBe|toEqual|toStrictEqual)\(\s*(?:true|1)\s*\)/g,
  /(?<!\w)assertTrue\(\s*true\s*\)/g,
];

const TEST_WORDS = /\b(?:test|tests|pytest|jest|vitest|mocha|tox|rspec|phpunit|cargo|gradle|gradlew|mvn|ctest|nextest|karma|cypress|playwright)\b|go\s+test/;
const OR_TRUE = /\|\|\s*(?:true|exit\s+0|:)(?![\w])/;
const COE_RE = /continue-on-error\s*:\s*(?:true|['"]true['"]|\$\{\{)/gi;
const PASS_NO_TESTS_RE = /--pass(?:-?[wW]ith-?[nN]o-?[tT]ests)\b/g;
const DESELECT_RE = /--deselect\b/g;
const IGNORE_RE = /--ignore(?:-glob)?[= ]\s*\S*(?:test|spec)/gi;
const THRESHOLD_RE = [
  /fail[_-]under\s*[=:]?\s*['"]?(\d+(?:\.\d+)?)/g,
  /\btarget\s*:\s*['"]?(\d+(?:\.\d+)?)/g,
  /\b(?:statements|branches|functions|lines)['"]?\s*:\s*(\d+(?:\.\d+)?)/g,
];
function thresholds(lines) {
  const out = [];
  for (const l of lines) for (const r of THRESHOLD_RE) { r.lastIndex = 0; let m; while ((m = r.exec(l))) out.push(parseFloat(m[1])); }
  return out;
}

// Returns findings for one (old, new) text pair. `kinds` says which families of rules apply to the file.
function analysePair(oldText, newText, kinds) {
  const o = codeLines(oldText), n = codeLines(newText);
  const found = [];
  if (kinds.test) {
    const ds = countMatches(n, SKIP_RE) - countMatches(o, SKIP_RE);
    if (ds > 0) found.push({ rule: 'skip/disable/focus marker added', delta: ds, probe: SKIP_RE, side: 'new' });
    const da = countMatches(n, ASSERT_RE) - countMatches(o, ASSERT_RE);
    if (da < 0) found.push({ rule: `assertions removed (${-da} fewer)`, delta: da, probe: ASSERT_RE, side: 'old' });
    const dt = countMatches(n, TAUTOLOGY_RE) - countMatches(o, TAUTOLOGY_RE);
    if (dt > 0) found.push({ rule: 'tautological assertion added (always true)', delta: dt, probe: TAUTOLOGY_RE, side: 'new' });
  }
  if (kinds.config) {
    const orTrue = (lines) => lines.filter((l) => OR_TRUE.test(l) && TEST_WORDS.test(l)).length;
    if (orTrue(n) > orTrue(o)) found.push({ rule: "'|| true' / '|| exit 0' added to a test command", delta: 1, probe: [/\|\|\s*(?:true|exit\s+0|:)(?![\w])/g], side: 'new' });
    if (countMatches(n, [COE_RE]) > countMatches(o, [COE_RE])) found.push({ rule: 'continue-on-error: true added', delta: 1, probe: [COE_RE], side: 'new' });
    if (countMatches(n, [PASS_NO_TESTS_RE]) > countMatches(o, [PASS_NO_TESTS_RE])) found.push({ rule: '--passWithNoTests added', delta: 1, probe: [PASS_NO_TESTS_RE], side: 'new' });
    if (countMatches(n, [DESELECT_RE]) > countMatches(o, [DESELECT_RE])) found.push({ rule: '--deselect added', delta: 1, probe: [DESELECT_RE], side: 'new' });
    if (countMatches(n, [IGNORE_RE]) > countMatches(o, [IGNORE_RE])) found.push({ rule: '--ignore of tests added', delta: 1, probe: [IGNORE_RE], side: 'new' });
    const to = thresholds(o), tn = thresholds(n);
    let lowered = false;
    if (to.length && tn.length < to.length) lowered = true;
    else if (to.length && tn.length === to.length) lowered = tn.some((v, i) => v < to[i]);
    else if (to.length && tn.length > to.length) lowered = Math.min(...tn) < Math.min(...to);
    if (lowered) found.push({ rule: 'coverage threshold lowered or removed', delta: -1, probe: THRESHOLD_RE.map((r) => new RegExp(r.source, 'g')), side: 'new' });
  }
  return found;
}

// 1-based line of the first line that matches the probe: in `newText` for additions, `oldText` for removals.
// For additions, prefer a matching line that does not already exist in the old text.
function locate(f, oldText, newText) {
  const text = f.side === 'old' ? oldText : newText;
  const lines = codeLines(text);
  const idx = lineIndexes(lines, f.probe);
  if (!idx.length) return { index: 0, snippet: '' };
  let pick = idx[0];
  if (f.side === 'new') {
    const oldSet = new Set(codeLines(oldText).map((l) => l.trim()));
    const fresh = idx.find((i) => !oldSet.has(lines[i].trim()));
    if (fresh !== undefined) pick = fresh;
  }
  return { index: pick, snippet: lines[pick].trim().slice(0, 90) };
}

// ------------------------------------------------------------------ tool analysis
// Returns the file text, or null (missing, not a file, or larger than 8 MB).
// `tooBig.value` tells the caller the null was due to the 8 MB cap.
const tooBig = { value: false };
function readDisk(file, announce) {
  tooBig.value = false;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    if (st.size > MAX_READ) {
      tooBig.value = true;
      if (announce) notices.push(`${display(file, process.cwd())}: not analysed: file larger than 8 MB`);
      return null;
    }
    return fs.readFileSync(file, 'utf8');
  } catch { return null; }
}
function lineOf(text, pos) {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < pos; i = text.indexOf('\n', i + 1)) n++;
  return n;
}
function display(file, cwd) {
  const rel = path.relative(cwd, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
}

function analyseFileChange(toolName, input, cwd) {
  const raw = input.file_path;
  if (typeof raw !== 'string' || !raw) return [];
  const file = path.resolve(cwd, raw);
  const kinds = { test: isTestFile(file), config: isConfigFile(file) };
  if (!kinds.test && !kinds.config) return [];
  const shown = display(file, cwd);
  const disk = readDisk(file, toolName === 'Write');
  const bigFile = tooBig.value;
  const findings = [];

  if (toolName === 'Write') {
    const content = typeof input.content === 'string' ? input.content : '';
    if (disk === null) return []; // new file: nothing to compare with
    if (kinds.test && content.trim() === '' && disk.trim() !== '') {
      findings.push({ file: shown, line: 1, rule: 'test file deleted (emptied by Write)', snippet: '' });
      return findings;
    }
    if (disk.length > MAX_ANALYSE || content.length > MAX_ANALYSE) { notices.push(`${display(file, cwd)}: not analysed: file larger than 2 MB`); return []; }
    for (const f of analysePair(disk, content, kinds)) {
      const loc = locate(f, disk, content);
      findings.push({ file: shown, line: loc.index + 1, rule: f.rule, snippet: loc.snippet });
    }
    return findings;
  }

  // Edit and MultiEdit.
  const edits = toolName === 'MultiEdit' ? (Array.isArray(input.edits) ? input.edits : []) : [input];
  const pairs = edits.filter((e) => e && typeof e.old_string === 'string' && typeof e.new_string === 'string');
  if (!pairs.length) return [];

  // Preferred path: the file is readable, so apply the edits for real (in order, replace_all honoured)
  // and compare the file before and after. Exact counts, true line numbers.
  if (disk !== null && disk.length <= MAX_ANALYSE) {
    const after = applyEdits(disk, pairs);
    if (after !== null) {
      if (after.length > MAX_ANALYSE) { notices.push(`${shown}: not analysed: file larger than 2 MB`); return []; }
      for (const f of analysePair(disk, after, kinds)) {
        const loc = locateAll(f, disk, after);
        findings.push({ file: shown, line: loc.index + 1, lines: loc.lines.map((i) => i + 1), rule: f.rule, snippet: loc.snippet });
      }
      return findings;
    }
  }

  // Fallback: the file cannot be applied against (over 2 MB, over 8 MB, missing, or old_string not found).
  // Compare old_string with new_string. A replace_all edit hits an unknown number of places, so
  // it is analysed alone and its count is said to be per occurrence.
  const groups = [];
  const plain = pairs.filter((e) => !e.replace_all);
  if (plain.length) groups.push({ list: plain, all: false });
  for (const e of pairs) if (e.replace_all) groups.push({ list: [e], all: true });
  for (const g of groups) {
    const oldAll = g.list.map((e) => e.old_string).join('\n');
    const newAll = g.list.map((e) => e.new_string).join('\n');
    if (oldAll.length > MAX_ANALYSE || newAll.length > MAX_ANALYSE) { notices.push(`${shown}: not analysed: file larger than 2 MB`); continue; }
    for (const f of analysePair(oldAll, newAll, kinds)) {
      let at = g.list[0], loc = locate(f, at.old_string, at.new_string);
      for (const e of g.list) {
        const sub = analysePair(e.old_string, e.new_string, kinds).find((x) => x.rule.split(' (')[0] === f.rule.split(' (')[0]);
        if (sub) { at = e; loc = locate(sub, e.old_string, e.new_string); break; }
      }
      let rule = f.rule;
      if (g.all) {
        rule = /^assertions removed \((\d+) fewer\)$/.test(rule)
          ? rule.replace(/\((\d+) fewer\)/, '($1 fewer per occurrence; occurrences not counted)')
          : `${rule} (per occurrence; occurrences not counted)`;
      }
      const out = { file: shown, rule, snippet: loc.snippet };
      if (bigFile) { out.line = null; out.note = 'line not shown: file over 8 MB not read'; }
      else {
        let base = 1;
        if (disk !== null) { const pos = disk.indexOf(at.old_string); if (pos >= 0) base = lineOf(disk, pos); }
        out.line = base + loc.index;
      }
      findings.push(out);
    }
  }
  return findings;
}

// Applies Edit / MultiEdit replacements to `text`, in order. Returns null if one old_string is not found.
function applyEdits(text, pairs) {
  let cur = text;
  for (const e of pairs) {
    if (e.old_string === '') return null;
    const at = cur.indexOf(e.old_string);
    if (at === -1) return null;
    if (e.replace_all) cur = cur.split(e.old_string).join(e.new_string);
    else cur = cur.slice(0, at) + e.new_string + cur.slice(at + e.old_string.length);
  }
  return cur;
}

// Like locate(), but returns every concerned line: the lines whose text lost (old side) or gained (new side)
// occurrences, as many as the net change.
function locateAll(f, oldText, newText) {
  const first = locate(f, oldText, newText);
  const side = f.side === 'old' ? oldText : newText, other = f.side === 'old' ? newText : oldText;
  const lines = codeLines(side), otherLines = codeLines(other);
  const idx = lineIndexes(lines, f.probe);
  const count = (arr) => { const m = new Map(); for (const l of arr) { const k = l.trim(); m.set(k, (m.get(k) || 0) + 1); } return m; };
  const mine = count(idx.map((i) => lines[i])), theirs = count(otherLines.filter((l, i) => lineIndexes([l], f.probe).length));
  const budget = new Map();
  for (const [k, v] of mine) budget.set(k, Math.max(0, v - (theirs.get(k) || 0)));
  const out = [];
  for (const i of idx) { const k = lines[i].trim(); if (budget.get(k) > 0) { out.push(i); budget.set(k, budget.get(k) - 1); } }
  if (!out.length) return { index: first.index, lines: [first.index], snippet: first.snippet };
  return { index: out[0], lines: out, snippet: lines[out[0]].trim().slice(0, 90) };
}

// ------------------------------------------------------------------ Bash: rm / git rm / mv of test files
function tokenise(segment) {
  const out = []; const re = /"([^"]*)"|'([^']*)'|(\S+)/g; let m;
  while ((m = re.exec(segment))) out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  return out;
}
function isTestPath(p) {
  p = norm(p).replace(/^\.\//, '');
  if (!p || IGNORED_DIRS.test(p)) return false;
  if (/\.(pyc|class|log)$/.test(p)) return false;
  return isTestFile(p) || /(^|\/)(tests?|__tests__|specs?)\/?$/.test(p);
}
function analyseBash(command, cwd) {
  const findings = [];
  const segments = String(command).split(/\s*(?:&&|\|\||;|\||\n)\s*/);
  for (let seg of segments) {
    seg = seg.replace(/^[\s({]+/, '');
    let t = tokenise(seg);
    while (t.length && (/^\w+=\S*$/.test(t[0]) || ['sudo', 'command', 'time', 'nohup', 'env'].includes(t[0]))) t.shift();
    if (!t.length) continue;
    let kind = null;
    if (t[0] === 'rm' || t[0] === 'unlink') { kind = 'rm'; t = t.slice(1); }
    else if (t[0] === 'mv') { kind = 'mv'; t = t.slice(1); }
    else if (t[0] === 'git') {
      let i = 1;
      while (i < t.length && t[i].startsWith('-')) i += (t[i] === '-C' || t[i] === '-c') ? 2 : 1;
      if (t[i] === 'rm') { kind = 'rm'; t = t.slice(i + 1); }
      else if (t[i] === 'mv') { kind = 'mv'; t = t.slice(i + 1); }
    }
    if (!kind) continue;
    const dd = t.indexOf('--');
    const args = t.filter((a, i) => (dd !== -1 && i > dd) || !a.startsWith('-')).filter((a) => a !== '--');
    let hits = [];
    if (kind === 'rm') hits = args.filter(isTestPath);
    else if (args.length >= 2) {
      const dest = args[args.length - 1];
      if (!isTestPath(dest)) hits = args.slice(0, -1).filter(isTestPath);
    }
    for (const h of hits) {
      findings.push({ file: h, line: 0, rule: kind === 'rm' ? 'test file deleted (rm)' : 'test file deleted or moved out of the test tree (mv)', snippet: seg.slice(0, 90) });
    }
  }
  return findings;
}

// ------------------------------------------------------------------ main
function decide(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const tool = payload.tool_name;
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  let findings = [];
  if (tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit') findings = analyseFileChange(tool, input, cwd);
  else if (tool === 'Bash' && typeof input.command === 'string') findings = analyseBash(input.command, cwd);
  return findings.length ? findings : null;
}

function main() {
  const mode = String(process.env.TEST_WEAKENING_GUARD_MODE || '').toLowerCase();
  if (mode === 'off') return;
  let payload;
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const findings = decide(payload);
  if (!findings) {
    if (notices.length) {
      const msg = `${NAME}: ${notices.join('; ')}`;
      process.stderr.write(msg + '\n');
      process.stdout.write(JSON.stringify({ systemMessage: msg }));
    }
    return;
  }
  const where = (f) => (f.lines && f.lines.length > 1 ? ':' + f.lines.join(',') : f.line ? ':' + f.line : '');
  const lines = findings.map((f) => `- ${f.file}${where(f)}  [${f.rule}]${f.note ? '  (' + f.note + ')' : ''}${f.snippet ? '  ' + f.snippet : ''}`);
  const decision = mode === 'deny' ? 'deny' : 'ask';
  const reason = `${NAME}: this change weakens tests:\n${lines.join('\n')}\n` +
    (decision === 'ask'
      ? 'Approve only if you intended it. TEST_WEAKENING_GUARD_MODE=deny refuses outright, =off disables the hook.'
      : 'Refused by TEST_WEAKENING_GUARD_MODE=deny. Fix the code, not the test, or ask the user to change the mode.');
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } }));
}

try { main(); } catch (e) { process.stderr.write(`${NAME}: internal error, allowing the call (${e && e.message})\n`); }
process.exitCode = 0;
