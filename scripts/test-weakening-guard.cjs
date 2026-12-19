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
// Every threshold as { name, scope, v }. The name is the key (fail_under, target, lines, ...); the scope is the chain
// of keys of the enclosing braces (global, a path), so the same key in two blocks stays two thresholds.
function thresholds(lines) {
  const text = lines.join('\n');
  const scopeAt = [];
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    scopeAt[i] = stack.join('>');
    if (text[i] === '{') { const m = /([\w'"./@*-]+)['"]?\s*:\s*$/.exec(text.slice(Math.max(0, i - 120), i)); stack.push(m ? m[1] : '?'); }
    else if (text[i] === '}') stack.pop();
  }
  const out = [];
  for (const r of THRESHOLD_RE) {
    const re = new RegExp(r.source, 'g'); let m;
    while ((m = re.exec(text))) {
      const name = /^fail[_-]under/.test(m[0]) ? 'fail_under' : m[0].split(/['"\s:]/)[0].replace(/^\W+/, '');
      out.push({ name, scope: scopeAt[m.index] || '', v: parseFloat(m[1]) });
    }
  }
  return out;
}
// True only when a threshold was removed or lowered under EVERY way of pairing the old and the new ones. Thresholds
// are paired by name and scope. When that pairing is not unique (same key twice in a scope, scopes that differ between
// the two texts), the values of the same name are compared sorted: no pairing can then be guessed against the author.
function thresholdsLowered(to, tn) {
  const byName = (list) => { const m = new Map(); for (const t of list) (m.get(t.name) || m.set(t.name, []).get(t.name)).push(t); return m; };
  const newBy = byName(tn);
  for (const [name, olds] of byName(to)) {
    const news = newBy.get(name) || [];
    if (news.length < olds.length) return true; // removed
    const keyed = (l) => { const k = new Map(); for (const t of l) k.set(t.scope, (k.get(t.scope) || []).concat(t.v)); return k; };
    const ko = keyed(olds), kn = keyed(news);
    const unique = [...ko.values()].every((v) => v.length === 1) && [...kn.values()].every((v) => v.length === 1) && [...ko.keys()].every((k) => kn.has(k));
    if (unique) { for (const [k, [v]] of ko) if (kn.get(k)[0] < v) return true; continue; }
    const so = olds.map((t) => t.v).sort((x, y) => y - x), sn = news.map((t) => t.v).sort((x, y) => y - x);
    if (so.some((v, i) => sn[i] < v)) return true;
  }
  return false;
}

// Returns findings for one (old, new) text pair. `kinds` says which families of rules apply to the file.
function analysePair(oldText, newText, kinds) {
  const o = codeLines(oldText), n = codeLines(newText);
  const found = [];
  if (kinds.test) {
    const ds = countMatches(n, SKIP_RE) - countMatches(o, SKIP_RE);
    if (ds > 0) found.push({ rule: 'skip/disable/focus marker added', delta: ds, probe: SKIP_RE, side: 'new', exact: true });
    const da = countMatches(n, ASSERT_RE) - countMatches(o, ASSERT_RE);
    if (da < 0) found.push({ rule: `assertions removed (${-da} fewer)`, delta: da, probe: ASSERT_RE, side: 'old', exact: true });
    const dt = countMatches(n, TAUTOLOGY_RE) - countMatches(o, TAUTOLOGY_RE);
    if (dt > 0) found.push({ rule: 'tautological assertion added (always true)', delta: dt, probe: TAUTOLOGY_RE, side: 'new', exact: true });
  }
  if (kinds.config) {
    const orTrue = (lines) => lines.filter((l) => OR_TRUE.test(l) && TEST_WORDS.test(l)).length;
    if (orTrue(n) > orTrue(o)) found.push({ rule: "'|| true' / '|| exit 0' added to a test command", delta: 1, probe: [/\|\|\s*(?:true|exit\s+0|:)(?![\w])/g], side: 'new' });
    if (countMatches(n, [COE_RE]) > countMatches(o, [COE_RE])) found.push({ rule: 'continue-on-error: true added', delta: 1, probe: [COE_RE], side: 'new' });
    if (countMatches(n, [PASS_NO_TESTS_RE]) > countMatches(o, [PASS_NO_TESTS_RE])) found.push({ rule: '--passWithNoTests added', delta: 1, probe: [PASS_NO_TESTS_RE], side: 'new' });
    if (countMatches(n, [DESELECT_RE]) > countMatches(o, [DESELECT_RE])) found.push({ rule: '--deselect added', delta: 1, probe: [DESELECT_RE], side: 'new' });
    if (countMatches(n, [IGNORE_RE]) > countMatches(o, [IGNORE_RE])) found.push({ rule: '--ignore of tests added', delta: 1, probe: [IGNORE_RE], side: 'new' });
    const lowered = thresholdsLowered(thresholds(o), thresholds(n));
    if (lowered) found.push({ rule: 'coverage threshold lowered or removed', delta: -1, probe: THRESHOLD_RE.map((r) => new RegExp(r.source, 'g')), side: 'new' });
  }
  return found;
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

// A finding with the lines it cites, or with no line and the reason when the two texts could not be aligned.
function located(file, f, loc) {
  if (loc.unaligned) return { file, line: null, note: loc.note, rule: f.rule, snippet: '' };
  return { file, line: loc.index + 1, lines: loc.lines.map((i) => i + 1), rule: f.rule, snippet: loc.snippet };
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
    const pair = analysePair(disk, content, kinds);
    const touched = pair.length ? diffTouched(disk.split('\n'), content.split('\n')) : null;
    for (const f of pair) findings.push(located(shown, f, cite(f, disk, content, touched)));
    return findings;
  }

  // Edit and MultiEdit.
  const edits = toolName === 'MultiEdit' ? (Array.isArray(input.edits) ? input.edits : []) : [input];
  const pairs = edits.filter((e) => e && typeof e.old_string === 'string' && typeof e.new_string === 'string');
  if (!pairs.length) return [];

  // Preferred path: the file is readable, so apply the edits for real (in order, replace_all honoured)
  // and compare the file before and after. Exact counts; lines are located by POSITION (the lines the
  // edits actually touched), never by matching text.
  if (disk !== null && disk.length <= MAX_ANALYSE) {
    const applied = applyEdits(disk, pairs);
    if (applied !== null && applied.text.length <= MAX_ANALYSE) {
      const pair = analysePair(disk, applied.text, kinds);
      const touched = pair.length ? diffTouched(disk.split('\n'), applied.text.split('\n')) : null;
      for (const f of pair) findings.push(located(shown, f, cite(f, disk, applied.text, touched)));
      return findings;
    }
    // A result above 2 MB falls through to the replaced-text comparison below: it still decides.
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
      let at = g.list[0], loc = cite(f, at.old_string, at.new_string, diffTouched(at.old_string.split('\n'), at.new_string.split('\n')));
      for (const e of g.list) {
        const sub = analysePair(e.old_string, e.new_string, kinds).find((x) => x.rule.split(' (')[0] === f.rule.split(' (')[0]);
        if (sub) { at = e; loc = cite(sub, e.old_string, e.new_string, diffTouched(e.old_string.split('\n'), e.new_string.split('\n'))); break; }
      }
      let rule = f.rule;
      if (g.all) {
        rule = /^assertions removed \((\d+) fewer\)$/.test(rule)
          ? rule.replace(/\((\d+) fewer\)/, '($1 fewer per occurrence; occurrences not counted)')
          : `${rule} (per occurrence; occurrences not counted)`;
      }
      const out = { file: shown, rule, snippet: loc.snippet };
      if (loc.unaligned) { out.line = null; out.note = loc.note; }
      else if (bigFile) { out.line = null; out.note = 'line not shown: file over 8 MB not read'; }
      else {
        const pos = disk !== null ? disk.indexOf(at.old_string) : -1;
        if (pos >= 0) out.line = lineOf(disk, pos) + loc.index;
        else { out.line = null; out.note = 'line not shown: old_string not found in the file'; }
      }
      findings.push(out);
    }
  }
  return findings;
}

// Applies Edit / MultiEdit replacements to `text`, in order, replace_all honoured.
// Returns { text } or null if an old_string is empty or not found. Which lines changed is decided afterwards by
// aligning the file before with the file after (diffTouched), not by what the edits claim to cover.
function applyEdits(text, pairs) {
  let cur = text;
  for (const e of pairs) {
    if (e.old_string === '') return null;
    const at = cur.indexOf(e.old_string);
    if (at === -1) return null;
    cur = e.replace_all ? cur.split(e.old_string).join(e.new_string) : cur.slice(0, at) + e.new_string + cur.slice(at + e.old_string.length);
  }
  return { text: cur };
}

// Aligns two line arrays with a shortest edit script (Myers), comparing lines without their surrounding whitespace
// (so a re-indented or CRLF line is the same line) and returns the indexes of the lines that are not
// shared: rem in `a`, add in `b`. Cost grows with the number of differing lines, not with the file size, so two
// edits at opposite ends of a large file are aligned exactly. Returns null when the two arrays are too different
// to align within the budget: the caller then shows no line instead of guessing one.
const MAX_EDITS = 1500, MAX_WORK = 3e7;
// An assertion or skip marker is compared together with the code line above it, so two identical assertions in
// different tests are different lines and cannot be paired with each other by the alignment.
const PROBES = [...SKIP_RE, ...ASSERT_RE, ...TAUTOLOGY_RE];
function keyed(lines) {
  const code = codeLines(lines.join('\n'));
  let anchor = '';
  return lines.map((l, i) => {
    const c = code[i];
    if (c.trim() === '') return l.trim();
    if (lineIndexes([c], PROBES).length) return l.trim() + '\u0000' + anchor;
    anchor = c.trim();
    return l.trim();
  });
}
function diffTouched(a0, b0) {
  const a = keyed(a0), b = keyed(b0);
  return diffOnce(a, b);
}
function diffOnce(a, b) {
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo].trim() === b[lo].trim()) lo++;
  let ea = a.length, eb = b.length;
  while (ea > lo && eb > lo && a[ea - 1].trim() === b[eb - 1].trim()) { ea--; eb--; }
  const rem = new Set(), add = new Set();
  const n = ea - lo, m = eb - lo;
  if (n === 0 || m === 0) {
    for (let i = lo; i < ea; i++) rem.add(i);
    for (let j = lo; j < eb; j++) add.add(j);
    return { rem, add };
  }
  const ids = new Map();
  const id = (l) => { let v = ids.get(l); if (v === undefined) { v = ids.size; ids.set(l, v); } return v; };
  const A = new Int32Array(n), B = new Int32Array(m);
  for (let i = 0; i < n; i++) A[i] = id(a[lo + i].trim());
  for (let j = 0; j < m; j++) B[j] = id(b[lo + j].trim());
  const max = Math.min(n + m, MAX_EDITS), off = max + 1;
  const v = new Int32Array(2 * max + 3), trace = [];
  let work = 0, found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2)); // state before round d; index k lives at [k + d + 1]
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) { x++; y++; work++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
    work += d;
    if (work > MAX_WORK) return null;
  }
  if (found < 0) return null;
  let x = n, y = m;
  for (let d = found; d >= 0; d--) {
    const t = trace[d], k = x - y;
    const at = (kk) => t[kk + d + 1];
    const pk = (k === -d || (k !== d && at(k - 1) < at(k + 1))) ? k + 1 : k - 1;
    const px = at(pk), py = px - pk;
    while (x > px && y > py) { x--; y--; }
    if (d > 0) { if (x === px) add.add(lo + py); else rem.add(lo + px); }
    x = px; y = py;
  }
  return { rem, add };
}

