/**
 * Core Pine Script logic — shared between MCP tools and CLI.
 * All functions accept plain options objects and return plain JS objects.
 * They throw on error (callers catch and format).
 *
 * SAVE-TARGET SAFETY MODEL (load-bearing — two live overwrite incidents):
 * The Pine Editor keeps a single "linked script" that EVERY save targets —
 * pine_save (Ctrl+S), the "Save and add to chart" button, the bare save
 * button ("Pine Save"), and the Ctrl+Enter hotkey when the buffer is dirty.
 * Loading source into the buffer (openScript, setSource) does NOT relink
 * that target. On 2026-05-30 and 2026-07-11 this silently overwrote live,
 * unrelated scripts. Consequences encoded here:
 *   - compile()/smartCompile() are save-free by default; committing a save
 *     requires an explicit { commit: true } and is always reported.
 *   - addToChart() only ever clicks save-free buttons.
 *   - newScript() refuses outright (the blank-buffer-without-relink trap).
 *   - openScript() reports the editor-linked title so callers can verify
 *     the save target BEFORE saving.
 */
import { evaluate, evaluateAsync, getClient } from '../connection.js';

// ── Monaco finder (injected into TV page) ──
// Presentation-aware (A3 fix, 2026-07-15): the Pine editor renders either
// DOCKED in the bottom panel ('.monaco-editor.pine-editor-monaco') or as an
// OVERLAY dialog (pine-dialog presentation) — in the overlay state the docked
// selector can be absent/0x0 and every pine_* tool used to fail with
// "Monaco not found" (chip task_c2daa67c; screenshots 2026-07-14).
// Search order: visible pine-tagged container → visible Monaco hosted in a
// dialog → hidden pine-tagged container (legacy behavior, still bindable).
const FIND_MONACO = `
  (function findMonacoEditor() {
    var container = null;
    var tagged = document.querySelectorAll('.monaco-editor.pine-editor-monaco');
    for (var t = 0; t < tagged.length; t++) {
      if (tagged[t].offsetParent !== null) { container = tagged[t]; break; }
    }
    if (!container) {
      var all = document.querySelectorAll('.monaco-editor');
      for (var a = 0; a < all.length; a++) {
        if (all[a].offsetParent === null) continue;
        if (all[a].closest('[role="dialog"], [class*="dialog"], [data-dialog-name]')) { container = all[a]; break; }
      }
    }
    if (!container && tagged.length > 0) container = tagged[0];
    if (!container) return null;
    var el = container;
    var fiberKey;
    for (var i = 0; i < 20; i++) {
      if (!el) break;
      fiberKey = Object.keys(el).find(function(k) { return k.startsWith('__reactFiber$'); });
      if (fiberKey) break;
      el = el.parentElement;
    }
    if (!fiberKey) return null;
    var current = el[fiberKey];
    for (var d = 0; d < 15; d++) {
      if (!current) break;
      if (current.memoizedProps && current.memoizedProps.value && current.memoizedProps.value.monacoEnv) {
        var env = current.memoizedProps.value.monacoEnv;
        if (env.editor && typeof env.editor.getEditors === 'function') {
          var editors = env.editor.getEditors();
          if (editors.length > 0) return { editor: editors[0], env: env };
        }
      }
      current = current.return;
    }
    return null;
  })()
`;

// ── Editor-state helper: linked-script title + dirty badge ──
// The header title (h2.label-k49p41Es as of 2026-07; fallbacks for class-hash
// drift) is the ONLY reliable indicator of which script a save would write.
const READ_EDITOR_HEADER = `
  (function() {
    function findHeaderIn(scope) {
      if (!scope) return null;
      var cands = scope.querySelectorAll('h2[class*="label"], [class*="headerTitles"] h2, [data-name="pine-editor-title"]');
      for (var i = 0; i < cands.length; i++) {
        if (cands[i].offsetParent !== null && cands[i].textContent.trim()) return cands[i];
      }
      return null;
    }
    // Overlay-aware host resolution (A1 "linked-target readable in all editor
    // states"): the title lives in the docked pine-editor chrome OR in the
    // dialog hosting Monaco when the editor floats as an overlay.
    var dialogHost = null;
    var monacos = document.querySelectorAll('.monaco-editor');
    for (var m = 0; m < monacos.length; m++) {
      if (monacos[m].offsetParent === null) continue;
      var host = monacos[m].closest('[role="dialog"], [class*="dialog"], [data-dialog-name]');
      if (host) { dialogHost = host; break; }
    }
    var el = document.querySelector('h2.label-k49p41Es');
    if (el && el.offsetParent === null) el = null;
    if (!el) el = findHeaderIn(document.querySelector('[class*="pine-editor"]'));
    if (!el && dialogHost) el = findHeaderIn(dialogHost);
    if (!el) el = findHeaderIn(document);
    var title = el ? el.textContent.trim() : null;
    var dirty = false;
    var scope2 = document.querySelector('[class*="pine-editor"]') || dialogHost || document.body;
    var badges = scope2.querySelectorAll('button, span, div');
    for (var j = 0; j < badges.length; j++) {
      var t = (badges[j].textContent || '').trim();
      if (/^unsaved version$/i.test(t) && badges[j].offsetParent !== null) { dirty = true; break; }
    }
    return { linked_title: title, unsaved_badge: dirty };
  })()
`;

export async function getEditorState() {
  const state = await evaluate(READ_EDITOR_HEADER);
  return state || { linked_title: null, unsaved_badge: false };
}

/**
 * Classifies how the Pine editor is currently presented (A3):
 *   'docked'  — inside the bottom layout panel (the normal state)
 *   'overlay' — hosted in a floating dialog (pine-dialog presentation)
 *   'hidden'  — container exists but is not visible (collapsed panel)
 *   'closed'  — no Monaco container in the DOM at all
 */
export async function getEditorPresentation() {
  const res = await evaluate(`
    (function() {
      var tagged = document.querySelectorAll('.monaco-editor.pine-editor-monaco');
      for (var t = 0; t < tagged.length; t++) {
        if (tagged[t].offsetParent !== null) {
          var inBottom = !!tagged[t].closest('[class*="layout__area--bottom"]');
          var inDialog = !!tagged[t].closest('[role="dialog"], [class*="dialog"], [data-dialog-name]');
          return {
            presentation: inDialog && !inBottom ? 'overlay' : 'docked',
            width: tagged[t].offsetWidth, height: tagged[t].offsetHeight,
          };
        }
      }
      var all = document.querySelectorAll('.monaco-editor');
      for (var a = 0; a < all.length; a++) {
        if (all[a].offsetParent === null) continue;
        if (all[a].closest('[role="dialog"], [class*="dialog"], [data-dialog-name]')) {
          return { presentation: 'overlay', width: all[a].offsetWidth, height: all[a].offsetHeight };
        }
      }
      if (tagged.length > 0) return { presentation: 'hidden', width: 0, height: 0 };
      return { presentation: 'closed', width: 0, height: 0 };
    })()
  `);
  return res || { presentation: 'closed', width: 0, height: 0 };
}

// Classifies the visible compile-toolbar buttons and clicks per mode, in a
// single page evaluation (no scan-then-click race).
//   mode 'save_free_only': click only "Add to chart" / "Update on chart".
//   mode 'commit': prefer save-free (never loses data), else the save-class
//                  chain — but ALWAYS reports committed_save honestly.
// Text matching collapses whitespace and tolerates nested-span doubling
// ("Add to chartAdd to chart") — see ui_click defect, 2026-07-11.
function compileClickJS(mode) {
  return `
    (function() {
      function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
      function dedupe(s) {
        if (s.length > 0 && s.length % 2 === 0) {
          var h = s.substring(0, s.length / 2);
          if (h + h === s) return h;
        }
        return s;
      }
      var saveFree = null, saveFreeLabel = null, saveAndAdd = null, pineSave = null, pineSaveLabel = null;
      var btns = document.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.offsetParent === null) continue;
        var text = dedupe(norm(b.textContent));
        if (!saveAndAdd && /^save and add to chart$/i.test(text)) { saveAndAdd = b; continue; }
        if (!saveFree && /^(add to chart|update on chart)$/i.test(text)) { saveFree = b; saveFreeLabel = text; continue; }
        if (!pineSave && b.className.indexOf('saveButton') !== -1) { pineSave = b; pineSaveLabel = text || 'Pine Save'; }
      }
      var mode = ${JSON.stringify(mode)};
      if (saveFree) { saveFree.click(); return { clicked: saveFreeLabel, committed_save: false }; }
      var avail = [];
      if (saveAndAdd) avail.push('Save and add to chart');
      if (pineSave) avail.push(pineSaveLabel);
      if (mode === 'save_free_only') {
        return { clicked: null, committed_save: false, save_actions_available: avail };
      }
      if (saveAndAdd) { saveAndAdd.click(); return { clicked: 'Save and add to chart', committed_save: true }; }
      if (pineSave) { pineSave.click(); return { clicked: pineSaveLabel, committed_save: true }; }
      return { clicked: null, committed_save: false, save_actions_available: avail };
    })()
  `;
}

