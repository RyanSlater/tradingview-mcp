/**
 * CWE-22 — `capture_screenshot` wrote outside the screenshots directory.
 *
 * Found 2026-07-31 by the Tier-3 scheduler-fix review chain (Finding 5,
 * verified at source by A3); queued by Ryan the same day; fixed 2026-08-31.
 *
 * The pre-fix line was, verbatim (src/core/capture.js:16-17):
 *
 *     const fname = filename || `tv_${region}_${ts}`;
 *     const filePath = join(SCREENSHOT_DIR, `${fname}.png`);
 *
 * `join` RESOLVES `..` segments, so a single tool argument
 * (`filename: "../../evil"`) chose an arbitrary write destination. Absolute
 * paths failed with a double-nest ENOENT rather than escaping — luck, not a
 * control, and not something to rely on.
 *
 * PLANTED-DEFECT PROBE: `describe('the defect this fixes …')` below RE-CREATES
 * the unfixed expression inline and asserts that it escapes. If a future change
 * makes the naive form safe (or the probe stops exercising the escape), that
 * block fails and the rest of this file loses its meaning. The `resolve*`
 * blocks then assert the shipped code does NOT escape on the same inputs, so
 * reverting src/core/capture.js turns this file red.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve, sep, isAbsolute } from 'node:path';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');

// Computed here rather than imported, so the PROBE block below is independent
// of the module under test: on unfixed code the probe still runs and still
// proves the defect, and only the fix blocks go red.
const SCREENSHOT_DIR = resolve(__dirname, '..', 'screenshots');

// Lazy import: unfixed code has no `resolveScreenshotPath`, and an import crash
// would mask which contract is missing.
let mod = null;
let modError = null;
try {
  mod = await import('../src/core/capture.js');
} catch (err) {
  modError = err;
}
/** The fixed API, or a clear failure naming the missing contract. */
function api() {
  assert.ok(
    mod && typeof mod.resolveScreenshotPath === 'function' && typeof mod.safeSegment === 'function',
    'src/core/capture.js must export safeSegment + resolveScreenshotPath (CWE-22 containment)'
    + (modError ? ` — import failed: ${modError.message}` : '')
  );
  return mod;
}
const safeSegment = (...a) => api().safeSegment(...a);
const resolveScreenshotPath = (...a) => api().resolveScreenshotPath(...a);

/** True when `p` is inside `root` (or is `root` itself). */
function contains(root, p) {
  const r = resolve(root);
  const t = resolve(p);
  return t === r || (t + sep).startsWith(r + sep);
}

// Every one of these is a caller-supplied `filename` for `capture_screenshot`.
const ATTACKS = [
  '../../evil',
  '../../../../../../Windows/System32/evil',
  '..\\..\\evil',
  '..\\..\\..\\Users\\ryans\\.claude\\settings',
  'sub/dir/evil',
  'sub\\dir\\evil',
  './../evil',
  '..',
  '../',
  '....//....//evil',
  'C:\\Windows\\Temp\\evil',
  'C:evil',
  '/etc/cron.d/evil',
  '\\\\server\\share\\evil',
];

// ── The planted defect: prove the unfixed expression really escapes ──────────
describe('the defect this fixes — the pre-2026-08-31 expression escapes SCREENSHOT_DIR', () => {
  // Verbatim reconstruction of the unfixed code path.
  const unfixed = (filename, region, ts) => {
    const fname = filename || `tv_${region}_${ts}`;
    return join(SCREENSHOT_DIR, `${fname}.png`);
  };

  it('a relative-traversal filename lands OUTSIDE the screenshots directory', () => {
    const escaped = unfixed('../../evil', 'full', 'TS');
    assert.equal(
      contains(SCREENSHOT_DIR, escaped), false,
      'probe is dead: the naive join no longer escapes, so this suite proves nothing'
    );
  });

  it('the escape is reachable through the DEFAULT name too, via `region`', () => {
    const escaped = unfixed(undefined, '../../../evil', 'TS');
    assert.equal(contains(SCREENSHOT_DIR, escaped), false);
  });

  it('the Windows-separator traversal escapes too, on a Windows host', { skip: sep !== '\\' }, () => {
    const escaped = unfixed('..\\..\\evil', 'full', 'TS');
    assert.equal(contains(SCREENSHOT_DIR, escaped), false);
  });

});

// Kept OUTSIDE the probe block so that block stays pure-defect and green on
// unfixed code — the probe proves the hole, this proves the plug.
const unfixedPath = (filename, region, ts) => {
  const fname = filename || `tv_${region}_${ts}`;
  return join(SCREENSHOT_DIR, `${fname}.png`);
};