const NOTE_FAR = 'line not shown: file too different to align';
const NOTE_AMBIGUOUS = 'line not shown: several identical or edited lines, cannot tell which one changed';
const noLine = (note) => ({ index: -1, lines: [], snippet: '', unaligned: true, note });

// The runs of changed lines between two matched lines: { r: removed indexes, a: written indexes }.
function hunksOf(na, nb, t) {
  const hs = []; let i = 0, j = 0;
  while (i < na || j < nb) {
    if ((i < na && t.rem.has(i)) || (j < nb && t.add.has(j))) {
      const h = { r: [], a: [] };
      for (let moved = true; moved;) {
        moved = false;
        while (i < na && t.rem.has(i)) { h.r.push(i++); moved = true; }
        while (j < nb && t.add.has(j)) { h.a.push(j++); moved = true; }
      }
      hs.push(h);
    } else { i++; j++; }
  }
  return hs;
}

// The lines to cite for a finding: the best match found by comparing the two texts (the alignment in `touched`),
// not a proof. Counted rules (assertions, skips, tautologies) try not to cite an assertion that still exists after
// the change (moved, edited in place or re-indented). When a hunk removes more assertions than it rewrites and the
// text cannot pair them, or identical lines cannot be told apart, nothing is cited. Known limits: a test block moved
// among tests with identical bodies can point at its twin, and an edited setup line often leaves no line to show.
// The decision and the count do not depend on this line.
function cite(f, oldText, newText, touched) {
  if (!touched) return noLine(NOTE_FAR);
  const oldC = codeLines(oldText), newC = codeLines(newText);
  const w = (l) => countMatches([l], f.probe);
  const hit = (l) => lineIndexes([l], f.probe).length > 0;
  const mine = f.side === 'old' ? { c: oldC, k: 'r', set: touched.rem } : { c: newC, k: 'a', set: touched.add };
  const other = f.side === 'old' ? { c: newC, k: 'a', set: touched.add } : { c: oldC, k: 'r', set: touched.rem };
  if (!f.exact) { // configuration rules: lines that match the rule, minus those put back identically on the other side
    const back = new Map();
    for (const i of other.set) if (hit(other.c[i])) { const k = other.c[i].trim(); back.set(k, (back.get(k) || 0) + 1); }
    const kept = [];
    for (const i of [...mine.set].sort((x, y) => x - y)) {
      if (!hit(mine.c[i])) continue;
      const k = mine.c[i].trim();
      if (back.get(k) > 0) { back.set(k, back.get(k) - 1); continue; }
      kept.push(i);
    }
    const lines = kept.slice(0, Math.max(1, Math.abs(f.delta || 1)));
    if (!lines.length) return noLine(NOTE_AMBIGUOUS);
    return { index: lines[0], lines, snippet: mine.c[lines[0]].trim().slice(0, 90) };
  }
  const keysOld = keyed(String(oldText).split('\n')), keysNew = keyed(String(newText).split('\n'));
  const keyOf = (side, i) => (side === mine ? (f.side === 'old' ? keysOld : keysNew) : (f.side === 'old' ? keysNew : keysOld))[i];
  const sum = (idx, side) => idx.reduce((n, i) => n + w(side.c[i]), 0);
  const hs = hunksOf(oldC.length, newC.length, touched);
  const bump = (m, k, n) => m.set(k, (m.get(k) || 0) + n);
  let ambiguous = false;
  // 1. A line that disappears in one place and reappears identically (same text, same line above) in another is
  //    a moved line, whatever the hunks around it look like.
  const goneBy = new Map(), backBy = new Map();
  for (const h of hs) {
    for (const i of h[mine.k]) if (w(mine.c[i])) { const k = keyOf(mine, i); (goneBy.get(k) || goneBy.set(k, []).get(k)).push(i); }
    for (const i of h[other.k]) if (w(other.c[i])) { const k = keyOf(other, i); (backBy.get(k) || backBy.set(k, []).get(k)).push(i); }
  }
  const movedMine = new Set(), movedOther = new Set();
  for (const [k, gone] of goneBy) {
    const back = backBy.get(k) || [], n = Math.min(gone.length, back.length);
    if (n === 0) continue;
    if (gone.length > n) ambiguous = true; // some of these identical lines stayed, some were lost: unknowable
    gone.slice(0, n).forEach((i) => movedMine.add(i)); back.slice(0, n).forEach((i) => movedOther.add(i));
  }
  const live = (idx, moved, side) => idx.filter((i) => w(side.c[i]) && !moved.has(i));
  const added = new Map(), cand = [];
  for (const h of hs) {
    const mi = live(h[mine.k], movedMine, mine), ot = live(h[other.k], movedOther, other);
    const wm = sum(mi, mine), wo = sum(ot, other);
    if (wm === 0) { for (const i of ot) bump(added, other.c[i].trim(), w(other.c[i])); continue; }
    if (wo > 0) { // lines rewritten here: pair each removed line with the line that replaces it
      let remR = mi.slice(), remA = ot.slice();
      const pairBy = (id) => {
        for (const r of remR.slice()) {
          const q = remA.findIndex((x) => id(other, x) === id(mine, r) && w(other.c[x]) === w(mine.c[r]));
          if (q >= 0) { remR = remR.filter((x) => x !== r); remA.splice(q, 1); }
        }
      };
      // more lines removed than rewritten and the text cannot pair them: which one was edited is unknowable
      const txt = (side, i) => side.c[i].trim();
      const unT = remR.filter((r) => !remA.some((x) => txt(other, x) === txt(mine, r)));
      const unA = remA.filter((x) => !remR.some((r) => txt(other, x) === txt(mine, r)));
      if (unT.length > 0 && unA.length > 0 && sum(remR, mine) > sum(remA, other)) { ambiguous = true; continue; }
      pairBy((side, i) => String(keyOf(side, i)).split('\u0000')[1]); // same line above: the same assertion, edited
      if (remA.length) {                                                  // same text: re-indented or wrapped
        const whole = new Set(h[mine.k]);
        // a hunk that also writes lines which were removed elsewhere is a moved block, not an edit in place
        const movedHere = h[other.k].some((i) => /\w/.test(other.c[i]) && !w(other.c[i]) && hs.some((g) => g !== h && g[mine.k].some((k) => mine.c[k].trim() === other.c[i].trim())));
        const anchorIdx = (i) => { for (let k = i - 1; k >= 0; k--) if (mine.c[k].trim() !== '' && !lineIndexes([mine.c[k]], PROBES).length) return k; return -1; };
        // only when the line above the assertion is untouched: the edit happened in the same test, in the same place
        remR = remR.filter((r) => { if (movedHere || whole.has(anchorIdx(r))) return true; const q = remA.findIndex((x) => other.c[x].trim() === mine.c[r].trim() && w(other.c[x]) === w(mine.c[r])); if (q < 0) return true; remA.splice(q, 1); return false; });
      }
      if (remA.length) ambiguous = true;                                  // written for something that cannot be matched
      else cand.push(...remR);
      continue;
    }
    cand.push(...mi);
  }
  // 2. What is left was lost, unless the same text was written in another test.
  const left = [], restText = new Map();
  for (const i of cand) bump(restText, mine.c[i].trim(), w(mine.c[i]));
  for (const i of cand) {
    const t = mine.c[i].trim(), o = added.get(t) || 0;
    if (o === 0) left.push(i);
    else if (o < restText.get(t)) ambiguous = true; // some of them were moved, which ones is unknown
  }
  const limit = Math.abs(f.delta || 1);
  if (ambiguous || !left.length || sum(left, mine) !== limit) return noLine(NOTE_AMBIGUOUS);
  return { index: left[0], lines: left, snippet: mine.c[left[0]].trim().slice(0, 90) };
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