/**
 * Opens the Pine Editor panel and waits for Monaco to become available.
 * Returns true if editor is accessible, false on timeout.
 */
export async function ensurePineEditorOpen() {
  const already = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      return m !== null;
    })()
  `);
  if (already) return true;

  await evaluate(`
    (function() {
      var bwb = window.TradingView && window.TradingView.bottomWidgetBar;
      if (!bwb) return;
      // Call BOTH: activateScriptEditorTab selects the tab but does NOT expand a
      // fully-collapsed (height-0) bottom panel — showWidget is what expands it,
      // and Monaco only instantiates its editor once the panel is visible.
      // (Evidence: collapsed panel → getEditors() stays empty until expanded.)
      if (typeof bwb.showWidget === 'function') bwb.showWidget('pine-editor');
      if (typeof bwb.activateScriptEditorTab === 'function') bwb.activateScriptEditorTab();
    })()
  `);

  await evaluate(`
    (function() {
      var btn = document.querySelector('[aria-label="Pine"]')
        || document.querySelector('[data-name="pine-dialog-button"]');
      if (btn) btn.click();
    })()
  `);

  // Footer-tab fallback: a visible bottom-bar element reading exactly
  // "Pine Editor" (whitespace-collapsed, nested-span doubling tolerated).
  await evaluate(`
    (function() {
      if (document.querySelector('.monaco-editor.pine-editor-monaco')) return;
      function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
      function dedupe(s) {
        if (s.length > 0 && s.length % 2 === 0) {
          var h = s.substring(0, s.length / 2);
          if (h + h === s) return h;
        }
        return s;
      }
      var cands = document.querySelectorAll('button, [role="tab"], [role="button"], [data-name]');
      for (var i = 0; i < cands.length; i++) {
        var c = cands[i];
        if (c.offsetParent === null) continue;
        if (/^pine editor$/i.test(dedupe(norm(c.textContent)))) { c.click(); return; }
      }
    })()
  `);

  for (let i = 0; i < 50; i++) {
    await new Promise(r => setTimeout(r, 200));
    const ready = await evaluate(`(function() { return ${FIND_MONACO} !== null; })()`);
    if (ready) return true;
  }
  return false;
}

async function pineEditorDiagnostics() {
  try {
    return await evaluate(`
      (function() {
        var bottom = document.querySelector('[class*="layout__area--bottom"]');
        return {
          bwb_available: !!(window.TradingView && window.TradingView.bottomWidgetBar),
          bottom_panel_open: !!(bottom && bottom.offsetHeight > 50),
          monaco_container_present: !!document.querySelector('.monaco-editor.pine-editor-monaco')
        };
      })()
    `);
  } catch {
    return null;
  }
}

// Self-explanatory failure for every editor-dependent entry point.
async function throwEditorUnavailable() {
  const diag = await pineEditorDiagnostics();
  const observed = diag
    ? `Observed: bottom_panel_open=${diag.bottom_panel_open}, monaco_container_present=${diag.monaco_container_present}, bottomWidgetBar_available=${diag.bwb_available}.`
    : 'Page state could not be inspected (CDP evaluation failed).';
  throw new Error(
    'Pine Editor did not become available after auto-open attempts '
    + "(bottomWidgetBar.activateScriptEditorTab, showWidget('pine-editor'), Pine button click, footer-tab click). "
    + observed
    + " Remedy: open the Pine Editor manually in TradingView (bottom toolbar 'Pine Editor' tab) "
    + "or run ui_open_panel(panel='pine-editor', action='open'), then retry."
  );
}

// ── Transport integrity helpers (B1 mojibake fix, 2026-07-15) ──
// pine_get_source intermittently returned UTF-8-as-Latin1 double-decoded
// text ("Pine ScriptÂ®", "â”€â”€") while the buffer and slot were
// byte-correct (observed 2026-07-14). Root defense: never let a non-ASCII
// byte cross a transport hop — payloads are \\uXXXX-armored in-page and
// decoded here — plus an in-page fingerprint verified after decode, so any
// residual corruption is DETECTED instead of silently returned.

/** Position-weighted 32-bit checksum + non-ASCII count. Mirrors CHECKSUM_JS
 *  exactly — keep the two implementations in lockstep. */
export function sourceChecksum(str) {
  let sum = 0;
  let nonAscii = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    sum = (sum + c * ((i % 97) + 1)) % 4294967291;
    if (c > 127) nonAscii++;
  }
  return { sum32: sum, non_ascii: nonAscii, chars: str.length };
}

// In-page twin of sourceChecksum (same math, same modulus).
const CHECKSUM_JS = `function __tvmcpChecksum(v) {
  var s = 0, n = 0;
  for (var i = 0; i < v.length; i++) {
    var c = v.charCodeAt(i);
    s = (s + c * ((i % 97) + 1)) % 4294967291;
    if (c > 127) n++;
  }
  return { sum32: s, non_ascii: n, chars: v.length };
}`;

/** JSON-stringify with every char >127 escaped to \\uXXXX — the payload that
 *  crosses CDP/stdio is pure ASCII and immune to Latin1/UTF-8 confusion. */
export function toAsciiJson(str) {
  return JSON.stringify(str).replace(/[\u007f-\uffff]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

// ── Pure / offline functions ──

export function analyze({ source }) {
  const lines = source.split('\n');
  const diagnostics = [];

  let isV6 = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('//@version=6')) { isV6 = true; break; }
    if (trimmed.startsWith('//@version=')) break;
    if (trimmed === '' || trimmed.startsWith('//')) continue;
    break;
  }

  const arrays = new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fromMatch = line.match(/(\w+)\s*=\s*array\.from\(([^)]*)\)/);
    if (fromMatch) {
      const name = fromMatch[1].trim();
      const args = fromMatch[2].trim();
      const size = args === '' ? 0 : args.split(',').length;
      arrays.set(name, { name, size, line: i + 1 });
      continue;
    }
    const newMatch = line.match(/(\w+)\s*=\s*array\.new(?:<\w+>|_\w+)\((\d+)?/);
    if (newMatch) {
      const name = newMatch[1].trim();
      const size = newMatch[2] !== undefined ? parseInt(newMatch[2], 10) : null;
      arrays.set(name, { name, size, line: i + 1 });
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const pattern = /array\.(get|set)\(\s*(\w+)\s*,\s*(-?\d+)/g;
    let match;
    while ((match = pattern.exec(line)) !== null) {
      const method = match[1];
      const arrName = match[2];
      const idx = parseInt(match[3], 10);
      const info = arrays.get(arrName);
      if (!info || info.size === null) continue;
      if (idx < 0 || idx >= info.size) {
        diagnostics.push({
          line: i + 1, column: match.index + 1,
          message: `array.${method}(${arrName}, ${idx}) — index ${idx} out of bounds (array size is ${info.size})`,
          severity: 'error',
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const firstLastPattern = /(\w+)\.(first|last)\(\)/g;
    let match;
    while ((match = firstLastPattern.exec(line)) !== null) {
      const arrName = match[1];
      if (arrName === 'array') continue;
      const info = arrays.get(arrName);
      if (info && info.size === 0) {
        diagnostics.push({
          line: i + 1, column: match.index + 1,
          message: `${arrName}.${match[2]}() called on possibly empty array (declared with size 0)`,
          severity: 'warning',
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.includes('strategy.entry') || trimmed.includes('strategy.close')) {
      let hasStrategyDecl = false;
      for (const l of lines) {
        if (l.trim().startsWith('strategy(')) { hasStrategyDecl = true; break; }
      }
      if (!hasStrategyDecl) {
        diagnostics.push({
          line: i + 1, column: 1,
          message: 'strategy.entry/close used but no strategy() declaration found — did you mean to use indicator()?',
          severity: 'error',
        });
        break;
      }
    }
  }

  if (!isV6 && source.includes('//@version=')) {
    const vMatch = source.match(/\/\/@version=(\d+)/);
    if (vMatch && parseInt(vMatch[1]) < 5) {
      diagnostics.push({
        line: 1, column: 1,
        message: `Script uses Pine v${vMatch[1]} — consider upgrading to v6 for latest features`,
        severity: 'info',
      });
    }
  }

  return {
    success: true,
    issue_count: diagnostics.length,
    diagnostics,
    note: diagnostics.length === 0 ? 'No static analysis issues found. Use pine_compile or pine_smart_compile for full server-side compilation check.' : undefined,
  };
}

export async function check({ source }) {
  const formData = new URLSearchParams();
  formData.append('source', source);

  const response = await fetch(
    'https://pine-facade.tradingview.com/pine-facade/translate_light?user_name=Guest&pine_id=00000000-0000-0000-0000-000000000000',
    {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'https://www.tradingview.com/',
      },
      body: formData,
    }
  );

  if (!response.ok) {
    throw new Error(`TradingView API returned ${response.status}: ${response.statusText}`);
  }

  const result = await response.json();
  const errors = [];
  const warnings = [];
  const inner = result?.result;

  if (inner) {
    if (inner.errors2 && inner.errors2.length > 0) {
      for (const e of inner.errors2) {
        errors.push({
          line: e.start?.line, column: e.start?.column,
          end_line: e.end?.line, end_column: e.end?.column,
          message: e.message,
        });
      }
    }
    if (inner.warnings2 && inner.warnings2.length > 0) {
      for (const w of inner.warnings2) {
        warnings.push({ line: w.start?.line, column: w.start?.column, message: w.message });
      }
    }
  }

  if (result.error && typeof result.error === 'string') {
    errors.push({ message: result.error });
  }

  const compiled = errors.length === 0;
  return {
    success: true,
    compiled,
    error_count: errors.length,
    warning_count: warnings.length,
    errors: errors.length > 0 ? errors : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    note: compiled ? 'Pine Script compiled successfully.' : undefined,
  };
}

// ── Functions requiring TradingView connection ──

export async function getSource() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  // B1: ASCII-armor the payload in-page and fingerprint it there; verify the
  // fingerprint after decode. One retry on mismatch, then a loud error —
  // never a silently mojibaked return.
  let lastMismatch = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await evaluate(`
      (function() {
        ${CHECKSUM_JS}
        var m = ${FIND_MONACO};
        if (!m) return null;
        var v = m.editor.getValue();
        var fp = __tvmcpChecksum(v);
        var armored = JSON.stringify(v).replace(/[\\u007f-\\uffff]/g, function(ch) {
          return '\\\\u' + ('0000' + ch.charCodeAt(0).toString(16)).slice(-4);
        });
        return { armored: armored, fp: fp };
      })()
    `);

    if (res === null || res === undefined) {
      throw new Error('Monaco editor found but getValue() returned null.');
    }

    let source;
    try {
      source = JSON.parse(res.armored);
    } catch (e) {
      lastMismatch = `armored payload did not parse (${e.message})`;
      continue;
    }
    const local = sourceChecksum(source);
    if (local.chars === res.fp.chars && local.sum32 === res.fp.sum32) {
      return {
        success: true,
        source,
        line_count: source.split('\n').length,
        char_count: source.length,
        fingerprint: { chars: local.chars, non_ascii: local.non_ascii, sum32: local.sum32 },
        transport: 'ascii_armored_verified',
      };
    }
    lastMismatch = `in-page fingerprint {chars:${res.fp.chars}, sum32:${res.fp.sum32}, non_ascii:${res.fp.non_ascii}} vs received {chars:${local.chars}, sum32:${local.sum32}, non_ascii:${local.non_ascii}}`;
  }
  throw new Error(
    'pine_get_source transport corruption DETECTED and not resolved by retry: ' + lastMismatch
    + '. The buffer itself is likely fine (this check is transport-side). Fallback read: clipboard round-trip (Ctrl+A/Ctrl+C, then read the OS clipboard UTF-8-correct).'
  );
}

// G3: a single ~100KB evaluate expression times out the call and saturates
// the CDP target 20–30s (footgun atom 2026-07-14). Large sources are staged
// into a page-side accumulator in ASCII-armored chunks, then applied with
// ONE setValue — no giant expression ever crosses the wire.
const SET_SOURCE_CHUNK = 30000;

export async function setSource({ source }) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  let set;
  let method;
  if (source.length <= SET_SOURCE_CHUNK) {
    method = 'direct';
    set = await evaluate(`
      (function() {
        var m = ${FIND_MONACO};
        if (!m) return false;
        m.editor.setValue(${toAsciiJson(source)});
        return true;
      })()
    `);
  } else {
    method = 'chunked';
    await evaluate('window.__tvmcp_stage = []; true');
    for (let off = 0; off < source.length; off += SET_SOURCE_CHUNK) {
      const chunk = source.slice(off, off + SET_SOURCE_CHUNK);
      const ok = await evaluate(`(function() { window.__tvmcp_stage.push(${toAsciiJson(chunk)}); return window.__tvmcp_stage.length; })()`);
      if (!ok) throw new Error(`Chunked staging failed at offset ${off}.`);
    }
    set = await evaluate(`
      (function() {
        var m = ${FIND_MONACO};
        var staged = (window.__tvmcp_stage || []).join('');
        delete window.__tvmcp_stage;
        if (!m) return false;
        m.editor.setValue(staged);
        return true;
      })()
    `);
  }

  if (!set) throw new Error('Monaco found but setValue() failed.');

  // B1/G3 verification: fingerprint the buffer in-page and compare with the
  // intended source — proves the injection landed byte-exact.
  const pageFp = await evaluate(`
    (function() {
      ${CHECKSUM_JS}
      var m = ${FIND_MONACO};
      if (!m) return null;
      return __tvmcpChecksum(m.editor.getValue());
    })()
  `);
  const localFp = sourceChecksum(source);
  // Monaco normalizes line endings (CRLF→LF); a source with CRLFs would show a
  // benign char-count delta. Re-check against an LF-normalized fingerprint so a
  // TRUE mismatch (corruption/interleave) is distinguished from EOL normalization.
  const lfSource = source.replace(/\r\n/g, '\n');
  const lfFp = sourceChecksum(lfSource);
  const verified = !!pageFp && ((pageFp.chars === localFp.chars && pageFp.sum32 === localFp.sum32)
    || (pageFp.chars === lfFp.chars && pageFp.sum32 === lfFp.sum32));

  // Review fix (Fable, 2026-07-15): FAIL (throw) when verification fails —
  // symmetric with getSource. Previously this returned success:true and merely
  // annotated buffer_verified:false; nothing downstream checked it, so
  // automation keying on success could pine_save a corrupt/interleaved buffer
  // over a live script (reports-success-while-wrong).
  if (!verified) {
    throw new Error(
      'pine_set_source verification FAILED: the buffer fingerprint does not match the intended source '
      + `(expected chars:${localFp.chars}/sum32:${localFp.sum32}, buffer chars:${pageFp?.chars ?? 'null'}/sum32:${pageFp?.sum32 ?? 'null'}). `
      + 'The buffer may be corrupt or interleaved — do NOT save. Re-inject, or use the clipboard transport. Nothing was saved.'
    );
  }

  const state = await getEditorState().catch(() => null);
  return {
    success: true,
    lines_set: source.split('\n').length,
    method,
    buffer_verified: true,
    fingerprint: { chars: localFp.chars, non_ascii: localFp.non_ascii, sum32: localFp.sum32 },
    editor_linked_title: state?.linked_title ?? null,
    save_target_note: 'Setting source does NOT change the editor\'s save target. A save now writes the linked script above.',
  };
}

export async function compile({ commit = false } = {}) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState().catch(() => null);
  const clicked = await evaluate(compileClickJS(commit ? 'commit' : 'save_free_only'));

  if (!clicked?.clicked) {
    const avail = clicked?.save_actions_available || [];
    const dirtyNoControls = avail.length === 0 && !!state?.unsaved_badge;
    // Review fix (Fable, 2026-07-15): the dirty-no-controls refusal now fires
    // in COMMIT mode too. Previously it was computed only in the !commit
    // branch, so commit=true with zero controls fell straight to the
    // Ctrl+Enter fallback — into the exact dirty-buffer/stale-link state that
    // destroyed live scripts.
    if (dirtyNoControls) {
      return {
        success: false, needs_native_open: true,
        editor_linked_title: state?.linked_title ?? null, unsaved_badge: state?.unsaved_badge ?? null,
        error: `Editor is DIRTY ("Unsaved version") yet renders NO compile/add controls — the dirty-buffer/stale-link state (editor_linked_title: ${state?.linked_title ?? 'null'}). This exact state preceded the historical cross-script overwrites; refusing even with commit=true. Recover with pine_open(<intended script>, relink=true) or pine_neutralize_buffer.`,
      };
    }
    if (!commit) {
      return {
        success: false,
        needs_commit: avail.length > 0,
        needs_native_open: false,
        save_actions_available: avail,
        editor_linked_title: state?.linked_title ?? null,
        unsaved_badge: state?.unsaved_badge ?? null,
        error: avail.length > 0
          ? `No save-free compile button is available — the buffer differs from the saved script, so the only compile paths (${avail.join(', ')}) would COMMIT A SAVE to "${state?.linked_title ?? 'the editor-linked script'}". Refusing to save silently. If that save is intended, retry with commit=true; first verify the linked title is the intended target (getEditorState / pine_open result).`
          : 'No compile button found in the Pine Editor toolbar (save-free or otherwise). Is a script loaded in the editor?',
      };
    }
    // commit=true and no button → last-resort Ctrl+Enter (save-and-add hotkey).
    // Verify keyboard focus is in a visible editor first (Fable review): a
    // blind focus() no-ops on a hidden subtree and Ctrl+Enter would hit the chart.
    const focus = await evaluate(FOCUS_VERIFY_JS);
    if (!focus?.ok) {
      return {
        success: false, needs_native_open: dirtyNoControls,
        editor_linked_title: state?.linked_title ?? null,
        error: `Refusing the Ctrl+Enter commit fallback: could not confirm focus in a VISIBLE Pine editor (has_focus=${focus?.has_focus ?? 'null'}, visible=${focus?.visible ?? 'null'}). It would risk saving the chart LAYOUT. Expand the editor and retry.`,
      };
    }
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
    await new Promise(r => setTimeout(r, 2000));
    const dlg = await guardPostSaveDialogs();
    return {
      success: true,
      button_clicked: 'keyboard_shortcut',
      committed_save: null,
      save_target: state?.linked_title ?? null,
      saved_with_dialog: dlg.saved_with_dialog,
      note: 'Ctrl+Enter fallback dispatched — it may have committed a save to the linked script. Audit pine_list_scripts for an unexpected version bump.',
    };
  }

  await new Promise(r => setTimeout(r, 2000));
  // Review fix: run the replace/name-dialog guards after a committed_save click.
  const dlg = clicked.committed_save ? await guardPostSaveDialogs() : { saved_with_dialog: false };
  return {
    success: true,
    button_clicked: clicked.clicked,
    committed_save: clicked.committed_save,
    save_target: clicked.committed_save ? (state?.linked_title ?? null) : undefined,
    saved_with_dialog: clicked.committed_save ? dlg.saved_with_dialog : undefined,
    source: 'dom_fallback',
  };
}

export async function getErrors() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const errors = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return [];
      var model = m.editor.getModel();
      if (!model) return [];
      var markers = m.env.editor.getModelMarkers({ resource: model.uri });
      return markers.map(function(mk) {
        return { line: mk.startLineNumber, column: mk.startColumn, message: mk.message, severity: mk.severity };
      });
    })()
  `);

  return {
    success: true,
    has_errors: errors?.length > 0,
    error_count: errors?.length || 0,
    errors: errors || [],
  };
}

