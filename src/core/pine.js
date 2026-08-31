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
import { guardLayoutMutation } from './layout_guard.js';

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

// ── Editor HOST resolution (overlay-blindness fix, 2026-08-04) ──
// TV Desktop 3.3.0 can present TWO Pine editors AT THE SAME TIME, each linked
// to a DIFFERENT script and each with its own Monaco instance:
//   • DOCKED  — Monaco in 'editorBaseLayoutContainer-bottom-<hash>', itself
//     inside '[class*="layout__area--bottom"]'. Its linked-script title is the
//     editor TAB BUTTON '[data-qa-id="scripteditor"]', which lives in the
//     bottom layout area but OUTSIDE the editorBaseLayoutContainer — so the
//     chrome scope must be the layout area, not the editor container.
//   • OVERLAY — Monaco in 'editorBaseLayoutContainer-dialog-<hash>' (inside
//     '.tv-script-widget'), opened by the chart legend's {} "Source code"
//     action, which is TradingView's PRIMARY open-a-script UX. Its title is
//     '[data-qa-id="pine-script-title-button"]' and its save state is
//     '[data-qa-id="pine-script-save-button"]'. The overlay carries NO
//     '[data-qa-id="scripteditor"]' anchor at all.
// Before this layer, title resolution was document-wide and Tier-1 always
// answered from the DOCKED tab, while the Monaco finder took the first VISIBLE
// container — so with a script open clean in the overlay the guards read the
// docked script's name and every guarded operation refused (live-diagnosed
// 2026-08-04). Worse, the two resolutions could disagree: the legacy <h2> tier
// searched `document`, and on this build the only <h2> is the OVERLAY's title —
// so a docked-bound Monaco could be paired with the overlay's title.
//
// THE INVARIANT THIS ENFORCES: the linked TITLE and the bound MONACO are
// resolved as a COHERENT PAIR from the SAME host. A title from one host paired
// with a Monaco from the other means the guard verifies one script and writes
// another — the catastrophic mix. Every read is host-scoped; every cross-
// evaluation hand-off carries a title PAIRING PROOF (see FIND_MONACO_FOR).
//
// Anchors are matched on hash-resilient stems. TradingView hashes every class
// suffix per release (mImut1T6 / YoyW4Og1 / lN2I26jn as of 2026-08-04) but does
// NOT hash data-qa-id values or the structural layout classes, so those carry
// the resolution and class STEMS are only ever used via [class*="…"].
//
// NOTE: both host containers carry id="pine-editor-dialog" — a DUPLICATE id in
// one document. Never resolve a host by that id; it is not a discriminator.
export const EDITOR_CHROME_JS = `
  function tvmcpNorm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
  function tvmcpVis(el) { return !!(el && el.offsetParent !== null); }
  function tvmcpIsFake(el) { return !!(el && el.closest && el.closest('[class*="fakeTab"]')); }
  // Nested-span doubling: TV renders some button labels twice ("SavedSaved").
  function tvmcpDedupe(s) {
    if (s.length > 0 && s.length % 2 === 0) {
      var h = s.substring(0, s.length / 2);
      if (h + h === s) return h;
    }
    return s;
  }
  // Does this tab carry a class TOKEN that MARKS it active?
  // Deliberately token-anchored, NOT a substring test. A naive /active/i also
  // matches "inactive-hvcu2Y0t" — so when TradingView marks the live tab with a
  // different vocabulary (selected-/current-) and the dead one with "inactive-",
  // a substring test selects the explicitly-INACTIVE tab and the tier hands the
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

  // Classify the host that owns a given Monaco node. Returns null for a Monaco
  // that belongs to NO presentation — which is exactly the detached 0x0 phantom
  // (F-B8/F-B1 family) parented straight to <body>: it is excluded here, before
  // it can ever be considered, and per host thereafter.
  function tvmcpHostFromMonaco(mon) {
    var bottom = mon.closest('[class*="layout__area--bottom"]');
    var dlg = mon.closest('[role="dialog"], [class*="dialog"], [data-dialog-name]');
    var kind = null, chrome = null;
    // Docked is tested FIRST: the docked container carries id="pine-editor-dialog"
    // and a future class churn could make it match the dialog selector too.
    // A node inside the bottom layout area IS the docked presentation.
    if (bottom) { kind = 'docked'; chrome = bottom; }
    else if (dlg) { kind = 'overlay'; chrome = dlg; }
    else return null;
    var container = mon.closest('[class*="editorBaseLayoutContainer"]') || chrome;
    // If a node somehow satisfies BOTH presentations, the classification is not
    // trustworthy — flag it and let selection refuse rather than guess.
    return { kind: kind, chrome: chrome, container: container, monaco: mon,
             conflict: !!(bottom && dlg), monaco_count: 1 };
  }

  // Every VISIBLE, non-phantom Pine editor presentation currently in the DOM.
  function tvmcpHosts() {
    var out = [], mon = document.querySelectorAll('.monaco-editor');
    for (var i = 0; i < mon.length; i++) {
      var m = mon[i];
      // Phantom exclusion, per host: detached / invisible / zero-area never counts.
      if (!document.contains(m) || !tvmcpVis(m)) continue;
      if (!(m.offsetWidth > 0 && m.offsetHeight > 0)) continue;
      var h = tvmcpHostFromMonaco(m);
      if (!h) continue;
      var isPine = /pine-editor-monaco/.test(String(m.className || ''))
        || !!m.closest('[class*="scripteditor"], [class*="tv-script-widget"]');
      // Non-Pine Monacos (if TV ever embeds one) only count in a dialog host,
      // preserving the pre-existing overlay leniency.
      if (!isPine && h.kind !== 'overlay') continue;
      var dup = false;
      for (var j = 0; j < out.length; j++) {
        if (out[j].container === h.container) { out[j].monaco_count++; dup = true; break; }
      }
      if (!dup) out.push(h);
    }
    return out;
  }

  // The NEAREST enclosing host owns an element. With the two live hosts being
  // disjoint this is just "the containing host"; if TradingView ever NESTS one
  // presentation inside another, the innermost wins and the outer host cannot
  // claim the inner host's title/badge as its own.
  function tvmcpNearestHost(el, hosts) {
    var best = null;
    for (var i = 0; i < hosts.length; i++) {
      if (!hosts[i].chrome.contains(el)) continue;
      if (!best || best.chrome.contains(hosts[i].chrome)) best = hosts[i];
    }
    return best;
  }
  function tvmcpOwned(el, host, hosts) {
    if (!tvmcpVis(el) || tvmcpIsFake(el)) return false;
    // With at most one host the scoped querySelectorAll already proved
    // containment; nearest-host disambiguation only decides anything when two
    // presentations could both claim the element.
    if (!hosts || hosts.length <= 1) return true;
    return tvmcpNearestHost(el, hosts) === host;
  }

  function tvmcpTabText(el) {
    var t = el.querySelector('[class*="titleText"]');
    // textContent is the FULL name even when CSS clips it: the tab styles the
    // title with text-overflow:ellipsis + max-width, which never truncates the
    // DOM text. Long script names therefore still compare exactly under G1.
    return tvmcpNorm(t && t.textContent ? t.textContent : el.textContent);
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

  // Tier 1 — the QA-id anchored title elements, HOST-SCOPED. Two spellings
  // exist, one per presentation; BOTH are collected together so that a host
  // somehow carrying both with DIFFERENT texts resolves AMBIGUOUS rather than
  // picking by DOM order. DELIBERATELY NOT active-tab-aware (2026-08-03, A3):
  // narrowing by an "active" class would trade a deterministic refusal for a
  // GUESS resting on class-naming semantics. Cost of refusing is one manual
  // click; cost of guessing wrong is a destroyed live indicator (4 incidents).
  function tvmcpTitleAnchors(host, hosts) {
    var out = [], sel = '[data-qa-id="pine-script-title-button"], [data-qa-id="scripteditor"]';
    var q = host.chrome.querySelectorAll(sel);
    for (var i = 0; i < q.length; i++) {
      if (tvmcpOwned(q[i], host, hosts)) out.push(q[i]);
    }
    return out;
  }
  function tvmcpAnchorSource(anchors) {
    var sawTab = false, sawBtn = false;
    for (var i = 0; i < anchors.length; i++) {
      if (anchors[i].getAttribute('data-qa-id') === 'scripteditor') sawTab = true; else sawBtn = true;
    }
    if (sawTab && sawBtn) return 'qa_id_mixed';
    return sawBtn ? 'qa_id_title_button' : 'qa_id_scripteditor';
  }
  // Tier 2 — active tab(s) in a tab bar inside THIS host. Any tab whose button
  // carries a DIFFERENT data-qa-id (e.g. the Strategy Tester, which shares the
  // bottom panel) is excluded so its label can never be mistaken for the
  // linked script.
  function tvmcpActiveTabsIn(host, hosts) {
    var out = [];
    var tabs = host.chrome.querySelectorAll('[class*="tabbar"] [class*="tab-"], [class*="tabBar"] [class*="tab-"]');
    for (var k = 0; k < tabs.length; k++) {
      var tab = tabs[k];
      if (!tvmcpOwned(tab, host, hosts)) continue;
      if (!tvmcpIsActiveTab(tab)) continue;
      var btn = tab.querySelector('button') || tab;
      var qid = btn.getAttribute ? btn.getAttribute('data-qa-id') : null;
      if (qid && qid !== 'scripteditor') continue;
      if (out.indexOf(tab) === -1) out.push(tab);
    }
    return out;
  }

  // Per-host tiered title read. Every tier is scoped to the host's own chrome —
  // in particular the legacy <h2> tier NO LONGER falls back to the document. On
  // this build the only <h2> in the page is the OVERLAY's title, so a document
  // fallback would let the docked host answer with the overlay's script name:
  // the exact cross-host mix this layer exists to prevent.
  function tvmcpReadHostTitle(host, hosts) {
    var i, texts, d;
    var anchors = tvmcpTitleAnchors(host, hosts);
    texts = [];
    for (i = 0; i < anchors.length; i++) texts.push(tvmcpTabText(anchors[i]));
    d = tvmcpDecide(texts, tvmcpAnchorSource(anchors));
    if (d) return d;
    var tabs = tvmcpActiveTabsIn(host, hosts);
    texts = [];
    for (i = 0; i < tabs.length; i++) texts.push(tvmcpTabText(tabs[i]));
    d = tvmcpDecide(texts, 'tabbar_active');
    if (d) return d;
    var legacySel = 'h2.label-k49p41Es, h2[class*="label"], [class*="headerTitles"] h2, [data-name="pine-editor-title"]';
    var cands = host.chrome.querySelectorAll(legacySel);
    texts = [];
    for (i = 0; i < cands.length; i++) {
      if (!tvmcpOwned(cands[i], host, hosts)) continue;
      var t = tvmcpNorm(cands[i].textContent);
      if (t) texts.push(t);
    }
    d = tvmcpDecide(texts, 'legacy_h2');
    if (d) return d;
    return { title: null, source: 'none', ambiguous: false };
  }

  // The host's own save button, when it has one. The overlay renders
  // '[data-qa-id="pine-script-save-button"]', disabled + 'saved-<hash>' when the
  // buffer matches the server. This is HOST-LOCAL POSITIVE PROOF of clean.
  // Returns true (dirty) / false (clean) / null (no readable save control).
  function tvmcpSaveButtonState(host, hosts) {
    var b = host.chrome.querySelector('[data-qa-id="pine-script-save-button"]');
    if (!b || !tvmcpOwned(b, host, hosts)) return null;
    var cls = String(b.className || '');
    if (b.disabled === true || /(^|\\s)saved-/.test(cls)) return false;
    if (/^saved$/i.test(tvmcpDedupe(tvmcpNorm(b.textContent)))) return false;
    return true;
  }
  // Per-host dirty state, fail-CLOSED. Order matters and is load-bearing:
  //   1. a badge inside THIS host  → dirty
  //   2. THIS host's own save button reads clean → clean (host-local proof; this
  //      is the ONLY way a host reads clean while ANOTHER host is dirty, and it
  //      is what stops the docked editor's sticky badge from permanently
  //      blocking a legitimate overlay save)
  //   3. a badge ANYWHERE in the document → dirty (conservative backstop, kept
  //      from the 2026-08-03 fix: a wider scope can only flip clean→dirty, and
  //      every consumer treats dirty as "be more careful")
  //   4. no badge anywhere in the document → clean
  // Step 4 is strictly STRONGER evidence than the pre-2026-08-04 read (which
  // returned false when nothing was found across hosts ∪ body), so the
  // permanently-false-badge failure mode cannot return through this path.
  function tvmcpHostBadge(host, hosts) {
    var els = host.chrome.querySelectorAll('button, span, div');
    for (var e = 0; e < els.length; e++) {
      if (/^unsaved version$/i.test(tvmcpNorm(els[e].textContent)) && tvmcpOwned(els[e], host, hosts)) return true;
    }
    var sb = tvmcpSaveButtonState(host, hosts);
    if (sb !== null) return sb;
    var any = document.querySelectorAll('button, span, div');
    for (var a = 0; a < any.length; a++) {
      if (/^unsaved version$/i.test(tvmcpNorm(any[a].textContent)) && tvmcpVis(any[a])) return true;
    }
    return false;
  }

  function tvmcpHostReport(hosts) {
    var out = [];
    for (var i = 0; i < hosts.length; i++) {
      var t = tvmcpReadHostTitle(hosts[i], hosts);
      out.push({
        editor_host: hosts[i].kind,
        linked_title: t.title,
        title_source: t.source,
        title_ambiguous: !!t.ambiguous,
        title_candidates: t.candidates || undefined,
        unsaved_badge: tvmcpHostBadge(hosts[i], hosts),
        host_conflict: !!hosts[i].conflict,
        monaco_count: hosts[i].monaco_count
      });
    }
    return out;
  }

  // ── Flat back-compat API ──
  // The pre-host-layer helper names, kept because OPEN_SCRIPT_MENU_JS and the
  // 2026-08-03 safety tests are written against them. Each is now host-aware,
  // and each degrades to a document-wide scope only when NO host resolves —
  // which is the old behavior and is safe, because no host means there is no
  // editor whose identity could be mis-attributed.
  function tvmcpEditorHosts() {
    var hs = tvmcpHosts(), out = [];
    for (var i = 0; i < hs.length; i++) out.push(hs[i].chrome);
    return out;
  }
  function tvmcpScriptTabButtons() {
    var hs = tvmcpHosts(), out = [], i, j;
    if (hs.length > 0) {
      for (i = 0; i < hs.length; i++) {
        var a = tvmcpTitleAnchors(hs[i], hs);
        for (j = 0; j < a.length; j++) {
          if (a[j].getAttribute('data-qa-id') === 'scripteditor' && out.indexOf(a[j]) === -1) out.push(a[j]);
        }
      }
      return out;
    }
    var q = document.querySelectorAll('[data-qa-id="scripteditor"]');
    for (i = 0; i < q.length; i++) if (tvmcpVis(q[i]) && !tvmcpIsFake(q[i])) out.push(q[i]);
    return out;
  }
  function tvmcpActiveEditorTabs() {
    var hs = tvmcpHosts(), out = [], i, j;
    for (i = 0; i < hs.length; i++) {
      var t = tvmcpActiveTabsIn(hs[i], hs);
      for (j = 0; j < t.length; j++) if (out.indexOf(t[j]) === -1) out.push(t[j]);
    }
    if (hs.length === 0) {
      var pseudo = tvmcpDocPseudoHost();
      var t2 = tvmcpActiveTabsIn(pseudo, [pseudo]);
      for (j = 0; j < t2.length; j++) if (out.indexOf(t2[j]) === -1) out.push(t2[j]);
    }
    return out;
  }
  // A stand-in host covering the whole document, for the no-host fallbacks.
  function tvmcpDocPseudoHost() {
    return { kind: 'unknown', chrome: document, container: document, monaco: null,
             conflict: false, monaco_count: 0 };
  }
  // Flat title read (no target). ONE host → that host's title. TWO hosts → the
  // titles must AGREE, else ambiguous → null with both candidates. NO host →
  // the legacy document-wide tier chain.
  function tvmcpReadLinkedTitle() {
    var hs = tvmcpHosts();
    if (hs.length === 1) return tvmcpReadHostTitle(hs[0], hs);
    if (hs.length > 1) {
      var report = tvmcpHostReport(hs), texts = [], i;
      for (i = 0; i < report.length; i++) texts.push(report[i].linked_title);
      var d = tvmcpDecide(texts, 'multi_host');
      if (d) return d;
      return { title: null, source: 'multi_host', ambiguous: true, candidates: [] };
    }
    var pseudo = tvmcpDocPseudoHost();
    return tvmcpReadHostTitle(pseudo, [pseudo]);
  }

  // Fail-CLOSED host selection.
  //   • exactly one host → that host. A null title is NOT an error here: the
  //     downstream G1 guard refuses on a null linked_title exactly as it did
  //     before this layer existed, with its own diagnostic.
  //   • two or more hosts → a TARGET title is REQUIRED, EVERY host's title must
  //     be readable and unambiguous, and EXACTLY ONE host may link the target.
  //     The other host linking something different is fine and is reported.
  //     Anything else refuses with every candidate reported.
  function tvmcpSelectHost(target, wantKind) {
    var hosts = tvmcpHosts();
    var report = tvmcpHostReport(hosts);
    var i;
    if (hosts.length === 0) return { error: 'no_editor_host', hosts: report };
    for (i = 0; i < hosts.length; i++) {
      if (hosts[i].conflict) return { error: 'host_classification_conflict', hosts: report };
    }
    // The list property carries the ACTUAL host objects, not just the report. Callers that
    // need to test ownership (compileClickJS) must reuse THESE objects: hosts
    // are rebuilt fresh on every tvmcpHosts() call, so an identity comparison
    // against a separately-built array can never match and silently rejects
    // everything (review 2026-08-04, A1 CRITICAL).
    function ok(idx) {
      return { index: idx, host: hosts[idx], report: report[idx], hosts: report, list: hosts };
    }
    if (wantKind) {
      var picks = [];
      for (i = 0; i < hosts.length; i++) if (hosts[i].kind === wantKind) picks.push(i);
      if (picks.length === 0) return { error: 'host_kind_absent', hosts: report };
      if (picks.length > 1) return { error: 'host_kind_duplicated', hosts: report };
      // An explicit kind names the host, but when a target is ALSO supplied the
      // two must agree — otherwise the caller's stated intent and its stated
      // location disagree and only a guess could reconcile them.
      if (target && tvmcpNorm(String(report[picks[0]].linked_title || '')).toLowerCase()
            !== tvmcpNorm(String(target)).toLowerCase()) {
        return { error: 'host_kind_target_mismatch', hosts: report };
      }
      // With TWO editors open, acting on one whose own title cannot be read is
      // the exact state in which a mistake destroys a script — naming the host
      // does not make an anonymous buffer safe to write. Refuse. (With a SINGLE
      // host this stays permitted: the pre-existing G1 guard refuses on a null
      // title and reports the richer title_source/title_candidates diagnostic,
      // which turning this into a host error would discard.)
      if (hosts.length > 1
          && (report[picks[0]].linked_title === null || report[picks[0]].title_ambiguous)) {
        return { error: 'host_title_unreadable', hosts: report };
      }
      return ok(picks[0]);
    }
    // A supplied TARGET is validated regardless of how many editors are open.
    // The single-host short-circuit used to come FIRST, so with one editor open
    // the caller's target was silently DISCARDED: a call asserting
    // target="[R.S.] Regime Tile - Universal" against an editor linked to
    // "JS MidnightEST" selected it anyway, and every downstream guard then
    // agreed with itself — expect_title is derived from the same host, so it is
    // a TEMPORAL check ("still linked to what it was linked to"), never a
    // SPATIAL one. The result was a server-verified save to the wrong script
    // reported as success:true. And because the overlay is a dismissible
    // dialog while the docked editor persists, ONE host is the ordinary state —
    // the target was enforced only in the rare case (review 2026-08-04, A3
    // CRITICAL; same fail-open class as the 2026-08-03 substring defect).
    if (!target) {
      if (hosts.length === 1) return ok(0);
      return { error: 'multiple_hosts_no_target', hosts: report };
    }
    for (i = 0; i < report.length; i++) {
      if (report[i].linked_title === null || report[i].title_ambiguous) {
        return { error: 'host_title_unreadable', hosts: report };
      }
    }
    var want = tvmcpNorm(String(target)).toLowerCase(), hits = [];
    for (i = 0; i < report.length; i++) {
      if (tvmcpNorm(report[i].linked_title).toLowerCase() === want) hits.push(i);
    }
    if (hits.length === 0) return { error: 'target_not_linked_by_any_host', hosts: report };
    if (hits.length > 1) return { error: 'target_linked_by_multiple_hosts', hosts: report };
    return ok(hits[0]);
  }
`;

/**
 * Builds the in-page Monaco finder for ONE resolved host.
 *
 * `sel` selects the host and, critically, PROVES the pairing:
 *   target       — the linked-script title the operation is aimed at
 *   kind         — 'docked' | 'overlay', an explicit host choice
 *   expect_title — a title captured in an EARLIER evaluation. The selected host
 *                  must STILL link exactly this title now, or the bind refuses
 *                  with monaco_binding_host_title_drift.
 *
 * The pairing proof is what makes a two-evaluation flow safe. Reading the title
 * and binding Monaco are separate CDP round-trips throughout this module; the
 * DOM can change in between (a panel opens, a dialog closes, TV re-renders).
 * Without this check a title captured from host A can be reported as the save
 * target while the bytes are written into host B's buffer.
 *
 * Editors are pre-filtered to THIS host before __tvmcpPickEditor runs, so every
 * one of that function's fallbacks (visible → attached) stays inside the host.
 * A global fallback there could otherwise select the OTHER host's editor.
 */
export function FIND_MONACO_FOR(sel) {
  return `
  (function findMonacoEditorInHost() {
    ${EDITOR_CHROME_JS}
    var sel = ${JSON.stringify(sel || {})};
    var pick = tvmcpSelectHost(sel.target || null, sel.kind || null);
    if (pick.error) return { error: 'monaco_binding_' + pick.error, bind: { hosts: pick.hosts } };
    var host = pick.host;
    if (sel.expect_title !== undefined && sel.expect_title !== null) {
      var now = pick.report.linked_title;
      var same = now !== null
        && tvmcpNorm(String(now)).toLowerCase() === tvmcpNorm(String(sel.expect_title)).toLowerCase();
      if (!same) {
        return { error: 'monaco_binding_host_title_drift',
                 bind: { expected: sel.expect_title, actual: now, host: host.kind, hosts: pick.hosts } };
      }
    }
    var container = host.monaco;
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
    // env.editor.getEditors() is Monaco's GLOBAL registry — it returns every
    // instance on the page, including the other host's and the detached 0x0
    // phantom. Restrict to this host BEFORE picking.
    var all = env.editor.getEditors();
    var editors = [], skipped = 0;
    for (var g = 0; g < all.length; g++) {
      var gdom = null;
      try { gdom = typeof all[g].getDomNode === 'function' ? all[g].getDomNode() : null; } catch (e0) {}
      if (gdom && (host.container.contains(gdom) || gdom.contains(host.container))) editors.push(all[g]);
      else skipped++;
    }
    if (editors.length === 0) {
      return { error: 'monaco_binding_no_editor_in_host',
               bind: { host: host.kind, editors_seen: all.length, skipped_other_host: skipped, hosts: pick.hosts } };
    }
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
    var epick = __tvmcpPickEditor(facts);
    if (epick.error) {
      return { error: 'monaco_binding_' + epick.error,
               bind: { host: host.kind, editors_seen: editors.length, skipped_other_host: skipped, facts: facts } };
    }
    return {
      editor: editors[epick.index], env: env,
      bind: { mode: epick.mode, index: epick.index, editors_seen: editors.length,
              skipped_other_host: skipped, host: host.kind,
              host_title: pick.report.linked_title, hosts_seen: pick.hosts.length }
    };
  })()
`;
}

