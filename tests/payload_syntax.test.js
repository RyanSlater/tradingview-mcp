/**
 * EMITTED-PAYLOAD SYNTAX NET — repo-wide.
 *
 * Everything this server runs inside TradingView is a STRING built by template
 * literal and handed to connection.evaluate() / evaluateAsync(). The module can
 * therefore compile perfectly, import cleanly, and pass every stub-driven test
 * while the string it actually ships is not valid JavaScript. The failure only
 * ever appears in the browser, at runtime, as a bare
 *   "JS evaluation error: SyntaxError: …"
 * with no indication of which payload or which line.
 *
 * This class has now bitten five times:
 *   1-3. a BACKTICK inside a comment in LEGEND_CHROME_JS terminated the literal
 *        (three times in one round, editing those same comments);
 *   4.   the buffer-verify payload's `\\r\\n` was flattened to `\r\n`, emitting a
 *        real CR/LF and making /<CR><LF>/g an unterminated regex literal;
 *   5.   2026-08-13, LIVE: the COMMENT added to warn about (4) spelled its own
 *        example with single backslashes. It collapsed to a real CR/LF, ended the
 *        comment line early, and left " / " alone on the next line — an
 *        unterminated regex literal. Every pine_open that reached the legend or
 *        overlay relink route died with
 *        "SyntaxError: Invalid regular expression: missing /", caller-independent,
 *        with a shorttitle containing zero regex metacharacters.
 *
 * The pre-existing guard in pine_open_legend.test.js only reached EXPORTED
 * constants and builders named *Js — the broken payload was an inline template
 * inside a function body, so nothing looked at it. This file is the general net:
 * it reads the SOURCE of every module under src/ and scripts/, extracts every
 * template literal, and checks it. No export, no naming convention, and no test
 * exercising the code path is required.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (entry.endsWith('.js')) out.push(p);
  }
  return out;
}

const FILES = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'scripts'))];

// ── Template-literal extraction ──────────────────────────────────────────────
// A real tokenizer pass, because a naive backtick split cannot tell a template
// from a backtick inside a string, a comment, or a regex character class.
const SUB = ''; // marker for a ${…} substitution site

function collectTemplates(s) {
  const out = [];
  let i = 0;
  let prevSig = ''; // last significant char — disambiguates regex from division
  while (i < s.length) {
    const c = s[i], n = s[i + 1];
    if (c === '/' && n === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++; i += 2; continue; }
    if (c === '"' || c === "'") {
      const q = c; i++;
      while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; }
      i++; prevSig = q; continue;
    }
    if (c === '/' && !/[\w$)\]]/.test(prevSig)) { i = skipRegex(s, i); prevSig = '/'; continue; }
    if (c === '`') {
      const start = i;
      const line = s.slice(0, i).split('\n').length;
      i++;
      let raw = '';
      while (i < s.length && s[i] !== '`') {
        if (s[i] === '\\') { raw += s[i] + (s[i + 1] ?? ''); i += 2; continue; }
        if (s[i] === '$' && s[i + 1] === '{') { i = skipSubstitution(s, i); raw += SUB; continue; }
        raw += s[i]; i++;
      }
      i++;
      out.push({ start, line, raw });
      prevSig = '`'; continue;
    }
    if (!/\s/.test(c)) prevSig = c;
    i++;
  }
  return out;
}

// Skip a regex literal starting at `i` (caller has decided it is one).
function skipRegex(s, i) {
  i++;
  let cls = false;
  while (i < s.length) {
    if (s[i] === '\\') { i += 2; continue; }
    if (s[i] === '[') cls = true;
    else if (s[i] === ']') cls = false;
    else if ((s[i] === '/' && !cls) || s[i] === '\n') break;
    i++;
  }
  i++;
  while (i < s.length && /[gimsuyd]/.test(s[i])) i++;
  return i;
}

// Skip a ${…}, honouring nested braces, strings, templates AND regex literals.
// The regex case is load-bearing, not defensive: this repo escapes interpolated
// values with `.replace(/'/g, "\\'")`, so a substitution routinely contains a
// regex literal whose BODY is a quote character. Treating that quote as a string
// delimiter desynchronises the scan for the rest of the file.
function skipSubstitution(s, i) {
  i += 2;
  let depth = 1;
  let prevSig = '(';
  while (i < s.length && depth > 0) {
    const ch = s[i], nx = s[i + 1];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '/' && nx === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (ch === '/' && nx === '*') { i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++; i += 2; continue; }
    if (ch === '/' && !/[\w$)\]]/.test(prevSig)) { i = skipRegex(s, i); prevSig = '/'; continue; }
    if (ch === '`') { i = skipTemplate(s, i); prevSig = '`'; continue; }
    if (ch === '"' || ch === "'") { const q = ch; i++; while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; } i++; prevSig = q; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { i++; break; } }
    if (!/\s/.test(ch)) prevSig = ch;
    i++;
  }
  return i;
}

function skipTemplate(s, i) {
  i++;
  while (i < s.length && s[i] !== '`') {
    if (s[i] === '\\') { i += 2; continue; }
    if (s[i] === '$' && s[i + 1] === '{') { i = skipSubstitution(s, i); continue; }
    i++;
  }
  return i + 1;
}

// ── Escape semantics ─────────────────────────────────────────────────────────
// What the template literal ACTUALLY produces, which is the text V8 parses in
// the page. This is the step every one of the five regressions forgot.
function cook(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\') { out += raw[i]; continue; }
    const c = raw[++i];
    if (c === undefined) { out += '\\'; break; }
    const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };
    if (c === '\n') continue;                       // LineContinuation: newline removed
    if (Object.prototype.hasOwnProperty.call(simple, c)) { out += simple[c]; continue; }
    if (c === 'x') { out += String.fromCharCode(parseInt(raw.substr(i + 1, 2), 16) || 0); i += 2; continue; }
    if (c === 'u') {
      if (raw[i + 1] === '{') { const end = raw.indexOf('}', i); out += String.fromCodePoint(parseInt(raw.slice(i + 2, end), 16) || 0); i = end; continue; }
      out += String.fromCharCode(parseInt(raw.substr(i + 1, 4), 16) || 0); i += 4; continue;
    }
    out += c;                                        // \\ → \, \` → `, \d → d, …
  }
  return out;
}

// A template is a PAYLOAD if it looks like JavaScript destined for the page.
// Deliberately narrow: prose templates (tool descriptions, error messages) are
// not code and must not be parsed as such.
// Structural signals only — a prose template that merely NAMES a browser API
// ("window.open threw: …") is an error message, not code.
const isPayload = (t) => /\bfunction\s*[\w$]*\s*\([^)]*\)\s*\{|=>\s*[{(]|\bdocument\.\w+\s*[.(]|\bwindow\.\w+\s*[.(=]|\bfetch\s*\(\s*['"]/.test(t);

// …but a content heuristic cannot see a BARE-EXPRESSION payload. `${CHART_API}.resolution()`
// carries no structural signal at all and would be skipped, yet it ships to the page
// exactly like the others — 25 such templates exist in this repo (review 2026-08-13,
// A3-C3). So the call site is a second, decisive signal: a template handed STRAIGHT to
// evaluate()/evaluateAsync() is code by construction, whatever it looks like.
const CALLSITE = /evaluate(Async)?\s*\(\s*$/;
const isChecked = (src, t) => isPayload(cook(t.raw)) || CALLSITE.test(src.slice(Math.max(0, t.start - 60), t.start));

// ── Substitution placeholders ────────────────────────────────────────────────
// A ${…} site can sit in an expression slot, a statement slot, or inside a
// string literal in the payload. One placeholder cannot be valid in all three,
// so the probe tries several and the payload passes if ANY of them parses — a
// genuine syntax error in the surrounding TEXT fails under every one of them,
// which is the property that matters.
const VARIANTS = ['__TVMCP_SUB__', '__TVMCP_SUB__;', '0', "''"];

// Replace each marker, choosing a string-safe token when the site is inside a
// quoted string in the emitted payload (e.g. createStudy('${name}')).
function fillMarkers(cooked, variant) {
  let out = '';
  let quote = null;
  for (let i = 0; i < cooked.length; i++) {
    const c = cooked[i];
    if (c === SUB) { out += quote ? 'SUB' : variant; continue; }
    if (quote) {
      out += c;
      if (c === '\\') { out += cooked[++i] ?? ''; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && cooked[i + 1] === '/') { while (i < cooked.length && cooked[i] !== '\n') { out += cooked[i]; i++; } out += '\n'; continue; }
    if (c === '/' && cooked[i + 1] === '*') { while (i < cooked.length && !(cooked[i] === '*' && cooked[i + 1] === '/')) { out += cooked[i]; i++; } out += '*/'; i += 1; continue; }
    if (c === '"' || c === "'") quote = c;
    out += c;
  }
  return out;
}