// ── Save-path safety helpers (Fable review fixes, 2026-07-15) ──
// Focus Monaco AND verify focus actually landed in a VISIBLE editor. A blind
// editor.focus() no-ops on a hidden/collapsed subtree, and Ctrl+S with chart
// focus is TradingView's SAVE-LAYOUT hotkey — the silent wrong-surface write
// this guards. Uses Monaco's own hasTextFocus() + a getDomNode() visibility
// check (fallback: activeElement inside the editor dom).
const FOCUS_VERIFY_JS = `
  (function() {
    var m = ${FIND_MONACO};
    if (!m) return { ok: false, reason: 'monaco_not_found' };
    try { m.editor.focus(); } catch(e) {}
    var hasFocus = false;
    try { hasFocus = typeof m.editor.hasTextFocus === 'function' ? m.editor.hasTextFocus() : false; } catch(e) {}
    var dom = null;
    try { dom = m.editor.getDomNode(); } catch(e) {}
    var visible = !!(dom && dom.offsetParent !== null && dom.offsetHeight > 0);
    if (!hasFocus) {
      var ae = document.activeElement;
      hasFocus = !!(ae && dom && dom.contains && dom.contains(ae));
    }
    return { ok: !!(hasFocus && visible), has_focus: hasFocus, visible: visible };
  })()
`;

