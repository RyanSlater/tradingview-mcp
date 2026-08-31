/**
 * Shared payload-template tokenizer.
 *
 * Extracted verbatim from tests/payload_syntax.test.js (2026-08-31, A3) so that
 * more than one guard can ask the same question: WHICH template literals in this
 * repo are in-page payloads shipped to CDP Runtime.evaluate, as opposed to prose
 * (tool descriptions, error messages)?
 *
 * payload_syntax.test.js asks whether those payloads PARSE.
 * batch_payload_injection.test.js asks whether any of them interpolates a
 * caller-supplied value into a JS string literal.
 *
 * Both questions are worthless if asked of prose, and both are vacuous if asked
 * of the wrong set of templates — so the classifier is shared rather than
 * reimplemented, and payload_syntax.test.js still asserts the set is non-empty.
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (entry.endsWith('.js')) out.push(p);
  }
  return out;
}

// ── Template-literal extraction ──────────────────────────────────────────────
// A real tokenizer pass, because a naive backtick split cannot tell a template
// from a backtick inside a string, a comment, or a regex character class.
export const SUB = ''; // marker for a ${…} substitution site

export function collectTemplates(s) {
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
      out.push({ start, end: i, line, raw, source: s.slice(start + 1, i - 1) });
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
export function cook(raw) {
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
export const isPayload = (t) => /\bfunction\s*[\w$]*\s*\([^)]*\)\s*\{|=>\s*[{(]|\bdocument\.\w+\s*[.(]|\bwindow\.\w+\s*[.(=]|\bfetch\s*\(\s*['"]/.test(t);

// …but a content heuristic cannot see a BARE-EXPRESSION payload. `${CHART_API}.resolution()`
// carries no structural signal at all and would be skipped, yet it ships to the page
// exactly like the others — 25 such templates exist in this repo (review 2026-08-13,
// A3-C3). So the call site is a second, decisive signal: a template handed STRAIGHT to
// evaluate()/evaluateAsync() is code by construction, whatever it looks like.
const CALLSITE = /evaluate(Async)?\s*\(\s*$/;
export const isChecked = (src, t) => isPayload(cook(t.raw)) || CALLSITE.test(src.slice(Math.max(0, t.start - 60), t.start));