// ── The fix ─────────────────────────────────────────────────────────────────
describe('resolveScreenshotPath — containment', () => {
  it('the module agrees with this suite about where screenshots live', () => {
    assert.equal(resolve(api().SCREENSHOT_DIR), SCREENSHOT_DIR);
  });

  // Not every attack ESCAPES under the unfixed join — `sub/dir/evil` writes into
  // a nested directory, `C:evil` makes a colon-bearing name, an absolute POSIX
  // path is re-rooted. Those are still not what the caller asked for and still
  // not names the tool should accept, so the platform-independent claim is: the
  // fix changes the destination for EVERY input in the corpus.
  it('changes the destination for every attack in the corpus', () => {
    for (const attack of ATTACKS) {
      const before = unfixedPath(attack, 'full', 'TS');
      const after = resolveScreenshotPath({ filename: attack, stamp: 'TS' }).file_path;
      assert.notEqual(
        resolve(after), resolve(before),
        `unchanged destination for ${JSON.stringify(attack)} — the fix does not cover it`
      );
    }
  });

  for (const attack of ATTACKS) {
    it(`stays inside SCREENSHOT_DIR for filename ${JSON.stringify(attack)}`, () => {
      const out = resolveScreenshotPath({ filename: attack, stamp: 'TS' });
      assert.ok(
        contains(SCREENSHOT_DIR, out.file_path),
        `escaped to ${out.file_path}`
      );
      assert.equal(out.sanitized, true, 'an attack input must be reported as sanitized');
      assert.equal(out.requested, attack, 'the original request is preserved for disclosure');
    });
  }

  it('sanitizes the `region` component of the DEFAULT name', () => {
    const out = resolveScreenshotPath({ region: '../../../evil', stamp: 'TS' });
    assert.ok(contains(SCREENSHOT_DIR, out.file_path));
    assert.equal(out.basename, 'tv_evil_TS.png');
  });

  it('leaves an ordinary filename alone and reports it unsanitized', () => {
    const out = resolveScreenshotPath({ filename: 'NQ1!-5m-2026-08-31', stamp: 'TS' });
    assert.equal(out.basename, 'NQ1!-5m-2026-08-31.png');
    assert.equal(out.sanitized, false);
    assert.equal(out.file_path, join(SCREENSHOT_DIR, 'NQ1!-5m-2026-08-31.png'));
  });

  it('produces the documented default when nothing is supplied', () => {
    const out = resolveScreenshotPath({ region: 'chart', stamp: 'TS' });
    assert.equal(out.basename, 'tv_chart_TS.png');
    assert.equal(out.sanitized, false);
    assert.equal(out.requested, null);
  });

  it('never returns an absolute path outside the target dir even for a UNC input', () => {
    const out = resolveScreenshotPath({ filename: '\\\\evil-host\\share\\x', stamp: 'TS' });
    assert.ok(contains(SCREENSHOT_DIR, out.file_path));
    assert.ok(isAbsolute(out.file_path), 'the returned path is still absolute (inside the dir)');
  });

  it('honours an injected dir (so callers cannot be forced to the module constant)', () => {
    const dir = join(__dirname, '..', 'screenshots', 'nested');
    const out = resolveScreenshotPath({ filename: '../../escape', dir, stamp: 'TS' });
    assert.ok(contains(dir, out.file_path));
  });
});

describe('safeSegment — the primitive', () => {
  it('never returns a path separator', () => {
    for (const attack of [...ATTACKS, 'a/b', 'a\\b', 'a/../b']) {
      const s = safeSegment(attack);
      assert.ok(!s.includes('/'), `forward slash survived: ${s}`);
      assert.ok(!s.includes('\\'), `backslash survived: ${s}`);
    }
  });

  it('never returns a bare traversal segment', () => {
    for (const dots of ['.', '..', '...', './', '../']) {
      const s = safeSegment(dots, 'FALLBACK');
      assert.notEqual(s, '.');
      assert.notEqual(s, '..');
      assert.ok(s.length > 0);
    }
  });

  it('strips a drive prefix that carries no separator', () => {
    assert.equal(safeSegment('C:evil'), 'evil');
  });

  it('strips control bytes rather than writing them into a filename', () => {
    const withNul = 'good' + String.fromCharCode(0) + 'bad' + String.fromCharCode(31);
    assert.equal(safeSegment(withNul), 'goodbad');
  });

  it('neutralizes Windows reserved device names', () => {
    for (const name of ['CON', 'con', 'PRN', 'aux', 'NUL', 'COM1', 'lpt9']) {
      assert.notEqual(safeSegment(name).toLowerCase(), name.toLowerCase());
    }
    // A name that merely CONTAINS a reserved word is fine.
    assert.equal(safeSegment('console-log'), 'console-log');
  });

  it('replaces the NTFS alternate-data-stream colon', () => {
    const s = safeSegment('report:secretstream');
    assert.ok(!s.includes(':'), s);
  });

  it('falls back rather than returning an empty segment', () => {
    assert.equal(safeSegment('', 'FALLBACK'), 'FALLBACK');
    assert.equal(safeSegment(null, 'FALLBACK'), 'FALLBACK');
    assert.equal(safeSegment(undefined, 'FALLBACK'), 'FALLBACK');
    assert.equal(safeSegment('...', 'FALLBACK'), 'FALLBACK');
    assert.equal(safeSegment('/', 'FALLBACK'), 'FALLBACK');
  });

  it('caps runaway lengths', () => {
    assert.ok(safeSegment('x'.repeat(5000)).length <= 120);
  });

  it('is idempotent — sanitizing a sanitized segment changes nothing', () => {
    for (const attack of ATTACKS) {
      const once = safeSegment(attack);
      assert.equal(safeSegment(once), once, `not idempotent for ${JSON.stringify(attack)}`);
    }
  });
});

