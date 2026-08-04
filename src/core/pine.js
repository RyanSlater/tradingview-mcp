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
//
// Instance binding (F-B8/F-B1 phantom-buffer fix, 2026-07-22): finding the
// container is NOT enough. env.editor.getEditors() is Monaco's global
// registry in creation order, and this finder used to return editors[0]
// unconditionally — in the right-side split-panel presentation that was a
// DETACHED, off-DOM editor instance: set_source/get_source round-tripped
// self-consistently against the phantom model while the VISIBLE editor kept
// stale content, and a subsequent "save" click no-opped server-side yet
// reported committed_save:true (live incident 2026-07-22, RT v1.1.1 deploy).
// The finder now binds the instance whose getDomNode() IS the found
// container (or the sole attached/visible instance), and REFUSES with a
// structured { error } when the candidate instances hold different models —
// callers surface that instead of silently writing to an arbitrary buffer.

// Pure in-page decision function — exported so tests can exercise it in Node.
// facts: [{ matches, attached, visible, modelId }], one per editor instance.
export const PICK_EDITOR_JS = `function __tvmcpPickEditor(facts) {
  if (!facts || facts.length === 0) return { error: 'no_editors' };
  function sharedModel(idx) {
    var id = facts[idx[0]].modelId;
    if (!id) return false;
    for (var i = 1; i < idx.length; i++) { if (facts[idx[i]].modelId !== id) return false; }
    return true;
  }
  function firstVisible(idx) {
    for (var i = 0; i < idx.length; i++) { if (facts[idx[i]].visible) return idx[i]; }
    return idx[0];
  }
  var matched = [], visible = [], attached = [];
  for (var i = 0; i < facts.length; i++) {
    if (facts[i].attached && facts[i].matches) matched.push(i);
    if (facts[i].attached && facts[i].visible) visible.push(i);
    if (facts[i].attached) attached.push(i);
  }
  if (matched.length === 1) return { index: matched[0], mode: 'container_match' };
  if (matched.length > 1) {
    if (sharedModel(matched)) return { index: firstVisible(matched), mode: 'container_match_shared_model' };
    return { error: 'ambiguous_container_match' };
  }
  if (visible.length === 1) return { index: visible[0], mode: 'visible_fallback' };
  if (visible.length > 1) {
    if (sharedModel(visible)) return { index: visible[0], mode: 'visible_shared_model' };
    return { error: 'ambiguous_visible_editors' };
  }
  if (attached.length === 1) return { index: attached[0], mode: 'attached_fallback' };
  if (attached.length > 1) {
    if (sharedModel(attached)) return { index: attached[0], mode: 'attached_shared_model' };
    return { error: 'ambiguous_attached_editors' };
  }
  return { error: 'no_attached_editor' };
}`;

export const FIND_MONACO = `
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
    var env = null;
    var current = el[fiberKey];
    for (var d = 0; d < 15; d++) {
      if (!current) break;
      if (current.memoizedProps && current.memoizedProps.value && current.memoizedProps.value.monacoEnv) {
        var cand = current.memoizedProps.value.monacoEnv;
        if (cand.editor && typeof cand.editor.getEditors === 'function' && cand.editor.getEditors().length > 0) {
          env = cand;
          break;
        }
      }
      current = current.return;
    }
    if (!env) return null;
    var editors = env.editor.getEditors();
    ${PICK_EDITOR_JS}
    var facts = [];
    for (var e = 0; e < editors.length; e++) {
      var f = { matches: false, attached: false, visible: false, modelId: null };
      try {
        var dom = typeof editors[e].getDomNode === 'function' ? editors[e].getDomNode() : null;
        f.attached = !!(dom && document.contains(dom));
        f.visible = !!(f.attached && dom.offsetParent !== null && dom.offsetHeight > 0 && dom.offsetWidth > 0);
        f.matches = !!(dom && (dom === container || dom.contains(container) || container.contains(dom)));
        var mdl = typeof editors[e].getModel === 'function' ? editors[e].getModel() : null;
        var mid = mdl ? (mdl.id || (mdl.uri && mdl.uri.toString()) || null) : null;
        f.modelId = mid ? String(mid).substring(0, 80) : null;
      } catch (err) {}
      facts.push(f);
    }
    var pick = __tvmcpPickEditor(facts);
    if (pick.error) return { error: 'monaco_binding_' + pick.error, bind: { editors_seen: editors.length, facts: facts } };
    return { editor: editors[pick.index], env: env, bind: { mode: pick.mode, index: pick.index, editors_seen: editors.length } };
  })()
`;

// Shared refusal text for a failed/ambiguous instance binding. Only the
// ambiguity/detached codes are the F-B8 phantom state — a plain "not found"
// is usually just a closed editor, and blaming the phantom there sends a
// debugger down the wrong path (review finding m5, 2026-07-22).
function bindErrorMessage(tool, code) {
  const phantomState = typeof code === 'string' && /monaco_binding_(ambiguous_|no_attached_editor)/.test(code);
  if (!phantomState) {
    return `${tool} refused: ${code} — the Pine editor buffer could not be read or bound (editor closed/collapsed, no Monaco instance yet, or the in-page evaluation failed). This is NOT the split-panel phantom state. Open or expand the Pine Editor (ui_open_panel panel='pine-editor'), then retry.`;
  }
  return `${tool} refused: ${code} — the live Monaco editor instances could not be safely bound to the visible Pine editor (split-panel/detached phantom state, F-B8/F-B1 family, live incident 2026-07-22). Reading or writing an arbitrary instance risks fingerprint-clean writes to an off-DOM model while the real editor and the server slot stay stale. Recover: dock the Pine editor into a single visible presentation (or close and reopen the editor panel), then retry.`;
}