// Default finder: NO target and NO kind. With one host it binds that host; with
// TWO hosts open it refuses (monaco_binding_multiple_hosts_no_target) rather
// than picking by DOM order. Every legacy call site therefore becomes
// fail-CLOSED the moment a second editor exists, and the guarded paths below
// pass an explicit host + pairing proof instead.
export const FIND_MONACO = FIND_MONACO_FOR({});

// Normalizes the caller-facing host options into the in-page selector shape.
// `target` is the script title the operation is aimed at; `editorHost` is an
// explicit 'docked'/'overlay' choice. Both optional — with a single editor open
// neither is needed, which keeps every existing caller working unchanged.
export function hostSelector(opts = {}, expectTitle) {
  // BOTH spellings are accepted deliberately. The MCP tool schema exposes
  // `editor_host` (snake_case, matching every other tool input), while the core
  // functions are called internally with `editorHost`. Reading only one of them
  // made the parameter a SILENT NO-OP on the path that actually matters — a
  // caller naming a host would be served whichever host resolved anyway, which
  // is the "stated target diverges from the host acted on" failure this layer
  // exists to prevent (review 2026-08-04, A1 CRITICAL).
  const kind = opts.editorHost ?? opts.editor_host ?? null;
  // An empty-string target is NOT a target. Left as '' it would fall through
  // the `!target` guard as absent in one place and be compared as a literal in
  // another; normalizing here keeps the two readings identical.
  const rawTarget = opts.target ?? null;
  const target = typeof rawTarget === 'string' && rawTarget.trim() === '' ? null : rawTarget;
  const sel = { target, kind };
  if (expectTitle !== undefined && expectTitle !== null && String(expectTitle).trim() !== '') {
    sel.expect_title = expectTitle;
  }
  return sel;
}

// Shared refusal text for a failed/ambiguous instance binding. Only the
// ambiguity/detached codes are the F-B8 phantom state — a plain "not found"
// is usually just a closed editor, and blaming the phantom there sends a
// debugger down the wrong path (review finding m5, 2026-07-22).
// HOST codes (2026-08-04) are a THIRD class: the binding was refused because
// the operation could not be pinned to exactly one editor presentation. Those
// carry their own message so an operator is not sent chasing a phantom.
function bindErrorMessage(tool, code, bind) {
  const raw = typeof code === 'string' ? code : String(code);
  if (/^monaco_binding_host_title_drift$/.test(raw)) {
    return `${tool} refused: the editor stopped linking "${bind?.expected ?? '?'}" between reading its title and binding its buffer `
      + `(it now links ${bind?.actual === null || bind?.actual === undefined ? '<unreadable>' : JSON.stringify(bind.actual)}`
      + `${bind?.host ? ` in the ${bind.host} editor` : ''}). The title and the buffer must be proven to belong to the SAME editor before any write — `
      + 'nothing was read or written. Re-check the editor state and retry.';
  }
  if (/^monaco_binding_(no_editor_host|multiple_hosts_no_target|host_title_unreadable|target_not_linked_by_any_host|target_linked_by_multiple_hosts|host_kind_absent|host_kind_duplicated|host_kind_target_mismatch|host_classification_conflict|no_editor_in_host)$/.test(raw)) {
    if (raw === 'monaco_binding_no_editor_in_host') {
      return `${tool} refused: the selected ${bind?.host ?? ''} editor host holds no bindable Monaco instance `
        + `(${bind?.editors_seen ?? '?'} instance(s) on the page, ${bind?.skipped_other_host ?? '?'} belonging to another host or detached). `
        + 'Refusing rather than binding an instance from a different editor.';
    }
    return hostErrorMessage(tool, raw, bind?.hosts);
  }
  const phantomState = /monaco_binding_(ambiguous_|no_attached_editor)/.test(raw);
  if (!phantomState) {
    return `${tool} refused: ${raw} — the Pine editor buffer could not be read or bound (editor closed/collapsed, no Monaco instance yet, or the in-page evaluation failed). This is NOT the split-panel phantom state. Open or expand the Pine Editor (ui_open_panel panel='pine-editor'), then retry.`;
  }
  return `${tool} refused: ${raw} — the live Monaco editor instances could not be safely bound to the visible Pine editor (split-panel/detached phantom state, F-B8/F-B1 family, live incident 2026-07-22). Reading or writing an arbitrary instance risks fingerprint-clean writes to an off-DOM model while the real editor and the server slot stay stale. Recover: dock the Pine editor into a single visible presentation (or close and reopen the editor panel), then retry.`;
}

// ── Editor-state helper: linked-script title + dirty badge, PER HOST ──
// The linked-script title is the ONLY reliable indicator of which script a save
// would write (G1). It is now resolved from ONE selected host, together with
// that same host's dirty badge — never mixed across presentations.
function readEditorHeaderJs(sel) {
  return `
  (function() {
    ${EDITOR_CHROME_JS}
    var sel = ${JSON.stringify(sel || {})};
    var pick = tvmcpSelectHost(sel.target || null, sel.kind || null);
    if (pick.error) {
      return {
        linked_title: null, unsaved_badge: null, title_source: 'unavailable',
        title_ambiguous: false, editor_host: null,
        host_error: pick.error, hosts: pick.hosts,
      };
    }
    var r = pick.report;
    return {
      linked_title: r.linked_title,
      unsaved_badge: r.unsaved_badge,
      title_source: r.title_source,
      title_ambiguous: r.title_ambiguous,
      title_candidates: r.title_candidates,
      editor_host: r.editor_host,
      host_conflict: r.host_conflict,
      hosts: pick.hosts,
    };
  })()
`;
}

/**
 * Reads the linked title + dirty badge of ONE host.
 *
 * `opts.target`    — the script title the operation is aimed at (selects among
 *                    hosts; required when two editors are open)
 * `opts.editorHost`— 'docked' | 'overlay', an explicit host choice
 *
 * With a single editor open this behaves exactly as before and additionally
 * reports `editor_host`. With TWO editors open and no target it returns
 * host_error='multiple_hosts_no_target' and a null title, so every G1 guard
 * refuses instead of reading whichever host happened to answer first.
 */
export async function getEditorState(opts = {}) {
  // hostSelector, NOT an inline copy: it is the single place that accepts BOTH
  // the snake_case `editor_host` the MCP tools send and the camelCase
  // `editorHost` used internally. An inline copy reading one spelling is how
  // the parameter silently became a no-op (review 2026-08-04, A1/A2).
  const sel = hostSelector(opts);
  const state = await evaluate(readEditorHeaderJs(sel));
  // unsaved_badge is null — NOT false — when the state could not be read.
  // "Unreadable" must never be reported as "clean": a consumer that treats a
  // falsy badge as proof the buffer is clean would claim success it never
  // observed (the permanently-false-badge failure the 2026-08-03 fix removed).
  // Every existing consumer coerces with !!state?.unsaved_badge, so null behaves
  // exactly as false there; only the strict === false check in neutralizeBuffer
  // can distinguish "observed clean" from "never observed".
  return state || {
    linked_title: null, unsaved_badge: null, title_source: 'unavailable',
    title_ambiguous: false, editor_host: null,
  };
}

/** Every Pine editor presentation currently open, with its own title + badge. */
export async function listEditorHosts() {
  const res = await evaluate(`
    (function() {
      ${EDITOR_CHROME_JS}
      return { hosts: tvmcpHostReport(tvmcpHosts()) };
    })()
  `);
  return res?.hosts || [];
}

// Human-readable refusal for a failed host selection. These are the fail-closed
// outcomes of the two-editor case; each names the fix, and every one reports the
// candidates so the operator can see both scripts rather than guess.
export function hostErrorMessage(tool, code, hosts) {
  const list = (hosts || [])
    .map((h) => `${h.editor_host}: ${h.linked_title === null ? '<unreadable>' : JSON.stringify(h.linked_title)}`
      + `${h.title_ambiguous ? ' (AMBIGUOUS: ' + JSON.stringify(h.title_candidates || []) + ')' : ''}`
      + `${h.unsaved_badge ? ' [dirty]' : ''}`)
    .join(' | ') || 'none';
  const map = {
    no_editor_host: 'no Pine editor presentation is open (no visible, attached Monaco in either the docked bottom panel or an overlay dialog)',
    multiple_hosts_no_target: 'TWO Pine editors are open and this call did not name which script it targets — refusing rather than picking one by DOM order',
    host_title_unreadable: 'TWO Pine editors are open and at least one of their linked titles could not be read unambiguously — the pairing cannot be proven',
    target_not_linked_by_any_host: 'no open editor is linked to the requested script',
    target_linked_by_multiple_hosts: 'BOTH open editors are linked to the requested script — which one a save would write is genuinely ambiguous',
    host_kind_absent: 'the requested editor_host is not open',
    host_kind_duplicated: 'more than one editor matches the requested editor_host',
    host_kind_target_mismatch: 'the requested editor_host is not linked to the requested script',
    host_classification_conflict: 'an editor could not be classified as docked or overlay (it satisfies both) — refusing to guess',
    host_title_drift: 'the selected host stopped linking the expected script between reading its title and binding its buffer',
  };
  const raw = String(code).replace(/^monaco_binding_/, '');
  const why = map[raw] || String(code);
  // F12 / A3-N4: the TWO-HOST state is the NORMAL post-fallback state. A legend
  // Source-code relink leaves the script linked in the OVERLAY while the docked
  // editor keeps its own separate link, so the very next bare call lands here — and
  // the generic "close the one you are not targeting" advice is the wrong first
  // move (closing the overlay throws away the relink that just succeeded). Name the
  // host that the fallback actually relinked.
  const postFallbackHint = /^(multiple_hosts_no_target|host_title_unreadable)$/.test(raw)
    ? ' If this follows a pine_open relink that reported method="legend_source_code", the script you want is in the OVERLAY host — pass editor_host="overlay" (the docked editor keeps its own separate link and closing it is not required).'
    : '';
  return `${tool} refused: ${why}. Open editors — ${list}. `
    + 'Resolve by closing the editor you are not targeting, or name the target explicitly '
    + `(pass the script title, or editor_host="docked"|"overlay"). A save guard is never handed a guessed target.${postFallbackHint}`;
}

/**
 * Classifies how the Pine editor is currently presented (A3):
 *   'docked'  — inside the bottom layout panel (the normal state)
 *   'overlay' — hosted in a floating dialog (pine-dialog presentation)
 *   'hidden'  — container exists but is not visible (collapsed panel)
 *   'closed'  — no Monaco container in the DOM at all
 */