// Does this cooked payload parse under ANY placeholder choice? A real syntax
// error in the payload TEXT fails under every one of them; a placeholder that
// happens to land in an awkward slot does not.
function payloadParses(cooked) {
  let lastErr = null;
  for (const v of VARIANTS) {
    for (const text of [fillMarkers(cooked, v), cooked.split(SUB).join(v)]) {
      try { new Function(text); return { ok: true }; }
      catch (e) { lastErr = e.message; }
    }
  }
  return { ok: false, error: lastErr };
}

const rel = (f) => relative(ROOT, f).replace(/\\/g, '/');

describe('every emitted in-page payload in the repo is valid JavaScript', () => {
  it('parses under new Function()', () => {
    const failures = [];
    for (const file of FILES) {
      const src = readFileSync(file, 'utf8');
      for (const t of collectTemplates(src)) {
        const cooked = cook(t.raw);
        if (!isChecked(src, t)) continue;
        const r = payloadParses(cooked);
        if (!r.ok) failures.push(`${rel(file)}:${t.line} — ${r.error}`);
      }
    }
    assert.deepEqual(failures, [], `emitted payloads must parse:\n  ${failures.join('\n  ')}`);
  });

  // The sharp rule behind regressions 4 and 5. A single-backslash \n or \r
  // inside a template literal is NOT the two characters the author sees — it is
  // a real line terminator in the shipped source. It ends comments early and
  // makes any regex literal it lands in unterminated. Doubling is the fix, and
  // there is no legitimate exception in this repo: a payload that wants the
  // two-character escape (source.split('\\n'), /\\r\\n/g) must double it, and a
  // payload that wants a real newline already has the template's own newlines.
  it('no payload collapses an escape into a line terminator', () => {
    const violations = [];
    for (const file of FILES) {
      const src = readFileSync(file, 'utf8');
      for (const t of collectTemplates(src)) {
        if (!isChecked(src, t)) continue;
        // Walk runs of backslashes: an ODD run escapes the character after it.
        for (let i = 0; i < t.raw.length; i++) {
          if (t.raw[i] !== '\\') continue;
          let run = 0;
          while (t.raw[i + run] === '\\') run++;
          const c = t.raw[i + run];
          if (run % 2 === 1) {
            const emits = c === 'n' || c === 'r' || c === '\n'
              || (c === 'u' && /^(000a|000d|2028|2029)$/i.test(t.raw.substr(i + run + 1, 4)))
              || (c === 'x' && /^(0a|0d)$/i.test(t.raw.substr(i + run + 1, 2)));
            if (emits) {
              const at = src.slice(0, t.start).split('\n').length
                + t.raw.slice(0, i).split('\n').length - 1;
              violations.push(`${rel(file)}:~${at} — "\\${c}" collapses to a real line terminator; double it`);
            }
          }
          i += run - 1;
        }
      }
    }
    assert.deepEqual(violations, [], `payload escapes must be doubled:\n  ${violations.join('\n  ')}`);
  });

  // Regressions 1-3. A raw backtick inside a template ENDS it, which usually
  // breaks the module import outright — but only if the resulting text happens
  // to be invalid. Assert it directly so the diagnosis is one line, not a hunt.
  it('no payload contains an unescaped backtick', () => {
    const violations = [];
    for (const file of FILES) {
      const src = readFileSync(file, 'utf8');
      for (const t of collectTemplates(src)) {
        if (!isChecked(src, t)) continue;
        if (cook(t.raw).includes('`')) violations.push(`${rel(file)}:${t.line}`);
      }
    }
    assert.deepEqual(violations, [], `a backtick in a payload ends its template literal:\n  ${violations.join('\n  ')}`);
  });

  it('scans a non-trivial number of payloads (the net must not silently empty)', () => {
    let payloads = 0;
    for (const file of FILES) {
      const src = readFileSync(file, 'utf8');
      for (const t of collectTemplates(src)) {
        if (isChecked(src, t)) payloads++;
      }
    }
    // Guards against a refactor that moves payloads somewhere this walk cannot
    // see, which would turn every assertion above into a vacuous pass.
    assert.ok(payloads > 100, `expected >100 in-page payloads, found ${payloads}`);
    assert.ok(FILES.length > 30, `expected >30 source files, found ${FILES.length}`);
  });
});