// ── Shared in-page prelude: Pine editor chrome resolution ──
// TradingView Desktop 3.3.0 (live-verified 2026-08-03) moved the editor's
// linked-script title OUT of the old <h2> header and into the bottom-panel TAB
// BAR. On that build the document contains ZERO <h2> elements, so every
// h2-based selector resolved null on a perfectly healthy editor — which made
// the G1 save guard unsatisfiable and blocked every guarded save path.
//
// Every class in the new tab bar carries a per-release hash suffix
// (tabbar-e9wUhp2L / tab-hvcu2Y0t / titleText-hvcu2Y0t as of 2026-08-03) and
// WILL churn again. Resolution is therefore anchored on what TradingView does
// NOT hash, most stable first:
//   1. data-qa-id="scripteditor" — the Pine Editor tab button's QA id; unique
//      document-wide and absent from the duplicated tab mirror (see below)
//   2. un-hashed layout/widget classes (layout__area--bottom, scripteditor,
//      tv-script-widget) to scope the search to the editor's own panel
//   3. class STEMS via [class*="…"] for the structural tab-bar fallback
//   4. the legacy <h2> selectors last — harmless, and TV could revert
//
// Two structural traps this must survive:
//   • "fakeTabs" mirror — TV renders a second, identical tab strip for overflow
//     measurement at the SAME coordinates, and it reports as visible. Without
//     excluding it every tab-bar read looks ambiguous (2 identical candidates).
//   • The tab bar is a SIBLING of the Monaco widget, not an ancestor or
//     descendant. Scoping to '[class*="pine-editor"]' matches only the
//     .monaco-editor node, whose subtree contains neither the title nor the
//     "Unsaved version" badge — the old dirty-badge scope was broken the same
//     way and silently reported unsaved_badge:false on a dirty buffer.
export const EDITOR_CHROME_JS = `
  function tvmcpNorm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
  function tvmcpVis(el) { return !!(el && el.offsetParent !== null); }
  function tvmcpIsFake(el) { return !!(el && el.closest && el.closest('[class*="fakeTab"]')); }
  // Does this tab carry a class TOKEN that MARKS it active?
  // Deliberately token-anchored, NOT a substring test. A naive /active/i also
  // matches "inactive-hvcu2Y0t" — so when TradingView marks the live tab with a
  // different vocabulary (selected-/current-) and the dead one with "inactive-",
  // a substring test selects the explicitly-INACTIVE tab and Tier 2 hands the
  // save guards a WRONG non-null title on a perfectly healthy editor. That is
  // the fail-OPEN this whole layer exists to prevent (review 2026-08-03, A3).
  // Unrecognised markings match nothing → the tier yields no candidate → null.
  function tvmcpIsActiveTab(el) {
    var toks = String((el && el.className) || '').split(/\\s+/);
    for (var i = 0; i < toks.length; i++) {
      if (/^(is)?active(-|$)/i.test(toks[i])) return true;
    }
    return false;
  }
  // Host subtrees holding the editor CHROME (tab bar + badges): the docked
  // bottom panel area, and/or the dialog when the editor floats as an overlay.
  function tvmcpEditorHosts() {
    var hosts = [], mon = document.querySelectorAll('.monaco-editor');
    function add(h) { if (h && hosts.indexOf(h) === -1) hosts.push(h); }
    for (var m = 0; m < mon.length; m++) {
      if (!tvmcpVis(mon[m])) continue;
      var isPine = /pine-editor-monaco/.test(String(mon[m].className || ''))
        || !!mon[m].closest('[class*="scripteditor"], [class*="tv-script-widget"]');
      var dlg = mon[m].closest('[role="dialog"], [class*="dialog"], [data-dialog-name]');
      if (!isPine && !dlg) continue;
      add(dlg);
      add(mon[m].closest('[class*="layout__area--bottom"]'));
    }
    return hosts;
  }
  function tvmcpTabText(el) {
    var t = el.querySelector('[class*="titleText"]');
    // textContent is the FULL name even when CSS clips it: the tab styles the
    // title with text-overflow:ellipsis + max-width, which never truncates the
    // DOM text. Long script names therefore still compare exactly under G1.
    return tvmcpNorm(t && t.textContent ? t.textContent : el.textContent);
  }
  // Tier 1 — the QA-id anchored Pine Editor tab button(s).
  // DELIBERATELY NOT active-tab-aware (decision recorded 2026-08-03, A3 review).
  // If TradingView ever renders two visible scripteditor anchors, every anchor
  // is collected and the differing texts make the read AMBIGUOUS → null → the
  // guards refuse and report both candidates. Narrowing this tier by an
  // "active" class would trade a deterministic refusal for a GUESS resting on
  // class-naming semantics for a DOM state that has never been observed live
  // (anchor_count was 1 document-wide across 4 tabs on TV Desktop 3.3.0.7992).
  // Do not add that heuristic here without live DOM evidence of the two-script-
  // tab markup: the cost of refusing is one manual click, the cost of guessing
  // wrong is a destroyed live indicator (4 prior incidents).
  function tvmcpScriptTabButtons() {
    var out = [], q = document.querySelectorAll('[data-qa-id="scripteditor"]');
    for (var i = 0; i < q.length; i++) {
      if (tvmcpVis(q[i]) && !tvmcpIsFake(q[i])) out.push(q[i]);
    }
    return out;
  }
  // Tier 2 — active tab(s) in a tab bar inside an editor host. Any tab whose
  // button carries a DIFFERENT data-qa-id (e.g. the Strategy Tester, which
  // shares the bottom panel) is excluded so its label can never be mistaken
  // for the linked script.
  function tvmcpActiveEditorTabs() {
    var hosts = tvmcpEditorHosts(), out = [];
    for (var h = 0; h < hosts.length; h++) {
      var tabs = hosts[h].querySelectorAll('[class*="tabbar"] [class*="tab-"], [class*="tabBar"] [class*="tab-"]');
      for (var k = 0; k < tabs.length; k++) {
        var tab = tabs[k];
        if (!tvmcpVis(tab) || tvmcpIsFake(tab)) continue;
        if (!tvmcpIsActiveTab(tab)) continue;
        var btn = tab.querySelector('button') || tab;
        var qid = btn.getAttribute ? btn.getAttribute('data-qa-id') : null;
        if (qid && qid !== 'scripteditor') continue;
        if (out.indexOf(tab) === -1) out.push(tab);
      }
    }
    return out;
  }
  // Fail-CLOSED decision: a tier that yields several DIFFERENT texts is
  // ambiguous and resolves to null, so the save guards refuse rather than
  // being handed the wrong script name. Identical texts (the fakeTabs mirror,
  // or a belt-and-braces duplicate) collapse to one answer.
  function tvmcpDecide(texts, source) {
    var uniq = [];
    for (var i = 0; i < texts.length; i++) {
      if (texts[i] && uniq.indexOf(texts[i]) === -1) uniq.push(texts[i]);
    }
    if (uniq.length === 1) return { title: uniq[0], source: source, ambiguous: false };
    if (uniq.length > 1) return { title: null, source: source, ambiguous: true, candidates: uniq };
    return null;
  }
  function tvmcpReadLinkedTitle() {
    var i, texts;
    var btns = tvmcpScriptTabButtons();
    texts = [];
    for (i = 0; i < btns.length; i++) texts.push(tvmcpTabText(btns[i]));
    var d = tvmcpDecide(texts, 'qa_id_scripteditor');
    if (d) return d;
    var tabs = tvmcpActiveEditorTabs();
    texts = [];
    for (i = 0; i < tabs.length; i++) texts.push(tvmcpTabText(tabs[i]));
    d = tvmcpDecide(texts, 'tabbar_active');
    if (d) return d;
    // Legacy <h2> header (pre-3.3.0 builds, and if TradingView reverts).
    var hosts = tvmcpEditorHosts(); hosts.push(document);
    var legacySel = 'h2.label-k49p41Es, h2[class*="label"], [class*="headerTitles"] h2, [data-name="pine-editor-title"]';
    texts = [];
    for (var h = 0; h < hosts.length; h++) {
      var cands = hosts[h].querySelectorAll(legacySel);
      for (i = 0; i < cands.length; i++) {
        if (tvmcpVis(cands[i])) { var t = tvmcpNorm(cands[i].textContent); if (t) texts.push(t); }
      }
    }
    d = tvmcpDecide(texts, 'legacy_h2');
    if (d) return d;
    return { title: null, source: 'none', ambiguous: false };
  }
`;