export async function getEditorPresentation(opts = {}) {
  // hostSelector, NOT an inline copy: it is the single place that accepts BOTH
  // the snake_case `editor_host` the MCP tools send and the camelCase
  // `editorHost` used internally. An inline copy reading one spelling is how
  // the parameter silently became a no-op (review 2026-08-04, A1/A2).
  const sel = hostSelector(opts);
  const res = await evaluate(`
    (function() {
      ${EDITOR_CHROME_JS}
      var sel = ${JSON.stringify(sel)};
      var hosts = tvmcpHosts();
      // 'both' is a REAL state on TV Desktop 3.3.0 (legend {} "Source code"
      // opens an overlay while the docked editor keeps its own link). It used
      // to be reported as whichever presentation matched first, which is how a
      // caller could gate on 'docked' while acting on the overlay.
      if (hosts.length > 1 && !sel.target && !sel.kind) {
        var kinds = [];
        for (var k = 0; k < hosts.length; k++) kinds.push(hosts[k].kind);
        return { presentation: 'both', hosts: kinds, width: 0, height: 0 };
      }
      if (hosts.length > 0) {
        var pick = tvmcpSelectHost(sel.target || null, sel.kind || null);
        if (pick.error) return { presentation: 'ambiguous', host_error: pick.error, width: 0, height: 0 };
        return { presentation: pick.host.kind,
                 width: pick.host.monaco.offsetWidth, height: pick.host.monaco.offsetHeight };
      }
      // No VISIBLE host. Distinguish a collapsed panel from a closed editor.
      if (document.querySelectorAll('.monaco-editor.pine-editor-monaco').length > 0) {
        return { presentation: 'hidden', width: 0, height: 0 };
      }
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
// HOST SCOPING (2026-08-04): the scan was document-wide. With an overlay open,
// the ONLY save-class button in the document belongs to the OVERLAY — so a
// commit aimed at the DOCKED script would have clicked the overlay's save
// button and written the wrong script. Live-verified this evening: the docked
// presentation renders no save-class button at all, the overlay's
// [data-qa-id="pine-script-save-button"] sits outside the docked chrome, and
// the two chromes are disjoint.
// Controls are searched in the selected host FIRST. A document-wide fallback is
// kept — the docked "Add to chart" control has never been observed while an
// overlay was open, so its exact placement is unproven and a strict host-only
// scope could silently disable compiling — but that fallback REFUSES any
// control owned by a DIFFERENT host. Unowned controls (outside every host
// chrome) are used and reported as such, never silently.
export function compileClickJS(mode, sel) {
  return `
    (function() {
      ${EDITOR_CHROME_JS}
      var sel = ${JSON.stringify(sel || {})};
      var pick = tvmcpSelectHost(sel.target || null, sel.kind || null);
      if (pick.error) return { clicked: null, committed_save: false, host_error: pick.error, hosts: pick.hosts };
      // pick.list — NOT a fresh tvmcpHosts() call. Host objects are rebuilt on
      // every call, so ownership tested against a separately-built array never
      // matches and every control is rejected as foreign (A1 CRITICAL).
      var host = pick.host, hosts = pick.list;
      if (sel.expect_title !== undefined && sel.expect_title !== null) {
        var now = pick.report.linked_title;
        if (now === null || tvmcpNorm(String(now)).toLowerCase() !== tvmcpNorm(String(sel.expect_title)).toLowerCase()) {
          return { clicked: null, committed_save: false, host_error: 'host_title_drift',
                   expected: sel.expect_title, actual: now, hosts: pick.hosts };
        }
      }
      function classify(scope, requireOwned) {
        var r = { saveFree: null, saveFreeLabel: null, saveAndAdd: null, pineSave: null, pineSaveLabel: null, foreign: [] };
        var btns = scope.querySelectorAll('button');
        for (var i = 0; i < btns.length; i++) {
          var b = btns[i];
          if (b.offsetParent === null) continue;
          var text = tvmcpDedupe(tvmcpNorm(b.textContent));
          var isSaveAdd = /^save and add to chart$/i.test(text);
          var isFree = /^(add to chart|update on chart)$/i.test(text);
          var isSave = String(b.className || '').indexOf('saveButton') !== -1
            || b.getAttribute('data-qa-id') === 'pine-script-save-button';
          if (!isSaveAdd && !isFree && !isSave) continue;
          var owner = tvmcpNearestHost(b, hosts);
          if (requireOwned && owner !== host) continue;
          if (!requireOwned && owner && owner !== host) { r.foreign.push(text || 'save'); continue; }
          if (isSaveAdd) { if (!r.saveAndAdd) r.saveAndAdd = b; continue; }
          if (isFree) { if (!r.saveFree) { r.saveFree = b; r.saveFreeLabel = text; } continue; }
          if (!r.pineSave) { r.pineSave = b; r.pineSaveLabel = text || 'Pine Save'; }
        }
        return r;
      }
      var scope_used = 'host';
      var c = classify(host.chrome, true);
      if (!c.saveFree && !c.saveAndAdd && !c.pineSave) {
        c = classify(document, false);
        scope_used = 'document_unowned';
        if (!c.saveFree && !c.saveAndAdd && !c.pineSave && c.foreign.length > 0) {
          return { clicked: null, committed_save: false, host_error: 'controls_belong_to_other_host',
                   foreign_controls: c.foreign, hosts: pick.hosts };
        }
      }
      var mode = ${JSON.stringify(mode)};
      var meta = { editor_host: host.kind, control_scope: scope_used };
      // An UNOWNED control sits outside every host chrome, so which editor it
      // belongs to is a GUESS. Save-free clicks may proceed on a guess — the
      // worst case is rendering the wrong buffer on the chart, which is
      // reversible and visible. A SAVE may not: guessing there is how a live
      // script gets overwritten. So committing is refused outside the host
      // scope entirely (review 2026-08-04, A2 HIGH — the fallback exists only
      // because the docked add/compile control's placement while an overlay is
      // open has never been observed live, and disabling compiling on an
      // unproven assumption is its own failure).
      var unowned = scope_used === 'document_unowned';
      if (c.saveFree) {
        c.saveFree.click();
        return { clicked: c.saveFreeLabel, committed_save: false, editor_host: meta.editor_host, control_scope: meta.control_scope };
      }
      var avail = [];
      if (c.saveAndAdd) avail.push('Save and add to chart');
      if (c.pineSave) avail.push(c.pineSaveLabel);
      if (mode === 'save_free_only') {
        return { clicked: null, committed_save: false, save_actions_available: avail,
                 editor_host: meta.editor_host, control_scope: meta.control_scope };
      }
      if (unowned && (c.saveAndAdd || c.pineSave)) {
        return { clicked: null, committed_save: false, save_actions_available: avail,
                 editor_host: meta.editor_host, control_scope: meta.control_scope,
                 host_error: 'save_control_not_owned_by_host' };
      }
      if (c.saveAndAdd) {
        c.saveAndAdd.click();
        return { clicked: 'Save and add to chart', committed_save: true,
                 editor_host: meta.editor_host, control_scope: meta.control_scope };
      }
      if (c.pineSave) {
        c.pineSave.click();
        return { clicked: c.pineSaveLabel, committed_save: true,
                 editor_host: meta.editor_host, control_scope: meta.control_scope };
      }
      return { clicked: null, committed_save: false, save_actions_available: avail,
               editor_host: meta.editor_host, control_scope: meta.control_scope };
    })()
  `;
}

/**
 * Opens the Pine Editor panel and waits for Monaco to become available.
 * Returns true if editor is accessible, false on timeout.
 */
export async function ensurePineEditorOpen() {
  // Readiness = at least one editor HOST exists. Deliberately NOT the Monaco
  // binder: with two editors open the binder correctly REFUSES (it cannot pick
  // one), and an error object is truthy — a `m !== null` readiness test would
  // have read that refusal as "open", which is right by luck and wrong by
  // construction. Host presence is the question actually being asked here, and
  // it is answered without any selection.
  const already = await evaluate(`
    (function() {
      ${EDITOR_CHROME_JS}
      return tvmcpHosts().length > 0;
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
    const ready = await evaluate(`(function() { ${EDITOR_CHROME_JS} return tvmcpHosts().length > 0; })()`);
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

export async function getSource(opts = {}) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();
  const sel = hostSelector(opts);

  // B1: ASCII-armor the payload in-page and fingerprint it there; verify the
  // fingerprint after decode. One retry on mismatch, then a loud error —
  // never a silently mojibaked return.
  let lastMismatch = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await evaluate(`
      (function() {
        ${CHECKSUM_JS}
        var m = ${FIND_MONACO_FOR(sel)};
        if (!m) return null;
        if (m.error) return { bind_error: m.error, bind: m.bind };
        var v = m.editor.getValue();
        var fp = __tvmcpChecksum(v);
        var armored = JSON.stringify(v).replace(/[\\u007f-\\uffff]/g, function(ch) {
          return '\\\\u' + ('0000' + ch.charCodeAt(0).toString(16)).slice(-4);
        });
        // The bound host's OWN linked title travels with the bytes, so a caller
        // can never attribute this source to the other editor's script.
        return { armored: armored, fp: fp, editor_host: m.bind.host, editor_linked_title: m.bind.host_title };
      })()
    `);

    if (res === null || res === undefined) {
      throw new Error('Monaco editor found but getValue() returned null.');
    }
    if (res.bind_error) throw new Error(bindErrorMessage('pine_get_source', res.bind_error, res.bind));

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
        editor_host: res.editor_host ?? null,
        editor_linked_title: res.editor_linked_title ?? null,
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

export async function setSource({ source, ...opts }) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  // Resolve the host BEFORE writing, and pin every subsequent evaluation to it
  // with a pairing proof. Previously the write and the title read were separate
  // resolutions, so `editor_linked_title` on the result could name a different
  // editor than the one that received the bytes.
  const pre = await getEditorState(opts);
  if (pre?.host_error) throw new Error(hostErrorMessage('pine_set_source', pre.host_error, pre.hosts) + ' Nothing was written.');
  const sel = hostSelector(opts, pre?.linked_title);

  let set;
  let method;
  if (source.length <= SET_SOURCE_CHUNK) {
    method = 'direct';
    set = await evaluate(`
      (function() {
        var m = ${FIND_MONACO_FOR(sel)};
        if (!m) return { ok: false, reason: 'monaco_not_found' };
        if (m.error) return { ok: false, reason: m.error, bind: m.bind };
        m.editor.setValue(${toAsciiJson(source)});
        return { ok: true, bind_mode: m.bind.mode, editor_host: m.bind.host, editor_linked_title: m.bind.host_title };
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
        var m = ${FIND_MONACO_FOR(sel)};
        var staged = (window.__tvmcp_stage || []).join('');
        delete window.__tvmcp_stage;
        if (!m) return { ok: false, reason: 'monaco_not_found' };
        if (m.error) return { ok: false, reason: m.error, bind: m.bind };
        m.editor.setValue(staged);
        return { ok: true, bind_mode: m.bind.mode, editor_host: m.bind.host, editor_linked_title: m.bind.host_title };
      })()
    `);
  }

  if (!set?.ok) {
    if (set?.reason && set.reason !== 'monaco_not_found') {
      throw new Error(bindErrorMessage('pine_set_source', set.reason, set.bind) + ' Nothing was written.');
    }
    throw new Error('Monaco found but setValue() failed.');
  }

  // B1/G3 verification: fingerprint the buffer in-page and compare with the
  // intended source — proves the injection landed byte-exact.
  const pageFp = await evaluate(`
    (function() {
      ${CHECKSUM_JS}
      var m = ${FIND_MONACO_FOR(sel)};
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

  return {
    success: true,
    lines_set: source.split('\n').length,
    method,
    bind_mode: set.bind_mode,
    buffer_verified: true,
    fingerprint: { chars: localFp.chars, non_ascii: localFp.non_ascii, sum32: localFp.sum32 },
    // Reported by the SAME evaluation that performed the write, not a separate
    // later read — this title provably belongs to the buffer that was written.
    editor_host: set.editor_host ?? null,
    editor_linked_title: set.editor_linked_title ?? null,
    save_target_note: 'Setting source does NOT change the editor\'s save target. A save now writes the linked script above.',
  };
}

export async function compile({ commit = false, ...opts } = {}) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState(opts).catch(() => null);
  if (state?.host_error) {
    return {
      success: false, needs_native_open: false, editor_linked_title: null,
      error: hostErrorMessage('pine_compile', state.host_error, state.hosts) + ' Nothing was clicked.',
    };
  }
  // Every later evaluation is pinned to the host this title came from.
  const sel = hostSelector(opts, state?.linked_title);

  // F-B8: when a save is authorized, capture the pre-save state BEFORE any
  // click — a commit that cannot be server-verified afterwards is refused
  // up front rather than reported on faith.
  let pre = null;
  if (commit) {
    pre = await captureSavePreState(sel);
    if (!pre.ok) {
      return {
        success: false,
        needs_native_open: false,
        editor_linked_title: state?.linked_title ?? null,
        error: `commit=true refused before clicking anything: cannot capture a trustworthy pre-save buffer fingerprint (${pre.reason}) — a committed save could not be server-verified. ${bindErrorMessage('pine_compile', pre.reason)}`,
      };
    }
  }

  const clicked = await evaluate(compileClickJS(commit ? 'commit' : 'save_free_only', sel));
  if (clicked?.host_error) {
    return {
      success: false, needs_native_open: false,
      editor_linked_title: state?.linked_title ?? null,
      error: clicked.host_error === 'controls_belong_to_other_host'
        ? `pine_compile refused: the only compile/save controls found (${(clicked.foreign_controls || []).join(', ')}) belong to a DIFFERENT Pine editor than the one this call targets ("${state?.linked_title ?? 'unknown'}"). Clicking them would act on the other script. Nothing was clicked.`
        : clicked.host_error === 'save_control_not_owned_by_host'
        ? `pine_compile refused the commit: the only save controls found (${(clicked.save_actions_available || []).join(', ')}) sit OUTSIDE the ${clicked.editor_host} editor's own chrome, so which script they would save is a guess. Nothing was clicked. Save from the editor directly, or use pine_save.`
        : hostErrorMessage('pine_compile', clicked.host_error, clicked.hosts) + ' Nothing was clicked.',
    };
  }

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
    const focus = await evaluate(focusVerifyJs(sel));
    if (!focus?.ok) {
      return {
        success: false, needs_native_open: dirtyNoControls,
        editor_linked_title: state?.linked_title ?? null,
        error: `Refusing the Ctrl+Enter commit fallback: could not confirm focus in a VISIBLE Pine editor (has_focus=${focus?.has_focus ?? 'null'}, visible=${focus?.visible ?? 'null'}${focus?.reason ? `, reason=${focus.reason}` : ''}). It would risk saving the chart LAYOUT, or landing the keystroke in a different editor than the one verified. Expand the editor and retry.`,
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
    editor_host: clicked.editor_host ?? state?.editor_host ?? null,
    control_scope: clicked.control_scope,
    committed_save: clicked.committed_save,
    save_target: undefined,
    saved_with_dialog: undefined,
    source: 'dom_fallback',
  };
}

export async function getErrors(opts = {}) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();
  const sel = hostSelector(opts);

  const errors = await evaluate(`
    (function() {
      var m = ${FIND_MONACO_FOR(sel)};
      if (!m) return [];
      if (m.error) return { bind_error: m.error, bind: m.bind };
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
// HOST PAIRING (2026-08-04): this focuses the instance that the subsequent
// CDP Input.dispatchKeyEvent (Ctrl+S / Ctrl+Enter) will hit — key events go to
// whatever holds focus, page-wide. Focusing an instance chosen independently of
// the title read is precisely how a verified target and an actuated target
// diverge, so the host + expected title are threaded in and the bind refuses on
// drift.
function focusVerifyJs(sel) {
  return `
  (function() {
    var m = ${FIND_MONACO_FOR(sel)};
    if (!m) return { ok: false, reason: 'monaco_not_found' };
    if (m.error) return { ok: false, reason: m.error, bind: m.bind };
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
    return { ok: !!(hasFocus && visible), has_focus: hasFocus, visible: visible, editor_host: m.bind.host };
  })()
`;
}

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
async function captureSavePreState(sel) {
  const buf = await evaluate(`
    (function() {
      ${CHECKSUM_JS}
      var m = ${FIND_MONACO_FOR(sel)};
      if (!m) return { error: 'monaco_not_found' };
      if (m.error) return { error: m.error };
      return { fp: __tvmcpChecksum(m.editor.getValue().replace(/\\r\\n/g, '\\n')), bind_mode: m.bind.mode, editor_host: m.bind.host };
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
    editor_host: buf.editor_host,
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

export async function save(opts = {}) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState(opts).catch(() => null);
  if (state?.host_error) {
    throw new Error(hostErrorMessage('pine_save', state.host_error, state.hosts)
      + ' Nothing was saved. A save writes ONE linked script — it must be unambiguous which.');
  }
  // Ctrl+S goes wherever focus is. Pinning the focus, the fingerprint and the
  // reported save_target to ONE host is what stops a verified target and an
  // actuated target from diverging.
  const sel = hostSelector(opts, state?.linked_title);

  // Refuse if the editor is not actually visible (hidden/collapsed panel) —
  // a Ctrl+S there would hit the chart's SAVE-LAYOUT hotkey (Fable review).
  const pres = await getEditorPresentation(opts).catch(() => null);
  if (pres && pres.presentation === 'hidden') {
    throw new Error('pine_save refused: the Pine editor is present but HIDDEN/collapsed (presentation="hidden"). Ctrl+S in this state would save the chart LAYOUT, not the script. Expand the Pine editor and retry.');
  }

  // Focus Monaco AND verify focus landed in a visible editor before Ctrl+S.
  const focus = await evaluate(focusVerifyJs(sel));
  if (!focus?.ok) {
    throw new Error(`pine_save refused: could not confirm keyboard focus is in a VISIBLE Pine editor (has_focus=${focus?.has_focus ?? 'null'}, visible=${focus?.visible ?? 'null'}${focus?.reason ? `, reason=${focus.reason}` : ''}). Dispatching Ctrl+S without verified editor focus risks TradingView's save-LAYOUT hotkey firing instead of a script save, or landing the keystroke in a different editor than the one verified. Open/expand the Pine editor and retry.`);
  }

  // F-B8: capture the bound-buffer fingerprint + list snapshot BEFORE the
  // save so the result can be verified against the server afterwards.
  const pre = await captureSavePreState(sel);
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
    editor_host: state?.editor_host ?? null,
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

async function readCompileArtifacts(studiesBeforeExpr, sel) {
  const errorsRaw = await evaluate(`
    (function() {
      var m = ${FIND_MONACO_FOR(sel)};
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

export async function smartCompile({ commit = false, ...opts } = {}) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState(opts).catch(() => null);
  if (state?.host_error) {
    return {
      success: false, needs_native_open: false, editor_linked_title: null,
      error: hostErrorMessage('pine_smart_compile', state.host_error, state.hosts) + ' Nothing was clicked.',
    };
  }
  const sel = hostSelector(opts, state?.linked_title);
  const studiesBefore = await evaluate(COUNT_STUDIES);

  // F-B8: when a save is authorized, capture the pre-save state BEFORE any
  // click — a commit that cannot be server-verified afterwards is refused
  // up front rather than reported on faith.
  let pre = null;
  if (commit) {
    pre = await captureSavePreState(sel);
    if (!pre.ok) {
      return {
        success: false,
        needs_native_open: false,
        editor_linked_title: state?.linked_title ?? null,
        error: `commit=true refused before clicking anything: cannot capture a trustworthy pre-save buffer fingerprint (${pre.reason}) — a committed save could not be server-verified. ${bindErrorMessage('pine_smart_compile', pre.reason)}`,
      };
    }
  }

  const clicked = await evaluate(compileClickJS(commit ? 'commit' : 'save_free_only', sel));
  if (clicked?.host_error) {
    return {
      success: false, needs_native_open: false,
      editor_linked_title: state?.linked_title ?? null,
      error: clicked.host_error === 'controls_belong_to_other_host'
        ? `pine_smart_compile refused: the only compile/save controls found (${(clicked.foreign_controls || []).join(', ')}) belong to a DIFFERENT Pine editor than the one this call targets ("${state?.linked_title ?? 'unknown'}"). Clicking them would act on the other script. Nothing was clicked.`
        : clicked.host_error === 'save_control_not_owned_by_host'
        ? `pine_smart_compile refused the commit: the only save controls found (${(clicked.save_actions_available || []).join(', ')}) sit OUTSIDE the ${clicked.editor_host} editor's own chrome, so which script they would save is a guess. Nothing was clicked. Save from the editor directly, or use pine_save.`
        : hostErrorMessage('pine_smart_compile', clicked.host_error, clicked.hosts) + ' Nothing was clicked.',
    };
  }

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
    const focus = await evaluate(focusVerifyJs(sel));
    if (!focus?.ok) {
      return {
        success: false, needs_native_open: false,
        editor_linked_title: state?.linked_title ?? null,
        error: `Refusing the Ctrl+Enter commit fallback: could not confirm focus in a VISIBLE Pine editor (has_focus=${focus?.has_focus ?? 'null'}, visible=${focus?.visible ?? 'null'}${focus?.reason ? `, reason=${focus.reason}` : ''}). It would risk saving the chart LAYOUT, or landing the keystroke in a different editor than the one verified. Expand the editor and retry.`,
      };
    }
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
    await new Promise(r => setTimeout(r, 2500));
    const kbDlg = await guardPostSaveDialogs();
    const kb = await readCompileArtifacts(COUNT_STUDIES, sel);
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
  const arts = await readCompileArtifacts(COUNT_STUDIES, sel); // smart_compile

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
    editor_host: clicked.editor_host ?? state?.editor_host ?? null,
    control_scope: clicked.control_scope,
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
export async function addToChart(opts = {}) {
  // pine_add_to_chart renders the buffer as a STUDY on the live chart — a
  // layout-content mutation, so it carries the same stale-identity guard as
  // chart_manage_indicator (Ryan ruling 2026-08-12).
  const layout_guard = await guardLayoutMutation({ expect_layout: opts.expect_layout, tool: 'pine_add_to_chart' });
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState(opts).catch(() => null);
  if (state?.host_error) {
    return {
      success: false, needs_commit: false, needs_native_open: false,
      editor_linked_title: null,
      error: hostErrorMessage('pine_add_to_chart', state.host_error, state.hosts) + ' Nothing was clicked.',
    };
  }
  const sel = hostSelector(opts, state?.linked_title);
  const studiesBefore = await evaluate(COUNT_STUDIES);

  const clicked = await evaluate(compileClickJS('save_free_only', sel));
  if (clicked?.host_error) {
    return {
      success: false, needs_commit: false, needs_native_open: false,
      editor_linked_title: state?.linked_title ?? null,
      error: clicked.host_error === 'controls_belong_to_other_host'
        ? `pine_add_to_chart refused: the only add/compile controls found (${(clicked.foreign_controls || []).join(', ')}) belong to a DIFFERENT Pine editor than the one this call targets ("${state?.linked_title ?? 'unknown'}"). Nothing was clicked.`
        : hostErrorMessage('pine_add_to_chart', clicked.host_error, clicked.hosts) + ' Nothing was clicked.',
    };
  }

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
  const arts = await readCompileArtifacts(COUNT_STUDIES, sel);

  return {
    success: true,
    editor_host: clicked.editor_host ?? state?.editor_host ?? null,
    control_scope: clicked.control_scope,
    button_clicked: clicked.clicked,
    committed_save: false,
    has_errors: arts.errors?.length > 0,
    errors: arts.errors || [],
    study_added: (studiesBefore !== null && arts.studiesAfter !== null) ? arts.studiesAfter > studiesBefore : null,
    layout_guard,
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
// HOST SCOPING (2026-08-04, review A2 CRITICAL). This is the click that drives
// the native Open flow — the ONLY mechanism that RELINKS the save target. It
// used to resolve its trigger from a document-wide union across every host
// (tvmcpScriptTabButtons only recognises the DOCKED anchor, and the legacy tier
// appended `document`), so with two editors open it deterministically clicked
// the DOCKED caret. A caller asking to relink the OVERLAY would silently
// relink the DOCKED editor to the requested script — and then, because step 4
// polls the overlay and times out, report "nothing was loaded and the save
// target is unchanged", which was FALSE. Wrong editor, wrong script, and a
// reassuring message.
// The trigger is now resolved strictly inside ONE selected host, with NO
// cross-host and NO document fallback: not found in that host means refuse.
export function openScriptMenuJs(sel) {
  return `
    (function() {
      ${EDITOR_CHROME_JS}
      var sel = ${JSON.stringify(sel || {})};
      var pick = tvmcpSelectHost(sel.target || null, sel.kind || null);
      if (pick.error) return { clicked: false, host_error: pick.error, hosts: pick.hosts,
        reason: 'cannot relink: the editor to act on is not unambiguous (' + pick.error + ')' };
      var host = pick.host, hosts = pick.list;
      function isCloseControl(el) {
        if (!el || !el.getAttribute) return false;
        if (el.getAttribute('data-qa-id') === 'scripteditor') return true;
        return /close pine editor/i.test(el.getAttribute('aria-label') || el.getAttribute('data-tooltip') || '');
      }
      function usable(el) {
        return el && tvmcpVis(el) && !tvmcpIsFake(el) && !isCloseControl(el)
          && tvmcpNearestHost(el, hosts) === host;
      }
      function triggerIn(scope) {
        if (!scope) return null;
        var t = scope.querySelectorAll('[data-qa-id="tab-menu-trigger"], [aria-haspopup="menu"], [class*="menuButton"] button, button[class*="menuButton"]');
        for (var i = 0; i < t.length; i++) if (usable(t[i])) return t[i];
        return null;
      }
      var trigger = null, i2;
      // 1. This host's own title anchors. In the OVERLAY the title button IS
      //    the menu trigger (role=button, aria-haspopup="menu"); in the DOCKED
      //    tab bar the caret is a sibling inside the same tab.
      var anchors = tvmcpTitleAnchors(host, hosts);
      for (var b = 0; b < anchors.length && !trigger; b++) {
        if (anchors[b].getAttribute('aria-haspopup') === 'menu' && usable(anchors[b])) { trigger = anchors[b]; break; }
        trigger = triggerIn(anchors[b].closest('[class*="tab-"]') || anchors[b].parentElement);
      }
      // 2. This host's active editor tab(s).
      if (!trigger) {
        var tabs = tvmcpActiveTabsIn(host, hosts);
        for (var k = 0; k < tabs.length && !trigger; k++) trigger = triggerIn(tabs[k]);
      }
      // 3. This host's own legacy header button. Scoped to the host — NEVER the
      //    document, which is what let the docked flow grab the overlay's.
      if (!trigger) {
        var legacySel = 'h2.label-k49p41Es, h2[class*="label"], [class*="headerTitles"] h2, [data-name="pine-editor-title"]';
        var cands = host.chrome.querySelectorAll(legacySel);
        for (i2 = 0; i2 < cands.length; i2++) {
          if (!tvmcpVis(cands[i2]) || !tvmcpNorm(cands[i2].textContent)) continue;
          var lb = cands[i2].closest('button, [role="button"]') || cands[i2];
          if (usable(lb)) { trigger = lb; break; }
        }
      }
      if (!trigger) {
        return { clicked: false, editor_host: host.kind,
          reason: 'editor script-menu trigger not found in the ' + host.kind + ' editor (no tab-menu-trigger caret, no active editor tab, no legacy header button). Refusing to click another editor\\'s menu.' };
      }
      trigger.click();
      return { clicked: true, editor_host: host.kind,
               linked_title: pick.report.linked_title,
               via: trigger.getAttribute('data-qa-id') || trigger.tagName };
    })()
  `;
}

// Back-compat default: no target, no kind. One host → that host; TWO hosts →
// refuses rather than relinking whichever editor answers first.
export const OPEN_SCRIPT_MENU_JS = openScriptMenuJs({});

async function tryOpenScriptNative({ name, title, ...opts }) {
  // Step 0: close any stale Open-script dialog from a previous attempt.
  const stale = await evaluate(`(function() { var d = document.querySelector('[data-name="open-user-script-dialog"]'); return !!(d && d.offsetParent !== null); })()`).catch(() => false);
  if (stale) {
    await pressEscapeKey();
    await new Promise(r => setTimeout(r, 400));
  }

  // Step 1: open the editor's script menu (see openScriptMenuJs above).
  // Scoped to the SAME host the relink will be verified against — a
  // document-wide trigger search relinks whichever editor answers first.
  const menuSel = hostSelector(opts);
  const menuOpened = await evaluate(openScriptMenuJs(menuSel));
  if (!menuOpened?.clicked) {
    return {
      relinked: false, step_failed: 'open_menu', reason: menuOpened?.reason,
      host_error: menuOpened?.host_error, hosts: menuOpened?.hosts,
      menu_clicked: false,
    };
  }
  // Once the menu is open, the flow has TOUCHED the editor. Every later failure
  // must carry this so the caller is never told "the save target is unchanged"
  // after a click that may have changed it.
  const menuHost = menuOpened.editor_host ?? null;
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
    return { relinked: false, step_failed: 'menu_items', reason: menuAction?.reason, menu_clicked: true, editor_host: menuHost };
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
      return { relinked: false, step_failed: 'open_dialog_render', reason: 'Open-script dialog (data-name="open-user-script-dialog") did not render a search input', menu_clicked: true, editor_host: menuHost };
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
      return { relinked: false, step_failed: 'dialog_search', reason: 'could not focus the Open-script dialog search box', menu_clicked: true, editor_host: menuHost };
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
      return { relinked: false, step_failed: 'dialog_row', reason: rowScan?.reason, menu_clicked: true, editor_host: menuHost };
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
        relinked: false, menu_clicked: true, editor_host: menuHost, step_failed: 'row_activation',
        reason: `neither keyboard selection nor double-click activated row "${rowScan.hit.text}" (element at click point: ${rowScan.hit.at_point ?? 'unknown'}; distinct rows visible: ${rowScan.distinct_count})`,
      };
    }
  }

  // Step 3: defensive scan — never let a save/replace confirmation ride on
  // the open (clicking "Save" here could commit a dirty buffer to the OLD
  // linked script). Cancel anything that looks like one.
  await new Promise(r => setTimeout(r, 600));
  // confirmDialogScanJs, not an inline copy: the legend fallback's B5 runs the
  // SAME guard (F7), and two copies of a selector flow is the drift class this
  // repo has already been bitten by.
  const confirmDialog = await evaluate(confirmDialogScanJs());
  if (confirmDialog) {
    return {
      relinked: false, menu_clicked: true, editor_host: menuHost, step_failed: 'confirm_dialog',
      reason: 'TradingView raised a save/replace confirmation during the open ('
        + confirmDialog.text + '). It was ' + (confirmDialog.cancelled ? 'cancelled' : 'NOT auto-cancelled — dismiss it manually')
        + '. Resolve the dirty buffer first (pine_neutralize_buffer), then retry.',
    };
  }

  // Step 4: verify the RELINK — poll the editor header until it shows the
  // opened script (this is the whole point of the native flow).
  // The relink is confirmed against a SPECIFIC host. Passing the opened name as
  // the target lets the poll succeed once EITHER host links it unambiguously,
  // and refuse while the answer is ambiguous — rather than reading whichever
  // host answered first.
  const verifyOpts = { ...opts, target: opts.target ?? name };
  for (let i = 0; i < 16; i++) {
    await new Promise(r => setTimeout(r, 400));
    let st = await getEditorState(verifyOpts).catch(() => null);
    if (st?.host_error) st = await getEditorState({ ...opts, target: title }).catch(() => null);
    const lt = norm(st?.linked_title);
    if (lt && (lt === norm(name) || lt === norm(title))) {
      return { relinked: true, editor_linked_title: st.linked_title, editor_host: st.editor_host ?? menuHost ?? null, menu_clicked: true };
    }
  }
  const finalState = await getEditorState(opts).catch(() => null);
  return {
    relinked: false, menu_clicked: true, editor_host: menuHost, step_failed: 'verify_linked_title',
    reason: finalState?.host_error
      ? `native flow ran but the editor state could not be resolved to one editor (${finalState.host_error}) after 6s`
      : `native flow ran but the editor header shows "${finalState?.linked_title ?? 'null'}" instead of "${name}" after 6s`,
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

// A TRUSTED pointer click — CDP Input.dispatchMouseEvent, not element.click().
// The distinction is load-bearing for every menu trigger on this build: a bare
// element.click() does NOT populate TradingView's legend More menu, while a real
// press/release at the control's centre does (live-measured 2026-08-11, the same
// finding as the virtualized-row activation ladder above). `mouseMoved` first is
// not decoration: it is what puts the REAL pointer over the row, and CSS :hover —
// which only a trusted move can set — is the one thing that un-gates the
// permanently laid-out control strip while the press lands.
// A real pointer MOVE, no buttons. Needed before hit-testing a CSS-GATED control:
// the legend's row control strip is never mounted or unmounted (round-2 retraction
// — see the constraint block below); it is laid out permanently and gated with
// `pointer-events:none; opacity:0` until the row is REALLY hovered, and
// document.elementFromPoint reports the geometry as it is RIGHT NOW — so a
// hit-test run while the strip is still gated resolves the chart CANVAS underneath
// instead of the button and refuses a coordinate a real hover would have made
// clickable. Moving the real pointer first makes the hit-test observe the same
// state the click will land in.
// A move is not a click: it cannot activate anything.
async function trustedMoveTo(x, y) {
  try {
    const c = await getClient();
    await c.Input.dispatchMouseEvent({ type: 'mouseMoved', x, y });
  } catch { /* best effort — the hit-test still fails closed if the strip is absent */ }
}

async function trustedClickAt(x, y) {
  const c = await getClient();
  await c.Input.dispatchMouseEvent({ type: 'mouseMoved', x, y });
  await c.Input.dispatchMouseEvent({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await c.Input.dispatchMouseEvent({ type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

// ── OS-VISIBILITY PRECONDITION (2026-08-11) ──────────────────────────────────
// Electron PAUSES rendering-dependent UI on an OS-backgrounded or occluded tab:
// menus do not populate, Monaco does not mount, CDP screenshots return stale
// frames. `tab_switch` re-points the CDP binding but does NOT move the native
// Electron tab strip, so a "switched" tab can still be occluded — the binding is
// correct and the UI is frozen. Any flow that DRIVES A MENU must therefore prove
// the tab is OS-visible BEFORE it clicks anything: on a non-visible tab the
// clicks land, nothing renders, and the flow either hangs or silently no-ops
// while having already touched the editor. document.visibilityState is the
// alignment check (measured live 2026-08-11).
export const TAB_VISIBILITY_JS = `
  (function() {
    var vs = null, hidden = null;
    try { vs = document.visibilityState || null; } catch (e) {}
    try { hidden = typeof document.hidden === 'boolean' ? document.hidden : null; } catch (e2) {}
    return { visibility_state: vs, hidden: hidden, visible: vs === 'visible' };
  })()
`;

// Pure result builder for the precondition failure, exported so the SHAPE is
// unit-testable without a live app. NOTHING has been clicked when this is
// returned — it is the one legend-route failure that may honestly claim the save
// target is UNCHANGED.
export function tabNotVisibleResult(visibilityState, { method = 'legend_source_code' } = {}) {
  return {
    relinked: false,
    method,
    step_failed: 'tab_not_visible',
    visibility_state: visibilityState ?? null,
    save_target_state: 'UNCHANGED',
    menu_clicked: false,
    clicks_performed: [],
    reason: 'the bound TradingView tab is not OS-visible (document.visibilityState = '
      + JSON.stringify(visibilityState ?? null) + '). Electron pauses rendering-dependent UI on an '
      + 'OS-backgrounded or occluded tab — menus do not populate and Monaco does not mount — and '
      + 'tab_switch re-points the CDP binding WITHOUT moving the native Electron tab strip, so the '
      + 'binding can be correct while the UI is frozen. Nothing was clicked. Remedy: front the '
      + 'TradingView window AND its native tab at the OS level until document.visibilityState === '
      + '"visible", then retry.',
  };
}

async function requireVisibleTab() {
  // An evaluation that FAILS is treated as not-visible: this guard exists to
  // refuse before clicking, so an unreadable state must fail CLOSED.
  const vis = await evaluate(TAB_VISIBILITY_JS).catch(() => null);
  return { ok: vis?.visible === true, visibility_state: vis?.visibility_state ?? null };
}

// ── FALLBACK RELINK ROUTE: the chart legend's "Source code…" action ───────────
// (TV Desktop 3.3.0.7992.)
//
// PROVENANCE, precisely.
//
//  THIS ROUTE — tryOpenScriptViaLegend — WAS DRIVEN END TO END BY THIS CODE,
//  LIVE: 2026-08-11 round 2, second pass (standalone CDP client against the
//  running app, attended, ZERO saves). Every step of the ROUTE has live evidence,
//  not just its first three: visibility precondition → study scan incl.
//  SHORTTITLE resolution (getStudyById(id)._study.metaInfo → shortDescription) →
//  wrapper/collapse probe → row match → SUSTAINED REAL HOVER → More hit-test →
//  trusted press → menu populates → "Source code…" hit-test → trusted press →
//  the OVERLAY host links the script.
//
//  SCOPE OF THAT EVIDENCE — read this before quoting it (review round 3, N-0).
//  The standalone client called THIS FUNCTION directly, so what ran live is the
//  ROUTE, not the TOOL. openScript's composition layer —
//  composeRelinkOutcome, legendFailureResult and the post-open buffer
//  verification — was NOT in the live path and has UNIT-test evidence only. The
//  JSON below is therefore tryOpenScriptViaLegend's own return object, verbatim;
//  the pine_open result built from it ADDS success / script_id /
//  save_target_relinked / buffer_matches_saved / source / audit_note and does NOT
//  carry study_match_type through (F9, fixed in this pass).
//
//    ROUTE-LEVEL result, verbatim:
//    { relinked: true, method: 'legend_source_code', editor_host: 'overlay',
//      editor_linked_title: '[L.G.C. Trades] NQ Odds Panel', study_id: 'qmCffe',
//      study_match_type: 'exact', study_short_title: 'NQ Odds',
//      row_match_type: 'exact', added_temporarily: false, removed_after: false,
//      legend_expanded: false, layout_left_dirty: false, menu_clicked: true,
//      clicks_performed: ['legend_more','source_code_item'] }
//
//  REPRODUCTION COUNT (review round 3, F5): 4 reproductions are RECORDED here and
//  in CLAUDE.md; the implementer's own report says 5, counting one further run
//  against the final code. The discrepancy is unresolved — there is no session
//  record to adjudicate it — so the recorded, defensible count is 4, and NO
//  reproduction in this artifact is documented as having run against the FINAL
//  code state. Treat the live evidence as covering the route as it stood during
//  round 2's second pass.
//
//  ROW DISCRIMINATION was proven, not assumed: the same call for
//  "[L.G.C. Trades] Inside Night Flag" returned a DIFFERENT study_id (FWX7yh),
//  shorttitle "InsideNite", and editor_linked_title for that script — so the route
//  clicks the row it matched, not merely "a" row. Independent read-back of the
//  editor hosts after the run confirmed overlay → "[L.G.C. Trades] NQ Odds Panel"
//  while docked stayed on its own separate link ("JS MidnightEST"), which is the
//  two-host invariant this layer exists to hold.
//
//  STILL MANUAL-ONLY: the SAVE that follows. The 2026-08-11 manual session remains
//  the only evidence that a pine_save(editor_host='overlay') after this relink
//  server-verifies (rev 14→15) — recorded in
//  Knowledge-Base/outputs/regime-dashboard/fb13-dfii-obs/DEPLOY-RECORD.md
//  §Legend-route measurements. This route never saves, so that is out of its
//  scope, but it is the reason editor_linked_title should still be checked before
//  any save.
//
//  NOT EXERCISED LIVE, in any round: the COLLAPSED-legend expand branch (the
//  probe chart's legend was expanded throughout, and collapsing a live operator's
//  legend to look was out of scope), the multi-pane refusal, and every non-happy
//  failure path other than the hit-test refusals actually hit.
//
// WHY THIS EXISTS. tryOpenScriptNative is the ONLY documented way to relink the
// editor's save target, and on this build its entry point is gone FROM THE
// DOCKED CARET: the docked editor's per-tab caret menu holds exactly [save
// script / rename / version history / move script to right / add to chart /
// close tab] — no "Open script…" item and no recently-used rows (reproduced 4x
// on 2026-08-11, including on a freshly restarted app). The OVERLAY editor's
// title caret DOES still carry "Open script… (Ctrl+O)" (see OBSERVED, NOT BUILT
// ON below) — so the entry point is missing on the caret the native flow
// clicks, not absent from the app. The native flow surfaces that as
// step_failed:'menu_items'. It is a TradingView UX change on this build, not
// selector drift — so `relink=true` failed closed for every caller, which is
// correct but useless.
//
// WHAT REPLACES IT. With the target script's study on the ACTIVE chart, the
// legend row's More menu → "Source code…" opens that script in the OVERLAY
// editor properly LINKED. Driven by hand end to end that night:
// editor_linked_title matched the requested script, and a subsequent
// pine_save(editor_host='overlay') SERVER-verified rev 14→15 against
// pine-facade on the real script. That is evidence for the ROUTE; the code below
// that automates it is now live-exercised end to end (see PROVENANCE). This route
// relinks the OVERLAY host — never the docked one. That is not a detail: every
// downstream read/write must be pinned to `editor_host:'overlay'`, which is
// exactly what the 2026-08-04 host layer above makes expressible.
//
// FOUR HARD CONSTRAINTS (the same four, in the same order, as CLAUDE.md's
// "Legend-fallback relink 2026-08-11" block — review round 3, N-4: this header
// said THREE and omitted the shorttitle constraint, so the two canonical
// descriptions of one subject enumerated it differently):
//   1. OS-VISIBILITY — see TAB_VISIBILITY_JS above. Checked BEFORE any click.
//      (Manual session; re-confirmed by every round-2 live probe, all of which ran
//      only while document.visibilityState === 'visible'.)
//   2. REAL POINTER INPUT, FOR BOTH THE HOVER AND THE PRESS. element.click() does
//      NOT pop the More menu; a CDP trusted press/release at the control centre
//      does — settled live in round 2, on the legend's own More button.
//
//      RETRACTION (round 2, second pass). The earlier claim that "hover REVEAL
//      works from SYNTHETIC pointer events — confirmed live: the strip mounted,
//      exposing Hide/Settings/Remove/More" was WRONG, and it is the defect that
//      made the first automated run fail. The strip never mounts or unmounts: it
//      is laid out permanently and gated with `pointer-events:none; opacity:0`,
//      so a rect-based probe reports all four controls whether or not anything is
//      hovered. That is what "the strip mounted" actually observed. Dispatched
//      events do not set CSS :hover, so the button stayed un-gated-off and
//      document.elementFromPoint at its centre answered the chart CANVAS —
//      the live failure, verbatim: at_point CANVAS "Chart for CME_MINI:NQ1!,
//      5 minutes" vs intended BUTTON aria "More".
//
//      Only a CDP-TRUSTED Input.dispatchMouseEvent 'mouseMoved' sets :hover.
//      Measured on the SAME button, same run: pointer off the legend →
//      pointer-events:none / opacity:0 / h24; pointer on the row TITLE →
//      pointer-events:auto / opacity:1 / h22. See tvmcpLegRowHoverAnchor and
//      revealRowControls; the rect must be RE-MEASURED under the real hover
//      because it changes.
//   3. THE LEGEND RENDERS STUDY SHORTTITLES, NOT SCRIPT NAMES (live 2026-08-11).
//      The row for "[L.G.C. Trades] NQ Odds Panel" reads "NQ Odds"; "… Inside
//      Night Flag" reads "InsideNite". A name-only row matcher cannot match at
//      all — that is how round 1's first live run failed (step_failed:
//      'legend_row'). B1 resolves the shorttitle off the chart API and hands it
//      to the row matcher as a co-equal wanted string; callers still pass the
//      script NAME and exact=true stays safe. See THE ROW TEXT IS THE SHORTTITLE
//      below for the full measurement.
//   4. A PINE EDITOR **CAN** OCCLUDE THE LEGEND — but this is LAYOUT-DEPENDENT,
//      not inherent, and round 2's first pass over-generalised it. What was
//      measured then: a MAXIMISED overlay dialog at l16 t50 w2544 h1304 over a
//      2560x1354 viewport, which does bury the legend. What was measured on the
//      second pass, with the same app: the overlay dialog at l1282 t50 w1278
//      h1304 — the RIGHT HALF only — with the legend fully reachable, and the
//      route succeeding repeatedly WITH an overlay open, including immediately
//      after its own success. So "an open overlay always occludes the legend" is
//      FALSE. The route does not predict occlusion; the hit-test detects it, and
//      step_failed 'legend_occluded' names the remedy when it is real.
//
// SELECTOR PROVENANCE — MEASURED LIVE 2026-08-11 (round-2 live iteration, CDP
// read-only probes against the running app; TV Desktop 3.3.0.7992, hash suffix
// `quatTGAC` on that session's build). This block is no longer reasoned; it is
// transcribed. What was read off the live DOM:
//
//   wrapper : div.sourcesWrapper-<hash>, ONE per pane, inside
//             div.legend-<hash>.chart-gui-wrapper__legend. Its rect spans the
//             WHOLE chart width (measured w2371 h99, centre x1246 y162) — so the
//             wrapper CENTRE IS A POINT OVER THE CHART, never a safe click.
//   collapse: CSSOM carries `.closed-<hash>.sourcesWrapper-<hash>` and
//             `.closed-<hash> .toggler-<hash> .counter-<hash> {display:flex}`, so
//             the "closed" class token IS this build's collapse signal — and the
//             thing to CLICK to expand is the toggler BUTTON (measured w29 h21 at
//             x80 y198, aria-label "Hide indicators legend"), inside
//             div.togglerWrapper-<hash>. Its `counter-<hash>` span holds the
//             study COUNT ("3") and is display:none while expanded — but its text
//             still rides in every ancestor's textContent, which is what made a
//             bare text scan report "3" as a legend row.
//   rows    : div.item-<hash>.study-<hash>[role="toolbar"], min-height 24, direct
//             children of div.sources-<hash>. Each holds
//             div.titlesWrapper-<hash> (the study SHORTTITLE — "NQ Odds",
//             "InsideNite", "Vol"), div.buttonsWrapper-<hash>[data-name="actions"]
//             (the control strip, width 0 until hovered) and
//             div.valuesWrapper-<hash> (the live values — "287∅"). A HIDDEN
//             div.item-<hash>.last-<hash> sibling carries
//             span.collapsedSourcesCounter-<hash>.
//   controls: BUTTON.button-<hash> with aria-labels Hide / "Show interval
//             settings" (hidden) / Settings / Remove / More, w28, inside
//             div.buttonsWrapper-<hash>[data-name="actions"]. They are laid out
//             PERMANENTLY and gated by CSS (`pointer-events:none; opacity:0`)
//             until the row is REALLY hovered — h24 gated, h22 revealed. Their x
//             positions are layout-dependent (measured x133/161/217/245 in one
//             window arrangement, x245 for More in another), which is why the
//             route re-measures rather than remembering coordinates.
//
// THE ROW TEXT IS THE SHORTTITLE, NOT THE SCRIPT NAME. Live proof: the row for
// "[L.G.C. Trades] NQ Odds Panel" reads "NQ Odds"; "[L.G.C. Trades] Inside Night
// Flag" reads "InsideNite". So a name-only matcher CANNOT match, and round 1's
// first live run failed at `legend_row` for exactly that reason. The study scan
// (B1) therefore resolves the SHORTTITLE off the chart API
// (getStudyById(id)._study.metaInfo → shortDescription, live-confirmed) and hands
// it to the row matcher as a first-class wanted string alongside name/title.
//
// Row resolution is anchored (item-/study-/role=toolbar + titlesWrapper) rather
// than text-scanned, and the broad text tier — kept only for a build without
// those anchors — now discards any candidate that CONTAINS another candidate, so
// concatenated parents ("3", "Vol287∅NQ OddsInsideNite") can never be offered as
// rows again. Every step still reports what it actually saw instead of guessing,
// mirroring the native flow's `menu_items` honesty path.
//
// VERIFIED LIVE 2026-08-11 (round 2) — kept OUT of the primary route this round on
// purpose (no re-architecture), but no longer merely "observed": the OVERLAY
// editor's own title-caret menu on this build carries the FULL script menu —
// Save script / Make a copy… / Rename… / Version history… / Move script to
// bottom / Create new (Indicator, Strategy, Library, Built-in…) / "Open script…
// Ctrl+O". The DOCKED tab caret does not. That makes it the candidate FUTURE
// primary route, but it was not exercised end to end on 2026-08-11, so this
// fallback ships the PROVEN legend route only.
export const LEGEND_CHROME_JS = `
  function tvmcpLegNorm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
  function tvmcpLegLower(s) { return tvmcpLegNorm(s).toLowerCase(); }
  function tvmcpLegVis(el) { return !!(el && el.offsetParent !== null); }
  // Centre point + size in VIEWPORT pixels — the coordinate space CDP
  // Input.dispatchMouseEvent takes. A zero-area rect is the signal that a
  // control is present in the DOM but not actually hit-testable, which is the
  // state a coordinate click must never be aimed at.
  function tvmcpLegRect(el) {
    if (!el || !el.getBoundingClientRect) return { w: 0, h: 0, x: 0, y: 0 };
    var r = el.getBoundingClientRect() || {};
    var w = r.width || 0, h = r.height || 0;
    return { w: Math.round(w), h: Math.round(h),
             x: Math.round((r.left || 0) + w / 2), y: Math.round((r.top || 0) + h / 2) };
  }
  // "Source code…" ships with a real U+2026 ellipsis on some builds and three
  // ASCII dots on others (both spellings observed in TV menus), and TV appends
  // hotkey hints to some rows. Both spellings are normalised away and the match
  // is on the LEADING phrase — equality against one spelling is how a menu
  // matcher dies on the next release.
  function tvmcpIsSourceCodeText(t) {
    var s = tvmcpLegLower(t).replace(/\\u2026/g, '...').replace(/\\.{2,}/g, ' ');
    return tvmcpLegNorm(s).indexOf('source code') === 0;
  }
  // Token-anchored "collapsed" test. TradingView hashes class SUFFIXES, so the
  // token STEM carries the meaning — and a bare substring test would read
  // "unclosed"/"disclosed"/"enclosed" as closed, the same failure class that let
  // "inactive-<hash>" register as ACTIVE (regression 2026-08-03).
  //
  // CONFIRMED LIVE 2026-08-11 from the CSSOM, not inferred: the running build
  // ships ".closed-<hash>.sourcesWrapper-<hash>" and
  // ".closed-<hash> .toggler-<hash> .counter-<hash> {display:flex}". The token is
  // real and this stem test is the right shape for it, and on this build it is the
  // ONLY collapse signal the route can act on. (There is no tvmcpLegVisibleRowCount
  // — an earlier comment here pointed at a function that was never written, review
  // round 3, F6. The row-count check lives in the ROUTE, at tryOpenScriptViaLegend
  // step B2's noRows, and per N-1 it cannot corroborate a collapse: on a
  // collapsed legend the degraded text tier still picks up the toggler's
  // counter-<hash> text, so row_count is normally >= 1. B2 therefore treats
  // zero-rows as a collapse signal ONLY when the toggler's own aria-label says
  // "Show …", which is the direction check that keeps it from collapsing an
  // already-expanded legend.)
  function tvmcpLegClosed(el) {
    if (!el) return false;
    var toks = String(el.className || '').split(/\\s+/);
    for (var i = 0; i < toks.length; i++) {
      var stem = toks[i].split('-')[0];
      if (/^(closed|isclosed|collapsed|iscollapsed)$/i.test(stem)) return true;
    }
    return false;
  }
  // The studies wrapper. Prefer a VISIBLE one; a collapsed wrapper is still
  // visible (it is the collapsed strip that must be clicked to expand), so the
  // fallback to the first match only covers a wrapper hidden for other reasons —
  // and the caller reports that rather than clicking into nothing.
  function tvmcpSourcesWrapper() {
    var ws = document.querySelectorAll('[class*="sourcesWrapper"]');
    for (var i = 0; i < ws.length; i++) if (tvmcpLegVis(ws[i])) return ws[i];
    return ws.length ? ws[0] : null;
  }
  // Wrapper COUNTS, reported so the caller can refuse on multi-pane ambiguity
  // (review 2026-08-11, A3-N1). In a MULTI-CHART layout every pane owns its own
  // sourcesWrapper, so "first visible document-wide" can resolve a DIFFERENT
  // pane than the ACTIVE chart whose studies were verified — and the row-level
  // ambiguity refusal cannot fire on rows it never enumerated. Ryan's primary
  // consumer is a 4-up layout, so this axis is the live one.
  function tvmcpSourcesWrapperCounts() {
    var ws = document.querySelectorAll('[class*="sourcesWrapper"]');
    var vis = 0;
    for (var i = 0; i < ws.length; i++) if (tvmcpLegVis(ws[i])) vis++;
    return { total: ws.length, visible: vis };
  }
  // The legend's EXPAND/COLLAPSE control. Live-measured: a BUTTON.toggler-<hash>
  // inside div.togglerWrapper-<hash>, aria-label "Hide indicators legend" (w29
  // h21). This is the element to click to expand — the wrapper's own centre is a
  // point over the middle of the chart (its rect spans the full chart width), so
  // clicking that would fire a trusted click at the live chart. That is the round-1
  // defect this function exists to remove.
  function tvmcpLegToggler(wrapper) {
    if (!wrapper || !wrapper.querySelectorAll) return null;
    var cands = wrapper.querySelectorAll('[class*="toggler"], button');
    var byClass = null, byLabel = null;
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      if (!tvmcpLegVis(el)) continue;
      var r = tvmcpLegRect(el);
      if (r.w <= 0 || r.h <= 0) continue;
      var toks = String(el.className || '').split(/\\s+/);
      for (var t = 0; t < toks.length; t++) {
        if (/^toggler$/i.test(toks[t].split('-')[0]) && !byClass) byClass = el;
      }
      var lab = tvmcpLegLower(el.getAttribute && el.getAttribute('aria-label'));
      if (lab && /indicators legend/.test(lab) && !byLabel) byLabel = el;
    }
    return byClass || byLabel || null;
  }
  function tvmcpIsMoreControl(el) {
    if (!el || !el.getAttribute) return false;
    var lab = tvmcpLegLower(el.getAttribute('aria-label') || el.getAttribute('data-tooltip') || el.getAttribute('title'));
    if (!lab) return false;
    // Anchored on the leading word: "More" is the measured label, and a bare
    // indexOf('more') would also match "Remove"'s tooltip text in other locales.
    return lab === 'more' || /^more( |$)/.test(lab);
  }
  function tvmcpMoreControlsIn(scope) {
    if (!scope || !scope.querySelectorAll) return [];
    var cands = scope.querySelectorAll('button, [role="button"], [aria-label], [data-name]');
    var out = [];
    for (var i = 0; i < cands.length; i++) {
      if (!tvmcpIsMoreControl(cands[i]) || !tvmcpLegVis(cands[i])) continue;
      var r = tvmcpLegRect(cands[i]);
      if (r.w <= 0 || r.h <= 0) continue;
      if (out.indexOf(cands[i]) === -1) out.push(cands[i]);
    }
    return out;
  }
  // Every visible control label inside a scope — pure diagnostics, so a
  // controls-not-revealed failure can say what the row actually held.
  function tvmcpControlLabelsIn(scope) {
    var out = [];
    if (!scope || !scope.querySelectorAll) return out;
    var cands = scope.querySelectorAll('button, [role="button"], [aria-label]');
    for (var i = 0; i < cands.length; i++) {
      if (!tvmcpLegVis(cands[i])) continue;
      var lab = tvmcpLegNorm(cands[i].getAttribute && (cands[i].getAttribute('aria-label') || cands[i].getAttribute('data-tooltip')));
      if (lab && out.indexOf(lab) === -1) out.push(lab);
    }
    return out;
  }
  // The control strip can live ABOVE the node whose text matched the study name,
  // so the search walks UP from the match towards the wrapper. It REFUSES on
  // more than one candidate at a level rather than picking one of two studies'
  // More buttons: this coordinate is handed to a TRUSTED click, and a mis-aimed
  // trusted click lands on the live chart.
  function tvmcpFindMoreNear(el, wrapper) {
    var node = el;
    while (node) {
      var hits = tvmcpMoreControlsIn(node);
      if (hits.length === 1) return { more: hits[0], scope: node };
      if (hits.length > 1) return { error: 'ambiguous', count: hits.length, scope: node };
      if (node === wrapper) break;
      node = node.parentElement;
    }
    return { error: 'absent' };
  }
  // Synthetic pointer-event dispatch. RETAINED, but DEMOTED (round 2, second
  // pass): it does NOT reveal the control strip and never did. Dispatched events
  // cannot set CSS :hover, which is the only thing that un-gates the strip's
  // pointer-events:none / opacity:0 — the real reveal is the CDP-trusted pointer
  // move in revealRowControls. This is kept because a build that mounts the strip
  // on a JS pointer handler would still be served by it, and because it is
  // harmless: nothing downstream trusts it, the hit-test is the gate, and
  // the 'hovered' field is reported so a future investigator sees what was fired.
  // PointerEvent is preferred when the build exposes it; MouseEvent and a bare
  // Event are the degradations.
  function tvmcpHoverRow(el) {
    var types = ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove'];
    var fired = [];
    for (var i = 0; i < types.length; i++) {
      try {
        var ev = null;
        // PointerEvent FIRST (review 2026-08-11, F14): the comment above promises
        // it, and a listener bound to a pointer* type can read pointerId/
        // pointerType off a real PointerEvent that a MouseEvent does not carry.
        // MouseEvent then a bare Event are the degradations, in that order.
        try { ev = new PointerEvent(types[i], { bubbles: true, cancelable: true }); }
        catch (e0) {
          try { ev = new MouseEvent(types[i], { bubbles: true, cancelable: true }); }
          catch (e1) { try { ev = new Event(types[i], { bubbles: true }); } catch (e2) { ev = null; } }
        }
        if (!ev) continue;
        el.dispatchEvent(ev);
        fired.push(types[i]);
      } catch (e3) { /* reveal is best-effort; the More-button check is the gate */ }
    }
    return fired;
  }
  // The per-row TITLE node. Live-measured: div.titlesWrapper-<hash> holds the
  // study SHORTTITLE alone, while the row's own textContent also swallows
  // div.valuesWrapper-<hash> ("Vol" + "287∅" = "Vol287∅"). Matching against the
  // title node is what lets an EXACT match work at all on a row that shows values.
  function tvmcpLegRowTitleEl(el) {
    if (!el || !el.querySelector) return null;
    var sels = ['[class*="titlesWrapper"]', '[class*="titleWrapper"]', '[class*="mainTitle"]', '[class*="title"]'];
    for (var i = 0; i < sels.length; i++) {
      var hit = el.querySelector(sels[i]);
      if (hit && tvmcpLegVis(hit) && tvmcpLegNorm(hit.textContent)) return hit;
    }
    return null;
  }
  // Is this control ACTUALLY actionable right now, as opposed to merely laid out?
  // (Live-measured 2026-08-11 round 2, second pass.) tvmcpLegVis answers
  // "does it have a box" — and for the row control strip that is ALWAYS true, so it
  // cannot answer "is it revealed". The strip is never unmounted; it sits at
  // opacity:0 / pointer-events:none until the row is really hovered.
  function tvmcpLegInteractive(el) {
    if (!el) return false;
    try {
      var s = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (!s) return true;
      if (s.pointerEvents === 'none') return false;
      if (parseFloat(s.opacity || '1') === 0) return false;
      return true;
    } catch (e) { return true; }
  }
  // ── SUSTAINED REAL HOVER: the row's hover ANCHOR ─────────────────────────────
  //
  // THE ROUND-2 CORRECTION, measured live 2026-08-11 (second pass). The earlier
  // claim that "hover reveal works from SYNTHETIC pointer events" was a
  // MISREADING and is now retracted: the control strip is never unmounted, so a
  // rect-based probe reports Hide | Settings | Remove | More whether or not
  // anything is hovered, which is what made synthetic dispatch look like it
  // worked. It does not. Dispatched events do not set CSS :hover, so the button
  // stays pointer-events:none / opacity:0 and document.elementFromPoint at its
  // centre answers the chart CANVAS underneath — the exact live failure
  // (step_failed 'legend_controls', at_point CANVAS "Chart for CME_MINI:NQ1!").
  // Only a CDP-TRUSTED Input.dispatchMouseEvent 'mouseMoved' sets :hover. Proof
  // from the same run: with the real pointer parked off the legend the More button
  // read pointer-events:none / opacity:0; with the real pointer on the row TITLE
  // the SAME button read pointer-events:auto / opacity:1 (and its height changed
  // 24 → 22, so the rect must be re-measured under the real hover, not reused).
  //
  // THE ROW'S OWN CENTRE IS NOT A HOVER TARGET — this is the same defect class as
  // the wrapper centre, one level down. The row div is itself pointer-events:none
  // and its rect spans the whole chart width (measured w1089, centre x605), so a
  // move there lands on the chart canvas and reveals nothing (measured: the :hover
  // chain at the row centre ended chart-gui-wrapper -> CANVAS). The hoverable
  // surface is the row's INTERACTIVE DESCENDANTS — the title cluster on the left
  // (measured: a move to the title's centre put :hover on
  // sources → item → noWrapWrapper → titlesWrapper → titleWrapper → title).
  //
  // So the anchor is chosen by HIT-TEST, never by arithmetic on the row's rect:
  // a candidate is accepted only when document.elementFromPoint at its centre
  // lands inside the row.
  function tvmcpLegRowHoverAnchor(row) {
    if (!row) return { ok: false, reason: 'the matched legend row is gone from the page', tried: [] };
    var cands = [], i;
    var te = tvmcpLegRowTitleEl(row);
    if (te) cands.push(te);
    if (row.querySelectorAll) {
      var kids = row.querySelectorAll(
        '[class*="titlesWrapper"], [class*="titleWrapper"], [class*="noWrapWrapper"], [class*="mainTitle"], [class*="title"]');
      for (i = 0; i < kids.length && cands.length < 10; i++) if (cands.indexOf(kids[i]) === -1) cands.push(kids[i]);
    }
    var tried = [];
    for (i = 0; i < cands.length; i++) {
      var r = tvmcpLegRect(cands[i]);
      if (r.w <= 0 || r.h <= 0) continue;
      var at = null;
      try { at = document.elementFromPoint ? document.elementFromPoint(r.x, r.y) : null; } catch (e) { at = null; }
      tried.push({ x: r.x, y: r.y, at: at ? (at.tagName + '.' + String(at.className || '').substring(0, 40)) : null });
      if (at && (at === row || (row.contains && row.contains(at)))) {
        return { ok: true, x: r.x, y: r.y, anchor: tvmcpLegDescribe(cands[i]), tried: tried };
      }
    }
    return { ok: false, tried: tried,
             reason: 'no hit-testable point could be found INSIDE the matched legend row (' + cands.length
               + ' candidate title nodes tried). The row div is pointer-events:none and its rect spans the whole chart width, so its centre is a point over the chart — there is no arithmetic fallback, and without a real hover the row\\'s control strip stays pointer-events:none/opacity:0.' };
  }
  // Row DESCRIPTORS, tiered. Tier 1 is the LIVE-MEASURED anchor set (2026-08-11):
  // div.item-<hash>.study-<hash>[role="toolbar"] direct-ish children of
  // div.sources-<hash>, plus the legacy data-name/class stems kept for builds that
  // ship them. Tier 2 — every visible text-bearing node — survives only as the
  // no-anchor degradation, and it now discards any candidate that CONTAINS another
  // candidate: the concatenated parents that tier produced on the live DOM ("3"
  // from the hidden counter span, "Vol287∅NQ OddsInsideNite" from the sources
  // container) are exactly what a trusted click must never be aimed at.
  //
  // Each descriptor carries { el, title, text }: "title" is the shorttitle-bearing
  // node's text when there is one, "text" the row's full normalized textContent.
  function tvmcpLegendRows(wrapper) {
    var anchored = tvmcpLegAnchoredRows(wrapper);
    if (anchored.length) return tvmcpLegDropContainers(anchored);
    if (!wrapper) return [];
    var out = [], i;
    var all = wrapper.querySelectorAll('div, span, tr');
    for (i = 0; i < all.length; i++) {
      if (!tvmcpLegVis(all[i])) continue;
      if (!tvmcpLegNorm(all[i].textContent)) continue;
      var te = tvmcpLegRowTitleEl(all[i]);
      out.push({ el: all[i], title: te ? tvmcpLegNorm(te.textContent) : tvmcpLegNorm(all[i].textContent),
                 text: tvmcpLegNorm(all[i].textContent) });
    }
    return tvmcpLegDropContainers(out);
  }
  // TIER 1 alone, exposed separately: a count of ANCHORED study rows distinguishes
  // "the legend is collapsed / empty" (0 anchored rows, and none to be had) from
  // "the anchors drifted" (0 anchored rows but the degraded tier still finds text).
  // The route reports both, so a future drift is diagnosable from one round-trip
  // instead of being silently absorbed by the fallback tier.
  function tvmcpLegAnchoredRows(wrapper) {
    if (!wrapper) return [];
    var out = [], i;
    var anchors = wrapper.querySelectorAll(
      '[role="toolbar"], [data-name="legend-source-item"], [class*="sourceItem"], [class*="sourcesItem"], [class*="item-"]');
    for (i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      if (!tvmcpLegVis(a)) continue;
      var r = tvmcpLegRect(a);
      if (r.w <= 0 || r.h <= 0) continue;
      // An anchor must look like a STUDY row: either TV marks it role=toolbar /
      // study-<hash>, or it carries a title node. This is what keeps the hidden
      // "item- last-" collapsed-counter row and unrelated "item-<otherhash>"
      // chrome (400 of them document-wide, live-counted) out of the row set.
      var role = tvmcpLegLower(a.getAttribute && a.getAttribute('role'));
      var isStudy = false, toks = String(a.className || '').split(/\\s+/);
      for (var t = 0; t < toks.length; t++) if (/^(study|source|sourceitem|sourcesitem)$/i.test(toks[t].split('-')[0])) isStudy = true;
      var titleEl = tvmcpLegRowTitleEl(a);
      if (role !== 'toolbar' && !isStudy && !titleEl) continue;
      if (!tvmcpLegNorm(a.textContent)) continue;
      out.push({ el: a, title: titleEl ? tvmcpLegNorm(titleEl.textContent) : tvmcpLegNorm(a.textContent),
                 text: tvmcpLegNorm(a.textContent) });
    }
    return tvmcpLegDropContainers(out);
  }
  // Deepest-node discipline applied at COLLECTION time: a candidate that contains
  // another candidate is a container, not a row. Applied before matching so a
  // concatenated parent can never even be scored, let alone reported as a row text.
  function tvmcpLegDropContainers(rows) {
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var isContainer = false;
      for (var j = 0; j < rows.length; j++) {
        if (i === j) continue;
        if (rows[i].el !== rows[j].el && rows[i].el.contains && rows[i].el.contains(rows[j].el)) { isContainer = true; break; }
      }
      if (!isContainer) out.push(rows[i]);
    }
    return out.length ? out : rows;
  }
  // Several matches nested inside ONE another are the same row seen at different
  // depths (the broad second tier guarantees this) — the deepest is the row.
  // Matches that are NOT in one ancestor chain are genuinely different rows and
  // must refuse.
  function tvmcpDeepestInChain(list) {
    if (!list || list.length === 0) return null;
    var deepest = list[0];
    for (var i = 1; i < list.length; i++) {
      if (list[i].contains && list[i].contains(deepest)) continue;
      if (deepest.contains && deepest.contains(list[i])) { deepest = list[i]; continue; }
      return null;
    }
    return deepest;
  }
  // Name matching mirrors resolveSavedScript's discipline exactly: EXACT first; a
  // unique substring ONLY when the caller did not demand exact. Ambiguity refuses
  // — never "the first row that contains it".
  //
  // "names" carries every wanted string: the script NAME, its title, and — the
  // 2026-08-11 live fix — the study SHORTTITLE, which is what the legend actually
  // renders ("NQ Odds" for "[L.G.C. Trades] NQ Odds Panel"). All three are
  // co-equal, and the EXACT tier runs across ALL of them (and across both the
  // row's TITLE text and its FULL text) before any substring test — interleaving
  // them lets a substring hit downgrade a certain match to a fuzzy one, and with
  // both an "nq odds" and an "insidenite" row present, substring-first on a short
  // wanted string is how the wrong row gets clicked.
  function tvmcpMatchLegendRow(rows, names, exactOnly) {
    var wanted = [], i, j;
    for (i = 0; i < names.length; i++) { var w = tvmcpLegLower(names[i]); if (w) wanted.push(w); }
    var texts = [], exact = [], subs = [];
    for (i = 0; i < rows.length; i++) {
      // Descriptors {el,title,text} from tvmcpLegendRows; a bare element is still
      // accepted so the helper stays usable against a raw node list.
      var row = rows[i], el = row && row.el ? row.el : row;
      if (!el) continue;
      var full = tvmcpLegLower(row && row.text !== undefined ? row.text : el.textContent);
      var title = tvmcpLegLower(row && row.title !== undefined ? row.title : full);
      if (!full && !title) continue;
      // The reported row text is the TITLE (the shorttitle the legend shows), which
      // is the string an operator needs to see to fix a name mismatch. The full
      // text is only reported when there is no title node.
      var shown = title || full;
      if (shown.length < 120 && texts.indexOf(shown) === -1) texts.push(shown);
      var isExact = false, isSub = false;
      for (j = 0; j < wanted.length; j++) if (title === wanted[j] || full === wanted[j]) { isExact = true; break; }
      if (!isExact && !exactOnly) {
        for (j = 0; j < wanted.length; j++) {
          if (title.indexOf(wanted[j]) !== -1 || full.indexOf(wanted[j]) !== -1) { isSub = true; break; }
        }
      }
      if (isExact) { if (exact.indexOf(el) === -1) exact.push(el); }
      else if (isSub) { if (subs.indexOf(el) === -1) subs.push(el); }
    }
    var pool = exact.length ? exact : subs;
    var kind = exact.length ? 'exact' : 'substring';
    if (pool.length === 0) return { row: null, match_type: null, row_texts: texts, reason: 'no_match' };
    var pick = tvmcpDeepestInChain(pool);
    if (!pick) return { row: null, match_type: null, row_texts: texts, reason: 'ambiguous', candidates: pool.length };
    return { row: pick, match_type: kind, row_texts: texts };
  }
  // ── A3-N2: HIT-TEST a coordinate before any trusted click ────────────────────
  // document.elementFromPoint is already the technique this file uses on the
  // native dialog-row path ("at_point"). Every legend coordinate is now checked
  // with it: a rect with non-zero area proves nothing about whether the point is
  // on-screen, un-occluded, or still over the intended control — a row scrolled
  // inside a clipped legend, or a control under an overlapping panel, keeps
  // offsetParent !== null and a non-zero rect, and the click then lands on the live
  // chart. The check is STRICT: the point must resolve to the intended element or
  // one of its DESCENDANTS (an ancestor answering means the control itself is not
  // hit-testable there).
  function tvmcpLegDescribe(el) {
    if (!el) return null;
    return { tag: el.tagName || null, cls: String(el.className || '').substring(0, 90),
             aria: (el.getAttribute && el.getAttribute('aria-label')) || null,
             role: (el.getAttribute && el.getAttribute('role')) || null,
             text: tvmcpLegNorm(el.textContent).substring(0, 60) };
  }
  // WHAT is in the way. Classifying the occluder is what turns "the hit-test
  // failed" into an actionable remedy, and the Pine editor is the occluder worth
  // naming: a MAXIMISED overlay dialog does cover the legend (measured live
  // 2026-08-11: editorBaseLayoutContainer-dialog at l16 t50 w2544 h1304 over a
  // 2560x1354 viewport), and a coordinate click there lands inside a live Monaco
  // buffer.
  //
  // It is NOT a property of "an overlay is open", though — measured the same day
  // with the dialog at l1282 t50 w1278 h1304 (right half only), the legend was
  // fully reachable and the route succeeded repeatedly with an overlay up. So
  // nothing here PREDICTS occlusion from host state; this classifies what the
  // hit-test actually found underneath the point.
  function tvmcpLegOccluder(at) {
    var node = at;
    while (node) {
      var cn = String(node.className || '');
      if (/monaco-editor|pine-editor|editorBaseLayoutContainer/.test(cn)) {
        return { kind: 'pine_editor', cls: cn.substring(0, 90),
                 host: /dialog/.test(cn) ? 'overlay' : (/bottom/.test(cn) ? 'docked' : null) };
      }
      if (node.getAttribute && tvmcpLegLower(node.getAttribute('role')) === 'dialog') {
        return { kind: 'dialog', cls: cn.substring(0, 90), host: null };
      }
      node = node.parentElement;
    }
    return null;
  }
  function tvmcpLegHitTest(x, y, el) {
    if (!el) return { ok: false, reason: 'the intended control could not be re-resolved in the page at click time', at_point: null };
    var at = null;
    try { at = document.elementFromPoint ? document.elementFromPoint(x, y) : null; } catch (e) { at = null; }
    if (!at) return { ok: false, reason: 'document.elementFromPoint(' + x + ',' + y + ') resolved to nothing — the coordinate is off-viewport or the point is not hit-testable', at_point: null };
    var ok = at === el || (el.contains && el.contains(at));
    var occ = ok ? null : tvmcpLegOccluder(at);
    return { ok: ok, at_point: tvmcpLegDescribe(at), intended: tvmcpLegDescribe(el),
             occluder: occ,
             reason: ok ? null
               : occ && occ.kind === 'pine_editor'
                 ? 'the coordinate is COVERED BY A PINE EDITOR' + (occ.host ? ' (' + occ.host + ' host)' : '') + ' — the click would have landed inside the editor, not on the legend'
                 : 'the coordinate resolves to a DIFFERENT element than the intended control (occluded, scrolled out of a clipped container, or re-rendered since it was measured)' };
  }
`;

/**
 * In-page probe: is the target script's study on the ACTIVE chart?
 * Exported as a builder so the matcher is unit-testable against a stubbed
 * TradingViewApi (the house pattern — see openScriptMenuJs).
 */
export function legendStudyScanJs({ name, title, exact = false } = {}) {
  const names = JSON.stringify([name, title].filter(Boolean));
  return `
    (function() {
      ${LEGEND_CHROME_JS}
      var wanted = ${names};
      var exactOnly = ${JSON.stringify(!!exact)};
      // Both in-repo accessors, in order: the documented activeChart() and the
      // widget-value form src/core/chart.js uses. Neither is assumed present.
      var chart = null, how = null;
      try { if (window.TradingViewApi && window.TradingViewApi.activeChart) { chart = window.TradingViewApi.activeChart(); how = 'activeChart'; } } catch (e) {}
      if (!chart) {
        try { chart = window.TradingViewApi._activeChartWidgetWV.value(); how = 'activeChartWidgetWV'; } catch (e2) {}
      }
      if (!chart || !chart.getAllStudies) {
        return { ok: false, present: null, reason: 'the active chart could not be resolved (TradingViewApi.activeChart() and _activeChartWidgetWV.value() both failed, or the result exposes no getAllStudies())' };
      }
      var studies = [];
      try { studies = chart.getAllStudies() || []; } catch (e3) {
        return { ok: false, present: null, reason: 'getAllStudies() threw: ' + (e3 && e3.message) };
      }
      var seen = [], hitsExact = [], hitsSub = [], i, j, w;
      for (i = 0; i < studies.length; i++) {
        var nm = tvmcpLegNorm(studies[i].name || studies[i].title || '');
        if (nm && seen.indexOf(nm) === -1) seen.push(nm);
        var low = nm.toLowerCase();
        // EXACT first across ALL wanted strings, then substring — interleaving
        // them lets a substring hit on the NAME short-circuit an exact hit on the
        // TITLE and downgrade a certain match to a fuzzy one.
        var isExact = false, isSub = false;
        for (j = 0; j < wanted.length; j++) { w = tvmcpLegLower(wanted[j]); if (w && low === w) { isExact = true; break; } }
        if (!isExact && !exactOnly) {
          for (j = 0; j < wanted.length; j++) { w = tvmcpLegLower(wanted[j]); if (w && low.indexOf(w) !== -1) { isSub = true; break; } }
        }
        if (isExact) hitsExact.push(studies[i]);
        else if (isSub) hitsSub.push(studies[i]);
      }
      // SHORTTITLE resolution (live-confirmed 2026-08-11). The legend renders the
      // study's SHORTTITLE, not its script name, so the row matcher cannot work
      // without this. The accessor chain is chart.getStudyById(id) →
      // ._study.metaInfo (a function on some builds, a plain object on others) →
      // .shortDescription. Live values on the probe chart: "NQ Odds" for
      // "[L.G.C. Trades] NQ Odds Panel", "InsideNite" for "… Inside Night Flag",
      // "Vol" for "Volume". Every hop is guarded — a build that moves metaInfo
      // must degrade to "no shorttitle", not throw, because the name/title tiers
      // still work on a legend whose row text happens to be the full name.
      function tvmcpShortTitle(id) {
        try {
          var st = chart.getStudyById ? chart.getStudyById(id) : null;
          var inner = st && st._study;
          if (!inner) return null;
          var mi = typeof inner.metaInfo === 'function' ? inner.metaInfo() : inner.metaInfo;
          if (!mi) return null;
          return tvmcpLegNorm(mi.shortDescription || '') || null;
        } catch (eS) { return null; }
      }
      var pool = hitsExact.length ? hitsExact : hitsSub;
      var kind = hitsExact.length ? 'exact' : 'substring';
      if (pool.length > 1) {
        return { ok: false, present: true, ambiguous: true, studies_seen: seen, api: how,
                 reason: pool.length + ' studies on the active chart match this name (' + kind + ') — which legend row to drive is genuinely ambiguous. Remove the duplicate, or pass the exact unique name.' };
      }
      if (pool.length === 0) return { ok: false, present: false, studies_seen: seen, api: how };
      return { ok: true, present: true, api: how,
               study_id: pool[0].id || null,
               study_name: tvmcpLegNorm(pool[0].name || pool[0].title || ''),
               // The string the LEGEND actually shows for this study (may be null
               // on a build that moved metaInfo — the caller falls back to
               // name/title matching and says so).
               short_title: tvmcpShortTitle(pool[0].id),
               match_type: kind, studies_seen: seen };
    })()
  `;
}

/**
 * In-page probe: the legend's studies wrapper, whether it is COLLAPSED, and the
 * TOGGLER control that expands it.
 *
 * `toggler` is what the route clicks — NOT the wrapper's centre. Live-measured
 * 2026-08-11: the wrapper's rect spans the whole chart width (w2371, centre
 * x1246), so its centre is a point over the chart. Round 1 aimed a trusted click
 * there.
 */
export function legendWrapperJs() {
  return `
    (function() {
      ${LEGEND_CHROME_JS}
      var w = tvmcpSourcesWrapper();
      if (!w) return { wrapper_found: false };
      var counts = tvmcpSourcesWrapperCounts();
      var tog = tvmcpLegToggler(w);
      var rows = tvmcpLegendRows(w);
      return { wrapper_found: true, closed: tvmcpLegClosed(w), visible: tvmcpLegVis(w),
               class_name: String(w.className || '').substring(0, 160),
               rect: tvmcpLegRect(w), row_count: rows.length,
               // ANCHORED rows only (the live-measured tier). 0 anchored rows with a
               // non-zero row_count means the anchors drifted and the degraded text
               // tier is carrying the route — worth knowing before the next drift
               // investigation starts from scratch.
               anchored_row_count: tvmcpLegAnchoredRows(w).length,
               // The row texts the wrapper is showing RIGHT NOW (titles, so the
               // shorttitles) — reported here as well as from the row scan so a
               // collapse misdiagnosis is visible in one round-trip.
               row_titles: rows.map(function(r) { return r.title; }).slice(0, 12),
               toggler_found: !!tog,
               toggler_rect: tog ? tvmcpLegRect(tog) : null,
               toggler_label: tog && tog.getAttribute ? tog.getAttribute('aria-label') : null,
               // A3-N1: the wrapper is resolved first-visible DOCUMENT-WIDE, so the
               // caller needs the count to refuse a multi-pane layout instead of
               // driving whichever pane happened to come first in DOM order.
               wrapper_count: counts.total, visible_wrapper_count: counts.visible };
    })()
  `;
}

/**
 * In-page step: resolve the study's legend ROW, HOVER it to reveal the control
 * strip, and measure the "More" control. Row resolution, hover and measurement
 * happen in ONE evaluation deliberately: the reveal is hover-state-dependent, so
 * a separate round-trip to measure could read a row whose controls have already
 * un-hovered.
 */
export function legendRowScanJs({ name, title, shortTitle = null, exact = false, hover = true } = {}) {
  // shortTitle is CO-EQUAL with name/title (2026-08-11 live fix): the legend
  // renders the study's shorttitle, so on this build it is usually the ONLY
  // wanted string that can match a row at all.
  const names = JSON.stringify([name, title, shortTitle].filter(Boolean));
  return `
    (function() {
      ${LEGEND_CHROME_JS}
      var w = tvmcpSourcesWrapper();
      if (!w) return { wrapper_found: false, row_found: false, row_texts: [] };
      var m = tvmcpMatchLegendRow(tvmcpLegendRows(w), ${names}, ${JSON.stringify(!!exact)});
      if (!m.row) {
        return { wrapper_found: true, row_found: false, row_texts: m.row_texts,
                 // The strings that were looked FOR, next to the strings the legend
                 // actually shows: without both, a shorttitle mismatch reads as "the
                 // study is not there" (the round-1 live failure).
                 wanted: ${names},
                 match_reason: m.reason, candidates: m.candidates || 0 };
      }
      var hovered = ${JSON.stringify(!!hover)} ? tvmcpHoverRow(m.row) : [];
      var found = tvmcpFindMoreNear(m.row, w);
      var scope = found.scope || m.row;
      var out = { wrapper_found: true, row_found: true, match_type: m.match_type,
                  row_texts: m.row_texts, hovered: hovered,
                  row_rect: tvmcpLegRect(m.row),
                  controls_seen: tvmcpControlLabelsIn(scope) };
      if (found.more) {
        out.more = tvmcpLegRect(found.more);
        // REVEALED, not merely laid out (round-2 second-pass correction). The strip
        // always has a box; only a REAL pointer makes it clickable. Reporting this
        // is what turns "controls_seen listed More but the click refused" into a
        // one-look diagnosis.
        out.more_interactive = tvmcpLegInteractive(found.more);
        return out;
      }
      out.more = null;
      out.more_error = found.error;
      if (found.error === 'ambiguous') out.more_candidates = found.count;
      return out;
    })()
  `;
}

/**
 * In-page probe: a HIT-TESTED point inside the matched legend row that the REAL
 * pointer can be parked on to hold the row's control strip revealed
 * (2026-08-11 round 2, second pass — see tvmcpLegRowHoverAnchor).
 *
 * This exists because the two obvious coordinates are both wrong: the row's own
 * centre is a point over the chart (the row is pointer-events:none and its rect
 * spans the full chart width), and the More button's centre is not hit-testable
 * UNTIL the hover has already happened. The anchor is the row's title cluster,
 * accepted only when document.elementFromPoint lands inside the row.
 */
export function legendRowHoverPointJs({ name, title, shortTitle = null, exact = false } = {}) {
  const names = JSON.stringify([name, title, shortTitle].filter(Boolean));
  return `
    (function() {
      ${LEGEND_CHROME_JS}
      var w = tvmcpSourcesWrapper();
      if (!w) return { ok: false, reason: 'the sources wrapper is gone from the page', tried: [] };
      var m = tvmcpMatchLegendRow(tvmcpLegendRows(w), ${names}, ${JSON.stringify(!!exact)});
      if (!m.row) return { ok: false, tried: [],
        reason: 'the matched legend row no longer resolves (' + (m.reason || 'unknown') + ')' };
      return tvmcpLegRowHoverAnchor(m.row);
    })()
  `;
}

/**
 * In-page step: scan every VISIBLE menu for the "Source code…" item. Reports the
 * item texts it actually saw on a miss — the same honesty contract as the native
 * flow's menu_items failure, and the reason the 3.3.0.7992 UX change was
 * diagnosable at all.
 */
export function legendMenuScanJs() {
  return `
    (function() {
      ${LEGEND_CHROME_JS}
      var containers = document.querySelectorAll('[role="menu"], [class*="menuWrap"], [class*="menuBox"], [class*="dropdown"], [class*="popup"]');
      var seen = [], hit = null, menuOpen = false, hits = [];
      for (var c = 0; c < containers.length; c++) {
        if (!tvmcpLegVis(containers[c])) continue;
        // MENU-SHAPED test (review 2026-08-11, F18). The container list includes
        // generic dropdown/popup class stems, and the item list includes generic
        // "item-"/"row-" stems, so ANY visible text-bearing chrome could otherwise
        // report menu_open:true — and menu_open is what distinguishes "the menu
        // never populated (OS-occluded tab)" from "a menu rendered without a
        // Source-code row". Only a container that is itself role="menu", or that
        // yielded at least one role="menuitem", counts as an open MENU.
        var croleRaw = containers[c].getAttribute ? containers[c].getAttribute('role') : null;
        var isMenuRole = tvmcpLegLower(croleRaw) === 'menu';
        var sawMenuItem = false, sawAnyItem = false;
        var items = containers[c].querySelectorAll('[role="menuitem"], [class*="item-"], [class*="row-"]');
        for (var i = 0; i < items.length; i++) {
          if (!tvmcpLegVis(items[i])) continue;
          var t = tvmcpLegNorm(items[i].textContent);
          if (!t || t.length > 80) continue;
          sawAnyItem = true;
          var iroleRaw = items[i].getAttribute ? items[i].getAttribute('role') : null;
          if (tvmcpLegLower(iroleRaw) === 'menuitem') sawMenuItem = true;
          if (seen.indexOf(t) === -1) seen.push(t);
          if (!tvmcpIsSourceCodeText(t)) continue;
          var r = tvmcpLegRect(items[i]);
          if (r.w <= 0 || r.h <= 0) continue;
          // AMBIGUITY (review 2026-08-11, F3). Every other coordinate in this route
          // refuses on ambiguity; the MENU ITEM is the one that opens a script, so
          // it must too. Nested/duplicate DOM for the SAME item is not ambiguity —
          // the item list mixes role=menuitem rows with generic item-/row- stems, so
          // one visible row can legitimately yield two candidates in an ancestor
          // chain. Genuinely UNRELATED matches (two menus open, or two Source-code
          // rows) are what refuse.
          var cand = { text: t, x: r.x, y: r.y, w: r.w, h: r.h, el: items[i] };
          var merged = false;
          for (var h = 0; h < hits.length; h++) {
            var a = hits[h].el, b = items[i];
            if (a === b || (a.contains && a.contains(b)) || (b.contains && b.contains(a))) {
              // Keep the DEEPEST node of the chain — the same discipline the row
              // matcher uses; it is the one whose rect is the actual row.
              if (b.contains && b.contains(a)) { /* a is deeper — keep it */ } else { hits[h] = cand; }
              merged = true; break;
            }
          }
          if (!merged) hits.push(cand);
        }
        if (sawAnyItem && (sawMenuItem || isMenuRole)) menuOpen = true;
      }
      if (hits.length === 1) hit = { text: hits[0].text, x: hits[0].x, y: hits[0].y, w: hits[0].w, h: hits[0].h };
      var out = { menu_open: menuOpen, found: !!hit, item: hit, items_seen: seen.slice(0, 20) };
      if (hits.length > 1) {
        out.ambiguous = true;
        out.source_code_candidates = hits.length;
        out.candidate_texts = hits.map(function(c) { return c.text; }).slice(0, 6);
      }
      return out;
    })()
  `;
}

/**
 * In-page step: HIT-TEST a coordinate against the control it is meant to hit,
 * immediately before the trusted click goes out (review 2026-08-11, A3-N2).
 *
 * The intended control is RE-RESOLVED in the page rather than passed as a DOM
 * reference (only JSON crosses CDP), which makes this a freshness check as well
 * as an occlusion check: a legend that re-rendered, scrolled or collapsed since
 * the coordinate was measured fails here instead of sending a trusted click at a
 * remembered point. `expect` is the control class:
 *   'legend_toggler'   — the legend expand/collapse button
 *   'legend_more'      — the matched row's "More" button
 *   'menu_source_code' — the "Source code…" menu item
 */
export function legendHitTestJs({ x, y, expect, name, title, shortTitle = null, exact = false } = {}) {
  const names = JSON.stringify([name, title, shortTitle].filter(Boolean));
  return `
    (function() {
      ${LEGEND_CHROME_JS}
      var expect = ${JSON.stringify(expect)};
      var x = ${JSON.stringify(x)}, y = ${JSON.stringify(y)};
      var el = null, resolve_error = null;
      if (expect === 'legend_toggler' || expect === 'legend_more') {
        var w = tvmcpSourcesWrapper();
        if (!w) resolve_error = 'the sources wrapper is gone from the page';
        else if (expect === 'legend_toggler') {
          el = tvmcpLegToggler(w);
          if (!el) resolve_error = 'the legend toggler control is gone from the page';
        } else {
          var m = tvmcpMatchLegendRow(tvmcpLegendRows(w), ${names}, ${JSON.stringify(!!exact)});
          if (!m.row) resolve_error = 'the matched legend row no longer resolves (' + (m.reason || 'unknown') + ')';
          else {
            var found = tvmcpFindMoreNear(m.row, w);
            if (found.more) el = found.more;
            else resolve_error = 'the row\\'s More control no longer resolves (' + (found.error || 'unknown') + ')';
          }
        }
      } else if (expect === 'menu_source_code') {
        var containers = document.querySelectorAll('[role="menu"], [class*="menuWrap"], [class*="menuBox"], [class*="dropdown"], [class*="popup"]');
        var cands = [];
        for (var c = 0; c < containers.length; c++) {
          if (!tvmcpLegVis(containers[c])) continue;
          var items = containers[c].querySelectorAll('[role="menuitem"], [class*="item-"], [class*="row-"]');
          for (var i = 0; i < items.length; i++) {
            if (!tvmcpLegVis(items[i])) continue;
            var t = tvmcpLegNorm(items[i].textContent);
            if (!t || t.length > 80 || !tvmcpIsSourceCodeText(t)) continue;
            var r = tvmcpLegRect(items[i]);
            if (r.w > 0 && r.h > 0) cands.push(items[i]);
          }
        }
        // Nested duplicates of ONE row collapse to the deepest; genuinely separate
        // candidates refuse (the F3 rule, applied at click time too).
        var pick = tvmcpDeepestInChain(cands);
        if (cands.length === 0) resolve_error = 'no "Source code…" item is visible any more (the menu closed?)';
        else if (!pick) resolve_error = cands.length + ' unrelated "Source code…" items are visible — ambiguous';
        else el = pick;
      } else {
        resolve_error = 'unknown expect="' + expect + '"';
      }
      if (!el) return { ok: false, reason: resolve_error, at_point: null, expect: expect };
      // The FRESH rect travels back so the caller can retry at a corrected
      // coordinate rather than at the stale one — and the caller CLICKS that
      // fresh centre, so that is the point that has to pass (review round 3, F8).
      // Hit-testing only the measured coordinate left a gap: an occluder covering
      // the fresh centre but not the tested point would have been clicked through.
      // The re-test happens in THIS evaluation, so no re-render can slip between.
      var fresh = tvmcpLegRect(el);
      var res = tvmcpLegHitTest(x, y, el);
      if (res.ok && fresh.w > 0 && fresh.h > 0 && (fresh.x !== x || fresh.y !== y)) {
        res = tvmcpLegHitTest(fresh.x, fresh.y, el);
      }
      res.expect = expect;
      res.rect = fresh;
      return res;
    })()
  `;
}

/**
 * In-page step: the save/replace confirmation-dialog scan, shared by the NATIVE
 * open flow and the legend fallback (review 2026-08-11, F7).
 *
 * ONE copy deliberately: a forked selector flow is how the `<h2>` drift went
 * unnoticed in scripts/pine_push.js. Clicking "Save" in this dialog would commit a
 * dirty buffer to the OLD linked script, so anything that looks like one is
 * cancelled and the caller fails CLOSED.
 *
 * `cancelled` is VERIFIED, not asserted (review round 3, A2-N4/F12): the press is
 * followed by a RE-SCAN in the same evaluation, and `cancelled:true` means the
 * prompt is actually gone. `cancel_clicked` reports the action taken and
 * `still_open` the state that survived it — the distinction became caller-visible
 * the moment legendFailureResult stopped dropping confirm_dialog_cancelled (F1).
 */
export function confirmDialogScanJs() {
  return `
    (function() {
      // ONE selector literal, shared by the initial scan and the post-press
      // re-scan. A second copy here would be the forked-selector drift class this
      // module exists to avoid (and the suite locks the count at exactly one).
      function tvmcpConfirmDialogEl() {
        var ds = document.querySelectorAll('[role="dialog"], [class*="dialog"], [class*="modal"]');
        for (var i = 0; i < ds.length; i++) {
          if (ds[i].offsetParent === null) continue;
          var t = ds[i].textContent || '';
          if (/save|replace|unsaved/i.test(t) && !ds[i].querySelector('.monaco-editor')) return ds[i];
        }
        return null;
      }
      var d = tvmcpConfirmDialogEl();
      if (!d) return null;
      var text = (d.textContent || '').substring(0, 150);
      var btns = d.querySelectorAll('button');
      for (var b = 0; b < btns.length; b++) {
        if (/^(cancel|no)$/i.test(btns[b].textContent.trim())) {
          btns[b].click();
          // The press is an ACTION, not an outcome. Re-scan and report what is
          // TRUE: a prompt that dismisses asynchronously reads as still_open
          // here, which is the conservative direction — the route fails closed on
          // confirm_dialog either way, and the caller is told to check rather
          // than reassured that a click did what it was aimed at.
          var after = tvmcpConfirmDialogEl();
          return { cancelled: !after, cancel_clicked: true, still_open: !!after, text: text };
        }
      }
      return { cancelled: false, cancel_clicked: false, still_open: true, text: text };
    })()
  `;
}

/**
 * Should openScript fall back to the legend route?
 *
 * Pure and exported so the trigger CONDITION is unit-testable — scope discipline
 * lives here. ONLY the 3.3.0.7992 dead-menu signature (`menu_items`) triggers
 * the fallback; every other native failure class keeps today's fail-closed
 * behaviour, because those failures mean something else went wrong and a second
 * click-driving flow would compound it.
 *
 * A caller that PINNED editor_host='docked' is also refused: the legend route
 * can only ever relink the OVERLAY host, so running it would satisfy the request
 * in a host the caller explicitly excluded.
 *
 * A pinned `target` is refused on the same grounds (review 2026-08-11, A2-N1):
 * hostSelector treats `target` and `editorHost` as CO-EQUAL host-selection axes,
 * so a target-pinned call is already a host choice — the host that links that
 * script today, typically the docked one. Silently relinking the OVERLAY instead
 * is the same substitution the editor_host refusal exists to prevent. An explicit
 * editor_host='overlay' alongside the target authorizes it and is allowed.
 */
export function legendFallbackDecision(native, opts = {}) {
  if (!native || native.relinked !== false) {
    return { fallback: false, skip_reason: 'the native Open flow did not fail' };
  }
  if (native.step_failed !== 'menu_items') {
    return { fallback: false, skip_reason: `native step_failed="${native.step_failed}" is not the TV 3.3.0.7992 dead-menu signature ("menu_items") — failing closed rather than driving a second UI flow` };
  }
  const kind = opts.editorHost ?? opts.editor_host ?? null;
  const overlayPinned = !!kind && String(kind).toLowerCase() === 'overlay';
  if (kind && !overlayPinned) {
    return { fallback: false, skip_reason: `the caller pinned editor_host="${kind}", and the legend Source-code route can only relink the OVERLAY editor` };
  }
  // Empty-string normalization mirrors hostSelector: left as '' a target reads as
  // absent in one place and as a literal in another.
  const rawTarget = opts.target ?? null;
  const target = typeof rawTarget === 'string' && rawTarget.trim() === '' ? null : rawTarget;
  if (target && !overlayPinned) {
    return { fallback: false, skip_reason: `the caller pinned target=${JSON.stringify(target)}, which selects the editor host BY the script it already links (hostSelector treats target and editor_host as co-equal host-selection axes), and the legend Source-code route can only relink the OVERLAY editor — running it would satisfy the request in a host the caller did not choose. Add editor_host="overlay" to authorize the overlay relink, or drop the target pin.` };
  }
  return { fallback: true };
}

/**
 * Caller-facing failure shape for the legend route.
 *
 * Pure and exported so the HONESTY rule is unit-testable: `save_target_state` is
 * 'UNCHANGED' only while no click has been dispatched, and 'UNKNOWN' from the
 * first trusted click onward. The clicks this route performs are aimed at
 * COORDINATES; a stale coordinate lands somewhere on the live chart, so once any
 * click has gone out, claiming the editor's link survived is a guess — the exact
 * false reassurance the native flow's menu_clicked rule removed on 2026-08-04.
 *
 * CROSS-ROUTE (review 2026-08-11, F1 CRITICAL). This shape also speaks for calls
 * where the NATIVE flow ran first and clicked the docked editor's script menu
 * before the legend route took over. The native flow's own menu_clicked:true is
 * therefore load-bearing here: a legend step that fails BEFORE its first click
 * (study_not_on_chart, a wrapper-absent legend_collapsed, legend_row, the route's
 * own tab_not_visible re-check) still follows a click into the editor's menu, so
 * 'UNCHANGED' would be exactly the false reassurance this rule exists to kill.
 * `touched` therefore ORs the two routes, and the error text names which one
 * clicked.
 */
export function legendFailureResult(attempt, { name, script_id = null, match_type = null, native_attempt = null } = {}) {
  const legendClicks = attempt?.clicks_performed || [];
  const nativeClicked = native_attempt?.menu_clicked === true;
  const touched = attempt?.save_target_state === 'UNKNOWN' || nativeClicked;
  // Native clicked, legend clean: the third case. Neither of the original two
  // sentences is true of it — "AFTER dispatching pointer clicks into the chart
  // legend" is false, and "BEFORE anything was clicked" is the bug. Keyed on the
  // NATIVE flag (not on `touched`) so the sentence it selects is only ever emitted
  // about a click that is actually known to have happened.
  const nativeOnlyTouch = nativeClicked && legendClicks.length === 0;
  // The route label is derived from the attempt, not hard-coded: the same shape
  // also carries the shared OS-visibility precondition failure, which aborts
  // BEFORE either route has run a single click.
  const method = attempt?.method ?? 'legend_source_code';
  const route = method === 'native_open' ? 'Native Open flow' : 'Legend Source-code relink';
  return {
    success: false,
    name,
    script_id,
    ...(match_type ? { match_type } : {}),
    method,
    save_target_relinked: false,
    save_target_state: touched ? 'UNKNOWN' : 'UNCHANGED',
    step_failed: attempt?.step_failed ?? null,
    editor_host: attempt?.editor_host ?? null,
    clicks_performed: attempt?.clicks_performed ?? [],
    // menu_clicked is the legend route's OWN flag; the native flow's rides under
    // native_attempt.menu_clicked (F1). Both are reported — the caller deciding
    // whether a save is safe needs to know which route touched the editor.
    menu_clicked: attempt?.menu_clicked === true,
    ...(attempt?.visibility_state !== undefined ? { visibility_state: attempt.visibility_state } : {}),
    ...(attempt?.menu_items_seen ? { legend_menu_items: attempt.menu_items_seen } : {}),
    ...(attempt?.row_texts ? { legend_rows_seen: attempt.row_texts } : {}),
    // F4/F5/F6: diagnostics the failing STEPS already set and this shape used to
    // discard — CLAUDE.md's honesty contract promises controls_seen, and
    // studies_seen / study_ambiguous / editor_linked_title are what make the
    // reported remedy actionable without a second round-trip.
    ...(attempt?.controls_seen ? { controls_seen: attempt.controls_seen } : {}),
    ...(attempt?.studies_seen ? { studies_seen: attempt.studies_seen } : {}),
    ...(attempt?.study_ambiguous !== undefined ? { study_ambiguous: !!attempt.study_ambiguous } : {}),
    ...(attempt?.editor_linked_title !== undefined ? { editor_linked_title: attempt.editor_linked_title } : {}),
    // F1 (review round 3): five MORE diagnostics that the failing STEPS set and
    // this seam silently dropped — all five are produced by code in this delta, so
    // the delta was manufacturing failure detail no caller could ever read.
    // `warnings` is the non-negotiable one: it carries the A2-N4 displaced-
    // unsaved-buffer disclosure, it is the only one of the five with no fallback
    // in the `error` prose, and CLAUDE.md's honesty contract names it explicitly.
    ...(attempt?.warnings?.length ? { warnings: attempt.warnings } : {}),
    ...(attempt?.occluded_by ? { occluded_by: attempt.occluded_by } : {}),
    ...(attempt?.confirm_dialog_text !== undefined ? { confirm_dialog_text: attempt.confirm_dialog_text } : {}),
    ...(attempt?.confirm_dialog_cancelled !== undefined ? { confirm_dialog_cancelled: attempt.confirm_dialog_cancelled } : {}),
    ...(attempt?.study_short_title !== undefined ? { study_short_title: attempt.study_short_title } : {}),
    // N-2 (review round 3): the legend-shape diagnostics the wrapper probe
    // computes (anchored_row_count / row_titles / toggler_label). Their comments
    // in legendWrapperJs claim they are REPORTED so a collapse misdiagnosis or an
    // anchor drift is visible in one round-trip; without these spreads the claim
    // was false at the seam, the same way the five above were.
    ...(attempt?.anchored_row_count !== undefined ? { anchored_row_count: attempt.anchored_row_count } : {}),
    ...(attempt?.row_titles ? { row_titles: attempt.row_titles } : {}),
    ...(attempt?.toggler_label !== undefined ? { toggler_label: attempt.toggler_label } : {}),
    ...(native_attempt ? { native_attempt } : {}),
    error: nativeOnlyTouch
      ? `${route} failed at step "${attempt?.step_failed}" WITHOUT clicking anything itself, but the native Open flow had ALREADY CLICKED the editor's script menu before handing off (native_attempt.step_failed="${native_attempt?.step_failed ?? 'unknown'}", menu_clicked=true): ${attempt?.reason}. The save target may or may not have changed — this is NOT a no-op. VERIFY the editor-linked title before ANY save (pine_open reports editor_linked_title; getEditorState / the editor header in TradingView also show it), then fix the reported precondition and retry.`
      : touched
        ? `${route} failed at step "${attempt?.step_failed}" AFTER dispatching pointer clicks into the chart legend (${legendClicks.join(' → ') || 'none recorded'}): ${attempt?.reason}. The save target may or may not have changed — this is NOT a no-op. VERIFY the editor-linked title before ANY save (pine_open reports editor_linked_title; getEditorState / the editor header in TradingView also show it), then retry.`
        : `${route} failed at step "${attempt?.step_failed}" BEFORE anything was clicked: ${attempt?.reason} — nothing was loaded and the save target is unchanged. Options: fix the reported precondition and retry; or pine_open(name, relink=false) to load the SOURCE into the buffer WITHOUT relinking (a save would then write the OLD linked script — verify editor_linked_title before any save).`,
  };
}

/**
 * Drive the legend route: study → wrapper → row hover → More menu → "Source
 * code…" → verify the OVERLAY host links the requested script.
 *
 * Step vocabulary (each is a structured, fail-closed outcome):
 *   tab_not_visible      — the OS-visibility precondition (nothing clicked)
 *   study_not_on_chart   — the script's study is not on the ACTIVE chart, or the
 *                          chart API is unreadable (present:null)
 *   study_ambiguous_on_chart — the study IS on the active chart, more than once
 *                          (F5: "not_on_chart" misdiagnosed this, and its
 *                          add-the-indicator remedy was the wrong advice)
 *   legend_collapsed     — no sources wrapper, it is hidden, or it would not expand
 *   legend_pane_ambiguous — MORE THAN ONE visible legend wrapper (multi-chart
 *                          layout): the wrapper is resolved first-visible
 *                          document-wide, so the pane driven need not be the
 *                          ACTIVE chart whose studies were just verified (A3-N1)
 *   legend_row           — no legend row matched the script name (texts reported)
 *   legend_controls      — the row's CSS-gated More control never became
 *                          measurable under a REAL hover, two candidates made the
 *                          coordinate ambiguous, or the coordinate FAILED ITS
 *                          HIT-TEST (A3-N2)
 *   legend_menu_render   — the More menu never rendered a "Source code…" item
 *                          (the item texts actually seen ARE reported), or the
 *                          item's coordinate failed its hit-test
 *   legend_menu_ambiguous — TWO or more unrelated "Source code…" items are visible
 *                          (F3): more than one menu is open, so which script the
 *                          coordinate opens is genuinely ambiguous
 *   confirm_dialog       — a save/replace confirmation appeared after the
 *                          Source-code click (F7): cancelled, then failed closed,
 *                          because clicking through it can commit a dirty buffer
 *                          to the OLD linked script
 *   overlay_link_verify  — clicks landed but no overlay host links the script
 *                          → save_target_state 'UNKNOWN', never 'unchanged'
 *
 * Every coordinate handed to a trusted click is HIT-TESTED first (A3-N2): the
 * control is re-resolved in the page and document.elementFromPoint at the exact
 * coordinate must land on it or a descendant. That is both an occlusion check and
 * a freshness check, and it is why no step in this route can fire at a remembered
 * coordinate.
 */
export async function tryOpenScriptViaLegend({ name, title, exact = false } = {}) {
  // A. VISIBILITY PRECONDITION — before ANY click. See TAB_VISIBILITY_JS.
  const vis = await requireVisibleTab();
  if (!vis.ok) return tabNotVisibleResult(vis.visibility_state);

  const clicks = [];
  const warnings = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = async (step, reason, extra = {}) => {
    // Escape dismisses stray menus THIS ROUTE popped — so it is sent only when
    // this route actually clicked something. An Escape on a zero-click failure
    // would be a keystroke fired blind into the user's app, able to dismiss a
    // dialog the operator opened themselves.
    // It is also skipped on overlay_link_verify (see that path): Escape there can
    // dismiss the overlay editor the click just opened, destroying the very state
    // the operator has to inspect.
    if (clicks.length > 0 && step !== 'overlay_link_verify') await pressEscapeKey();
    return {
      relinked: false, method: 'legend_source_code', step_failed: step, reason,
      save_target_state: clicks.length ? 'UNKNOWN' : 'UNCHANGED',
      menu_clicked: clicks.indexOf('legend_more') !== -1,
      clicks_performed: clicks.slice(),
      ...(warnings.length ? { warnings: warnings.slice() } : {}),
      ...extra,
    };
  };

  // A3-N2: no trusted click leaves this route without a HIT-TEST first. The
  // intended control is re-resolved IN THE PAGE and document.elementFromPoint at
  // the exact coordinate must land on it (or a descendant). A non-zero rect proves
  // only that the element has a box — not that the box is on screen, un-occluded,
  // or still where it was measured. Every mis-aimed trusted click in this route
  // lands somewhere on a LIVE chart, so the check is a precondition, not a
  // diagnostic. It returns the FRESH rect, and the caller clicks THAT.
  const hitTested = async (expect, x, y, shortTitle) => {
    // The pointer is DRIVEN ONTO the coordinate before it is hit-tested, so the
    // hit-test observes the page in the exact state the click will land in
    // (trustedMoveTo). This is load-bearing for both hover-gated coordinates:
    //   legend_more      — the strip is pointer-events:none/opacity:0 until the
    //                      REAL pointer is on the row (see revealRowControls; the
    //                      pointer must already be on the row when this runs, and
    //                      moving onto the button keeps :hover inside the row).
    //   menu_source_code — the pointer is SUSTAINED off the More button and into
    //                      the open menu, so the item is hovered (and the menu is
    //                      not dismissed by a pointer that never followed it)
    //                      before the press.
    if (expect === 'legend_more' || expect === 'menu_source_code') {
      await trustedMoveTo(x, y);
      await sleep(150);
    }
    const hit = await evaluate(legendHitTestJs({ x, y, expect, name, title, shortTitle, exact }))
      .catch((e) => ({ ok: false, reason: `the hit-test evaluation failed: ${e?.message ?? 'unknown'}`, at_point: null }));
    if (!hit?.ok) return { ok: false, hit };
    const rect = hit.rect?.w > 0 && hit.rect?.h > 0 ? hit.rect : { x, y };
    return { ok: true, hit, x: rect.x, y: rect.y };
  };
  const hitFailReason = (label, hit) =>
    `the coordinate for ${label} did not pass its hit-test, so no click was dispatched: ${hit?.reason ?? 'unknown'}`
    + `${hit?.at_point ? ` (element at the point: ${JSON.stringify(hit.at_point)})` : ''}`
    + `${hit?.intended ? ` (intended: ${JSON.stringify(hit.intended)})` : ''}`
    + '. A trusted click at an unverified coordinate lands on the live chart, so this refuses.';
  // A hit-test blocked by a PINE EDITOR is its own step, not a generic control
  // failure — it is a specific layout state with a specific remedy. It is NOT
  // implied by "an overlay is open": measured live 2026-08-11, a MAXIMISED overlay
  // dialog buries the legend while a half-width one leaves it fully reachable, and
  // the route relinks repeatedly with an overlay up. Occlusion is detected here,
  // never predicted from host state.
  const OCCLUSION_REMEDY =
    ' Remedy: get the editor off the legend, then retry — close the overlay Pine editor, resize/un-maximise it, or use its own title caret → "Move script to bottom" to dock it.'
    + ' OR skip the legend entirely: on this build the OVERLAY editor\'s title caret carries the FULL script menu including "Open script… (Ctrl+O)" (verified live 2026-08-11 — a hit-tested CDP trusted click on [data-qa-id="pine-script-title-button"] opened: Save script Ctrl+S / Make a copy… / Rename… / Version history… / Move script to bottom / Create new / Open script… Ctrl+O), so with an overlay already open the NATIVE relink flow is reachable through it: pine_open(name, editor_host="overlay").';
  const hitFail = async (step, label, hit, extra = {}) => {
    if (hit?.occluder?.kind === 'pine_editor') {
      return fail('legend_occluded',
        `the chart legend is COVERED BY A PINE EDITOR${hit.occluder.host ? ` (${hit.occluder.host} host)` : ''} — the hit-test for ${label} resolved to ${JSON.stringify(hit.at_point)} instead of the control, so NO click was dispatched (a click there would have landed inside the editor's buffer).`
        + OCCLUSION_REMEDY,
        { ...extra, occluded_by: hit.occluder });
    }
    return fail(step, hitFailReason(label, hit), extra);
  };

  // B1. The study must be on the ACTIVE chart — the legend only offers "Source
  // code…" for a study it is actually showing.
  //
  // AUTO-ADD DECISION (2026-08-11): NOT attempted. src/core/chart.js keeps its
  // user-script add path in `addUserScriptViaDialog`, which is module-PRIVATE
  // (only `manageIndicator` is exported, and its add path runs a createStudy
  // attempt plus its own pine-facade name resolution first). Replicating a
  // dialog-driving flow here would fork it — and a forked copy of a selector
  // flow is exactly how the <h2> drift went unnoticed in scripts/pine_push.js.
  // So this refuses with the remedy naming the tool that owns the add.
  const study = await evaluate(legendStudyScanJs({ name, title, exact })).catch((e) => ({ ok: false, present: null, reason: e?.message }));
  if (!study?.ok) {
    const seen = study?.studies_seen ? ` Studies on the active chart: ${JSON.stringify(study.studies_seen.slice(0, 12))}.` : '';
    const diag = { studies_seen: study?.studies_seen ?? [], study_ambiguous: !!study?.ambiguous };
    // AMBIGUOUS is its OWN step (review 2026-08-11, F5): the study IS on the
    // chart — twice — so "study_not_on_chart" misdiagnoses it and the
    // add-the-indicator remedy below would tell the caller to add a THIRD copy.
    if (study?.ambiguous) {
      return fail('study_ambiguous_on_chart',
        `${study?.reason ?? `more than one study on the ACTIVE chart matches "${name}"`}${seen}`
        + ' Which legend row to drive is genuinely ambiguous and a mis-aimed trusted click lands on the live chart, so this refuses rather than picking one. Remedy: remove the duplicate study from the chart (chart_manage_indicator(action="remove", …)), or pass the exact unique name with exact=true — do NOT add another copy.',
        diag);
    }
    // Only a study that is genuinely ABSENT gets the add-it-yourself remedy.
    if (study?.present === false) {
      return fail('study_not_on_chart',
        `"${name}" is not among the studies on the ACTIVE chart, and the legend can only open the source of a study it is showing.${seen}`
        + ' This route does NOT auto-add it: the user-script add flow lives in chart.js\'s private addUserScriptViaDialog and forking it here would duplicate a selector flow. Add it yourself — chart_manage_indicator(action="add", indicator="'
        + name + '") — then retry pine_open. Removing it again afterwards marks the LAYOUT dirty; this tool never saves layouts.',
        diag);
    }
    // present:null — the chart API was UNREADABLE. "Add the study" is not the
    // remedy for a state where presence could not be determined at all.
    return fail('study_not_on_chart',
      `the study could not be resolved on the active chart: ${study?.reason ?? 'unknown'}.${seen}`
      + ' Presence is UNKNOWN, not disproven — no study was added and nothing was clicked. Remedy: make sure a chart tab is fronted and fully loaded (tab_switch / tv_health_check), then retry; if TradingViewApi is genuinely unreachable this route cannot run at all.',
      diag);
  }

  // B2. Expand the studies wrapper if it is COLLAPSED (measured: a "closed"
  // class token on the sourcesWrapper; the thing that expands it is a hit-tested
  // trusted click on the TOGGLER BUTTON — never the wrapper's own centre, which is
  // a point out over the chart. Round 1 aimed there; see tvmcpLegToggler).
  let wrap = await evaluate(legendWrapperJs()).catch(() => null);
  if (!wrap?.wrapper_found) {
    return fail('legend_collapsed', 'the chart legend\'s studies wrapper ([class*="sourcesWrapper"]) was not found on this chart — the legend is hidden (chart settings → Legend → Indicators) or TradingView renamed the wrapper. Nothing was clicked.');
  }
  // F15: found-but-HIDDEN is its own state. Falling through would hand a rect from
  // an unhittable wrapper to the row scan and misreport the outcome as
  // `legend_row` ("no row matched") when the truth is that the legend is off.
  if (wrap.visible === false) {
    return fail('legend_collapsed', `the studies wrapper was found but is HIDDEN (offsetParent null; class "${wrap.class_name}") — the legend's indicators section is turned off (chart settings → Legend → Indicators) or the pane is not rendered. There is no hit-testable coordinate, so nothing was clicked. Turn the legend on, then retry.`,
      { anchored_row_count: wrap.anchored_row_count ?? null, row_titles: wrap.row_titles ?? [], toggler_label: wrap.toggler_label ?? null });
  }
  // A3-N1: MULTI-PANE fail-closed, BEFORE any click. tvmcpSourcesWrapper() takes
  // the first VISIBLE wrapper document-wide, and in a multi-chart layout every
  // pane has one — so study presence verified on the ACTIVE chart (B1) and the
  // row/More/menu coordinates taken here can come from DIFFERENT panes, and the
  // row-level ambiguity refusal never sees the other pane's rows to refuse on.
  // Every other coordinate in this route refuses on ambiguity; this axis must too.
  if ((wrap.visible_wrapper_count ?? 1) > 1) {
    return fail('legend_pane_ambiguous', `${wrap.visible_wrapper_count} visible chart legends were found on the page (${wrap.wrapper_count} in the DOM) — this looks like a MULTI-CHART layout. The legend wrapper is resolved first-visible document-wide, so the pane driven here need not be the ACTIVE chart whose study presence was just verified, and a trusted click aimed into the wrong pane lands on a live chart. Refusing rather than picking a pane. Remedy: drive this from a SINGLE-chart layout or tab (the 2026-08-11 session used a dedicated scratch chart), then retry.`);
  }
  // N-2: the wrapper probe computes three shape diagnostics (anchored_row_count,
  // row_titles, toggler_label) and their comments promise they are REPORTED. They
  // ride along with every legend-shape refusal below, which is the round-trip
  // where a collapse misdiagnosis or an anchor drift is actually diagnosed.
  const legendShape = () => ({
    anchored_row_count: wrap?.anchored_row_count ?? null,
    row_titles: wrap?.row_titles ?? [],
    toggler_label: wrap?.toggler_label ?? null,
  });
  // COLLAPSE DETECTION — the class token, plus a DIRECTION-GATED row-count signal
  // (review round 3, F2 + N-1). The token `closed-<hash>` is real on this build
  // (CSSOM ships `.closed-<hash>.sourcesWrapper-<hash>`) and it is the signal that
  // actually fires.
  //
  // The old second signal — "a wrapper showing ZERO study rows is collapsed
  // whatever its classes say" — did not do what its comment claimed. On a
  // COLLAPSED legend the degraded text tier still picks up the toggler's
  // `counter-<hash>` text, so row_count is normally >= 1 and noRows is FALSE; the
  // suite documents exactly that (the 'reports the COLLAPSED wrapper and the
  // TOGGLER coordinate' case). So it could never corroborate a collapse, and the
  // only state it COULD fire in was an EXPANDED legend whose rows had not
  // resolved — where clicking the toggler COLLAPSES the legend and mutates the
  // operator's layout in the wrong direction.
  //
  // It is therefore gated on DIRECTION, read off the toggler's own aria-label:
  // TradingView labels it "Show indicators legend" while collapsed and "Hide
  // indicators legend" while expanded (both spellings live-measured). No "show"
  // label, no click — a control whose direction cannot be proven is not a control
  // this route aims a trusted click at.
  const noRows = (wrap.row_count ?? 0) === 0;
  const togglerSaysShow = /show/i.test(String(wrap.toggler_label ?? ''));
  if (wrap.closed || (noRows && togglerSaysShow)) {
    // THE TOGGLER, NOT THE WRAPPER CENTRE. Live-measured: the wrapper's rect spans
    // the whole chart width (w2371, centre x1246 y162), so its centre is a point
    // over the CHART — round 1 aimed a trusted click there, which would have
    // clicked the live chart rather than expanding anything. The toggler button
    // (w29 h21, aria-label "Hide indicators legend") is the real control.
    if (!wrap.toggler_found || !(wrap.toggler_rect?.w > 0 && wrap.toggler_rect?.h > 0)) {
      return fail('legend_collapsed',
        `the studies wrapper looks collapsed (class "${wrap.class_name}"; ${wrap.row_count ?? 0} rows visible) but its expand TOGGLER could not be measured`
        + `${wrap.toggler_found ? ' (found, zero-area rect)' : ' (no toggler control found inside the wrapper)'}`
        + '. The wrapper\'s own centre is NOT a fallback — its rect spans the whole chart width, so a click there lands on the chart. Nothing was clicked. Expand the legend manually, then retry.',
        legendShape());
    }
    const t = await hitTested('legend_toggler', wrap.toggler_rect.x, wrap.toggler_rect.y, null);
    if (!t.ok) return hitFail('legend_collapsed', 'the legend expand toggler', t.hit);
    await trustedClickAt(t.x, t.y);
    clicks.push('legend_toggler');
    await sleep(400);
    wrap = await evaluate(legendWrapperJs()).catch(() => null);
    if (!wrap?.wrapper_found || wrap.closed || (wrap.row_count ?? 0) === 0) {
      return fail('legend_collapsed', `the studies wrapper stayed collapsed after a hit-tested trusted click on its toggler (class now "${wrap?.class_name ?? 'unreadable'}", rows now ${wrap?.row_count ?? 'unreadable'}, toggler label now ${JSON.stringify(wrap?.toggler_label ?? null)}). Expand the legend manually, then retry.`,
        legendShape());
    }
  }

  // B3. Reveal the row's controls (hover) and measure "More". One retry: the strip
  // is CSS-gated on :hover — never mounted/unmounted — and an intervening
  // re-render can drop the hover state, leaving it gated again at
  // pointer-events:none/opacity:0.
  //
  // F19: the retry must not DESTROY the first scan's diagnostics. Overwriting
  // `row` unconditionally meant a second scan that lost the row (a re-render
  // mid-hover) downgraded a rows-found-but-no-More outcome into `legend_row`
  // ("no row matched") with an empty row_texts list — the misdiagnosis lands in
  // the operator's remedy, not just the label. A scan is kept only when it found
  // the row, or when there is nothing to keep yet.
  //
  // SHORTTITLE (live fix 2026-08-11): the legend renders the study's shorttitle,
  // so `shortTitle` from B1 is passed as a co-equal wanted string. Without it the
  // row scan cannot match on this build at all — the first live run of round 1's
  // code failed here, looking for "[L.G.C. Trades] NQ Odds Panel" against a row
  // that reads "NQ Odds".
  const shortTitle = study.short_title ?? null;
  let row = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const next = await evaluate(legendRowScanJs({ name, title, shortTitle, exact })).catch(() => null);
    if (next?.row_found || !row) row = next;
    if (row?.more) break;
    await sleep(300);
  }
  if (!row?.row_found) {
    return fail('legend_row',
      `no legend row matched "${name}"${row?.match_reason === 'ambiguous' ? ' unambiguously (' + row.candidates + ' unrelated candidates — refusing to aim a trusted click at one of them)' : ''}.`
      + ` Row texts seen: ${JSON.stringify((row?.row_texts || []).slice(0, 12))}.`
      + ` Strings looked for: ${JSON.stringify(row?.wanted ?? [name, title, shortTitle].filter(Boolean))}.`
      + (shortTitle
        ? ` (The legend shows study SHORTTITLES; this study's is ${JSON.stringify(shortTitle)}.)`
        : ' (This study\'s SHORTTITLE could not be read from the chart API — the legend shows shorttitles, not script names, so a name-only match can legitimately miss. TradingViewApi may have moved metaInfo on this build.)'),
      { row_texts: row?.row_texts ?? [], study_short_title: shortTitle, ...legendShape() });
  }
  if (!row.more) {
    return fail('legend_controls',
      row.more_error === 'ambiguous'
        ? `${row.more_candidates} "More" controls resolved around the matched legend row — refusing to aim a trusted click at one of two studies' menus. Controls seen: ${JSON.stringify(row.controls_seen || [])}.`
        : `the legend row's control strip never exposed a "More" control with a non-zero rect (expected aria-labels Hide | Settings | Remove | More). Controls seen: ${JSON.stringify(row.controls_seen || [])}. Note the strip is normally laid out even when un-hovered, so an ABSENT rect here means the row markup itself is not what this build ships — not merely that nothing was hovered.`,
      { row_texts: row.row_texts ?? [], controls_seen: row.controls_seen ?? [] });
  }

  // A2-N4: PRE-CLICK OVERLAY STATE, captured before B4's first click and BEFORE
  // any of it can be lost. "Source code…" REPLACES the overlay editor's content,
  // so an unsaved draft sitting in an already-open overlay is about to be
  // overwritten. This route never saves and TradingView itself prompts on unsaved
  // work, so this does NOT block — it DISCLOSES, in the result, honestly. A failed
  // read is reported as a failed read, not as "clean".
  const hostsBefore = await listEditorHosts().catch(() => null);
  const overlayBefore = Array.isArray(hostsBefore)
    ? hostsBefore.find((h) => h?.editor_host === 'overlay') ?? null
    : null;
  if (overlayBefore?.unsaved_badge === true) {
    warnings.push(
      'an OVERLAY Pine editor was ALREADY OPEN with an UNSAVED buffer'
      + `${overlayBefore.linked_title ? ` (linked to ${JSON.stringify(overlayBefore.linked_title)})` : ''}`
      + ' when this route ran. "Source code…" REPLACES the overlay\'s content, so that unsaved draft is gone unless TradingView prompted and you kept it. This route never saves anything; it is disclosing what it displaced.');
  } else if (overlayBefore && overlayBefore.unsaved_badge !== true && overlayBefore.unsaved_badge !== false) {
    // A2-N1 (review round 3): `unsaved_badge: null` is a DOCUMENTED real state —
    // the badge moved outside the .monaco-editor subtree on TV 3.3.0 and the
    // reader fails CLOSED to null rather than guessing "clean". Warning only on
    // `=== true` meant an overlay whose dirty state could not be read produced NO
    // warning at all, which is the "a failed read is reported as a failed read,
    // not as 'clean'" promise three lines above being broken by its own code.
    warnings.push(
      'an OVERLAY Pine editor was ALREADY OPEN'
      + `${overlayBefore.linked_title ? ` (linked to ${JSON.stringify(overlayBefore.linked_title)})` : ''}`
      + ' and its UNSAVED-buffer state could NOT be read (unsaved_badge='
      + `${JSON.stringify(overlayBefore.unsaved_badge ?? null)}) — UNKNOWN, not "clean". "Source code…" REPLACES the overlay's content, so if that buffer held an unsaved draft it is gone unless TradingView prompted and you kept it. This route never saves anything; it is disclosing what it may have displaced.`);
  } else if (hostsBefore === null) {
    warnings.push('the pre-click editor-host state could not be read, so whether an overlay editor held an unsaved buffer that "Source code…" replaced is UNKNOWN (not "clean").');
  }

  // B3b. SUSTAINED REAL HOVER — the step that makes the More button clickable at
  // all (live-proven 2026-08-11, round 2 second pass). The row's control strip is
  // permanently laid out at `pointer-events:none; opacity:0` and is un-gated ONLY
  // by CSS :hover, which synthetic dispatched events cannot set. So before any
  // coordinate is trusted:
  //   1. park the REAL pointer on a hit-tested anchor INSIDE the row (its title
  //      cluster — NOT the row's centre, which is a point over the chart),
  //   2. RE-MEASURE the More button under that hover (its rect changes: height
  //      24 → 22 when revealed, so the un-hovered measurement is stale),
  //   3. only then move onto the button, hit-test, and press.
  // Steps 2–3 are why this returns a fresh row scan rather than just moving the
  // pointer, and why the scan runs with hover:false — the real pointer is now
  // doing the work and the synthetic dispatch has nothing to add.
  const revealRowControls = async () => {
    const anchor = await evaluate(legendRowHoverPointJs({ name, title, shortTitle, exact }))
      .catch((e) => ({ ok: false, reason: `the hover-anchor probe failed: ${e?.message ?? 'unknown'}`, tried: [] }));
    if (!anchor?.ok) return { ok: false, anchor };
    await trustedMoveTo(anchor.x, anchor.y);
    await sleep(260);
    const fresh = await evaluate(legendRowScanJs({ name, title, shortTitle, exact, hover: false }))
      .catch(() => null);
    return { ok: !!fresh?.more, anchor, row: fresh };
  };

  // B4. Open the More menu with a TRUSTED click and poll ~2s for "Source code…".
  // element.click() does NOT populate this menu (measured) — the trusted press
  // is the whole mechanism. One full hover+click retry before failing.
  let menu = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const rev = await revealRowControls();
    if (!rev.ok) {
      return fail('legend_controls',
        rev.anchor?.ok
          ? `the legend row's control strip could not be re-measured while the REAL pointer was held on the row (anchor ${JSON.stringify({ x: rev.anchor.x, y: rev.anchor.y })}). Controls seen previously: ${JSON.stringify(row.controls_seen || [])}.`
          : `no hit-tested hover anchor could be found inside the matched legend row, so the REAL pointer could not be parked on it: ${rev.anchor?.reason ?? 'unknown'}.`
            + ' This matters because the row\'s control strip is pointer-events:none/opacity:0 until the row is REALLY hovered — synthetic pointer events do not set CSS :hover, and a click aimed at an un-revealed "More" lands on the chart canvas underneath.'
            + `${rev.anchor?.tried?.length ? ` Points tried: ${JSON.stringify(rev.anchor.tried.slice(0, 6))}.` : ''}`,
        { row_texts: row.row_texts ?? [], controls_seen: row.controls_seen ?? [] });
    }
    // The FRESH, really-hovered measurement supersedes the un-hovered one.
    row = rev.row;
    // A3-N2: hit-test the More coordinate immediately before the press.
    const h = await hitTested('legend_more', row.more.x, row.more.y, shortTitle);
    if (!h.ok) return hitFail('legend_controls', 'the row\'s "More" control', h.hit,
      { row_texts: row.row_texts ?? [], controls_seen: row.controls_seen ?? [] });
    await trustedClickAt(h.x, h.y);
    clicks.push('legend_more');
    for (let i = 0; i < 10; i++) {
      await sleep(200);
      menu = await evaluate(legendMenuScanJs()).catch(() => null);
      if (menu?.found) break;
    }
    if (menu?.found) break;
    if (attempt === 0) {
      await pressEscapeKey();
      await sleep(300);
      const again = await evaluate(legendRowScanJs({ name, title, shortTitle, exact })).catch(() => null);
      // F10: if the rescan cannot re-measure "More", the pre-Escape coordinate is
      // STALE — the Escape (and whatever the first click did) may have re-rendered
      // or scrolled the legend, and re-firing a trusted click at a remembered
      // point is exactly the mis-aimed click that lands on the live chart. Refuse
      // instead of reusing it.
      if (!again?.more) {
        return fail('legend_controls',
          'the More menu did not populate on the first trusted click, and after Escape the row\'s "More" control could not be re-measured'
          + `${again?.row_found === false ? ' (the row itself no longer matched)' : ''}`
          + `${again?.more_error === 'ambiguous' ? ` (${again.more_candidates} candidates — ambiguous)` : ''}`
          + `. Refusing to fire attempt 2 at the pre-Escape coordinate: the legend may have re-rendered and a stale coordinate lands on the live chart. Controls seen: ${JSON.stringify(again?.controls_seen ?? row.controls_seen ?? [])}. Items seen in the first attempt: ${JSON.stringify(menu?.items_seen ?? [])}.`,
          {
            row_texts: (again?.row_found ? again.row_texts : row.row_texts) ?? [],
            controls_seen: again?.controls_seen ?? row.controls_seen ?? [],
            ...(menu?.items_seen ? { menu_items_seen: menu.items_seen } : {}),
          });
      }
      row = again;
    }
  }
  // F3: AMBIGUITY is its own refusal, distinct from "the item never rendered".
  // Two unrelated visible "Source code…" items mean two menus are open (or the
  // build renders one per pane) and there is no way to know which script the
  // coordinate belongs to. Every other coordinate in this route refuses on
  // ambiguity; the item that actually opens a script must too.
  if (menu?.ambiguous) {
    return fail('legend_menu_ambiguous',
      `${menu.source_code_candidates} unrelated "Source code…" items are visible at once (${JSON.stringify(menu.candidate_texts ?? [])}) — more than one menu is open, so which script the coordinate would open is genuinely ambiguous. Refusing to click one of them. Remedy: press Escape / click empty chart space to close stray menus, then retry. Items seen: ${JSON.stringify(menu.items_seen ?? [])}.`,
      { menu_items_seen: menu.items_seen ?? [] });
  }
  if (!menu?.found) {
    return fail('legend_menu_render',
      `the legend More menu did not render a "Source code…" item within ~2s across two attempts. Items present: ${(menu?.items_seen || []).length ? JSON.stringify(menu.items_seen) : '(none — the menu never populated, which on this build also happens when the tab is not OS-visible)'}.`,
      { menu_items_seen: menu?.items_seen ?? [] });
  }

  // B5. Click "Source code…" and verify the OVERLAY host links the script.
  // From here on the save target is UNKNOWN on failure, never "unchanged".
  //
  // A3-N2: the menu item gets the same hit-test as every other coordinate — and
  // here it doubles as the F3 ambiguity check AT CLICK TIME (the re-resolution
  // refuses if a second Source-code item appeared between the scan and the press).
  const hm = await hitTested('menu_source_code', menu.item.x, menu.item.y, shortTitle);
  if (!hm.ok) {
    return hitFail('legend_menu_render', 'the "Source code…" menu item', hm.hit,
      { menu_items_seen: menu.items_seen ?? [] });
  }
  await trustedClickAt(hm.x, hm.y);
  clicks.push('source_code_item');

  // F7: the native flow's confirm_dialog guard, ported here. Clicking "Save" in a
  // save/replace confirmation would commit a DIRTY buffer to the OLD linked
  // script — the exact historical overwrite class — so anything dialog-shaped is
  // cancelled and this fails CLOSED rather than polling on through it. The scan
  // is the SHARED confirmDialogScanJs, not a second copy.
  await sleep(600);
  const confirmDialog = await evaluate(confirmDialogScanJs()).catch(() => null);
  if (confirmDialog) {
    return fail('confirm_dialog',
      `TradingView raised a save/replace confirmation after the "Source code…" click (${confirmDialog.text}). It was `
      + (confirmDialog.cancelled
        ? 'CANCELLED (Cancel pressed, and a re-scan confirmed the prompt is gone)'
        : confirmDialog.cancel_clicked
          ? 'NOT confirmed dismissed — Cancel was pressed but the prompt was STILL UP on the re-scan an instant later (it may dismiss asynchronously); check it and dismiss it manually if it is still there'
          : 'NOT auto-cancelled (no Cancel/No button was found) — dismiss it manually')
      + '. Clicking through it could have committed a dirty buffer to the OLD linked script, so this route stops here. Resolve the dirty buffer first (pine_neutralize_buffer, or save it deliberately with the correct editor_host), then retry.',
      {
        confirm_dialog_text: confirmDialog.text,
        confirm_dialog_cancelled: confirmDialog.cancelled === true,
        confirm_dialog_cancel_clicked: confirmDialog.cancel_clicked === true,
      });
  }
  // Verification asks for the OVERLAY host by KIND only — deliberately not with
  // a target: while the editor mounts, the overlay's title is briefly something
  // else, and a target-scoped selection would refuse (host_kind_target_mismatch)
  // instead of polling. The title COMPARISON is done here, against name/title.
  for (let i = 0; i < 20; i++) {
    await sleep(400);
    const st = await getEditorState({ editorHost: 'overlay' }).catch(() => null);
    const lt = norm(st?.linked_title);
    if (lt && (lt === norm(name) || (title && lt === norm(title)))) {
      return {
        relinked: true,
        method: 'legend_source_code',
        editor_host: 'overlay',
        editor_linked_title: st.linked_title,
        study_id: study.study_id ?? null,
        study_match_type: study.match_type ?? null,
        // The string the legend actually matched on (usually the SHORTTITLE) —
        // caller-visible because it is what a name mismatch will be diagnosed with.
        study_short_title: shortTitle,
        row_match_type: row.match_type ?? null,
        // Auto-add was not attempted (see B1), so nothing was ADDED and nothing
        // had to be removed.
        added_temporarily: false,
        removed_after: false,
        // A3-N3: but this route CAN still have changed the layout — B2 dispatches
        // a trusted click to EXPAND a collapsed legend, and whether TV persists
        // the wrapper's collapse state into the layout was NOT verified. So the
        // flag is DERIVED from what was actually clicked instead of asserted
        // false on the auto-add argument alone, and legend_expanded says which
        // click it was. (The click token is 'legend_toggler' since 2026-08-11:
        // the wrapper centre is a point over the chart and is never clicked.)
        legend_expanded: clicks.indexOf('legend_toggler') !== -1,
        layout_left_dirty: clicks.indexOf('legend_toggler') !== -1,
        menu_clicked: true,
        clicks_performed: clicks.slice(),
        // A2-N4: what this route displaced, if anything (an already-open overlay
        // with an unsaved buffer whose content "Source code…" replaced).
        ...(warnings.length ? { warnings: warnings.slice() } : {}),
      };
    }
  }
  const finalState = await getEditorState({ editorHost: 'overlay' }).catch(() => null);
  return fail('overlay_link_verify',
    finalState?.host_error
      ? `"Source code…" was clicked but no OVERLAY editor could be resolved (${finalState.host_error}) within 8s`
      : `"Source code…" was clicked but the overlay editor header shows "${finalState?.linked_title ?? 'null'}" instead of "${name}" after 8s`,
    { editor_host: 'overlay', editor_linked_title: finalState?.linked_title ?? null });
}

/**
 * The RELINK COMPOSITION SEAM — pure, and exported so it is testable (review
 * 2026-08-11, F17).
 *
 * This is the layer where three separate defects lived, none of which any
 * step-level test could see, because nothing exercised the composition at all:
 *   F1 (CRITICAL) — the native attempt's `menu_clicked` must RIDE ALONG into the
 *     legend failure shape, or a legend step that failed before its own first
 *     click reports save_target_state:'UNCHANGED' after the native flow had
 *     already clicked the editor's script menu.
 *   A2-N3 — success must be no less honest than failure (menu_clicked,
 *     clicks_performed, and `source` derived from the route that actually ran).
 *   A3-N3 — layout flags DERIVED from the clicks performed, never asserted.
 *
 * Everything async stays in openScript; this takes the two attempt outcomes, the
 * fallback decision, the resolved script and the (already-performed) buffer
 * verification, and returns the caller-facing object.
 */
export function composeRelinkOutcome({ native = null, legend = null, decision = { fallback: false }, match, verify = null }) {
  // `attempt` is whichever flow's outcome the caller is being told about; the
  // native attempt's failure detail always rides along under native_attempt so a
  // fallback success never hides that the primary route is dead.
  const attempt = legend ?? native;
  // N-3 (review round 3): this seam is exported PUBLIC API (src/core/index.js
  // re-exports pine.*) and its JSDoc invites external callers, so a legally-shaped
  // call — `{ legend, match }`, no native attempt — must not die on a TypeError
  // three lines in. `native` now defaults, the ride-along is guarded, and the one
  // genuinely unusable call (no attempt at all) says so.
  if (!attempt) {
    throw new TypeError('composeRelinkOutcome needs at least one attempt outcome: pass `native`, `legend`, or both');
  }
  // F1: do NOT prune menu_clicked here. legendFailureResult reads it.
  const nativeAttempt = legend && native
    ? { step_failed: native.step_failed, reason: native.reason ?? null, menu_clicked: native.menu_clicked === true }
    : null;
  const isLegend = attempt.method === 'legend_source_code';
  // A3-N3: 'legend_toggler' is the click token since the 2026-08-11 live
  // measurement — the wrapper centre is a point over the chart and is never
  // clicked, so the old wrapper-centre click token can no longer appear.
  const expanded = (attempt.clicks_performed || []).includes('legend_toggler');
  // A verification that never produced an answer. `verify_error` is the CDP-side
  // throw (openScript catches it so the relink outcome survives); `error` is the
  // in-page fetch/JSON rejection the payload's own .catch returns. Both mean the
  // same thing to a caller — the buffer readback is UNKNOWN — and neither may be
  // laundered into a silent null.
  const verifyError = verify?.verify_error ?? verify?.error ?? null;

  if (attempt.relinked) {
    const routeName = isLegend
      ? 'Legend Source-code relink (native Open flow is dead on TV Desktop 3.3.0.7992)'
      : 'Native Open flow';
    return {
      success: true,
      name: match.name,
      script_id: match.id,
      match_type: match.match_type,
      method: attempt.method ?? 'native_open',
      opened: true,
      save_target_relinked: true,
      editor_linked_title: attempt.editor_linked_title,
      editor_host: attempt.editor_host ?? null,
      ...(nativeAttempt ? { native_attempt: nativeAttempt } : {}),
      // A2-N3: success must be no less honest than failure. The failure shape
      // reports menu_clicked + clicks_performed; the success shape used to drop
      // both, so no caller could see that trusted clicks were dispatched into
      // the live chart legend on the way to this success.
      menu_clicked: attempt.menu_clicked === true,
      clicks_performed: attempt.clicks_performed ?? [],
      // A2-N4: what the route DISPLACED (an already-open overlay whose unsaved
      // buffer "Source code…" replaced), disclosed rather than blocked on.
      ...(attempt.warnings?.length ? { warnings: attempt.warnings } : {}),
      ...(isLegend
        ? {
          study_id: attempt.study_id ?? null,
          // F9 (review round 3): the ROUTE resolves study_match_type and the
          // route-level result carries it; this seam dropped it, so the shape
          // CLAUDE.md documents from the live run and the shape a caller of
          // pine_open actually receives disagreed on one field.
          study_match_type: attempt.study_match_type ?? null,
          // The legend matches on the study SHORTTITLE (live 2026-08-11), so the
          // string it matched is caller-visible.
          study_short_title: attempt.study_short_title ?? null,
          row_match_type: attempt.row_match_type ?? null,
          added_temporarily: attempt.added_temporarily ?? false,
          removed_after: attempt.removed_after ?? false,
          // A3-N3: derived from what was actually clicked, not asserted false.
          // Expanding a collapsed legend is a click into the layout and TV's
          // persistence of the wrapper's collapse state was never verified.
          legend_expanded: expanded,
          layout_left_dirty: expanded,
        }
        : {}),
      lines: verify?.lines ?? null,
      // M2: on Monaco binding ambiguity the readback cannot be trusted — report
      // buffer_matches_saved as null (unknown), NOT a clean false, and surface why.
      buffer_matches_saved: (verify?.bind_error || verifyError) ? null : (verify?.buffer_matches_saved ?? null),
      ...(verify?.bind_error ? { buffer_verify_bind_error: verify.bind_error } : {}),
      // 2026-08-13: the verification can fail OUTRIGHT — the CDP evaluation can
      // throw (a malformed payload did exactly that, live) or the in-page fetch
      // can reject. Either way the relink still happened and must still be
      // reported; the unknown is confined to the buffer readback and NAMED here
      // rather than presented as a clean unverified pass.
      ...(verifyError ? { buffer_verify_error: verifyError } : {}),
      // A2-N3: derived from the route that actually ran. Hard-coding 'native_ui'
      // on a legend-route success contradicted `method` in the same object.
      source: isLegend ? 'legend_source_code_ui' : 'native_ui',
      audit_note: verify?.bind_error
        ? `${routeName} relinked the save target; a save now writes THIS script. NOTE: the post-open buffer readback could not bind a single Monaco instance (${verify.bind_error}) — buffer_matches_saved is UNKNOWN, not confirmed. Verify the visible editor before relying on it.`
        : verifyError
        ? `${routeName} relinked the save target${attempt.editor_host ? ` in the ${attempt.editor_host} editor` : ''}; a save now writes THIS script. NOTE: the post-open buffer verification did not run to completion (${verifyError}) — buffer_matches_saved is UNKNOWN, not confirmed. The RELINK itself is confirmed by editor_linked_title above; only the buffer readback is missing. Verify the visible editor before relying on it`
          + (isLegend ? ', and pass editor_host="overlay" (or target) on the follow-up save/compile so it acts on THAT editor, not the docked one' : '')
          + '. Still audit pine_list_scripts after any save.'
        : `${routeName} relinked the save target${attempt.editor_host ? ` in the ${attempt.editor_host} editor` : ''}; a save now writes THIS script`
          + (isLegend ? ' — pass editor_host="overlay" (or target) on the follow-up save/compile so it acts on THAT editor, not the docked one' : '')
          + '. Still audit pine_list_scripts after any save.',
    };
  }

  // The legend fallback carries its own caller-facing failure shape (and its
  // own honesty rule for save_target_state) — see legendFailureResult.
  if (legend) {
    return legendFailureResult(legend, {
      name: match.name, script_id: match.id, match_type: match.match_type,
      native_attempt: nativeAttempt,
    });
  }
  // No silent fallback to a buffer load: callers asked for a RELINKED open.
  // HONESTY (review 2026-08-04, A2): once the script menu has been CLICKED the
  // flow has touched the editor, and a later step failing does NOT prove the
  // save target survived. Claiming "the save target is unchanged" there was a
  // false reassurance about the one fact that decides whether the next save
  // destroys a script. Only the pre-click failure may claim that.
  const touched = native.menu_clicked === true;
  return {
    success: false,
    name: match.name,
    script_id: match.id,
    method: 'native_open',
    save_target_relinked: false,
    // CASING (review 2026-08-11, F6): 'UNCHANGED', not the pre-existing
    // lowercase 'unchanged'. The legend route emits the upper-case token, and one
    // tool must not report the same fact in two spellings — a caller string-
    // comparing save_target_state would silently miss one of them.
    save_target_state: touched ? 'UNKNOWN' : 'UNCHANGED',
    menu_clicked: !!touched,
    editor_host: native.editor_host ?? null,
    step_failed: native.step_failed,
    editor_linked_title: native.editor_linked_title ?? null,
    // The dead-menu signature WITH the fallback declined is worth naming: the
    // caller sees the 3.3.0.7992 failure and needs to know the fallback exists
    // and why it did not run (today: an explicit editor_host='docked' pin).
    ...(native.step_failed === 'menu_items' && decision.fallback === false
      ? { fallback_skipped: decision.skip_reason }
      : {}),
    error: touched
      ? `Native Open flow failed at step "${native.step_failed}" AFTER opening the editor's script menu${native.editor_host ? ` in the ${native.editor_host} editor` : ''}: ${native.reason}. The save target may or may not have changed — this is NOT a no-op, and it is NOT safe to assume the old link survived. VERIFY the editor-linked title before ANY save (getEditorState, or read the editor header in TradingView), then retry.`
      : `Native Open flow failed at step "${native.step_failed}" BEFORE anything was clicked: ${native.reason} — nothing was loaded and the save target is unchanged. Options: retry; or pine_open(name, relink=false) to load the SOURCE into the buffer WITHOUT relinking (a save would then write the OLD linked script — verify editor_linked_title before any save).`,
  };
}

export async function openScript({ name, exact = false, relink = true, ...opts }) {
  // OS-VISIBILITY PRECONDITION, once, for BOTH relink routes (2026-08-11), and
  // FIRST — before ensurePineEditorOpen (review 2026-08-11, F2). Both relink
  // routes drive menus, and on an OS-backgrounded/occluded tab Electron pauses
  // the UI they depend on: the clicks land, nothing renders, and the flow has
  // already TOUCHED the editor by the time it can tell.
  //
  // ensurePineEditorOpen is NOT click-free: it clicks the Pine tab / bottom-panel
  // toggle and then waits up to 50×200ms for Monaco to mount. On exactly the
  // occluded tab this guard exists for, Monaco does NOT mount — so the old
  // ordering spent two clicks and ~10s inside the failure state before refusing.
  // The guard therefore runs before it, and reports the caller's RAW name:
  // resolveSavedScript has not run yet, so script_id / match_type are honestly
  // unknown rather than guessed. tryOpenScriptViaLegend re-checks visibility
  // because it is exported and reachable on its own.
  if (relink) {
    const vis = await requireVisibleTab();
    if (!vis.ok) {
      return legendFailureResult(
        tabNotVisibleResult(vis.visibility_state, { method: 'native_open' }),
        { name, script_id: null, match_type: null },
      );
    }
  }

  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const match = await resolveSavedScript(name, exact);

  if (relink) {
    const native = await tryOpenScriptNative({ name: match.name, title: match.title, ...opts });
    // TV 3.3.0.7992 FALLBACK (2026-08-11). The docked tab caret no longer offers
    // "Open script…" or a recent list, so the native flow dies at 'menu_items' on
    // every call. That ONE signature — and only it — hands off to the PROVEN
    // legend Source-code route, which relinks the OVERLAY host. Every other
    // native failure class keeps failing closed (legendFallbackDecision owns the
    // condition, and says why when it declines).
    const decision = legendFallbackDecision(native, opts);
    const legend = decision.fallback
      ? await tryOpenScriptViaLegend({ name: match.name, title: match.title, exact })
      : null;
    // `attempt` is whichever flow's outcome the caller is being told about.
    const attempt = legend ?? native;
    // The BUFFER VERIFICATION is the only async part of composing the answer, so
    // it happens here and the composed shape comes from the pure
    // composeRelinkOutcome (review 2026-08-11, F17 — the seam is now testable).
    let verify = null;
    if (attempt.relinked) {
      // Verify the buffer actually holds the saved source (in-page compare —
      // only booleans cross CDP). Pinned to the host whose title the relink was
      // confirmed against: a buffer compare that silently resolved the OTHER
      // editor would "verify" a relink that never touched the bound buffer.
      // On the LEGEND route that host is by construction the OVERLAY, so the
      // selector is pinned to it explicitly — inheriting the caller's opts would
      // let the compare resolve the docked editor, i.e. verify the relink against
      // a buffer the relink never touched (the 2026-08-04 pairing invariant).
      const verifyOpts = attempt.editor_host === 'overlay' && attempt.method === 'legend_source_code'
        ? { ...opts, editorHost: 'overlay', target: attempt.editor_linked_title ?? match.name }
        : opts;
      const verifySel = hostSelector(verifyOpts, attempt.editor_linked_title ?? match.name);
      // NON-FATAL SEAM (2026-08-13). The relink has ALREADY HAPPENED by the time
      // this runs — the save target moved, and that is the single fact a caller
      // must be told. Letting this verification throw discarded the entire
      // outcome: save_target_relinked, editor_linked_title, editor_host,
      // clicks_performed and save_target_state were all replaced by a bare
      // "JS evaluation error: …", so on 2026-08-13 the two live pine_open calls
      // that reached this payload (editor_host unset, and editor_host="overlay")
      // reported nothing but a SyntaxError — and reaching it means the relink had
      // already succeeded, because the guard above is `if (attempt.relinked)`. A
      // caller acting on that ("nothing happened, retry") is one Ctrl+S away
      // from the incident class this whole module exists to prevent.
      //
      // A verification is a NICE-TO-HAVE about the buffer; the relink is the
      // load-bearing fact. So a failure here degrades to
      // buffer_matches_saved:null + buffer_verify_error and the outcome is
      // still composed. It is never upgraded to a clean pass.
      try {
        verify = await evaluateAsync(`
        fetch('https://pine-facade.tradingview.com/pine-facade/get/' + ${JSON.stringify(match.id)} + '/' + ${JSON.stringify(match.version)}, { credentials: 'include', cache: 'no-store' })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            var m = ${FIND_MONACO_FOR(verifySel)};
            if (m && m.error) return { bind_error: m.error, saved_chars: (data.source || '').length };
            var buf = (m && m.editor) ? m.editor.getValue() : null;
            var src = data.source || '';
            // ESCAPING (caught 2026-08-11 round 2; SHIPPED BROKEN ANYWAY and re-fixed
            // 2026-08-13): this is a TEMPLATE LITERAL, so every backslash must survive
            // into the EMITTED page source, and that rule binds COMMENTS TOO — a
            // comment is text like any other until the page parses it.
            //
            // The 2026-08-11 note that used to sit here spelled its own example with
            // SINGLE backslashes. The template collapsed them to a real CR/LF, which
            // ended this comment line early and left the rest of the sentence to be
            // parsed as CODE: a lone slash on its own line, i.e. an unterminated regex
            // literal. Every call that reached this payload died with
            // "SyntaxError: Invalid regular expression: missing /" before the fetch
            // callback ever ran (live, TV Desktop 3.3.0.7992, 2026-08-13) — the note
            // warning about the bug WAS the bug.
            //
            // So: no escape sequence of any kind may appear in this template unless it
            // is doubled, comments included. tests/payload_syntax.test.js parses every
            // emitted payload in the repo and fails on any that does not.
            function lf(s) { return (s || '').replace(/\\r\\n/g, '\\n'); }
            // buf === null means the readback could not be TAKEN, which is UNKNOWN,
            // not a clean mismatch — the M2 contract (see composeRelinkOutcome) says
            // an untrustworthy readback reports null, never a confident false.
            return { buffer_matches_saved: buf === null ? null : lf(buf) === lf(src), buffer_chars: buf === null ? null : buf.length, saved_chars: src.length, lines: buf === null ? null : buf.split('\\n').length };
          })
          .catch(function(e) { return { error: e.message }; })
      `);
      } catch (e) {
        verify = { verify_error: e.message };
      }
    }
    return composeRelinkOutcome({ native, legend, decision, match, verify });
  }

  // relink=false: legacy buffer-only load (save target unchanged).
  // The host is resolved BEFORE the write and the write is pinned to it. The
  // linked title is then reported by the SAME evaluation that wrote the bytes:
  // previously the title was read afterwards in a separate evaluation, so
  // `namesMatch` — the check that decides whether to emit the "a save would
  // overwrite something else" warning — could be computed from one editor while
  // the source landed in the other, suppressing the warning that matters most.
  const preState = await getEditorState(opts).catch(() => null);
  if (preState?.host_error) {
    throw new Error(hostErrorMessage('pine_open', preState.host_error, preState.hosts) + ' Nothing was loaded.');
  }
  const loadSel = hostSelector(opts, preState?.linked_title);
  const loaded = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/get/' + ${JSON.stringify(match.id)} + '/' + ${JSON.stringify(match.version)}, { credentials: 'include', cache: 'no-store' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        var source = data.source || '';
        if (!source) return {error: 'Script source is empty'};
        var m = ${FIND_MONACO_FOR(loadSel)};
        if (!m) return {error: 'Monaco editor not found to inject source'};
        if (m.error) return {error: 'Monaco instance binding refused (' + m.error + ') — not writing to an arbitrary editor instance', bind: m.bind};
        m.editor.setValue(source);
        return {success: true, lines: source.split('\\n').length, editor_host: m.bind.host, editor_linked_title: m.bind.host_title};
      })
      .catch(function(e) { return {error: e.message}; })
  `);
  if (loaded?.error) {
    throw new Error(loaded.bind
      ? bindErrorMessage('pine_open', String(loaded.bind && loaded.error).replace(/^.*\((monaco_binding_[a-z_]+)\).*$/, '$1'), loaded.bind)
      : loaded.error);
  }

  // The editor's save target does NOT follow the loaded source (confirmed
  // live 2026-07-11): report the linked title so callers can verify it
  // before any save.
  const linkedTitle = loaded.editor_linked_title ?? null;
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
    editor_host: loaded.editor_host ?? null,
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
export async function neutralizeBuffer(opts = {}) {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) await throwEditorUnavailable();

  const state = await getEditorState(opts);
  if (state?.host_error) {
    throw new Error(hostErrorMessage('pine_neutralize_buffer', state.host_error, state.hosts)
      + ' Nothing was written. Neutralizing re-pastes ONE script\'s saved source into ONE buffer — both must be unambiguous.');
  }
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
  // The write below happens AFTER a network round-trip to pine-facade. The
  // pairing proof makes that gap safe: if the selected host stops linking this
  // exact title while the fetch is in flight, the bind refuses instead of
  // pasting one script's source into the other editor's buffer.
  const sel = hostSelector(opts, state.linked_title);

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
        var m = ${FIND_MONACO_FOR(sel)};
        if (!m) return {error: 'Monaco editor not found'};
        if (m.error) return {error: 'Monaco instance binding refused (' + m.error + ') — not writing to an arbitrary editor instance', bind: m.bind};
        var prev = m.editor.getValue();
        m.editor.setValue(source);
        return { success: true, previous_buffer_chars: prev.length, buffer_chars: source.length, lines: source.split('\\n').length, editor_host: m.bind.host };
      })
      .catch(function(e) { return {error: e.message}; })
  `);
  if (res?.error) {
    // A drift refusal here is the pairing proof doing its job across the fetch.
    throw new Error(res.bind && res.bind.expected !== undefined
      ? bindErrorMessage('pine_neutralize_buffer', 'monaco_binding_host_title_drift', res.bind)
      : res.error);
  }

  let badgeCleared = false;
  for (let i = 0; i < 10; i++) {
    await new Promise(r => setTimeout(r, 300));
    // Re-read the SAME host — the badge that must clear is this buffer's, not
    // the other editor's.
    const s2 = await getEditorState({ ...opts, editorHost: opts.editorHost ?? res.editor_host }).catch(() => null);
    // STRICT === false: only an OBSERVED clean badge proves the flag cleared.
    // `!s2.unsaved_badge` also accepted null/undefined — i.e. a state read that
    // never happened — and would report unsaved_badge_cleared:true without
    // evidence, the same false-success shape as the old always-false badge.
    if (s2 && s2.unsaved_badge === false) { badgeCleared = true; break; }
  }

  return {
    success: true,
    linked_title: state.linked_title,
    editor_host: res.editor_host ?? state.editor_host ?? null,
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