// ── The specific 2026-08-13 defect, pinned ───────────────────────────────────
describe('pine_open buffer-verify payload (the 2026-08-13 live failure)', () => {
  it('emits a payload that parses, with no literal CR/LF from an escape', () => {
    const src = readFileSync(join(ROOT, 'src', 'core', 'pine.js'), 'utf8');
    const templates = collectTemplates(src).filter((t) => t.raw.includes('buffer_matches_saved:'));
    assert.equal(templates.length, 1, 'exactly one buffer-verify payload must exist');
    const cooked = cook(templates[0].raw);
    const r = payloadParses(cooked);
    assert.ok(r.ok, `the buffer-verify payload must parse — got: ${r.error}`);
    // The live failure was a CR/LF that an ESCAPE produced, not one the author
    // typed. Assert the emitted text carries no line terminator that the raw
    // template did not already have.
    // Counted RELATIVE to the template source, not absolutely: this repo is
    // checked out with core.autocrlf=true, so every template legitimately carries
    // a real CRLF at each line end. What may never happen is the emitted text
    // gaining a terminator the source did not have.
    const count = (s, ch) => s.split(ch).length - 1;
    assert.equal(count(cooked, '\n'), count(templates[0].raw, '\n'),
      'the emitted payload gained a newline the template source does not have — a collapsed escape');
    assert.equal(count(cooked, '\r'), count(templates[0].raw, '\r'),
      'the emitted payload gained a carriage return the template source does not have — a collapsed escape');
  });

  it('still normalises CRLF in the emitted source (the escapes survive)', () => {
    const src = readFileSync(join(ROOT, 'src', 'core', 'pine.js'), 'utf8');
    const line = src.split('\n').find((l) => l.includes('function lf(s) { return'));
    assert.ok(line, 'the line-ending normaliser must still exist');
    const emitted = new Function('return `' + line.trim() + '`')();
    const lf = new Function(`${emitted} return lf;`)();
    assert.equal(lf('a\r\nb'), 'a\nb');
  });
});