// ── Editor-state helper: linked-script title + dirty badge ──
// The linked-script title is the ONLY reliable indicator of which script a save
// would write (G1). Resolution + the traps it survives are documented above.
const READ_EDITOR_HEADER = `
  (function() {
    ${EDITOR_CHROME_JS}
    var resolved = tvmcpReadLinkedTitle();
    // The "Unsaved version" badge lives in the editor widget's right panel —
    // a SIBLING of Monaco — so it is searched across the editor hosts, never
    // inside the .monaco-editor node (which is what the old scope resolved to,
    // making this flag permanently false).
    // document.body is appended UNCONDITIONALLY, not only when no host resolved.
    // That is deliberate, not an oversight: this is an OR-search, so a wider
    // scope can only flip dirty false→true, and every consumer treats true as
    // "be more careful" (refuse the save / do not claim the badge cleared).
    // A false NEGATIVE is the dangerous direction — it is what made this flag
    // permanently false before — and host-only scoping would reintroduce it in
    // any presentation whose badge sits outside the resolved host (the overlay
    // case is unverified). Cost of the backstop is a wider DOM walk when the
    // buffer is clean; benefit is that the unsafe direction stays unreachable.
    var scopes = tvmcpEditorHosts();
    scopes.push(document.body);
    var dirty = false;
    for (var s = 0; s < scopes.length && !dirty; s++) {
      var els = scopes[s].querySelectorAll('button, span, div');
      for (var e = 0; e < els.length; e++) {
        if (/^unsaved version$/i.test(tvmcpNorm(els[e].textContent)) && tvmcpVis(els[e])) { dirty = true; break; }
      }
    }
    return {
      linked_title: resolved.title,
      unsaved_badge: dirty,
      title_source: resolved.source,
      title_ambiguous: !!resolved.ambiguous,
      title_candidates: resolved.candidates || undefined,
    };
  })()
`;

export async function getEditorState() {
  const state = await evaluate(READ_EDITOR_HEADER);
  // unsaved_badge is null — NOT false — when the state could not be read.
  // "Unreadable" must never be reported as "clean": a consumer that treats a
  // falsy badge as proof the buffer is clean would claim success it never
  // observed (the permanently-false-badge failure this fix removed). Every
  // existing consumer coerces with !!state?.unsaved_badge, so null behaves
  // exactly as false there; only the strict === false check in neutralizeBuffer
  // can distinguish "observed clean" from "never observed".
  return state || { linked_title: null, unsaved_badge: null, title_source: 'unavailable', title_ambiguous: false };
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

// ── Server-side save verification: pure decision logic (F-B8 fix, 2026-07-22) ──
// A "committed" save can be a lie: with the editor mis-bound (phantom model)
// the save click lands on a clean visible buffer and the server slot never
// changes, while every in-page fingerprint stays self-consistent. The only
// ground truth is pine-facade. These two functions are pure so the verdict
// logic is unit-testable; the IO wrappers live next to save().

const SAVE_VERIFY_MAX_CANDIDATES = 6;

/** pine-facade versions are STRINGS ("13.0", "2.0" — live-probed 2026-07-22);
 *  compare numerically per dotted segment so "13.10" > "13.9". */
export function versionGt(a, b) {
  if (a == null || b == null) return false;
  const pa = String(a).split('.').map(n => parseInt(n, 10));
  const pb = String(b).split('.').map(n => parseInt(n, 10));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x > y;
  }
  return false;
}

/**
 * Which server scripts must be content-checked after a save: every script
 * that CHANGED between the pre/post list snapshots (new id, version bump, or
 * modified-timestamp change) plus the scripts matching the editor-linked
 * title (covers no-op saves, where nothing changes server-side). Changed
 * scripts rank first. `pre` may be null (snapshot unavailable) — then only
 * title matches are checkable.
 */