// Poll for the "already exists … Replace?" confirmation; cancel and report it.
// (Static JS — the editor overlay is excluded so its source text can't false-trip.)
const DETECT_REPLACE_DIALOG_JS = `
  (function() {
    var dialogs = document.querySelectorAll('[role="dialog"], [class*="dialog"], [class*="modal"], [class*="popup"]');
    for (var d = 0; d < dialogs.length; d++) {
      var dlg = dialogs[d];
      if (dlg.offsetParent === null) continue;
      if (dlg.querySelector('.monaco-editor')) continue;
      var text = dlg.textContent || '';
      if (/already exists/i.test(text) && /replace/i.test(text)) {
        var btns = dlg.querySelectorAll('button');
        for (var i = 0; i < btns.length; i++) {
          var t = btns[i].textContent.trim();
          if (/^(cancel|no)$/i.test(t)) { btns[i].click(); return { blocked: true, dialog_text: text.substring(0, 200), cancelled: true }; }
        }
        return { blocked: true, dialog_text: text.substring(0, 200), cancelled: false };
      }
    }
    return { blocked: false };
  })()
`;

const HANDLE_NAME_DIALOG_JS = `
  (function() {
    var btns = document.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      var text = btns[i].textContent.trim();
      if (text === 'Save' && btns[i].offsetParent !== null) {
        var parent = btns[i].closest('[class*="dialog"], [class*="modal"], [class*="popup"], [role="dialog"]');
        if (!parent) continue;
        if (parent.querySelector('.monaco-editor')) continue;
        var dtext = parent.textContent || '';
        if (/already exists/i.test(dtext) && /replace/i.test(dtext)) continue;
        var hasInput = parent.querySelector('input[type="text"], input[type="search"], input:not([type]), textarea');
        if (!hasInput) continue;
        btns[i].click();
        return true;
      }
    }
    return false;
  })()
`;

async function pollReplaceDialog() {
  let r = { blocked: false };
  for (let i = 0; i < 6; i++) {
    r = await evaluate(DETECT_REPLACE_DIALOG_JS);
    if (r?.blocked) break;
    await new Promise(res => setTimeout(res, 250));
  }
  return r;
}

function replaceDialogError(r) {
  return new Error(
    'Save blocked: TradingView showed a replace-confirmation dialog ("already exists") — confirming it would overwrite a script that is not visible in this session (server-side name reservation). The dialog was '
    + (r.cancelled ? 'cancelled; nothing was saved.' : 'NOT auto-cancelled — dismiss it manually in TradingView.')
    + ' Use a different (suffixed) script NAME and retry; the indicator() TITLE can keep the original text. Dialog text: '
    + (r.dialog_text || '(unavailable)')
  );
}

// Shared post-save-click dialog routine (used after EVERY save-committing
// action: pine_save's Ctrl+S, and the commit paths in compile/smartCompile).
// Sequence: replace-poll → name-dialog → replace RE-SCAN (the name-dialog's
// own Save can raise a fresh collision that the first poll cannot see).
async function guardPostSaveDialogs() {
  const first = await pollReplaceDialog();
  if (first?.blocked) throw replaceDialogError(first);

  const dialogHandled = await evaluate(HANDLE_NAME_DIALOG_JS);
  if (dialogHandled) {
    await new Promise(r => setTimeout(r, 500));
    const second = await pollReplaceDialog();
    if (second?.blocked) throw replaceDialogError(second);
  }
  return { saved_with_dialog: !!dialogHandled };
}

