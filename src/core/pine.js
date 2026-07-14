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
const FIND_MONACO = `
  (function findMonacoEditor() {
    var container = document.querySelector('.monaco-editor.pine-editor-monaco');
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
    var el = document.querySelector('h2.label-k49p41Es');
    if (!el || el.offsetParent === null) {
      var scope = document.querySelector('[class*="pine-editor"]') || document;
      var cands = scope.querySelectorAll('h2[class*="label"], [class*="headerTitles"] h2, [data-name="pine-editor-title"]');
      el = null;
      for (var i = 0; i < cands.length; i++) {
        if (cands[i].offsetParent !== null && cands[i].textContent.trim()) { el = cands[i]; break; }
      }
    }
    var title = el ? el.textContent.trim() : null;
    var dirty = false;
    var scope2 = document.querySelector('[class*="pine-editor"]') || document.body;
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

  const source = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return null;
      return m.editor.getValue();
    })()
  `);

  if (source === null || source === undefined) {
    throw new Error('Monaco editor found but getValue() returned null.');
  }

  return { success: true, source, line_count: source.split('\n').length, char_count: source.length };
}

export async function setSource({ source }) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const escaped = JSON.stringify(source);
  const set = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return false;
      m.editor.setValue(${escaped});
      return true;
    })()
  `);

  if (!set) throw new Error('Monaco found but setValue() failed.');

  const state = await getEditorState().catch(() => null);
  return {
    success: true,
    lines_set: source.split('\n').length,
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
    if (!commit) {
      const avail = clicked?.save_actions_available || [];
      return {
        success: false,
        needs_commit: avail.length > 0,
        save_actions_available: avail,
        editor_linked_title: state?.linked_title ?? null,
        error: avail.length > 0
          ? `No save-free compile button is available — the buffer differs from the saved script, so the only compile paths (${avail.join(', ')}) would COMMIT A SAVE to "${state?.linked_title ?? 'the editor-linked script'}". Refusing to save silently. If that save is intended, retry with commit=true; first verify the linked title is the intended target (getEditorState / pine_open result).`
          : 'No compile button found in the Pine Editor toolbar (save-free or otherwise). Is a script loaded in the editor?',
      };
    }
    // commit=true and no button at all → last-resort keyboard fallback.
    // Ctrl+Enter is TradingView's save-and-add hotkey: it MAY commit a save.
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
    await new Promise(r => setTimeout(r, 2000));
    return {
      success: true,
      button_clicked: 'keyboard_shortcut',
      committed_save: null,
      save_target: state?.linked_title ?? null,
      note: 'Ctrl+Enter fallback dispatched — it may have committed a save to the linked script. Audit pine_list_scripts for an unexpected version bump.',
    };
  }

  await new Promise(r => setTimeout(r, 2000));
  return {
    success: true,
    button_clicked: clicked.clicked,
    committed_save: clicked.committed_save,
    save_target: clicked.committed_save ? (state?.linked_title ?? null) : undefined,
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

export async function save() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState().catch(() => null);

  const c = await getClient();
  await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 's', code: 'KeyS', windowsVirtualKeyCode: 83 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 's', code: 'KeyS' });
  await new Promise(r => setTimeout(r, 800));

  // Replace-confirmation guard: "Script 'X' already exists. Do you really want
  // to replace it?" — replacing targets a script we cannot see (TV's server-side
  // name index retains renamed-away names). NEVER confirm it blind: cancel and
  // report instead (footgun atom 2026-07-11, "never click Replace").
  // The dialog can surface LATER than a single 800ms check, so poll for it
  // (mirrors the addUserScriptViaDialog poll pattern).
  const DETECT_REPLACE_DIALOG = `
    (function() {
      var dialogs = document.querySelectorAll('[role="dialog"], [class*="dialog"], [class*="modal"], [class*="popup"]');
      for (var d = 0; d < dialogs.length; d++) {
        var dlg = dialogs[d];
        if (dlg.offsetParent === null) continue;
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
  let replaceBlocked = { blocked: false };
  for (let i = 0; i < 6; i++) {
    replaceBlocked = await evaluate(DETECT_REPLACE_DIALOG);
    if (replaceBlocked?.blocked) break;
    await new Promise(r => setTimeout(r, 250));
  }

  if (replaceBlocked?.blocked) {
    throw new Error(
      'Save blocked: TradingView showed a replace-confirmation dialog ("already exists") — confirming it would overwrite a script that is not visible in this session (server-side name reservation). The dialog was '
      + (replaceBlocked.cancelled ? 'cancelled; nothing was saved.' : 'NOT auto-cancelled — dismiss it manually in TradingView.')
      + ' Use a different (suffixed) script NAME and retry; the indicator() TITLE can keep the original text. Dialog text: '
      + (replaceBlocked.dialog_text || '(unavailable)')
    );
  }

  // Handle "Save Script" name dialog that appears for new/unsaved scripts.
  // GUARD (defensive, complements the replace-guard above): only the legitimate
  // NAMING dialog has a text/name input; a replace-confirmation dialog is
  // buttons-only. Never auto-click "Save" in an input-less dialog, and never in
  // one whose text reads "already exists"/"replace" — that would blindly
  // overwrite an unseen script if the replace-guard's wording match ever misses.
  const dialogHandled = await evaluate(`
    (function() {
      var btns = document.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        var text = btns[i].textContent.trim();
        if (text === 'Save' && btns[i].offsetParent !== null) {
          var parent = btns[i].closest('[class*="dialog"], [class*="modal"], [class*="popup"], [role="dialog"]');
          if (!parent) continue;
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
  `);

  if (dialogHandled) await new Promise(r => setTimeout(r, 500));

  return {
    success: true,
    action: dialogHandled ? 'saved_with_dialog' : 'Ctrl+S_dispatched',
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
    if (!commit) {
      const avail = clicked?.save_actions_available || [];
      return {
        success: false,
        needs_commit: avail.length > 0,
        save_actions_available: avail,
        editor_linked_title: state?.linked_title ?? null,
        unsaved_badge: state?.unsaved_badge ?? null,
        error: avail.length > 0
          ? `No save-free compile button is available — the buffer differs from the saved script, so the only compile paths (${avail.join(', ')}) would COMMIT A SAVE to "${state?.linked_title ?? 'the editor-linked script'}". Refusing to save silently (two live scripts were destroyed this way: 2026-05-30, 2026-07-11). If that save is intended, verify the linked title is the intended target, then retry with commit=true. To render without saving, use pine_add_to_chart (it clicks only the save-free buttons and refuses if none are present).`
          : 'No compile button found in the Pine Editor toolbar (save-free or otherwise). Is a script loaded in the editor?',
      };
    }
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
    await new Promise(r => setTimeout(r, 2500));
    const kb = await readCompileArtifacts(COUNT_STUDIES);
    return {
      success: true,
      button_clicked: 'keyboard_shortcut',
      committed_save: null,
      save_target: state?.linked_title ?? null,
      has_errors: kb.errors?.length > 0,
      errors: kb.errors || [],
      study_added: (studiesBefore !== null && kb.studiesAfter !== null) ? kb.studiesAfter > studiesBefore : null,
      note: 'Ctrl+Enter fallback dispatched — it may have committed a save to the linked script. Audit pine_list_scripts for an unexpected version bump.',
    };
  }

  await new Promise(r => setTimeout(r, 2500));
  const arts = await readCompileArtifacts(COUNT_STUDIES);

  return {
    success: true,
    button_clicked: clicked.clicked,
    committed_save: clicked.committed_save,
    save_target: clicked.committed_save ? (state?.linked_title ?? null) : undefined,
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
    return {
      success: false,
      needs_commit: avail.length > 0,
      save_actions_available: avail,
      editor_linked_title: state?.linked_title ?? null,
      unsaved_badge: state?.unsaved_badge ?? null,
      error: avail.length > 0
        ? `No save-free button available — the buffer has unsaved changes, so adding would require a save (${avail.join(', ')}) to "${state?.linked_title ?? 'the editor-linked script'}". This tool never saves. Either make the buffer match the saved slot, or — if the save is genuinely intended — use pine_smart_compile with commit=true after verifying the linked title.`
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

export async function openScript({ name, exact = false }) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const escapedName = JSON.stringify(name.toLowerCase());

  const result = await evaluateAsync(`
    (function() {
      var target = ${escapedName};
      var exactOnly = ${JSON.stringify(!!exact)};
      return fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(scripts) {
          if (!Array.isArray(scripts)) return {error: 'pine-facade returned unexpected data'};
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

          var id = match.scriptIdPart;
          var ver = match.version || 1;
          return fetch('https://pine-facade.tradingview.com/pine-facade/get/' + id + '/' + ver, { credentials: 'include' })
            .then(function(r2) { return r2.json(); })
            .then(function(data) {
              var source = data.source || '';
              if (!source) return {error: 'Script source is empty', name: match.scriptName || match.scriptTitle};
              var m = ${FIND_MONACO};
              if (m) {
                m.editor.setValue(source);
                return {success: true, name: match.scriptName || match.scriptTitle, title: match.scriptTitle || null, id: id, match_type: matchType, lines: source.split('\\n').length};
              }
              return {error: 'Monaco editor not found to inject source', name: match.scriptName || match.scriptTitle};
            });
        })
        .catch(function(e) { return {error: e.message}; });
    })()
  `);

  if (result?.error) {
    throw new Error(result.error);
  }

  // The editor's save target does NOT follow the loaded source (confirmed
  // live 2026-07-11): report the linked title so callers can verify it
  // before any save.
  const state = await getEditorState().catch(() => null);
  const linkedTitle = state?.linked_title ?? null;
  const namesMatch = linkedTitle !== null
    && (linkedTitle.toLowerCase() === String(result.name || '').toLowerCase()
      || linkedTitle.toLowerCase() === String(result.title || '').toLowerCase());

  return {
    success: true,
    name: result.name,
    script_id: result.id,
    match_type: result.match_type,
    lines: result.lines,
    source: 'internal_api',
    opened: true,
    editor_linked_title: linkedTitle,
    save_target_relinked: false,
    warning: namesMatch
      ? undefined
      : `Buffer now shows "${result.name}", but the editor's save target is ${linkedTitle ? `still "${linkedTitle}"` : 'unknown (header title not readable)'} — pine_open loads source WITHOUT relinking. A save in this state would overwrite ${linkedTitle ? `"${linkedTitle}"` : 'the previously linked script'}. Verify the editor header title equals the intended script before saving.`,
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