export function computeSaveCandidates({ pre, post, titleMatchIds = [] }) {
  const havePre = Array.isArray(pre);
  const preMap = new Map((pre || []).map(s => [s.id, s]));
  const changed = [];
  const seen = new Set();
  if (havePre) {
    for (const s of (post || [])) {
      if (!s.id) continue;
      const p = preMap.get(s.id);
      const isNew = !p;
      const bumped = !!p && versionGt(s.version, p.version);
      const touched = !!p && !bumped && s.modified != null && p.modified != null
        && String(s.modified) !== String(p.modified);
      if (isNew || bumped || touched) {
        changed.push({ id: s.id, version_pre: p ? p.version : null, version_post: s.version ?? null, version_bumped: bumped, is_new: isNew });
        seen.add(s.id);
      }
    }
  }
  const titleCands = [];
  for (const id of titleMatchIds) {
    if (!id || seen.has(id)) continue;
    const s = (post || []).find(x => x.id === id);
    if (!s) continue;
    const p = havePre ? preMap.get(id) : null;
    titleCands.push({
      id,
      version_pre: p ? p.version : null,
      version_post: s.version ?? null,
      version_bumped: !!p && versionGt(s.version, p.version),
      is_new: havePre ? !p : false,
    });
    seen.add(id);
  }
  // Changed scripts rank first, but the editor-linked title matches must ALWAYS
  // survive the cap: with target-anchored verification (decideSaveVerification)
  // the linked script is the only id that can PROVE a save landed, so unrelated
  // activity flooding the changed list must never slice it off (F-B8 fix).
  return [...changed.slice(0, SAVE_VERIFY_MAX_CANDIDATES), ...titleCands.slice(0, SAVE_VERIFY_MAX_CANDIDATES)];
}

/**
 * The server_verified verdict: TRUE iff some candidate script's server-side
 * content fingerprint equals the (LF-normalized) buffer fingerprint captured
 * before the save. Version data is corroboration, not the criterion — a
 * no-op save (buffer already equals the slot) verifies with no bump, and the
 * phantom save (slot still holds the old rev) fails regardless of what the
 * click reported.
 */