export async function save() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState().catch(() => null);

  // Refuse if the editor is not actually visible (hidden/collapsed panel) —
  // a Ctrl+S there would hit the chart's SAVE-LAYOUT hotkey (Fable review).
  const pres = await getEditorPresentation().catch(() => null);
  if (pres && pres.presentation === 'hidden') {
    throw new Error('pine_save refused: the Pine editor is present but HIDDEN/collapsed (presentation="hidden"). Ctrl+S in this state would save the chart LAYOUT, not the script. Expand the Pine editor and retry.');
  }

  // Focus Monaco AND verify focus landed in a visible editor before Ctrl+S.
  const focus = await evaluate(FOCUS_VERIFY_JS);
  if (!focus?.ok) {
    throw new Error(`pine_save refused: could not confirm keyboard focus is in a VISIBLE Pine editor (has_focus=${focus?.has_focus ?? 'null'}, visible=${focus?.visible ?? 'null'}). Dispatching Ctrl+S without verified editor focus risks TradingView's save-LAYOUT hotkey firing instead of a script save. Open/expand the Pine editor and retry.`);
  }

  const c = await getClient();
  await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 's', code: 'KeyS', windowsVirtualKeyCode: 83 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 's', code: 'KeyS' });
  await new Promise(r => setTimeout(r, 800));

  const dlg = await guardPostSaveDialogs();

  return {
    success: true,
    action: dlg.saved_with_dialog ? 'saved_with_dialog' : 'Ctrl+S_dispatched',
    save_target: state?.linked_title ?? null,
    audit_note: 'Audit pine_list_scripts and confirm ONLY the intended script\'s version/timestamp changed.',
  };
}

export async function getConsole() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const entries = await evaluate(`
    (function() {
      var results = [];
      var rows = document.querySelectorAll('[class*="consoleRow"], [class*="log-"], [class*="consoleLine"]');
      if (rows.length === 0) {
        var bottomArea = document.querySelector('[class*="layout__area--bottom"]')
          || document.querySelector('[class*="bottom-widgetbar-content"]');
        if (bottomArea) {
          rows = bottomArea.querySelectorAll('[class*="message"], [class*="log"], [class*="console"]');
        }
      }
      if (rows.length === 0) {
        var pinePanel = document.querySelector('.pine-editor-container')
          || document.querySelector('[class*="pine-editor"]')
          || document.querySelector('[class*="layout__area--bottom"]');
        if (pinePanel) {
          var allSpans = pinePanel.querySelectorAll('span, div');
          for (var s = 0; s < allSpans.length; s++) {
            var txt = allSpans[s].textContent.trim();
            if (/^\\d{2}:\\d{2}:\\d{2}/.test(txt) || /error|warning|info/i.test(allSpans[s].className)) {
              rows = Array.from(rows || []);
              rows.push(allSpans[s]);
            }
          }
        }
      }
      for (var i = 0; i < rows.length; i++) {
        var text = rows[i].textContent.trim();
        if (!text) continue;
        var ts = null;
        var tsMatch = text.match(/^(\\d{4}-\\d{2}-\\d{2}\\s+)?\\d{2}:\\d{2}:\\d{2}/);
        if (tsMatch) ts = tsMatch[0];
        var type = 'info';
        var cls = rows[i].className || '';
        if (/error/i.test(cls) || /error/i.test(text.substring(0, 30))) type = 'error';
        else if (/compil/i.test(text.substring(0, 40))) type = 'compile';
        else if (/warn/i.test(cls)) type = 'warning';
        results.push({ timestamp: ts, type: type, message: text });
      }
      return results;
    })()
  `);

  return { success: true, entries: entries || [], entry_count: entries?.length || 0 };
}

async function readCompileArtifacts(studiesBeforeExpr) {
  const errors = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return [];
      var model = m.editor.getModel();
      if (!model) return [];
      var markers = m.env.editor.getModelMarkers({ resource: model.uri });
      return markers.map(function(mk) {
        return { line: mk.startLineNumber, column: mk.startColumn, message: mk.message, severity: mk.severity };
      });
    })()
  `);

  const studiesAfter = await evaluate(studiesBeforeExpr);
  return { errors, studiesAfter };
}

const COUNT_STUDIES = `
  (function() {
    try {
      var chart = window.TradingViewApi._activeChartWidgetWV.value();
      if (chart && typeof chart.getAllStudies === 'function') return chart.getAllStudies().length;
    } catch(e) {}
    return null;
  })()
