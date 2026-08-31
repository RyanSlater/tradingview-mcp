/**
 * Payload-template SCOPE net.
 *
 * The class this exists for, in one line: a `${…}` substitution can name an
 * identifier that is not in scope where the template is written, and nothing in
 * this repo notices until the tool is called for real.
 *
 * It has now shipped three times in one review chain, each time with a fully
 * green suite, because every guard over these payloads was a source-TEXT scan:
 * a regex can see that `${escapedId}` is present, but it cannot see that
 * `escapedId` is declared in a DIFFERENT function. The live symptom is a
 * ReferenceError thrown in Node while BUILDING the payload — the CDP call is
 * never made, so the tool is 100% dead for every caller, not merely wrong on
 * some input. Concretely: `indicator_toggle_visibility` shipped in `5a7b02b`
 * with `'Study not found: ${escapedId}'` after the fix round had renamed that
 * binding to `entityLit`, and the 559-test suite stayed green.
 *
 * The net: for every in-page payload template, work out which identifiers are
 * actually in scope at that point (module scope + the enclosing top-level
 * function), then ACTUALLY BUILD the template with `new Function` in a scope
 * holding exactly those names. A substitution naming anything else throws
 * ReferenceError, which is the finding.
 *
 * Deliberately approximate in ONE direction only. The scope set is built to be
 * OVER-inclusive (an unparsed declaration form adds a name that is not really
 * there), so the net can miss a dangling identifier but cannot invent one — a
 * guard that cries wolf gets deleted, and a false positive here would be a
 * failing test on correct code. Every failure it reports is real.
 */

const RESERVED = new Set([
  'function', 'return', 'if', 'else', 'for', 'while', 'var', 'let', 'const', 'class', 'new',
  'this', 'typeof', 'instanceof', 'in', 'of', 'do', 'switch', 'case', 'default', 'break',
  'continue', 'try', 'catch', 'finally', 'throw', 'delete', 'void', 'yield', 'await', 'async',
  'import', 'export', 'extends', 'super', 'null', 'true', 'false', 'with', 'debugger', 'enum',
  'arguments', 'eval', 'static', 'implements', 'interface', 'package', 'private', 'protected',
  'public',
]);

/**
 * Balanced-delimiter scan that honours comments, strings, templates and regex
 * literals. A naive brace counter desynchronises on a `{` inside a comment or a
 * regex character class, which silently merges two functions into one scope and
 * makes the whole net vacuous.
 */
export function skipBalanced(s, i, open, close) {
  let d = 0;
  let prevSig = '';
  for (; i < s.length; i++) {
    const c = s[i], n = s[i + 1];
    if (c === '/' && n === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++; i++; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i++;
      while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; }
      prevSig = q; continue;
    }
    if (c === '/' && !/[\w$)\]]/.test(prevSig)) {
      i++;
      let cls = false;
      while (i < s.length) {
        if (s[i] === '\\') { i += 2; continue; }
        if (s[i] === '[') cls = true;
        else if (s[i] === ']') cls = false;
        else if ((s[i] === '/' && !cls) || s[i] === '\n') break;
        i++;
      }
      prevSig = '/'; continue;
    }
    if (c === open) d++;
    else if (c === close) { d--; if (d === 0) return i + 1; }
    if (!/\s/.test(c)) prevSig = c;
  }
  return i;
}

/** Top-level function declarations, brace-matched over the real BODY. */
export function topLevelFunctions(src) {
  const out = [];
  const re = /^(?:export\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)\s*\(/gm;
  let m;
  while ((m = re.exec(src))) {
    const paren = src.indexOf('(', m.index + m[0].length - 1);
    if (paren < 0) continue;
    const afterParams = skipBalanced(src, paren, '(', ')');
    const open = src.indexOf('{', afterParams);
    if (open < 0) continue;
    const end = skipBalanced(src, open, '{', '}');
    out.push({ name: m[1], start: m.index, end, params: src.slice(paren, afterParams), text: src.slice(open, end) });
    re.lastIndex = end;
  }
  return out;
}

function addNames(set, s) {
  for (const part of String(s).split(',')) {
    // Strip the INITIALISER first, then resolve a destructuring rename
    // (`{ a: b }` binds `b`). The other order loses every declarator whose
    // initialiser contains a colon — a URL string, a ternary, an object literal.
    const t = part.split('=')[0].split(':').pop().replace(/[{}[\]().\s]/g, '').replace(/^\.\.\./, '').trim();
    if (/^[A-Za-z_$][\w$]*$/.test(t) && !RESERVED.has(t)) set.add(t);
  }
}

/** Identifiers a chunk of source binds. Over-inclusive by design (see header). */
export function declaredNames(text) {
  const n = new Set();
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([^;\n]+)/g)) addNames(n, m[1]);
  for (const m of text.matchAll(/\bfunction\s*\*?\s*([\w$]+)/g)) addNames(n, m[1]);
  for (const m of text.matchAll(/\bcatch\s*\(\s*([\w$]+)/g)) addNames(n, m[1]);
  for (const m of text.matchAll(/\bimport\s+(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?/g)) { if (m[1]) addNames(n, m[1]); if (m[2]) addNames(n, m[2]); }
  for (const m of text.matchAll(/\(([^()]*)\)\s*=>/g)) addNames(n, m[1]);
  for (const m of text.matchAll(/(?:^|[^\w$.])([\w$]+)\s*=>/gm)) addNames(n, m[1]);
  for (const m of text.matchAll(/\bfunction\s*\*?\s*[\w$]*\s*\(([^()]*)\)/g)) addNames(n, m[1]);
  for (const m of text.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+([\w$]+)/g)) addNames(n, m[1]);
  return n;
}

/**
 * A value that survives property access, calls and stringification, so the ONLY
 * thing that can throw while building a payload is an unbound identifier.
 */
function anyValue() {
  const f = function () { return f; };
  return new Proxy(f, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => 'X' : (k === 'then' ? undefined : anyValue())),
    apply: () => anyValue(),
    has: () => true,
  });
}

/**
 * Build every in-page payload template in `src` inside its own scope.
 * @returns {{built:number, failures:Array<{line:number,error:string}>}}
 */
export function buildableFailures(src, { collectTemplates, isChecked }) {
  const fns = topLevelFunctions(src);
  let moduleScope = src;
  for (const f of [...fns].reverse()) moduleScope = moduleScope.slice(0, f.start) + moduleScope.slice(f.end);
  const moduleNames = declaredNames(moduleScope);
  for (const f of fns) moduleNames.add(f.name);

  let built = 0;
  const failures = [];
  for (const t of collectTemplates(src)) {
    if (!isChecked(src, t)) continue;
    const fn = fns.find((f) => t.start > f.start && t.start < f.end);
    const names = new Set(moduleNames);
    if (fn) { addNames(names, fn.params); for (const x of declaredNames(fn.text)) names.add(x); }
    const params = [...names];
    try {
      // eslint-disable-next-line no-new-func
      const build = new Function(...params, 'return `' + t.source + '`;');
      build(...params.map(() => anyValue()));
      built++;
    } catch (e) {
      failures.push({ line: t.line, error: `${e.constructor.name}: ${e.message}` });
    }
  }
  return { built, failures };
}
