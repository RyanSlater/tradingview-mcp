/**
 * Core screenshot/capture logic.
 */
import { getClient, evaluate, getChartCollection } from '../connection.js';
import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname, resolve, sep } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const SCREENSHOT_DIR = join(dirname(dirname(__dirname)), 'screenshots');

// ── Filename containment (CWE-22 fix, 2026-08-31) ───────────────────────────
// The pre-fix code did `join(SCREENSHOT_DIR, fname + '.png')` where `fname` was
// the caller-supplied `filename` (or a template built from the caller-supplied
// `region`). `join` RESOLVES `..` segments, so `filename: '../../evil'` wrote
// OUTSIDE the screenshots directory — an arbitrary-write primitive reachable
// from a single tool argument. Absolute paths happened to fail with a
// double-nest ENOENT rather than escaping, which is luck, not a control.
//
// Every caller-influenced path component now goes through `safeSegment`, and
// the final path is CONTAINMENT-CHECKED against the resolved screenshots
// directory, so a sanitizer bug cannot silently degrade into an escape.
// Sanitization is DISCLOSED in the result (`filename_sanitized`,
// `requested_filename`) rather than applied silently — a caller that asked for
// a path it did not get should be told.

// Windows treats these as reserved DEVICE names regardless of extension.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
// Path separators (both platforms) plus the characters Windows forbids in a
// filename. `:` matters beyond Windows-illegality — on NTFS `name:stream`
// addresses an alternate data stream, not `name`.
const ILLEGAL_CHARS = /[/\\:*?"<>|]/g;
const MAX_SEGMENT = 120;

// Control bytes are stripped by CODE POINT rather than by a regex escape: this
// file is read back as text by the repo's source-assertion tests, and a literal
// control byte embedded in a regex literal makes the source unreadable to them.
//
// BIDI/format controls go too (review fix, 2026-08-31). U+202E RIGHT-TO-LEFT
// OVERRIDE and its family reorder the rendered text without changing the bytes,
// so `<RLO>gnp.exe` displays as `exe.png` in a file listing — a spoofing surface
// in a function whose whole job is to make a caller-supplied name inert.
function isStrippable(cp) {
  if (cp < 32 || cp === 127) return true;                 // C0 + DEL
  if (cp >= 0x80 && cp <= 0x9f) return true;              // C1
  if (cp === 0x200e || cp === 0x200f) return true;        // LRM / RLM
  if (cp >= 0x202a && cp <= 0x202e) return true;          // LRE..RLO
  if (cp >= 0x2066 && cp <= 0x2069) return true;          // LRI..PDI
  if (cp === 0x061c) return true;                         // ALM
  if (cp === 0xfeff) return true;                         // BOM / ZWNBSP
  return false;
}

function stripControlChars(s) {
  let out = '';
  for (const ch of s) {
    if (!isStrippable(ch.codePointAt(0))) out += ch;
  }
  return out;
}

/**
 * Reduce a caller-supplied string to a single, inert filename segment.
 * Pure — no I/O. Never returns a value containing a path separator, a `..`
 * traversal segment, a drive prefix, or a Windows reserved device name.
 *
 * @param {unknown} value      raw caller input
 * @param {string}  fallback   used when the input sanitizes to nothing
 * @returns {string} a safe single segment (never empty)
 */
export function safeSegment(value, fallback = 'unnamed') {
  let s = value == null ? '' : String(value);

  s = stripControlChars(s);

  // Take the LAST separator-delimited component, treating BOTH separators on
  // every platform. `path.basename` is platform-conditional — on POSIX it
  // returns '..\\..\\evil' unchanged — and this server runs on Mac, Windows and
  // Linux against the same caller input.
  const parts = s.split(/[/\\]+/);
  s = parts[parts.length - 1] || '';

  // Drive-relative prefixes survive the split above ('C:evil' has no separator).
  s = s.replace(/^[A-Za-z]:/, '');

  s = s.replace(ILLEGAL_CHARS, '_');

  // A segment of only dots is a directory reference, not a name.
  if (/^\.+$/.test(s)) s = '';

  // Leading dots make a hidden file and buy nothing here; trailing dots and
  // spaces are silently stripped by Windows, which would make the returned
  // path a lie about what was written.
  s = s.replace(/^\.+/, '').replace(/[. ]+$/, '');

  if (WINDOWS_RESERVED.test(s)) s = '_' + s;

  // Truncate by CODE POINT, not by UTF-16 code unit: slicing mid-surrogate
  // leaves an unpaired surrogate in the filename (review fix, A1 finding 6).
  const points = Array.from(s);
  if (points.length > MAX_SEGMENT) s = points.slice(0, MAX_SEGMENT).join('');

  return s.length > 0 ? s : fallback;
}

/**
 * Resolve the on-disk path a screenshot is written to.
 * Pure apart from reading the module-level SCREENSHOT_DIR constant.
 *
 * @param {object} opts
 * @param {unknown} opts.filename   caller-supplied name, without extension
 * @param {unknown} opts.region     caller-supplied region (feeds the default name)
 * @param {string}  [opts.dir]      target directory (injectable for tests)
 * @param {string}  [opts.stamp]    timestamp component (injectable for tests)
 * @returns {{file_path: string, basename: string, sanitized: boolean, requested: string|null}}
 * @throws {Error} if the resolved path would land outside `dir`
 */
export function resolveScreenshotPath({ filename, region, dir = SCREENSHOT_DIR, stamp } = {}) {
  const ts = stamp || new Date().toISOString().replace(/[:.]/g, '-');
  const requested = filename == null || filename === '' ? null : String(filename);

  let base;
  if (requested !== null) {
    base = safeSegment(requested, 'tv_' + ts);
  } else {
    // The DEFAULT name interpolates `region`, which is ALSO caller-supplied —
    // the same escape one level down. Sanitize the component, not just the
    // whole string, so a region of '../../x' cannot smuggle a separator in.
    base = 'tv_' + safeSegment(region, 'full') + '_' + ts;
  }

  const fileName = base + '.png';
  const filePath = join(dir, fileName);

  // Containment assertion, independent of the sanitizer above: if the two ever
  // disagree, this throws instead of writing outside the directory.
  const root = resolve(dir);
  const resolved = resolve(filePath);
  if (resolved !== join(root, fileName) || !(resolved + sep).startsWith(root + sep)) {
    throw new Error(
      'Refusing to write a screenshot outside ' + root + ' (resolved to ' + resolved + '). '
      + 'Pass a plain filename with no path separators.'
    );
  }

  return {
    file_path: filePath,
    basename: fileName,
    sanitized: requested !== null && requested !== base,
    requested,
  };
}

export async function captureScreenshot({ region, filename, method } = {}) {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const target = resolveScreenshotPath({ filename, region });
  const filePath = target.file_path;

  if (method === 'api') {
    try {
      const colPath = await getChartCollection();
      await evaluate(`${colPath}.takeScreenshot()`);
      return {
        success: true, method: 'api',
        note: 'takeScreenshot() triggered — TradingView will save/show the screenshot via its own UI',
      };
    } catch {
      // Fall through to CDP method
    }
  }

  const client = await getClient();
  let clip = undefined;

  if (region === 'chart') {
    const bounds = await evaluate(`
      (function() {
        var el = document.querySelector('[data-name="pane-canvas"]')
          || document.querySelector('[class*="chart-container"]')
          || document.querySelector('canvas');
        if (!el) return null;
        var rect = el.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      })()
    `);
    if (bounds) clip = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, scale: 1 };
  } else if (region === 'strategy_tester') {
    const bounds = await evaluate(`
      (function() {
        var el = document.querySelector('[data-name="backtesting"]')
          || document.querySelector('[class*="strategyReport"]');
        if (!el) return null;
        var rect = el.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      })()
    `);
    if (bounds) clip = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, scale: 1 };
  }

  const params = { format: 'png' };
  if (clip) params.clip = clip;

  const { data } = await client.Page.captureScreenshot(params);
  writeFileSync(filePath, Buffer.from(data, 'base64'));

  const result = {
    success: true, method: 'cdp', file_path: filePath, region,
    size_bytes: Buffer.from(data, 'base64').length,
  };
  // Disclose, never silently rewrite: a caller who asked for a different name
  // gets told which name was actually used, and why.
  if (target.sanitized) {
    result.filename_sanitized = true;
    result.requested_filename = target.requested;
    result.note = 'filename was reduced to a single safe segment inside the screenshots directory (path separators and traversal are not accepted)';
  }
  return result;
}