`;

export async function smartCompile({ commit = false } = {}) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState().catch(() => null);
  const studiesBefore = await evaluate(COUNT_STUDIES);

  const clicked = await evaluate(compileClickJS(commit ? 'commit' : 'save_free_only'));

  if (!clicked?.clicked) {
    const avail = clicked?.save_actions_available || [];
    const dirtyNoControls = avail.length === 0 && !!state?.unsaved_badge;
    // Review fix (Fable, 2026-07-15): dirty-no-controls refusal fires in COMMIT
    // mode too (was !commit-only), so commit=true cannot fall into the
    // Ctrl+Enter fallback while dirty+stale-linked.
    if (dirtyNoControls) {
      return {
        success: false, needs_native_open: true,
        editor_linked_title: state?.linked_title ?? null, unsaved_badge: state?.unsaved_badge ?? null,
        error: `Editor is DIRTY ("Unsaved version") yet renders NO compile/add controls — the dirty-buffer/stale-link state (editor_linked_title: ${state?.linked_title ?? 'null'}). This exact state preceded the historical cross-script overwrites; refusing even with commit=true. Recover with pine_open(<intended script>, relink=true) or pine_neutralize_buffer.`,
      };
    }
    if (!commit) {
      return {
        success: false,
        needs_commit: avail.length > 0,
        needs_native_open: false,
        save_actions_available: avail,
        editor_linked_title: state?.linked_title ?? null,
        unsaved_badge: state?.unsaved_badge ?? null,
        error: avail.length > 0
          ? `No save-free compile button is available — the buffer differs from the saved script, so the only compile paths (${avail.join(', ')}) would COMMIT A SAVE to "${state?.linked_title ?? 'the editor-linked script'}". Refusing to save silently (two live scripts were destroyed this way: 2026-05-30, 2026-07-11). If that save is intended, verify the linked title is the intended target, then retry with commit=true. To render without saving, use pine_add_to_chart (it clicks only the save-free buttons and refuses if none are present).`
          : 'No compile button found in the Pine Editor toolbar (save-free or otherwise). Is a script loaded in the editor?',
      };
    }
    // commit=true, no button → Ctrl+Enter fallback, guarded by verified focus.
    const focus = await evaluate(FOCUS_VERIFY_JS);
    if (!focus?.ok) {
      return {
        success: false, needs_native_open: false,
        editor_linked_title: state?.linked_title ?? null,
        error: `Refusing the Ctrl+Enter commit fallback: could not confirm focus in a VISIBLE Pine editor (has_focus=${focus?.has_focus ?? 'null'}, visible=${focus?.visible ?? 'null'}). It would risk saving the chart LAYOUT. Expand the editor and retry.`,
      };
    }
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
    await new Promise(r => setTimeout(r, 2500));
    const kbDlg = await guardPostSaveDialogs();
    const kb = await readCompileArtifacts(COUNT_STUDIES);
    return {
      success: true,
      button_clicked: 'keyboard_shortcut',
      committed_save: null,
      save_target: state?.linked_title ?? null,
      saved_with_dialog: kbDlg.saved_with_dialog,
      has_errors: kb.errors?.length > 0,
      errors: kb.errors || [],
      study_added: (studiesBefore !== null && kb.studiesAfter !== null) ? kb.studiesAfter > studiesBefore : null,
      note: 'Ctrl+Enter fallback dispatched — it may have committed a save to the linked script. Audit pine_list_scripts for an unexpected version bump.',
    };
  }

  await new Promise(r => setTimeout(r, 2500));
  // Review fix: run replace/name-dialog guards after a committed_save click.
  const dlg = clicked.committed_save ? await guardPostSaveDialogs() : { saved_with_dialog: false };
  const arts = await readCompileArtifacts(COUNT_STUDIES);

  return {
    success: true,
    button_clicked: clicked.clicked,
    committed_save: clicked.committed_save,
    save_target: clicked.committed_save ? (state?.linked_title ?? null) : undefined,
    saved_with_dialog: clicked.committed_save ? dlg.saved_with_dialog : undefined,
    audit_note: clicked.committed_save ? 'A save was committed — audit pine_list_scripts and confirm only the intended script\'s version changed.' : undefined,
    has_errors: arts.errors?.length > 0,
    errors: arts.errors || [],
    study_added: (studiesBefore !== null && arts.studiesAfter !== null) ? arts.studiesAfter > studiesBefore : null,
  };
}

/**
 * Save-free add/update of the current buffer on the chart. Clicks ONLY the
 * save-free buttons ("Add to chart" / "Update on chart") and never saves.
 * Those buttons are present in most editor states — including some DIRTY
 * buffers (a dirty buffer does not guarantee they are gone; live probe P12).
 * When only save-class buttons are available, this refuses (with the reason)
 * rather than committing a save.
 */
export async function addToChart() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState().catch(() => null);
  const studiesBefore = await evaluate(COUNT_STUDIES);

  const clicked = await evaluate(compileClickJS('save_free_only'));

  if (!clicked?.clicked) {
    const avail = clicked?.save_actions_available || [];
    const dirtyNoControls = avail.length === 0 && !!state?.unsaved_badge;
    return {
      success: false,
      needs_commit: avail.length > 0,
      needs_native_open: dirtyNoControls,
      save_actions_available: avail,
      editor_linked_title: state?.linked_title ?? null,
      unsaved_badge: state?.unsaved_badge ?? null,
      error: avail.length > 0
        ? `No save-free button available — the buffer has unsaved changes, so adding would require a save (${avail.join(', ')}) to "${state?.linked_title ?? 'the editor-linked script'}". This tool never saves. Either make the buffer match the saved slot, or — if the save is genuinely intended — use pine_smart_compile with commit=true after verifying the linked title.`
        : dirtyNoControls
          ? `Editor is DIRTY ("Unsaved version") yet renders NO add/compile controls at all — the dirty-buffer/stale-link state (editor_linked_title: ${state?.linked_title ?? 'null'}). This exact state preceded the historical cross-script overwrites. Recover with pine_open(<intended script>, relink=true) (native Open relinks the save target) or pine_neutralize_buffer (clears the dirty flag without saving).`
          : 'No add/update button found. Is a script loaded in the Pine Editor?',
    };
  }

  await new Promise(r => setTimeout(r, 2000));
  const arts = await readCompileArtifacts(COUNT_STUDIES);

  return {
    success: true,
    button_clicked: clicked.clicked,
    committed_save: false,
    has_errors: arts.errors?.length > 0,
    errors: arts.errors || [],
    study_added: (studiesBefore !== null && arts.studiesAfter !== null) ? arts.studiesAfter > studiesBefore : null,
  };
}

/**
 * REFUSES by design. pine_new blanked the Monaco buffer while leaving the
 * editor linked to the previously-active script — the next save then
 * overwrote that script (live incidents 2026-05-30 "Daily Lines" and
 * 2026-07-11 "SPIKE S1"). There is no CDP-reachable API that creates AND
 * links a genuinely new script, so this now fails loudly with the safe
 * procedure instead of arming the trap.
 */
export async function newScript({ type }) {
  // Best-effort editor-state read to enrich the message. Bounded by a race so a
  // refusal never hangs on the ~15s CDP connect backoff when TradingView is
  // offline (the tool refuses regardless of whether the linked title is known).
  const state = await Promise.race([
    getEditorState().catch(() => ({ linked_title: null })),
    new Promise((res) => { const t = setTimeout(() => res({ linked_title: null }), 1500); if (t.unref) t.unref(); }),
  ]);
  const linked = state?.linked_title
    ? ` The editor is currently linked to "${state.linked_title}" — that script is what the next save would silently overwrite.`
    : '';
  throw new Error(
    'pine_new is disabled for safety: it blanks the editor buffer WITHOUT unlinking the editor\'s save target, so the next save (pine_save / pine_smart_compile / Ctrl+Enter) overwrites the previously linked script. This destroyed live scripts on 2026-05-30 and 2026-07-11.'
    + linked
    + ' Safe procedure for a new script (requested type: ' + type + '): (1) in TradingView, use the Pine Editor\'s native "Make a copy" on a disposable script; (2) confirm pine_list_scripts count increased by exactly 1; (3) pine_open the copy and confirm the returned editor_linked_title matches it BEFORE any save. Reference: learnings/tools/2026-05-30-tv-mcp-pine-new-save-overwrite-footgun.md'
  );
}

/** Resolve a saved script by name/title via pine-facade (exact first, then
 *  UNIQUE substring; ambiguity is an error). Shared by open paths. */
async function resolveSavedScript(name, exact) {
  const escapedName = JSON.stringify(name.toLowerCase());
  const result = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(scripts) {
        if (!Array.isArray(scripts)) return {error: 'pine-facade returned unexpected data'};
        var target = ${escapedName};
        var exactOnly = ${JSON.stringify(!!exact)};
        var match = null;
        var matchType = null;
        for (var i = 0; i < scripts.length; i++) {
          var sn = (scripts[i].scriptName || '').toLowerCase();
          var st = (scripts[i].scriptTitle || '').toLowerCase();
          if (sn === target || st === target) { match = scripts[i]; matchType = 'exact'; break; }
        }
        if (!match && !exactOnly) {
          var subs = [];
          for (var j = 0; j < scripts.length; j++) {
            var sn2 = (scripts[j].scriptName || '').toLowerCase();
            var st2 = (scripts[j].scriptTitle || '').toLowerCase();
            if (sn2.indexOf(target) !== -1 || st2.indexOf(target) !== -1) subs.push(scripts[j]);
          }
          if (subs.length === 1) { match = subs[0]; matchType = 'substring'; }
          else if (subs.length > 1) {
            var names = subs.map(function(s) { return s.scriptName || s.scriptTitle; });
            return {error: 'Ambiguous name: ' + subs.length + ' saved scripts contain "' + target + '": ' + JSON.stringify(names) + '. Pass the full exact name (or set exact=true) so the wrong script cannot be opened silently.'};
          }
        }
        if (!match) return {error: 'Script "' + target + '" not found' + (exactOnly ? ' (exact-only mode)' : '') + '. Use pine_list_scripts to see available scripts.'};
        return {
          name: match.scriptName || match.scriptTitle,
          title: match.scriptTitle || null,
          id: match.scriptIdPart,
          version: match.version || 1,
          match_type: matchType,
        };
      })
      .catch(function(e) { return {error: e.message}; })
  `);
  if (result?.error) throw new Error(result.error);
  return result;
}

// ── A1 root fix: drive TradingView's NATIVE Open-script flow ──
// The native flow is the ONLY mechanism that RELINKS the editor's save
// target; buffer loads (facade fetch + setValue) never do, and that gap
// destroyed live scripts (footgun atom 2026-05-30 / 2026-07-11).
// Menu anatomy (screenshots/t6-script-menu2.png + t6-script-menu3.png):
// the editor header title is a dropdown button; its menu holds "Save script",
// "Make a copy…", "Open script…" (Ctrl+O) and a RECENTLY USED script list.
const norm = s => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();