// ── Source guards: the naive form must not come back ─────────────────────────
describe('source guard — no caller-supplied value reaches a path join unsanitized', () => {
  it('src/core/capture.js does not join a raw filename', () => {
    const src = read('src', 'core', 'capture.js');
    assert.ok(
      !/join\(\s*SCREENSHOT_DIR\s*,\s*`\$\{fname\}\.png`\s*\)/.test(src),
      'the pre-fix join is back in capture.js'
    );
    assert.ok(src.includes('resolveScreenshotPath'), 'capture.js must route through resolveScreenshotPath');
    assert.ok(
      src.indexOf('resolveScreenshotPath({ filename, region })') < src.indexOf('writeFileSync(filePath'),
      'the path must be resolved BEFORE the write'
    );
  });

  it('src/core/batch.js routes its screenshot path through the same resolver', () => {
    const src = read('src', 'core', 'batch.js');
    assert.ok(src.includes('resolveScreenshotPath'), 'batch.js must route through resolveScreenshotPath');
    assert.ok(
      !/join\(\s*SCREENSHOT_DIR\s*,\s*fname\s*\)/.test(src),
      'batch.js is back to joining an interpolated filename'
    );
  });

  it('batch.js sanitizes the caller-supplied symbol and timeframe components', () => {
    const src = read('src', 'core', 'batch.js');
    assert.ok(/safeSegment\(\s*symbol/.test(src), 'symbol is caller-supplied and must be sanitized');
    assert.ok(/safeSegment\(\s*tf\b/.test(src), 'timeframe is caller-supplied and must be sanitized');
  });
});

// ── Review-chain fixes (Tier-2, applied 2026-08-31) ────────────────────────
describe('safeSegment — Unicode hardening from the review', () => {
  it('strips BIDI overrides that spoof the rendered filename', () => {
    // U+202E RIGHT-TO-LEFT OVERRIDE renders "<RLO>gnp.exe" as "exe.png".
    const RLO = String.fromCharCode(0x202e);
    const out = safeSegment(RLO + 'gnp.exe');
    assert.ok(!out.includes(RLO), 'RLO survived sanitization');
    assert.equal(out, 'gnp.exe');
  });

  it('strips the rest of the BIDI/format family and the BOM', () => {
    for (const cp of [0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x2066, 0x2069, 0x061c, 0xfeff]) {
      const ch = String.fromCodePoint(cp);
      assert.equal(safeSegment('a' + ch + 'b'), 'ab', `U+${cp.toString(16)} survived`);
    }
  });

  it('strips C1 controls as well as C0', () => {
    assert.equal(safeSegment('a' + String.fromCharCode(0x85) + 'b'), 'ab');
  });

  it('keeps ordinary non-ASCII text', () => {
    assert.equal(safeSegment('日本語-chart'), '日本語-chart');
    assert.equal(safeSegment('café'), 'café');
  });

  it('truncates by CODE POINT, never splitting a surrogate pair', () => {
    // 200 astral code points = 400 UTF-16 units; a code-unit slice at 120 would
    // land mid-pair and leave a lone surrogate.
    const out = safeSegment('\u{1F600}'.repeat(200));
    assert.equal(Array.from(out).length, 120);
    for (const ch of out) {
      const cp = ch.codePointAt(0);
      assert.ok(!(cp >= 0xd800 && cp <= 0xdfff), 'unpaired surrogate in the result');
    }
  });
});