export function decideSaveVerification({ bufferFp, candidates = [], contents = [], titleMatchIds = [] }) {
  const fpEq = (a, b) => !!a && !!b && a.chars === b.chars && a.sum32 === b.sum32;
  const contentById = new Map(contents.map(c => [c.id, c.fp]));
  const titleSet = new Set(titleMatchIds);
  const haveTarget = titleSet.size > 0;
  let matched = null;
  let contentMatches = 0;
  for (const c of candidates) {
    if (!fpEq(contentById.get(c.id), bufferFp)) continue;
    contentMatches++;
    // Target-anchoring (F-B8 phantom-save C1 fix, 2026-07-22): a content match
    // only proves the save landed if it lands on the EDITOR-LINKED script. When
    // the linked target id(s) are known, a coincidental match on an unrelated
    // changed script (boilerplate collision / stray modified-timestamp) must
    // NOT verify — that is the phantom class one layer down. When the target is
    // unknown, require an actual write (version bump or new id): a bare
    // modified-timestamp shift is too weak a signal to trust on its own.
    if (haveTarget && !titleSet.has(c.id)) continue;
    if (!haveTarget && !c.version_bumped && !c.is_new) continue;
    if (!matched || (c.version_bumped && !matched.version_bumped)) matched = c;
  }
  return {
    server_verified: !!matched,
    matched: matched || null,
    content_matches: contentMatches,
    target_anchored: haveTarget,
    candidates_checked: contents.filter(c => c.fp).length,
  };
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
        if (m.error) return { bind_error: m.error, bind: m.bind };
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
    if (res.bind_error) throw new Error(bindErrorMessage('pine_get_source', res.bind_error));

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
        if (!m) return { ok: false, reason: 'monaco_not_found' };
        if (m.error) return { ok: false, reason: m.error };
        m.editor.setValue(${toAsciiJson(source)});
        return { ok: true, bind_mode: m.bind.mode };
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
        if (!m) return { ok: false, reason: 'monaco_not_found' };
        if (m.error) return { ok: false, reason: m.error };
        m.editor.setValue(staged);
        return { ok: true, bind_mode: m.bind.mode };
      })()
    `);
  }

  if (!set?.ok) {
    if (set?.reason && set.reason !== 'monaco_not_found') {
      throw new Error(bindErrorMessage('pine_set_source', set.reason) + ' Nothing was written.');
    }
    throw new Error('Monaco found but setValue() failed.');
  }

  // B1/G3 verification: fingerprint the buffer in-page and compare with the
  // intended source — proves the injection landed byte-exact.
  const pageFp = await evaluate(`
    (function() {
      ${CHECKSUM_JS}
      var m = ${FIND_MONACO};
      if (!m || m.error) return null;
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
    bind_mode: set.bind_mode,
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

  // F-B8: when a save is authorized, capture the pre-save state BEFORE any
  // click — a commit that cannot be server-verified afterwards is refused
  // up front rather than reported on faith.
  let pre = null;
  if (commit) {
    pre = await captureSavePreState();
    if (!pre.ok) {
      return {
        success: false,
        needs_native_open: false,
        editor_linked_title: state?.linked_title ?? null,
        error: `commit=true refused before clicking anything: cannot capture a trustworthy pre-save buffer fingerprint (${pre.reason}) — a committed save could not be server-verified. ${bindErrorMessage('pine_compile', pre.reason)}`,
      };
    }
  }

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
    // F-B8: Ctrl+Enter may or may not have saved — the server is the only
    // ground truth. Verified = the server now holds the buffer content
    // (a clean buffer verifies trivially via the linked title's slot).
    const sv = await verifyCommittedSave(pre, state?.linked_title ?? null);
    if (!sv.server_verified) {
      return {
        success: false,
        button_clicked: 'keyboard_shortcut',
        committed_save: null,
        save_target: state?.linked_title ?? null,
        saved_with_dialog: dlg.saved_with_dialog,
        server_verified: false,
        server_verification: sv,
        error: saveVerifyFailureText('Ctrl+Enter (save-and-add fallback)', sv, state?.linked_title),
      };
    }
    return {
      success: true,
      button_clicked: 'keyboard_shortcut',
      committed_save: null,
      save_target: state?.linked_title ?? null,
      saved_with_dialog: dlg.saved_with_dialog,
      server_verified: true,
      server_verification: sv,
      note: 'Ctrl+Enter fallback dispatched; the server now holds the buffer content (see server_verification).',
    };
  }

  await new Promise(r => setTimeout(r, 2000));
  // Review fix: run the replace/name-dialog guards after a committed_save click.
  const dlg = clicked.committed_save ? await guardPostSaveDialogs() : { saved_with_dialog: false };

  // F-B8: a committed_save click is only believed once pine-facade confirms it.
  if (clicked.committed_save) {
    const sv = await verifyCommittedSave(pre, state?.linked_title ?? null);
    if (!sv.server_verified) {
      return {
        success: false,
        button_clicked: clicked.clicked,
        committed_save: true,
        save_target: state?.linked_title ?? null,
        saved_with_dialog: dlg.saved_with_dialog,
        server_verified: false,
        server_verification: sv,
        error: saveVerifyFailureText(`"${clicked.clicked}" click`, sv, state?.linked_title),
      };
    }
    return {
      success: true,
      button_clicked: clicked.clicked,
      committed_save: true,
      save_target: state?.linked_title ?? null,
      saved_with_dialog: dlg.saved_with_dialog,
      server_verified: true,
      server_verification: sv,
      source: 'dom_fallback',
    };
  }

  return {
    success: true,
    button_clicked: clicked.clicked,
    committed_save: clicked.committed_save,
    save_target: undefined,
    saved_with_dialog: undefined,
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
      if (m.error) return { bind_error: m.error };
      var model = m.editor.getModel();
      if (!model) return [];
      var markers = m.env.editor.getModelMarkers({ resource: model.uri });
      return markers.map(function(mk) {
        return { line: mk.startLineNumber, column: mk.startColumn, message: mk.message, severity: mk.severity };
      });
    })()
  `);

  // OWN-1: a binding-ambiguous editor must NOT masquerade as "compiled clean, 0
  // errors" — the markers could not be read at all. Surface the refusal.
  if (errors && !Array.isArray(errors) && errors.bind_error) {
    return {
      success: false,
      has_errors: null,
      error_count: null,
      errors: [],
      bind_error: errors.bind_error,
      error: bindErrorMessage('pine_get_errors', errors.bind_error),
    };
  }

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
    if (m.error) return { ok: false, reason: m.error };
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

// ── Server-side save verification: IO wrappers (F-B8 fix, 2026-07-22) ──
// After ANY committed save, pine-facade (the server) must hold the buffer's
// content — the DOM click result and every in-page fingerprint are not
// evidence (live incident 2026-07-22: committed_save:true, has_errors:false,
// server slot untouched). Pure verdict logic: computeSaveCandidates /
// decideSaveVerification (exported above, unit-tested).

const PINE_FACADE = 'https://pine-facade.tradingview.com/pine-facade';
// Live-calibrated 2026-07-22 (guarded save cycle on a throwaway slot, split-panel
// presentation): pine-facade reflected both committed saves on poll 1-2 (~0.7-1.5s),
// so the 8s window carries >5x margin before a genuine save reads as unverified.
const SAVE_VERIFY_TIMEOUT_MS = 8000;
const SAVE_VERIFY_POLL_MS = 700;

// One saved-scripts list snapshot via the page (session cookies), cache-bypassed.
async function fetchScriptListSnapshot() {
  return evaluateAsync(`
    fetch('${PINE_FACADE}/list/?filter=saved', { credentials: 'include', cache: 'no-store' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (!Array.isArray(data)) return { error: 'pine-facade returned unexpected data' };
        return { scripts: data.map(function(s) {
          return { id: s.scriptIdPart || null, name: s.scriptName || null, title: s.scriptTitle || null, version: s.version || null, modified: s.modified || null };
        }) };
      })
      .catch(function(e) { return { error: e.message }; })
  `).catch(e => ({ error: e.message }));
}

function titleMatchIdsFrom(scripts, linkedTitle) {
  if (!Array.isArray(scripts) || !linkedTitle) return [];
  const t = norm(linkedTitle);
  return scripts
    .filter(s => (s.name && norm(s.name) === t) || (s.title && norm(s.title) === t))
    .map(s => s.id)
    .filter(Boolean);
}

/**
 * Captures everything verification needs BEFORE the save action fires:
 * the BOUND buffer's LF-normalized fingerprint and a pre-save list snapshot.
 * Returns { ok:false, reason } when the buffer cannot be trusted (binding
 * refused) — commit paths must refuse to save in that state.
 */
async function captureSavePreState() {
  const buf = await evaluate(`
    (function() {
      ${CHECKSUM_JS}
      var m = ${FIND_MONACO};
      if (!m) return { error: 'monaco_not_found' };
      if (m.error) return { error: m.error };
      return { fp: __tvmcpChecksum(m.editor.getValue().replace(/\\r\\n/g, '\\n')), bind_mode: m.bind.mode };
    })()
  `).catch(e => ({ error: e.message }));
  if (!buf || buf.error) return { ok: false, reason: buf?.error || 'buffer unreadable' };
  // M3: the pre-save list is the ONLY change-detection baseline; a single
  // transient facade hiccup here — combined with a first/unlinked save (no
  // title anchor) — would leave a genuinely successful save unverifiable.
  // Retry once before accepting a null baseline.
  let list = await fetchScriptListSnapshot();
  if (list?.error || !list?.scripts) list = await fetchScriptListSnapshot();
  return {
    ok: true,
    buffer_fp: buf.fp,
    bind_mode: buf.bind_mode,
    pre_scripts: list?.scripts || null,
    pre_list_error: list?.error,
  };
}

// LF-normalized server-content fingerprints for a batch of script ids.
async function fetchContentsFingerprints(ids) {
  if (!ids.length) return [];
  const res = await evaluateAsync(`
    (function() {
      ${CHECKSUM_JS}
      var ids = ${JSON.stringify(ids)};
      return Promise.all(ids.map(function(id) {
        // Raw id concatenation (NOT encodeURIComponent): pine-facade routes on a
        // literal ';' in the id path segment (USER;<hex>) — the form every other
        // /pine-facade/get call site here uses and the live server confirms;
        // percent-encoding ';' to %3B diverged from that proven path (F-B8 C2 fix).
        return fetch('${PINE_FACADE}/get/' + id + '/last', { credentials: 'include', cache: 'no-store' })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            var src = (data && typeof data.source === 'string') ? data.source.replace(/\\r\\n/g, '\\n') : null;
            return { id: id, fp: src === null ? null : __tvmcpChecksum(src) };
          })
          .catch(function() { return { id: id, fp: null }; });
      }));
    })()
  `).catch(() => null);
  return Array.isArray(res) ? res : [];
}

/**
 * Polls pine-facade until some saved script's server content equals the
 * pre-captured buffer fingerprint (or the timeout lapses). Callers set
 * success=false when server_verified is false — a save that does not verify
 * is reported as NOT saved.
 */
async function verifyCommittedSave(preState, linkedTitle) {
  const t0 = Date.now();
  let last = null;
  let polls = 0;
  for (;;) {
    polls++;
    const list = await fetchScriptListSnapshot();
    if (list?.scripts) {
      const titleIds = titleMatchIdsFrom(list.scripts, linkedTitle);
      const candidates = computeSaveCandidates({
        pre: preState.pre_scripts,
        post: list.scripts,
        titleMatchIds: titleIds,
      });
      const contents = await fetchContentsFingerprints(candidates.map(c => c.id));
      last = { ...decideSaveVerification({ bufferFp: preState.buffer_fp, candidates, contents, titleMatchIds: titleIds }), list_error: undefined };
      if (last.server_verified) break;
    } else {
      last = { server_verified: false, matched: null, content_matches: 0, candidates_checked: 0, list_error: list?.error || 'saved-scripts list unavailable' };
    }
    if (Date.now() - t0 >= SAVE_VERIFY_TIMEOUT_MS) break;
    await new Promise(r => setTimeout(r, SAVE_VERIFY_POLL_MS));
  }
  return {
    server_verified: !!last?.server_verified,
    method: 'pine_facade',
    matched_script: last?.matched || null,
    content_matches: last?.content_matches ?? 0,
    candidates_checked: last?.candidates_checked ?? 0,
    polls,
    buffer_fingerprint: preState.buffer_fp,
    pre_list_available: Array.isArray(preState.pre_scripts),
    error: last?.list_error,
  };
}

// Consistent failure text for an unverified committed save.
function saveVerifyFailureText(action, sv, saveTarget) {
  return `${action} was dispatched and reported by the UI, but the save could NOT be verified server-side: after ${sv.polls} pine-facade poll(s), no saved script holds the buffer's content (fingerprint chars:${sv.buffer_fingerprint?.chars}, sum32:${sv.buffer_fingerprint?.sum32}; candidates content-checked: ${sv.candidates_checked}${sv.error ? `; facade error: ${sv.error}` : ''}). Treat this save as NOT LANDED (phantom-save class, F-B8 2026-07-22 — the editor buffer can be bound to a detached model while the visible editor and the server slot stay stale). Recovery: verify the visible editor holds the intended source (clipboard round-trip), save via the visible "Save script" button or manually in TradingView, then confirm with pine_list_scripts that "${saveTarget ?? 'the intended script'}" bumped its version.`;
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
    throw new Error(`pine_save refused: could not confirm keyboard focus is in a VISIBLE Pine editor (has_focus=${focus?.has_focus ?? 'null'}, visible=${focus?.visible ?? 'null'}${focus?.reason ? `, reason=${focus.reason}` : ''}). Dispatching Ctrl+S without verified editor focus risks TradingView's save-LAYOUT hotkey firing instead of a script save. Open/expand the Pine editor and retry.`);
  }

  // F-B8: capture the bound-buffer fingerprint + list snapshot BEFORE the
  // save so the result can be verified against the server afterwards.
  const pre = await captureSavePreState();
  if (!pre.ok) {
    throw new Error(`pine_save refused before dispatching Ctrl+S: cannot capture a trustworthy pre-save buffer fingerprint (${pre.reason}) — the save could not be server-verified. ${bindErrorMessage('pine_save', pre.reason)}`);
  }

  const c = await getClient();
  await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 's', code: 'KeyS', windowsVirtualKeyCode: 83 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 's', code: 'KeyS' });
  await new Promise(r => setTimeout(r, 800));

  const dlg = await guardPostSaveDialogs();
  const action = dlg.saved_with_dialog ? 'saved_with_dialog' : 'Ctrl+S_dispatched';

  // F-B8: the click/hotkey result is not evidence — verify against pine-facade.
  const sv = await verifyCommittedSave(pre, state?.linked_title ?? null);
  if (!sv.server_verified) {
    return {
      success: false,
      action,
      save_target: state?.linked_title ?? null,
      server_verified: false,
      server_verification: sv,
      error: saveVerifyFailureText('pine_save (Ctrl+S)', sv, state?.linked_title),
    };
  }

  return {
    success: true,
    action,
    save_target: state?.linked_title ?? null,
    server_verified: true,
    server_verification: sv,
    audit_note: `Server-verified: "${sv.matched_script?.id ?? 'unknown id'}" now holds the buffer content (version ${sv.matched_script?.version_pre ?? '?'} → ${sv.matched_script?.version_post ?? '?'}). Still audit pine_list_scripts if other scripts share this title.`,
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
  const errorsRaw = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return [];
      if (m.error) return { bind_error: m.error };
      var model = m.editor.getModel();
      if (!model) return [];
      var markers = m.env.editor.getModelMarkers({ resource: model.uri });
      return markers.map(function(mk) {
        return { line: mk.startLineNumber, column: mk.startColumn, message: mk.message, severity: mk.severity };
      });
    })()
  `);

  const studiesAfter = await evaluate(studiesBeforeExpr);
  // OWN-1: on binding ambiguity the markers could not be read — do NOT report []
  // as "0 errors". Signal it so smartCompile surfaces has_errors:null + bind_error.
  if (errorsRaw && !Array.isArray(errorsRaw) && errorsRaw.bind_error) {
    return { errors: [], studiesAfter, bind_error: errorsRaw.bind_error };
  }
  return { errors: errorsRaw, studiesAfter };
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

  // F-B8: when a save is authorized, capture the pre-save state BEFORE any
  // click — a commit that cannot be server-verified afterwards is refused
  // up front rather than reported on faith.
  let pre = null;
  if (commit) {
    pre = await captureSavePreState();
    if (!pre.ok) {
      return {
        success: false,
        needs_native_open: false,
        editor_linked_title: state?.linked_title ?? null,
        error: `commit=true refused before clicking anything: cannot capture a trustworthy pre-save buffer fingerprint (${pre.reason}) — a committed save could not be server-verified. ${bindErrorMessage('pine_smart_compile', pre.reason)}`,
      };
    }
  }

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
    // F-B8: the server is the only ground truth for whether the save landed.
    const kbSv = await verifyCommittedSave(pre, state?.linked_title ?? null);
    return {
      success: kbSv.server_verified,
      button_clicked: 'keyboard_shortcut',
      committed_save: null,
      save_target: state?.linked_title ?? null,
      saved_with_dialog: kbDlg.saved_with_dialog,
      server_verified: kbSv.server_verified,
      server_verification: kbSv,
      has_errors: kb.bind_error ? null : (kb.errors?.length > 0),
      errors: kb.errors || [],
      bind_error: kb.bind_error,
      study_added: (studiesBefore !== null && kb.studiesAfter !== null) ? kb.studiesAfter > studiesBefore : null,
      error: kbSv.server_verified ? undefined : saveVerifyFailureText('Ctrl+Enter (save-and-add fallback)', kbSv, state?.linked_title),
      note: kbSv.server_verified ? 'Ctrl+Enter fallback dispatched; the server now holds the buffer content (see server_verification).' : undefined,
    };
  }

  await new Promise(r => setTimeout(r, 2500));
  // Review fix: run replace/name-dialog guards after a committed_save click.
  const dlg = clicked.committed_save ? await guardPostSaveDialogs() : { saved_with_dialog: false };
  const arts = await readCompileArtifacts(COUNT_STUDIES);

  // F-B8: a committed_save click is only believed once pine-facade confirms
  // it (live incident 2026-07-22: committed_save:true with an untouched
  // server slot). Save-free clicks skip verification — nothing was saved.
  let sv = null;
  if (clicked.committed_save) {
    sv = await verifyCommittedSave(pre, state?.linked_title ?? null);
  }

  return {
    success: clicked.committed_save ? sv.server_verified : true,
    button_clicked: clicked.clicked,
    committed_save: clicked.committed_save,
    save_target: clicked.committed_save ? (state?.linked_title ?? null) : undefined,
    saved_with_dialog: clicked.committed_save ? dlg.saved_with_dialog : undefined,
    server_verified: clicked.committed_save ? sv.server_verified : undefined,
    server_verification: clicked.committed_save ? sv : undefined,
    audit_note: clicked.committed_save && sv.server_verified
      ? `Server-verified: "${sv.matched_script?.id ?? 'unknown id'}" now holds the buffer content (version ${sv.matched_script?.version_pre ?? '?'} → ${sv.matched_script?.version_post ?? '?'}).`
      : undefined,
    has_errors: arts.bind_error ? null : (arts.errors?.length > 0),
    errors: arts.errors || [],
    bind_error: arts.bind_error,
    study_added: (studiesBefore !== null && arts.studiesAfter !== null) ? arts.studiesAfter > studiesBefore : null,
    error: clicked.committed_save && !sv.server_verified
      ? saveVerifyFailureText(`"${clicked.clicked}" click`, sv, state?.linked_title)
      : undefined,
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
    fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include', cache: 'no-store' })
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

// Step 1 of the native Open flow, extracted so it is unit-testable (it was
// previously an inline literal with no coverage at all — review 2026-08-03).
// On TV Desktop 3.3.0 the old <h2> header (which WAS the dropdown button) is
// gone; the tab bar splits it into two controls — the tab button itself
// (data-qa-id="scripteditor", aria-label "Close Pine Editor") and a SEPARATE
// caret (data-qa-id="tab-menu-trigger", aria-haspopup="menu") that opens the
// script menu. Clicking the title's closest button — what the old code did —
// now resolves to the CLOSE control, so the trigger is resolved explicitly and
// the close control is refused outright.
export const OPEN_SCRIPT_MENU_JS = `
    (function() {
      ${EDITOR_CHROME_JS}
      function isCloseControl(el) {
        if (!el || !el.getAttribute) return false;
        if (el.getAttribute('data-qa-id') === 'scripteditor') return true;
        return /close pine editor/i.test(el.getAttribute('aria-label') || el.getAttribute('data-tooltip') || '');
      }
      function triggerIn(scope) {
        if (!scope) return null;
        var t = scope.querySelectorAll('[data-qa-id="tab-menu-trigger"], [aria-haspopup="menu"], [class*="menuButton"] button, button[class*="menuButton"]');
        for (var i = 0; i < t.length; i++) {
          if (tvmcpVis(t[i]) && !tvmcpIsFake(t[i]) && !isCloseControl(t[i])) return t[i];
        }
        return null;
      }
      // Prefer the caret inside the QA-anchored Pine Editor tab, then the
      // active editor tab, then the legacy <h2> header's own dropdown button.
      var trigger = null;
      var btns = tvmcpScriptTabButtons();
      for (var b = 0; b < btns.length && !trigger; b++) {
        trigger = triggerIn(btns[b].closest('[class*="tab-"]') || btns[b].parentElement);
      }
      if (!trigger) {
        var tabs = tvmcpActiveEditorTabs();
        for (var k = 0; k < tabs.length && !trigger; k++) trigger = triggerIn(tabs[k]);
      }
      if (!trigger) {
        var hosts = tvmcpEditorHosts(); hosts.push(document);
        var legacySel = 'h2.label-k49p41Es, h2[class*="label"], [class*="headerTitles"] h2, [data-name="pine-editor-title"]';
        for (var h = 0; h < hosts.length && !trigger; h++) {
          var cands = hosts[h].querySelectorAll(legacySel);
          for (var i2 = 0; i2 < cands.length; i2++) {
            if (!tvmcpVis(cands[i2]) || !tvmcpNorm(cands[i2].textContent)) continue;
            var lb = cands[i2].closest('button, [role="button"]') || cands[i2];
            if (!isCloseControl(lb)) { trigger = lb; break; }
          }
        }
      }
      if (!trigger) return { clicked: false, reason: 'editor script-menu trigger not found (no tab-menu-trigger caret, no active editor tab, no legacy header button)' };
      trigger.click();
      return { clicked: true, via: trigger.getAttribute('data-qa-id') || trigger.tagName };
    })()
  `;

async function tryOpenScriptNative({ name, title }) {
  // Step 0: close any stale Open-script dialog from a previous attempt.
  const stale = await evaluate(`(function() { var d = document.querySelector('[data-name="open-user-script-dialog"]'); return !!(d && d.offsetParent !== null); })()`).catch(() => false);
  if (stale) {
    await pressEscapeKey();
    await new Promise(r => setTimeout(r, 400));
  }

  // Step 1: open the editor's script menu (see OPEN_SCRIPT_MENU_JS above).
  const menuOpened = await evaluate(OPEN_SCRIPT_MENU_JS);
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
      // Report WHAT the menu actually held. On TV Desktop 3.3.0 the tab menu
      // offers only Save script / Rename… / Version history… / Move script to
      // right / Add to chart / Close tab — no "Open script…" entry and no
      // recently-used list (live-verified 2026-08-03). That is a TradingView
      // UX change, not selector drift, and the item texts make it obvious.
      var seenTexts = [];
      for (var c2 = 0; c2 < containers.length; c2++) {
        if (containers[c2].offsetParent === null) continue;
        var it2 = containers[c2].querySelectorAll('[role="menuitem"], [class*="item"], [class*="row"]');
        for (var j2 = 0; j2 < it2.length; j2++) {
          if (it2[j2].offsetParent === null) continue;
          var tx2 = norm(it2[j2].textContent);
          if (tx2 && tx2.length < 60 && seenTexts.indexOf(tx2) === -1) seenTexts.push(tx2);
        }
      }
      return { action: 'none', reason: 'script menu rendered no matching recent row and no "Open script…" item; items present: ' + (seenTexts.length ? JSON.stringify(seenTexts.slice(0, 12)) : '(none)') };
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
        fetch('https://pine-facade.tradingview.com/pine-facade/get/' + ${JSON.stringify(match.id)} + '/' + ${JSON.stringify(match.version)}, { credentials: 'include', cache: 'no-store' })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            var m = ${FIND_MONACO};
            if (m && m.error) return { bind_error: m.error, saved_chars: (data.source || '').length };
            var buf = (m && m.editor) ? m.editor.getValue() : null;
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
        // M2: on Monaco binding ambiguity the readback cannot be trusted — report
        // buffer_matches_saved as null (unknown), NOT a clean false, and surface why.
        buffer_matches_saved: verify?.bind_error ? null : (verify?.buffer_matches_saved ?? null),
        ...(verify?.bind_error ? { buffer_verify_bind_error: verify.bind_error } : {}),
        source: 'native_ui',
        audit_note: verify?.bind_error
          ? `Native Open flow relinked the save target; a save now writes THIS script. NOTE: the post-open buffer readback could not bind a single Monaco instance (${verify.bind_error}) — buffer_matches_saved is UNKNOWN, not confirmed. Verify the visible editor before relying on it.`
          : 'Native Open flow relinked the save target; a save now writes THIS script. Still audit pine_list_scripts after any save.',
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
    fetch('https://pine-facade.tradingview.com/pine-facade/get/' + ${JSON.stringify(match.id)} + '/' + ${JSON.stringify(match.version)}, { credentials: 'include', cache: 'no-store' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        var source = data.source || '';
        if (!source) return {error: 'Script source is empty'};
        var m = ${FIND_MONACO};
        if (!m) return {error: 'Monaco editor not found to inject source'};
        if (m.error) return {error: 'Monaco instance binding refused (' + m.error + ') — not writing to an arbitrary editor instance'};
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
    source: 'pine_facade',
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
    // Surface WHY the title is null. An ambiguous read (two conflicting tab
    // titles) and a closed editor both yield linked_title=null, but they need
    // opposite fixes — without title_source/title_ambiguous/title_candidates
    // the operator cannot tell them apart and retries the wrong recovery.
    const why = state?.title_ambiguous
      ? `the editor chrome offered CONFLICTING titles via ${state.title_source} `
        + `(${JSON.stringify(state.title_candidates || [])}), so the linked script is genuinely ambiguous — `
        + 'close the extra editor tab(s) so exactly one script tab is visible, then retry'
      : `no editor-linked title could be resolved (title_source=${state?.title_source ?? 'unavailable'}) — `
        + 'the Pine Editor is most likely closed, collapsed, or not yet mounted';
    throw new Error(
      `Cannot neutralize: the editor-linked script title is not readable (editor_linked_title=null) — ${why}. `
      + 'Without it, re-pasting anything risks arming the wrong slot. Recover with pine_open(name, relink=true) '
      + '(the native Open flow relinks AND loads the saved source in one step).'
    );
  }

  // Resolve the LINKED title against saved scripts — EXACT matches only.
  const resolved = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include', cache: 'no-store' })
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
    fetch('https://pine-facade.tradingview.com/pine-facade/get/' + ${JSON.stringify(matches[0].id)} + '/' + ${JSON.stringify(matches[0].version)}, { credentials: 'include', cache: 'no-store' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        var source = data.source || '';
        if (!source) return {error: 'Linked script source is empty — refusing to blank the buffer.'};
        var m = ${FIND_MONACO};
        if (!m) return {error: 'Monaco editor not found'};
        if (m.error) return {error: 'Monaco instance binding refused (' + m.error + ') — not writing to an arbitrary editor instance'};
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
    // STRICT === false: only an OBSERVED clean badge proves the flag cleared.
    // `!s2.unsaved_badge` also accepted null/undefined — i.e. a state read that
    // never happened — and would report unsaved_badge_cleared:true without
    // evidence, the same false-success shape as the old always-false badge.
    if (s2 && s2.unsaved_badge === false) { badgeCleared = true; break; }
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
    fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include', cache: 'no-store' })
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
    source: 'pine_facade',
    error: scripts?.error,
  };
}