async function tryOpenScriptNative({ name, title }) {
  // Step 0: close any stale Open-script dialog from a previous attempt.
  const stale = await evaluate(`(function() { var d = document.querySelector('[data-name="open-user-script-dialog"]'); return !!(d && d.offsetParent !== null); })()`).catch(() => false);
  if (stale) {
    await pressEscapeKey();
    await new Promise(r => setTimeout(r, 400));
  }

  // Step 1: open the editor's script menu via the header title button.
  const menuOpened = await evaluate(`
    (function() {
      var el = document.querySelector('h2.label-k49p41Es');
      if (el && el.offsetParent === null) el = null;
      if (!el) {
        var scope = document.querySelector('[class*="pine-editor"]') || document;
        var cands = scope.querySelectorAll('h2[class*="label"], [class*="headerTitles"] h2, [data-name="pine-editor-title"]');
        for (var i = 0; i < cands.length; i++) {
          if (cands[i].offsetParent !== null && cands[i].textContent.trim()) { el = cands[i]; break; }
        }
      }
      if (!el) return { clicked: false, reason: 'editor header title element not found' };
      var btn = el.closest('button, [role="button"]') || el;
      btn.click();
      return { clicked: true };
    })()
  `);
  if (!menuOpened?.clicked) return { relinked: false, step_failed: 'open_menu', reason: menuOpened?.reason };
  await new Promise(r => setTimeout(r, 500));

  // Step 2: prefer an exact RECENTLY-USED row; else click "Open script…".
  const expected = JSON.stringify([norm(name), norm(title)].filter(Boolean));
  const menuAction = await evaluate(`
    (function() {
      function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim().toLowerCase(); }
      var expected = ${expected};
      var containers = document.querySelectorAll('[role="menu"], [class*="menu"], [class*="dropdown"], [class*="popup"]');
      var openItem = null;
      for (var c = 0; c < containers.length; c++) {
        if (containers[c].offsetParent === null) continue;
        var items = containers[c].querySelectorAll('[role="menuitem"], [class*="item"], [class*="row"]');
        for (var i = 0; i < items.length; i++) {
          if (items[i].offsetParent === null) continue;
          var t = norm(items[i].textContent);
          if (!t) continue;
          for (var e = 0; e < expected.length; e++) {
            if (t === expected[e]) { items[i].click(); return { action: 'recent_row', text: t }; }
          }
          if (!openItem && /^open script/.test(t.replace(/ctrl\\s*\\+\\s*o$/i, '').trim())) openItem = items[i];
        }
      }
      if (openItem) { openItem.click(); return { action: 'open_dialog' }; }
      return { action: 'none', reason: 'script menu rendered no matching recent row and no "Open script…" item' };
    })()
  `);

  if (menuAction?.action === 'none') {
    await pressEscapeKey();
    return { relinked: false, step_failed: 'menu_items', reason: menuAction?.reason };
  }

  // Step 2b: the Open-script dialog path — search, then click the EXACT row.
  // Anatomy (live-verified 2026-07-15): data-name="open-user-script-dialog",
  // a "Search" input, and virtualized [class*="item"] rows whose text reads
  // "<name>Version: <v> (<date>)". NOTE: in the overlay presentation the
  // EDITOR ITSELF is a dialog with an input — dialog resolution must be
  // data-name-specific, never "first dialog with an input".
  const FIND_OPEN_DIALOG = `
    (function() {
      var d = document.querySelector('[data-name="open-user-script-dialog"]');
      if (d && d.offsetParent !== null) return d;
      var ds = document.querySelectorAll('[role="dialog"], [class*="dialog"]');
      for (var i = 0; i < ds.length; i++) {
        if (ds[i].offsetParent === null) continue;
        if (ds[i].querySelector('.monaco-editor')) continue;
        if (/^open my script/i.test((ds[i].innerText || '').replace(/\\s+/g, ' ').trim())) return ds[i];
      }
      return null;
    })()`;
  if (menuAction?.action === 'open_dialog') {
    let dialogReady = false;
    for (let i = 0; i < 12; i++) {
      await new Promise(r => setTimeout(r, 250));
      dialogReady = await evaluate(`(function() { var d = ${FIND_OPEN_DIALOG}; return !!(d && d.querySelector('input')); })()`);
      if (dialogReady) break;
    }
    if (!dialogReady) {
      await pressEscapeKey();
      return { relinked: false, step_failed: 'open_dialog_render', reason: 'Open-script dialog (data-name="open-user-script-dialog") did not render a search input' };
    }
    // Focus the search box and TYPE for real (Input.insertText) — the filter
    // must run and focus must sit in the dialog for keyboard selection.
    const focused = await evaluate(`
      (function() {
        var dlg = ${FIND_OPEN_DIALOG};
        if (!dlg) return { ok: false };
        var input = dlg.querySelector('input[placeholder*="earch"], input[type="text"], input');
        if (!input) return { ok: false };
        var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, '');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        return { ok: true };
      })()
    `);
    if (!focused?.ok) {
      await pressEscapeKey();
      return { relinked: false, step_failed: 'dialog_search', reason: 'could not focus the Open-script dialog search box' };
    }
    const c = await getClient();
    await c.Input.insertText({ text: name });
    await new Promise(r => setTimeout(r, 1200));

    // Read-only row scan: require the exact row to be present, and count the
    // distinct visible rows (keyboard selection is only unambiguous when the
    // exact row is the ONLY one on screen).
    const rowScan = await evaluate(`
      (function() {
        function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim().toLowerCase(); }
        function rowName(t) { return norm(String(t).replace(/version:.*$/i, '')); }
        var expected = ${expected};
        var dlg = ${FIND_OPEN_DIALOG};
        if (!dlg) return { found: false, reason: 'dialog disappeared' };
        var rows = dlg.querySelectorAll('[class*="item"], [data-role="list-item"], [data-title], [role="listitem"]');
        var distinct = [];
        var hit = null;
        for (var r = 0; r < rows.length; r++) {
          if (rows[r].offsetParent === null) continue;
          var t = rowName(rows[r].getAttribute('data-title') || rows[r].textContent);
          if (!t) continue;
          if (distinct.indexOf(t) === -1) distinct.push(t);
          if (!hit) {
            for (var e = 0; e < expected.length; e++) {
              if (t === expected[e]) {
                var rect = rows[r].getBoundingClientRect();
                hit = { text: t, x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + Math.min(rect.height / 2, 24)) };
                try { var at = document.elementFromPoint(hit.x, hit.y); hit.at_point = at ? (at.tagName + '.' + String(at.className).substring(0, 30)) : null; } catch(err) {}
              }
            }
          }
        }
        if (!hit) return { found: false, reason: 'no dialog row matched the exact script name (rows seen: ' + JSON.stringify(distinct.slice(0, 10)) + '; exact match required — this tool never clicks a fuzzy row)' };
        return { found: true, hit: hit, distinct_count: distinct.length };
      })()
    `);
    if (!rowScan?.found) {
      await pressEscapeKey();
      return { relinked: false, step_failed: 'dialog_row', reason: rowScan?.reason };
    }

    // Activation ladder: keyboard (ArrowDown+Enter) when unambiguous, else
    // real-mouse double-click at the row. (Single synthetic click() and a
    // single CDP click both failed to activate TV's virtualized rows —
    // live-verified 2026-07-15.)
    const activate = async (how) => {
      if (how === 'keyboard') {
        await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
        await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown' });
        await new Promise(r => setTimeout(r, 150));
        await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
      } else {
        const { x, y } = rowScan.hit;
        await c.Input.dispatchMouseEvent({ type: 'mouseMoved', x, y });
        await c.Input.dispatchMouseEvent({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await c.Input.dispatchMouseEvent({ type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        await new Promise(r => setTimeout(r, 80));
        await c.Input.dispatchMouseEvent({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 2 });
        await c.Input.dispatchMouseEvent({ type: 'mouseReleased', x, y, button: 'left', clickCount: 2 });
      }
      for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 300));
        const still = await evaluate(`(function() { var d = ${FIND_OPEN_DIALOG}; return !!d; })()`);
        if (!still) return true;
      }
      return false;
    };

    let opened = false;
    if (rowScan.distinct_count === 1) opened = await activate('keyboard');
    if (!opened) opened = await activate('mouse');
    if (!opened) {
      await pressEscapeKey();
      return {
        relinked: false, step_failed: 'row_activation',
        reason: `neither keyboard selection nor double-click activated row "${rowScan.hit.text}" (element at click point: ${rowScan.hit.at_point ?? 'unknown'}; distinct rows visible: ${rowScan.distinct_count})`,
      };
    }
  }

  // Step 3: defensive scan — never let a save/replace confirmation ride on
  // the open (clicking "Save" here could commit a dirty buffer to the OLD
  // linked script). Cancel anything that looks like one.
  await new Promise(r => setTimeout(r, 600));
  const confirmDialog = await evaluate(`
    (function() {
      var ds = document.querySelectorAll('[role="dialog"], [class*="dialog"], [class*="modal"]');
      for (var i = 0; i < ds.length; i++) {
        if (ds[i].offsetParent === null) continue;
        var text = ds[i].textContent || '';
        if (/save|replace|unsaved/i.test(text) && !ds[i].querySelector('.monaco-editor')) {
          var btns = ds[i].querySelectorAll('button');
          for (var b = 0; b < btns.length; b++) {
            if (/^(cancel|no)$/i.test(btns[b].textContent.trim())) { btns[b].click(); return { cancelled: true, text: text.substring(0, 150) }; }
          }
          return { cancelled: false, text: text.substring(0, 150) };
        }
      }
      return null;
    })()
  `);
  if (confirmDialog) {
    return {
      relinked: false, step_failed: 'confirm_dialog',
      reason: 'TradingView raised a save/replace confirmation during the open ('
        + confirmDialog.text + '). It was ' + (confirmDialog.cancelled ? 'cancelled' : 'NOT auto-cancelled — dismiss it manually')
        + '. Resolve the dirty buffer first (pine_neutralize_buffer), then retry.',
    };
  }

  // Step 4: verify the RELINK — poll the editor header until it shows the
  // opened script (this is the whole point of the native flow).
  for (let i = 0; i < 16; i++) {
    await new Promise(r => setTimeout(r, 400));
    const st = await getEditorState().catch(() => null);
    const lt = norm(st?.linked_title);
    if (lt && (lt === norm(name) || lt === norm(title))) {
      return { relinked: true, editor_linked_title: st.linked_title };
    }
  }
  const finalState = await getEditorState().catch(() => null);
  return {
    relinked: false, step_failed: 'verify_linked_title',
    reason: `native flow ran but the editor header shows "${finalState?.linked_title ?? 'null'}" instead of "${name}" after 6s`,
    editor_linked_title: finalState?.linked_title ?? null,
  };
}

async function pressEscapeKey() {
  try {
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape' });
  } catch { /* best effort */ }
}

export async function openScript({ name, exact = false, relink = true }) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const match = await resolveSavedScript(name, exact);

  if (relink) {
    const native = await tryOpenScriptNative({ name: match.name, title: match.title });
    if (native.relinked) {
      // Verify the buffer actually holds the saved source (in-page compare —
      // only booleans cross CDP).
      const verify = await evaluateAsync(`
        fetch('https://pine-facade.tradingview.com/pine-facade/get/' + ${JSON.stringify(match.id)} + '/' + ${JSON.stringify(match.version)}, { credentials: 'include' })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            var m = ${FIND_MONACO};
            var buf = m ? m.editor.getValue() : null;
            var src = data.source || '';
            function lf(s) { return (s || '').replace(/\\r\\n/g, '\\n'); }
            return { buffer_matches_saved: buf !== null && lf(buf) === lf(src), buffer_chars: buf === null ? null : buf.length, saved_chars: src.length, lines: buf === null ? null : buf.split('\\n').length };
          })
          .catch(function(e) { return { error: e.message }; })
      `);
      return {
        success: true,
        name: match.name,
        script_id: match.id,
        match_type: match.match_type,
        method: 'native_open',
        opened: true,
        save_target_relinked: true,
        editor_linked_title: native.editor_linked_title,
        lines: verify?.lines ?? null,
        buffer_matches_saved: verify?.buffer_matches_saved ?? null,
        source: 'native_ui',
        audit_note: 'Native Open flow relinked the save target; a save now writes THIS script. Still audit pine_list_scripts after any save.',
      };
    }
    // No silent fallback to a buffer load: callers asked for a RELINKED open.
    return {
      success: false,
      name: match.name,
      script_id: match.id,
      method: 'native_open',
      save_target_relinked: false,
      step_failed: native.step_failed,
      editor_linked_title: native.editor_linked_title ?? null,
      error: `Native Open flow failed at step "${native.step_failed}": ${native.reason} — nothing was loaded and the save target is unchanged. Options: retry; or pine_open(name, relink=false) to load the SOURCE into the buffer WITHOUT relinking (a save would then write the OLD linked script — verify editor_linked_title before any save).`,
    };
  }

  // relink=false: legacy buffer-only load (save target unchanged).
  const loaded = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/get/' + ${JSON.stringify(match.id)} + '/' + ${JSON.stringify(match.version)}, { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        var source = data.source || '';
        if (!source) return {error: 'Script source is empty'};
        var m = ${FIND_MONACO};
        if (!m) return {error: 'Monaco editor not found to inject source'};
        m.editor.setValue(source);
        return {success: true, lines: source.split('\\n').length};
      })
      .catch(function(e) { return {error: e.message}; })
  `);
  if (loaded?.error) throw new Error(loaded.error);

  // The editor's save target does NOT follow the loaded source (confirmed
  // live 2026-07-11): report the linked title so callers can verify it
  // before any save.
  const state = await getEditorState().catch(() => null);
  const linkedTitle = state?.linked_title ?? null;
  const namesMatch = linkedTitle !== null
    && (norm(linkedTitle) === norm(match.name) || norm(linkedTitle) === norm(match.title));

  return {
    success: true,
    name: match.name,
    script_id: match.id,
    match_type: match.match_type,
    method: 'buffer_load',
    lines: loaded.lines,
    source: 'internal_api',
    opened: true,
    editor_linked_title: linkedTitle,
    save_target_relinked: false,
    warning: namesMatch
      ? undefined
      : `Buffer now shows "${match.name}", but the editor's save target is ${linkedTitle ? `still "${linkedTitle}"` : 'unknown (header title not readable)'} — a buffer load does NOT relink. A save in this state would overwrite ${linkedTitle ? `"${linkedTitle}"` : 'the previously linked script'}. Use relink=true (native Open flow) to relink, or verify the header title before saving.`,
  };
}

