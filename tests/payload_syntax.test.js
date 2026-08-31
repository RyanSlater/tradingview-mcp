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
import { readFileSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// The tokenizer + payload classifier live in a shared helper (2026-08-31, A3):
// tests/batch_payload_injection.test.js asks a DIFFERENT question of the same
// set of templates, and two copies of this classifier would drift apart.
import { SUB, walk, collectTemplates, cook, isChecked } from './helpers/payload_templates.js';
import { buildableFailures } from './helpers/payload_scope.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const FILES = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'scripts'))];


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

// ── SCOPE net (A3 re-clearance, 2026-08-31) ──────────────────────────────────
// The net above proves a payload PARSES. It cannot prove the payload can be
// BUILT: `${escapedId}` parses perfectly and throws ReferenceError in Node the
// moment the template is evaluated, because that binding lives in a different
// function. That defect shipped in 5a7b02b (indicator_toggle_visibility, dead
// for every caller) with all 559 tests green, because every guard over these
// payloads was a source-TEXT scan and text cannot see scope.
//
// This builds each payload for real, in a scope holding exactly the identifiers
// available where it is written. See tests/helpers/payload_scope.js for why the
// scope set is deliberately over-inclusive (it can miss, it cannot cry wolf).
describe('every emitted in-page payload can actually be BUILT', () => {
  it('no payload substitution names an out-of-scope identifier', () => {
    const failures = [];
    let built = 0;
    for (const file of FILES) {
      const src = readFileSync(file, 'utf8');
      const r = buildableFailures(src, { collectTemplates, isChecked });
      built += r.built;
      for (const f of r.failures) failures.push(`${rel(file)}:${f.line} — ${f.error}`);
    }
    assert.deepEqual(failures, [],
      `payload templates that cannot be built:\n  ${failures.join('\n  ')}`);
    assert.ok(built > 100, `expected >100 buildable payloads, built ${built} — the net has gone vacuous`);
  });

  // Competence check, pinned to the actual regression. A net that passes on the
  // fixed tree but would not have caught the defect is worth nothing, so the
  // subject here is the verbatim shape that shipped.
  it('catches the 5a7b02b regression shape (a binding renamed in the same edit)', () => {
    const fixture = [
      "import { evaluate } from '../connection.js';",
      '',
      'export async function setInputs({ entity_id }) {',
      '  const escapedId = JSON.stringify(entity_id);',
      '  return await evaluate(`chart.getStudyById(${escapedId})`);',
      '}',
      '',
      'export async function toggleVisibility({ entity_id, visible }) {',
      '  const entityLit = JSON.stringify(String(entity_id));',
      '  return await evaluate(`',
      '    (function() {',
      '      var study = chart.getStudyById(${entityLit});',
      "      if (!study) return { error: 'Study not found: ${escapedId}' };",
      '      study.setVisible(${visible});',
      '    })()',
      '  `);',
      '}',
    ].join('\n');
    const r = buildableFailures(fixture, { collectTemplates, isChecked });
    assert.equal(r.failures.length, 1, 'the dangling identifier must be the one and only failure');
    assert.match(r.failures[0].error, /ReferenceError: escapedId is not defined/);
    // The sibling function, where `escapedId` IS in scope, must still build.
    assert.equal(r.built, 1, 'the correctly-scoped sibling payload must still build');
  });
});