/**
 * A4: neutralize a dirty/mis-linked editor buffer WITHOUT saving — re-pastes
 * the LINKED script's own saved source; content-equality clears the dirty
 * flag (proven manually 2026-07-11). This is the standing disarm step after
 * any tv_launch relaunch (TV session-restore RESURRECTS dirty buffers).
 * NOTE: buffer-only changes are discarded by design — that is the point.
 */
export async function neutralizeBuffer() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState();
  if (!state?.linked_title) {
    throw new Error(
      'Cannot neutralize: the editor-linked script title is not readable (editor_linked_title=null). '
      + 'Without it, re-pasting anything risks arming the wrong slot. Recover with pine_open(name, relink=true) '
      + '(the native Open flow relinks AND loads the saved source in one step).'
    );
  }

  // Resolve the LINKED title against saved scripts — EXACT matches only.
  const resolved = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(scripts) {
        if (!Array.isArray(scripts)) return {error: 'pine-facade returned unexpected data'};
        var target = ${JSON.stringify(state.linked_title.toLowerCase())};
        var matches = [];
        for (var i = 0; i < scripts.length; i++) {
          var sn = (scripts[i].scriptName || '').toLowerCase();
          var st = (scripts[i].scriptTitle || '').toLowerCase();
          if (sn === target || st === target) matches.push({ id: scripts[i].scriptIdPart, version: scripts[i].version || 1, name: scripts[i].scriptName || scripts[i].scriptTitle });
        }
        return { matches: matches };
      })
      .catch(function(e) { return {error: e.message}; })
  `);
  if (resolved?.error) throw new Error(resolved.error);
  const matches = resolved?.matches || [];
  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? `Cannot neutralize: no saved script exactly matches the linked title "${state.linked_title}" — the linkage cannot be trusted. Use pine_open(<intended script>, relink=true) instead.`
        : `Cannot neutralize: ${matches.length} saved scripts share the title "${state.linked_title}" (${JSON.stringify(matches.map(m => m.name))}) — re-pasting a guess could arm the wrong slot. Use pine_open(<exact script NAME>, relink=true) instead.`
    );
  }

  const res = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/get/' + ${JSON.stringify(matches[0].id)} + '/' + ${JSON.stringify(matches[0].version)}, { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        var source = data.source || '';
        if (!source) return {error: 'Linked script source is empty — refusing to blank the buffer.'};
        var m = ${FIND_MONACO};
        if (!m) return {error: 'Monaco editor not found'};
        var prev = m.editor.getValue();
        m.editor.setValue(source);
        return { success: true, previous_buffer_chars: prev.length, buffer_chars: source.length, lines: source.split('\\n').length };
      })
      .catch(function(e) { return {error: e.message}; })
  `);
  if (res?.error) throw new Error(res.error);

  let badgeCleared = false;
  for (let i = 0; i < 10; i++) {
    await new Promise(r => setTimeout(r, 300));
    const s2 = await getEditorState().catch(() => null);
    if (s2 && !s2.unsaved_badge) { badgeCleared = true; break; }
  }

  return {
    success: true,
    linked_title: state.linked_title,
    script_id: matches[0].id,
    previous_buffer_chars: res.previous_buffer_chars,
    buffer_chars: res.buffer_chars,
    unsaved_badge_cleared: badgeCleared,
    committed_save: false,
    note: badgeCleared
      ? 'Buffer now equals the linked script\'s saved source; the dirty flag cleared WITHOUT a save. Any buffer-only changes were discarded (by design).'
      : 'Buffer was re-pasted with the linked script\'s saved source, but the "Unsaved version" badge is still visible — verify manually before any save.',
  };
}

export async function listScripts() {
  const scripts = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (!Array.isArray(data)) return {scripts: [], error: 'Unexpected response from pine-facade'};
        return {
          scripts: data.map(function(s) {
            return {
              id: s.scriptIdPart || null,
              name: s.scriptName || s.scriptTitle || 'Untitled',
              title: s.scriptTitle || null,
              version: s.version || null,
              modified: s.modified || null,
            };
          })
        };
      })
      .catch(function(e) { return {scripts: [], error: e.message}; })
  `);

  return {
    success: true,
    scripts: scripts?.scripts || [],
    count: scripts?.scripts?.length || 0,
    source: 'internal_api',
    error: scripts?.error,
  };
}
