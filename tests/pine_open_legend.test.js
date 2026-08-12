/**
 * Unit tests for the LEGEND FALLBACK relink route (2026-08-11).
 *
 * Defect: on TV Desktop 3.3.0.7992 the docked Pine editor's per-tab caret menu
 * holds only [save script / rename / version history / move script to right /
 * add to chart / close tab] — no "Open script…" item and no recently-used rows
 * (reproduced 4x on 2026-08-11, including on a freshly restarted app). The
 * native Open flow — the ONLY documented way to RELINK the editor's save target
 * — therefore failed closed on every call with step_failed:'menu_items'. It is a
 * TradingView UX change, not selector drift.
 *
 * Resolution under test: fall back to the chart legend's More → "Source code…"
 * action, which opens the script in the OVERLAY editor properly LINKED. The ROUTE
 * was driven by hand end to end in the 2026-08-11 session (editor_linked_title
 * matched, and a subsequent pine_save(editor_host='overlay') server-verified rev
 * 14→15).
 *
 * PROVENANCE OF THE FIXTURES — three tiers, kept distinct on purpose:
 *
 *  (a) MEASURED LIVE by this code, 2026-08-11 round 2 (CDP read-only probes +
 *      the route's own scans against the running app). The legend anatomy, all
 *      geometry in `legendFixture`, the `closed-<hash>` token (read out of the
 *      CSSOM), the CSS-gated control strip's aria-labels (laid out permanently,
 *      un-gated only by a REAL hover), the SHORTTITLE row text, the shorttitle
 *      accessor chain, and the MAXIMISED overlay editor's rect (occlusion is
 *      layout-dependent — a half-width overlay does not bury the legend).
 *      Row matching (incl. exact=true and the ambiguity refusal) was executed
 *      against the live legend and is reproduced here as fixtures.
 *  (b) MEASURED LIVE, different control: a hit-tested CDP trusted click on the
 *      OVERLAY editor's title caret opened a real TradingView menu — Save script
 *      Ctrl+S / Make a copy… / Rename… / Version history… / Move script to
 *      bottom / Create new / Open script… Ctrl+O — and Escape closed it. That
 *      settles "does Input.dispatchMouseEvent open a TV menu" (it does) and
 *      A3-N4 (the overlay caret keeps the full script menu).
 *  (c) NOT re-measured by this code — carried from the 2026-08-11 manual session,
 *      recorded in Knowledge-Base/outputs/regime-dashboard/fb13-dfii-obs/
 *      DEPLOY-RECORD.md §Legend-route measurements. Cite that section, not this
 *      comment: the 13-item legend More-menu roster (MEASURED_MENU below), and
 *      the end-to-end legend click chain (More press → menu → Source code… →
 *      overlay relink). The round-2 live run could not reach it: an overlay Pine
 *      editor was open and its dialog covers the WHOLE viewport, so the legend
 *      was occluded and the route refused at the hit-test — which is itself now
 *      a tested state (`legend_occluded`).
 *
 * The two hard constraints from the same night are ALSO under test here as
 * contracts rather than mechanics: the OS-visibility precondition must run
 * before any click, and the trusted-click coordinates must never be resolved
 * ambiguously (a mis-aimed trusted click lands on the live chart).
 *
 * The repo carries no DOM dependency, so the suite's convention is used: the
 * in-page source is materialized with `new Function` and driven against the
 * shared minimal DOM stub.
 *
 * Run: node --test tests/pine_open_legend.test.js
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LEGEND_CHROME_JS, TAB_VISIBILITY_JS, tabNotVisibleResult,
  legendStudyScanJs, legendWrapperJs, legendRowScanJs, legendMenuScanJs,
  legendFallbackDecision, legendFailureResult,
  legendHitTestJs, confirmDialogScanJs, composeRelinkOutcome,
  legendRowHoverPointJs,
} from '../src/core/pine.js';

import { El, mountDocument, installComputedStyle } from './_dom_stub.js';

afterEach(() => { delete globalThis.document; delete globalThis.window; });

const __dirname = dirname(fileURLToPath(import.meta.url));

const legendChrome = () => new Function(`${LEGEND_CHROME_JS}
  return { isSourceCode: tvmcpIsSourceCodeText, closed: tvmcpLegClosed, isMore: tvmcpIsMoreControl,
           rect: tvmcpLegRect, rows: tvmcpLegendRows, match: tvmcpMatchLegendRow,
           wrapper: tvmcpSourcesWrapper, moreIn: tvmcpMoreControlsIn, deepest: tvmcpDeepestInChain };`)();

// The builders start with a newline, so the parens are load-bearing: `return`
// followed by a line break would ASI into `return;` and yield undefined.
const run = (js) => new Function(`return (${js});`)();

const RT = '[R.S.] Regime Tile - Universal';
const JS_MID = 'JS MidnightEST';

// ── Fixtures ────────────────────────────────────────────────────────────────
// TRANSCRIBED FROM THE LIVE DOM (2026-08-11 round-2 CDP probes; hash suffix
// `quatTGAC`). Structure and every coordinate below are measured, not invented:
//
//   div.legend-quatTGAC.chart-gui-wrapper__legend
//     div.sourcesWrapper-quatTGAC[.closed-quatTGAC]     l60 t112 w2371 h99
//       div.togglerWrapper-quatTGAC
//         button.toggler-quatTGAC[aria-label="Hide indicators legend"]  centre 80,198 w29 h21
//           span.counter-quatTGAC (hidden while expanded, text = study COUNT)
//       div.sources-quatTGAC
//         div.item-quatTGAC.last-quatTGAC.blockHidden   (hidden; collapsedSourcesCounter)
//         div.item-quatTGAC.study-quatTGAC[role=toolbar]  l60 w2371 h24, one per study
//           div.noWrapWrapper-quatTGAC
//             div.titlesWrapper-quatTGAC   ← the study SHORTTITLE, alone
//             div.buttonsWrapper-quatTGAC[data-name="actions"] ← the control strip
//             div.statusesWrapper-quatTGAC
//           div.valuesWrapper-quatTGAC     ← live values ("287∅")
//
// THREE measured facts the fixture must not contradict, all load-bearing:
//   1. the row text is the SHORTTITLE, not the script name;
//   2. the ROW and the WRAPPER both span the full chart width, so their centres
//      are points over the CHART — only the small controls are clickable;
//   3. the control strip is NOT hover-MOUNTED. It is laid out permanently and
//      gated by CSS: `pointer-events:none; opacity:0` until the row is REALLY
//      hovered. (Live 2026-08-11 round 2, second pass: with the real pointer off
//      the legend the More button read pointer-events:none/opacity:0 and
//      elementFromPoint at its centre answered the chart CANVAS; with the real
//      pointer on the row TITLE the same button read pointer-events:auto/
//      opacity:1 and its height changed 24 → 22.) Synthetic dispatched events do
//      not set CSS :hover, so they do not reveal anything — the earlier
//      "hover reveal works from synthetic pointer events" reading was mistaking
//      "the rect exists" for "the control is revealed".
//
// `studies` entries are a string (name, used as its own shorttitle) or
// { name, short, values }.
// `reveal` selects which GEOMETRY/gating state the strip is in:
//   'css'    — the LIVE model: boxes always present, gated by pointer-events/
//              opacity, un-gated only by `realHover` (needs installComputedStyle)
//   'hover'  — legacy geometry model: boxes appear on a dispatched pointer event.
//              Retained because the row-matching and coordinate-resolution suites
//              are about geometry, not about the reveal mechanism.
//   'never'  — the controls-never-appear failure
//   'always' — boxes present and un-gated
const BTN_LEFT = { Hide: 119, Settings: 147, Remove: 203, More: 231 };

function legendFixture({
  closed = false, studies = [RT, JS_MID], reveal = 'hover',
  rowCls = 'withCustomTextColor-quatTGAC item-quatTGAC study-quatTGAC', rowRole = 'toolbar',
  doubleMore = false, labels = ['Hide', 'Settings', 'Remove', 'More'],
  realHover = false,
} = {}) {
  // reveal:'css' models the live gating; `realHover` is the CDP-trusted pointer.
  const cssGated = reveal === 'css';
  const gatedStyle = cssGated && !realHover
    ? { pointerEvents: 'none', opacity: '0' }
    : { pointerEvents: 'auto', opacity: '1' };
  const norm = (s) => (typeof s === 'string' ? { name: s, short: s, values: '' } : { values: '', ...s, short: s.short ?? s.name });
  const specs = studies.map(norm);
  const rows = specs.map((spec, i) => {
    const top = 112 + i * 24;
    const btnLabels = doubleMore ? [...labels, 'More'] : labels;
    const buttons = btnLabels.map((lab, k) => new El('button', {
      cls: 'button-quatTGAC apply-common-tooltip accessible-quatTGAC',
      attrs: { 'aria-label': lab },
      // reveal:'css' — ALWAYS laid out (the live truth); gating is the style bag.
      visible: reveal === 'always' || cssGated,
      style: cssGated ? gatedStyle : {},
      rect: { left: BTN_LEFT[lab] ?? (259 + k * 28), top, width: 28, height: 24 },
    }));
    const buttonsWrapper = new El('div', {
      cls: 'buttonsWrapper-quatTGAC',
      attrs: { 'data-name': 'actions' },
      rect: { left: 105, top, width: (reveal === 'always' || cssGated) ? 140 : 0, height: 24 },
      children: buttons,
    });
    if (cssGated) buttonsWrapper.style = { ...gatedStyle };
    const row = new El('div', {
      cls: rowCls,
      attrs: rowRole ? { role: rowRole } : {},
      // LIVE-MEASURED: the row div is itself pointer-events:none, so its centre is
      // NOT a hover target even though its rect spans the whole chart width. The
      // hoverable surface is the title cluster.
      style: cssGated ? { pointerEvents: 'none' } : {},
      rect: { left: 60, top, width: 2371, height: 24 },
      children: [
        new El('div', {
          cls: 'noWrapWrapper-quatTGAC',
          style: cssGated ? { pointerEvents: 'auto' } : {},
          rect: { left: 66, top, width: 59, height: 24 },
          children: [
            new El('div', {
              cls: 'titlesWrapper-quatTGAC', text: spec.short,
              style: cssGated ? { pointerEvents: 'auto' } : {},
              rect: { left: 66, top, width: 59, height: 24 } }),
            buttonsWrapper,
            new El('div', { cls: 'statusesWrapper-quatTGAC', rect: { left: 125, top, width: 0, height: 24 } }),
          ],
        }),
        new El('div', {
          cls: 'valuesWrapper-quatTGAC', text: spec.values,
          rect: { left: 130, top, width: spec.values ? 30 : 0, height: 24 },
        }),
      ],
      onEvent: (type) => {
        if (reveal !== 'hover') return;
        if (/^(pointerover|pointerenter|mouseover|mouseenter|mousemove)$/.test(type)) {
          for (const b of buttons) b.visible = true;
          buttonsWrapper._rect = { left: 105, top, width: 140, height: 24 };
        }
      },
    });
    return row;
  });
  // The hidden collapsed-counter row that lives alongside the study rows, and the
  // toggler whose counter span carries the study COUNT as text even when hidden —
  // the two nodes whose text a broad scan reported as legend "rows" on the live DOM.
  const lastRow = new El('div', {
    cls: 'item-quatTGAC last-quatTGAC blockHidden-wVrpb0RA', visible: false,
    children: [new El('span', { cls: 'collapsedSourcesCounter-quatTGAC', text: String(specs.length), visible: false })],
  });
  const sources = new El('div', {
    cls: 'sources-quatTGAC',
    // F11: the legend's CONTAINERS are pointer-events:none too, not just the rows.
    // That is what makes document.elementFromPoint fall all the way through to the
    // chart CANVAS at an un-revealed control's centre — the live at_point on the
    // 2026-08-11 round-2 failure. Without it the stub answered the sources DIV and
    // the fixture quietly stopped modelling the defect its test title names.
    style: cssGated ? { pointerEvents: 'none' } : {},
    rect: { left: 60, top: 112, width: 2371, height: 24 * specs.length },
    // Study rows are HIDDEN when the legend is collapsed (live: the collapsed
    // wrapper shows only the toggler strip).
    children: [lastRow, ...rows.map((r) => { if (closed) r.visible = false; return r; })],
  });
  const toggler = new El('button', {
    cls: 'toggler-quatTGAC pane-button-wVrpb0RA apply-common-tooltip accessible-quatTGAC',
    attrs: { 'aria-label': closed ? 'Show indicators legend' : 'Hide indicators legend' },
    rect: { left: 66, top: 188, width: 29, height: 21 },
    children: [
      new El('div', { cls: 'iconArrow-quatTGAC', rect: { left: 66, top: 188, width: 27, height: 19 } }),
      new El('span', { cls: 'counter-quatTGAC', text: String(specs.length), visible: closed }),
    ],
  });
  const wrapper = new El('div', {
    cls: `sourcesWrapper-quatTGAC${closed ? ' closed-quatTGAC' : ''}`,
    style: cssGated ? { pointerEvents: 'none' } : {},
    rect: { left: 60, top: 112, width: 2371, height: closed ? 27 : 99 },
    children: [
      new El('div', { cls: 'togglerWrapper-quatTGAC', rect: { left: 60, top: 184, width: 47, height: 27 }, children: [toggler] }),
      sources,
    ],
  });
  // The chart CANVAS the legend floats over. It is what document.elementFromPoint
  // answers when a legend control is pointer-events:none — i.e. what a trusted
  // click at an un-revealed "More" would have hit (live at_point on the
  // 2026-08-11 round-2 failure: CANVAS "Chart for CME_MINI:NQ1!, 5 minutes").
  const canvas = new El('canvas', {
    attrs: { 'aria-label': 'Chart for CME_MINI:NQ1!, 5 minutes' },
    rect: { left: 0, top: 0, width: 2371, height: 1200 },
  });
  return new El('div', {
    cls: 'chart-container',
    children: [
      canvas,
      new El('div', {
        cls: 'legend-quatTGAC noWrap-quatTGAC chart-gui-wrapper__legend',
        style: cssGated ? { pointerEvents: 'none' } : {},
        children: [wrapper],
      }),
    ],
  });
}

// The overlay Pine editor dialog in its MAXIMISED layout, measured live
// 2026-08-11: l16 t50 w2544 h1304 over a 2560x1354 viewport, which does bury the
// chart legend — a coordinate click there lands inside a live Monaco buffer.
//
// Occlusion is LAYOUT-dependent, NOT a property of "an overlay is open" (the
// earlier blanket claim is corrected). Measured the same day at l1282 t50 w1278
// h1304 — the right half only — the legend stayed fully reachable and the route
// relinked repeatedly with an overlay up, including immediately after its own
// success. This fixture models the maximised case deliberately: it is the one the
// hit-test has to refuse.
function overlayEditorFixture() {
  return new El('div', {
    cls: 'editorBaseLayoutContainer-dialog-mImut1T6',
    rect: { left: 16, top: 50, width: 2544, height: 1304 },
    children: [new El('div', {
      cls: 'monaco-editor pine-editor-monaco',
      rect: { left: 36, top: 110, width: 2504, height: 1221 },
      children: [new El('div', { cls: 'view-line', rect: { left: 60, top: 110, width: 2400, height: 19 } })],
    })],
  });
}

// The legend More-menu texts, in order — PROVENANCE TIER (c): the full roster was
// transcribed in the 2026-08-11 MANUAL session (DEPLOY-RECORD.md §Legend-route
// measurements). Round 2's FIRST pass could not open this menu (the legend was
// occluded by a MAXIMISED overlay editor), but its SECOND pass did: the menu
// populated and "Source code…" was hit-tested, pressed and carried through to a
// relink. What that pass did not do is re-transcribe the whole roster. So treat
// the item LIST as the manual session's observation and the working "Source code…"
// item as live-confirmed; the code only ever matches "Source code…" out of
// whatever renders.
const MEASURED_MENU = [
  'Add alert on RT…', 'Add indicator/strategy on RT…', 'Add this indicator to favorites',
  'Visual order', 'Visibility on intervals', 'Move to', 'Pin to scale', 'Source code…',
  'Copy', 'Hide', 'Remove', 'Object tree', 'Settings…',
];
// The DEAD docked-tab menu that makes the fallback necessary at all.
const DEAD_TAB_MENU = [
  'Save script', 'Rename…', 'Version history…', 'Move script to right', 'Add to chart', 'Close tab',
];

function menuFixture(items = MEASURED_MENU, { visible = true, zeroArea = false } = {}) {
  return new El('div', {
    cls: 'chart-container',
    children: [new El('div', {
      cls: 'menuWrap-Poi33445',
      attrs: { role: 'menu' },
      visible,
      children: items.map((t, i) => new El('div', {
        cls: 'item-Poi33445',
        attrs: { role: 'menuitem' },
        text: t,
        visible,
        rect: { left: 300, top: 200 + i * 26, width: zeroArea ? 0 : 220, height: zeroArea ? 0 : 26 },
      })),
    })],
  });
}

// ── A. The OS-visibility precondition ───────────────────────────────────────
describe('OS-visibility precondition (Electron pauses UI on an occluded tab)', () => {
  it('TAB_VISIBILITY_JS reports visible only for visibilityState === "visible"', () => {
    globalThis.document = { visibilityState: 'visible', hidden: false };
    assert.deepEqual(run(TAB_VISIBILITY_JS), { visibility_state: 'visible', hidden: false, visible: true });
    globalThis.document = { visibilityState: 'hidden', hidden: true };
    assert.deepEqual(run(TAB_VISIBILITY_JS), { visibility_state: 'hidden', hidden: true, visible: false });
  });

  it('an unreadable visibility state is NOT reported as visible (fails closed)', () => {
    globalThis.document = {};
    const r = run(TAB_VISIBILITY_JS);
    assert.equal(r.visible, false);
    assert.equal(r.visibility_state, null);
  });

  it('the precondition failure claims UNCHANGED — it is the one path with zero clicks', () => {
    const r = tabNotVisibleResult('hidden');
    assert.equal(r.relinked, false);
    assert.equal(r.step_failed, 'tab_not_visible');
    assert.equal(r.visibility_state, 'hidden');
    assert.equal(r.save_target_state, 'UNCHANGED');
    assert.equal(r.menu_clicked, false);
    assert.deepEqual(r.clicks_performed, []);
    assert.equal(r.method, 'legend_source_code');
  });

  it('the failure text names the mechanism AND the remedy (an operator must be able to act)', () => {
    const r = tabNotVisibleResult(null);
    assert.match(r.reason, /Electron pauses rendering-dependent UI/i);
    assert.match(r.reason, /tab_switch re-points the CDP binding WITHOUT moving the native/i);
    assert.match(r.reason, /document\.visibilityState === "visible"/);
    assert.match(r.reason, /Nothing was clicked/i);
    assert.equal(r.visibility_state, null, 'an unknown state is reported as null, not omitted');
  });
});

// ── B. The matchers ─────────────────────────────────────────────────────────
describe('tvmcpIsSourceCodeText — both ellipsis spellings', () => {
  const m = legendChrome().isSourceCode;

  it('matches the U+2026 ellipsis, three ASCII dots, and no ellipsis at all', () => {
    assert.equal(m('Source code…'), true, 'U+2026 (what TV renders)');
    assert.equal(m('Source code...'), true, 'three ASCII dots');
    assert.equal(m('Source code'), true);
    assert.equal(m('  source   CODE … '), true, 'normalised whitespace + case');
  });

  it('does not match any other row of the MEASURED legend menu', () => {
    for (const t of MEASURED_MENU.filter((x) => !/^source code/i.test(x))) {
      assert.equal(m(t), false, `"${t}" must not read as the source-code item`);
    }
  });

  it('does not match anything in the DEAD docked-tab menu (the fallback trigger state)', () => {
    for (const t of DEAD_TAB_MENU) assert.equal(m(t), false);
  });

  it('is anchored at the START, so "View source code" is not a match', () => {
    assert.equal(m('View source code'), false);
    assert.equal(m(''), false);
    assert.equal(m(null), false);
  });
});

describe('tvmcpLegClosed — token-anchored collapse detection', () => {
  const closed = (cls) => legendChrome().closed({ className: cls });

  it('reads the measured collapsed wrapper as closed', () => {
    assert.equal(closed('sourcesWrapper-Asd45678 closed-Fgh90123'), true);
    assert.equal(closed('isClosed-Fgh90123 sourcesWrapper-Asd45678'), true);
    assert.equal(closed('collapsed-Fgh90123'), true);
  });

  it('reads an expanded wrapper as open', () => {
    assert.equal(closed('sourcesWrapper-Asd45678'), false);
    assert.equal(closed(''), false);
    assert.equal(closed(undefined), false);
  });

  it('REGRESSION GUARD (same class as inactive-/active- 2026-08-03): substrings must not match', () => {
    // A bare /closed/i test says TRUE for all three — and a wrapper wrongly read
    // as collapsed gets a trusted click aimed at it, i.e. a stray click on the
    // live chart legend.
    assert.equal(closed('unclosed-Fgh90123'), false);
    assert.equal(closed('disclosed-Fgh90123'), false);
    assert.equal(closed('enclosedPanel-Fgh90123'), false);
  });
});

describe('tvmcpIsMoreControl — aria-label resolution', () => {
  const isMore = (label) => legendChrome().isMore({ getAttribute: (n) => (n === 'aria-label' ? label : null) });

  it('resolves the measured "More" control', () => {
    assert.equal(isMore('More'), true);
    assert.equal(isMore('more'), true);
    assert.equal(isMore('More actions'), true);
  });

  it('never resolves its measured siblings (Hide | Settings | Remove)', () => {
    for (const l of ['Hide', 'Settings', 'Remove']) assert.equal(isMore(l), false, `${l} is not the More control`);
  });

  it('is word-anchored: "Remove" must not match on a bare substring', () => {
    // 'remove'.indexOf('more') === -1, but 'Show more items' / 'No more data'
    // would match a naive contains test. Only a LEADING "more" counts.
    assert.equal(isMore('Show more items'), false);
    assert.equal(isMore('Remove indicator'), false);
    assert.equal(isMore(''), false);
    assert.equal(isMore(null), false);
  });
});

describe('tvmcpSourcesWrapper + legendWrapperJs', () => {
  it('finds the wrapper and reports it EXPANDED with a clickable rect', () => {
    mountDocument(legendFixture());
    const r = run(legendWrapperJs());
    assert.equal(r.wrapper_found, true);
    assert.equal(r.closed, false);
    assert.equal(r.row_count, 2);
    assert.ok(r.rect.w > 0 && r.rect.h > 0, 'a coordinate click needs a non-zero rect');
  });

  it('reports the COLLAPSED wrapper and the TOGGLER coordinate that expands it', () => {
    mountDocument(legendFixture({ closed: true }));
    const r = run(legendWrapperJs());
    assert.equal(r.closed, true);
    assert.match(r.class_name, /closed-/);
    // No ANCHORED study rows: the measured anchors resolve nothing while the legend
    // is collapsed. row_count may still be non-zero because the degraded text tier
    // picks up the toggler's counter text and the (stub-visible) rows container —
    // which is exactly the artifact that made round 1's row_texts read
    // ["3", "vol107∅nq oddsinsidenite"] on the live app.
    assert.equal(r.anchored_row_count, 0, 'a collapsed legend exposes no anchored study rows');
    // THE COORDINATE THAT MUST BE CLICKED (live-measured 2026-08-11): the toggler
    // button, not the wrapper. The wrapper's own centre is x1246 - a point over the
    // middle of the chart, because its rect spans the full chart width. Round 1
    // aimed a trusted click there.
    assert.equal(r.toggler_found, true);
    assert.deepEqual({ x: r.toggler_rect.x, y: r.toggler_rect.y, w: r.toggler_rect.w }, { x: 81, y: 199, w: 29 });
    assert.ok(r.rect.x > 1000, 'the wrapper centre really is out over the chart - never a click target');
  });

  it('reports wrapper_found:false when the legend is absent (no click is attempted)', () => {
    mountDocument(new El('div', { cls: 'chart-container', children: [new El('div', { cls: 'other' })] }));
    assert.deepEqual(run(legendWrapperJs()), { wrapper_found: false });
  });

  it('SAFETY (A3-N1): counts the wrappers so a MULTI-CHART layout can be refused', () => {
    // One wrapper per pane in a multi-chart layout. The wrapper is resolved
    // first-visible DOCUMENT-WIDE, so without a count the route can drive a pane
    // that is not the ACTIVE chart whose studies were verified — and the row-level
    // ambiguity refusal never enumerates the other pane's rows to refuse on.
    // Ryan's primary consumer is a 4-up dashboard, so this axis is live.
    const oneUp = legendFixture();
    mountDocument(oneUp);
    const single = run(legendWrapperJs());
    assert.equal(single.wrapper_count, 1);
    assert.equal(single.visible_wrapper_count, 1);

    mountDocument(new El('div', {
      cls: 'chart-container',
      children: [legendFixture(), legendFixture({ studies: [JS_MID] })],
    }));
    const multi = run(legendWrapperJs());
    assert.equal(multi.wrapper_found, true);
    assert.equal(multi.wrapper_count, 2);
    assert.equal(multi.visible_wrapper_count, 2, 'the count is what lets B2 fail closed before any click');
  });

  it('a HIDDEN wrapper is reported visible:false (F15 — not a missing row)', () => {
    const root = legendFixture();
    root.querySelectorAll('[class*="sourcesWrapper"]')[0].visible = false;
    mountDocument(root);
    const r = run(legendWrapperJs());
    assert.equal(r.wrapper_found, true, 'the fallback still returns the node');
    assert.equal(r.visible, false, 'so the route can fail legend_collapsed instead of misreading legend_row');
    assert.equal(r.visible_wrapper_count, 0);
  });
});

// ── C. Row resolution + hover reveal ────────────────────────────────────────
describe('legendRowScanJs — row match, hover reveal, More coordinates', () => {
  it('matches the row EXACTLY and returns the measured More coordinates', () => {
    mountDocument(legendFixture());
    const r = run(legendRowScanJs({ name: RT }));
    assert.equal(r.row_found, true);
    assert.equal(r.match_type, 'exact');
    // Live-measured button geometry (w28 h24; More at x245 on the row at y148, so
    // x245/y124 for row 0). The ROW rect centre is x1246 - mid-chart - which is
    // exactly why only the button coordinate is ever clicked.
    assert.deepEqual(r.more, { x: 245, y: 124, w: 28, h: 24 }, 'the measured More button centre (w28 h24)');
    assert.deepEqual(r.row_rect, { x: 1246, y: 124, w: 2371, h: 24 });
    assert.deepEqual(r.controls_seen, ['Hide', 'Settings', 'Remove', 'More']);
  });

  it('the hover sequence is what reveals the strip (controls are hidden before it)', () => {
    const root = legendFixture();
    mountDocument(root);
    const more = root.querySelectorAll('[aria-label="More"]')[0];
    assert.equal(more.visible, false, 'fixture must start un-hovered, like the live legend');
    const r = run(legendRowScanJs({ name: RT }));
    assert.deepEqual(r.hovered, ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']);
    assert.equal(more.visible, true, 'the dispatched pointer sequence mounted the control strip');
    assert.ok(r.more);
  });

  it('picks the row of the REQUESTED study, never the neighbour', () => {
    mountDocument(legendFixture({ studies: [JS_MID, RT] }));
    const r = run(legendRowScanJs({ name: RT }));
    // Row 0 is JS MidnightEST (top 112 → centre y124); RT is row 1 (centre y148).
    assert.equal(r.more.y, 148, 'the More control measured must belong to the RT row');
  });

  it('SAFETY: two "More" controls in scope refuse rather than aim a trusted click at one', () => {
    mountDocument(legendFixture({ doubleMore: true }));
    const r = run(legendRowScanJs({ name: RT }));
    assert.equal(r.row_found, true);
    assert.equal(r.more, null, 'a mis-aimed trusted click lands on the live chart — refuse instead');
    assert.equal(r.more_error, 'ambiguous');
    assert.equal(r.more_candidates, 2);
  });

  it('reports controls_seen when the strip never mounts (diagnosable failure)', () => {
    mountDocument(legendFixture({ reveal: 'never' }));
    const r = run(legendRowScanJs({ name: RT }));
    assert.equal(r.row_found, true);
    assert.equal(r.more, null);
    assert.equal(r.more_error, 'absent');
    assert.deepEqual(r.controls_seen, [], 'nothing was visible — and that is what is reported');
  });

  it('a name miss reports the row texts it actually saw (menu_items honesty pattern)', () => {
    mountDocument(legendFixture());
    const r = run(legendRowScanJs({ name: 'Nonexistent Script' }));
    assert.equal(r.row_found, false);
    assert.equal(r.match_reason, 'no_match');
    assert.deepEqual(r.row_texts, [RT.toLowerCase(), JS_MID.toLowerCase()]);
  });

  it('exact=true forbids the substring tier; exact=false allows a UNIQUE substring', () => {
    mountDocument(legendFixture());
    assert.equal(run(legendRowScanJs({ name: 'Regime Tile', exact: true })).row_found, false);
    const loose = run(legendRowScanJs({ name: 'Regime Tile', exact: false }));
    assert.equal(loose.row_found, true);
    assert.equal(loose.match_type, 'substring');
    assert.equal(loose.more.y, 124);
  });

  it('an EXACT hit on the TITLE is not downgraded by a substring hit on the NAME', () => {
    // pine-facade returns both scriptName and scriptTitle, and they differ. If the
    // matcher interleaves the two tests, a row that EXACTLY equals the title is
    // classified 'substring' because the name matched loosely first — and a fuzzy
    // classification is what the exact/substring ladder exists to avoid.
    mountDocument(legendFixture({ studies: ['Regime Tile Universal'] }));
    const r = run(legendRowScanJs({ name: 'Regime Tile', title: 'Regime Tile Universal' }));
    assert.equal(r.row_found, true);
    assert.equal(r.match_type, 'exact');
  });

  it('falls through to the text tier when BOTH measured row anchors churn away', () => {
    // The anchors ARE measured now (item-/study-/role=toolbar), so this tier is the
    // next-drift degradation rather than the primary path - and it must still land
    // on a leaf, never on a concatenated container.
    mountDocument(legendFixture({ rowCls: 'someOtherRow-Qwe12345', rowRole: null }));
    const r = run(legendRowScanJs({ name: RT }));
    assert.equal(r.row_found, true);
    assert.equal(r.more.x, 245, 'the deepest text match still walks UP to the row that owns More');
  });

  it('an EXACT hit still wins over a substring sibling (resolveSavedScript order)', () => {
    mountDocument(legendFixture({ studies: [RT, `${RT} copy`] }));
    const r = run(legendRowScanJs({ name: RT, exact: false }));
    assert.equal(r.match_type, 'exact');
    assert.equal(r.more.y, 124, 'the exactly-named row, not its "copy" neighbour');
  });

  it('refuses when two UNRELATED rows substring-match (never "the first one that contains it")', () => {
    mountDocument(legendFixture({ studies: [RT, `${RT} copy`] }));
    const r = run(legendRowScanJs({ name: 'Regime Tile', exact: false }));
    assert.equal(r.row_found, false);
    assert.equal(r.match_reason, 'ambiguous');
    assert.equal(r.candidates, 2);
  });
});

describe('tvmcpDeepestInChain — nested matches are ONE row; siblings are not', () => {
  it('collapses an ancestor/descendant pair to the deepest node', () => {
    const deep = new El('span', { text: 'x' });
    const outer = new El('div', { children: [deep] });
    assert.equal(legendChrome().deepest([outer, deep]), deep);
    assert.equal(legendChrome().deepest([deep, outer]), deep);
  });

  it('returns null for two unrelated nodes (refuse, do not guess)', () => {
    const a = new El('div', { text: 'a' });
    const b = new El('div', { text: 'b' });
    new El('div', { children: [a, b] });
    assert.equal(legendChrome().deepest([a, b]), null);
  });
});

// ── D. The More menu ────────────────────────────────────────────────────────
describe('legendMenuScanJs — "Source code…" resolution', () => {
  it('finds the item in the MEASURED menu and returns its click coordinate', () => {
    mountDocument(menuFixture());
    const r = run(legendMenuScanJs());
    assert.equal(r.menu_open, true);
    assert.equal(r.found, true);
    assert.equal(r.item.text, 'Source code…');
    assert.deepEqual({ x: r.item.x, y: r.item.y }, { x: 410, y: 395 });
    assert.equal(r.items_seen.length, 13);
  });

  it('reports the item texts actually present when the source-code row is absent', () => {
    mountDocument(menuFixture(DEAD_TAB_MENU));
    const r = run(legendMenuScanJs());
    assert.equal(r.found, false);
    assert.equal(r.menu_open, true);
    assert.deepEqual(r.items_seen, DEAD_TAB_MENU);
  });

  it('an un-rendered menu is menu_open:false — the OS-occluded-tab signature', () => {
    mountDocument(menuFixture(MEASURED_MENU, { visible: false }));
    const r = run(legendMenuScanJs());
    assert.equal(r.menu_open, false);
    assert.equal(r.found, false);
    assert.deepEqual(r.items_seen, []);
  });

  it('F18: a non-menu popup does NOT report menu_open (the container list is broad)', () => {
    // `[class*="dropdown"]` / `[class*="popup"]` match plenty of TV chrome that is
    // not a menu, and `[class*="item-"]` / `[class*="row-"]` match plenty of
    // non-menu rows. menu_open is what tells an operator "a menu rendered but had
    // no Source-code row" apart from "the menu never populated at all" (the
    // OS-occluded-tab signature), so it must come from menu-SHAPED chrome only.
    mountDocument(new El('div', {
      cls: 'chart-container',
      children: [new El('div', {
        cls: 'popup-Zzz00011',
        children: [
          new El('div', { cls: 'row-Zzz00011', text: 'Last price', rect: { left: 10, top: 10, width: 80, height: 20 } }),
          new El('div', { cls: 'item-Zzz00011', text: '24 550.25', rect: { left: 10, top: 30, width: 80, height: 20 } }),
        ],
      })],
    }));
    const r = run(legendMenuScanJs());
    assert.equal(r.menu_open, false, 'not a menu — reporting menu_open here misdiagnoses the failure');
    assert.equal(r.found, false);
  });

  it('F18: role="menu" WITHOUT role=menuitem rows still counts as an open menu', () => {
    mountDocument(new El('div', {
      cls: 'chart-container',
      children: [new El('div', {
        cls: 'menuWrap-Poi33445',
        attrs: { role: 'menu' },
        children: [new El('div', { cls: 'item-Poi33445', text: 'Settings…', rect: { left: 10, top: 10, width: 80, height: 20 } })],
      })],
    }));
    const r = run(legendMenuScanJs());
    assert.equal(r.menu_open, true);
    assert.deepEqual(r.items_seen, ['Settings…']);
  });

  it('a zero-area item is NOT clicked (present in the DOM, not hit-testable)', () => {
    mountDocument(menuFixture(MEASURED_MENU, { zeroArea: true }));
    const r = run(legendMenuScanJs());
    assert.equal(r.found, false, 'no coordinate may be handed to a trusted click');
    assert.ok(r.items_seen.includes('Source code…'), 'but the text is still reported');
  });
});

// ── E. Study presence on the ACTIVE chart ───────────────────────────────────
function stubChart(studies, { api = 'activeChart', byId = null, throwById = false } = {}) {
  const chart = {
    getAllStudies: () => studies,
    // The live accessor for a study's SHORTTITLE (2026-08-11). Absent by default so
    // the pre-existing cases still exercise the degraded "no shorttitle" path.
    ...(byId || throwById
      ? { getStudyById: (id) => { if (throwById) throw new Error('getStudyById exploded'); return byId[id] ?? null; } }
      : {}),
  };
  globalThis.window = api === 'activeChart'
    ? { TradingViewApi: { activeChart: () => chart } }
    : { TradingViewApi: { _activeChartWidgetWV: { value: () => chart } } };
}

describe('legendStudyScanJs — the study must be on the ACTIVE chart', () => {
  it('resolves an exact match and reports the study id', () => {
    stubChart([{ id: 'st1', name: JS_MID }, { id: 'st2', name: RT }]);
    const r = run(legendStudyScanJs({ name: RT }));
    assert.equal(r.ok, true);
    assert.equal(r.present, true);
    assert.equal(r.study_id, 'st2');
    assert.equal(r.match_type, 'exact');
    assert.equal(r.api, 'activeChart');
  });

  it('falls back to _activeChartWidgetWV.value() (the accessor chart.js uses)', () => {
    stubChart([{ id: 'st2', name: RT }], { api: 'widget' });
    const r = run(legendStudyScanJs({ name: RT }));
    assert.equal(r.ok, true);
    assert.equal(r.api, 'activeChartWidgetWV');
  });

  it('reports present:false WITH the studies it saw (so the remedy is actionable)', () => {
    stubChart([{ id: 'st1', name: JS_MID }]);
    const r = run(legendStudyScanJs({ name: RT }));
    assert.equal(r.ok, false);
    assert.equal(r.present, false);
    assert.deepEqual(r.studies_seen, [JS_MID]);
  });

  it('two matching studies refuse — which legend row to drive is genuinely ambiguous', () => {
    stubChart([{ id: 'a', name: RT }, { id: 'b', name: RT }]);
    const r = run(legendStudyScanJs({ name: RT }));
    assert.equal(r.ok, false);
    assert.equal(r.ambiguous, true);
    assert.match(r.reason, /genuinely ambiguous/);
  });

  it('exact=true forbids the substring tier (mirrors resolveSavedScript)', () => {
    stubChart([{ id: 'a', name: RT }]);
    assert.equal(run(legendStudyScanJs({ name: 'Regime Tile', exact: true })).ok, false);
    assert.equal(run(legendStudyScanJs({ name: 'Regime Tile', exact: false })).match_type, 'substring');
  });

  it('an EXACT title hit is not downgraded by a loose name hit (same ordering rule)', () => {
    stubChart([{ id: 'a', name: 'Regime Tile Universal' }]);
    const r = run(legendStudyScanJs({ name: 'Regime Tile', title: 'Regime Tile Universal' }));
    assert.equal(r.ok, true);
    assert.equal(r.match_type, 'exact');
  });

  // SHORTTITLE resolution (live-confirmed 2026-08-11): the legend renders it, so
  // the study scan is where it has to come from. Accessor chain:
  // getStudyById(id)._study.metaInfo (function OR object) -> shortDescription.
  it('resolves short_title through metaInfo() as a FUNCTION (one live shape)', () => {
    stubChart([{ id: 'st2', name: RT }], {
      byId: { st2: { _study: { metaInfo: () => ({ shortDescription: 'RT', description: RT }) } } },
    });
    assert.equal(run(legendStudyScanJs({ name: RT })).short_title, 'RT');
  });

  it('resolves short_title through metaInfo as an OBJECT (the other live shape)', () => {
    stubChart([{ id: 'st2', name: RT }], {
      byId: { st2: { _study: { metaInfo: { shortDescription: 'RT', description: RT } } } },
    });
    assert.equal(run(legendStudyScanJs({ name: RT })).short_title, 'RT');
  });

  it('DEGRADES to null (never throws) when metaInfo moves — name/title matching still runs', () => {
    stubChart([{ id: 'st2', name: RT }], { byId: { st2: { _study: {} } } });
    assert.equal(run(legendStudyScanJs({ name: RT })).short_title, null);
    stubChart([{ id: 'st2', name: RT }], { throwById: true });
    const r = run(legendStudyScanJs({ name: RT }));
    assert.equal(r.ok, true, 'a study that resolves must not be lost to a shorttitle read failure');
    assert.equal(r.short_title, null);
  });

  it('an unreadable chart API fails CLOSED with present:null (not "absent")', () => {
    globalThis.window = {};
    const r = run(legendStudyScanJs({ name: RT }));
    assert.equal(r.ok, false);
    assert.equal(r.present, null, 'unreadable is NOT the same claim as not-on-chart');
    assert.match(r.reason, /active chart could not be resolved/);
  });
});

// ── F. The fallback trigger condition (scope discipline) ────────────────────
describe('legendFallbackDecision — ONLY the 3.3.0.7992 dead-menu signature', () => {
  it("triggers on step_failed:'menu_items'", () => {
    assert.deepEqual(legendFallbackDecision({ relinked: false, step_failed: 'menu_items' }), { fallback: true });
  });

  it('does NOT trigger on any other native failure class', () => {
    for (const step of ['open_menu', 'open_dialog_render', 'dialog_search', 'dialog_row',
      'row_activation', 'confirm_dialog', 'verify_linked_title']) {
      const d = legendFallbackDecision({ relinked: false, step_failed: step });
      assert.equal(d.fallback, false, `${step} must keep failing closed`);
      assert.match(d.skip_reason, /not the TV 3\.3\.0\.7992 dead-menu signature/);
    }
  });

  it('does not trigger when the native flow SUCCEEDED', () => {
    const d = legendFallbackDecision({ relinked: true });
    assert.equal(d.fallback, false);
    assert.match(d.skip_reason, /did not fail/);
  });

  it("refuses when the caller pinned editor_host='docked' (this route only relinks the overlay)", () => {
    const native = { relinked: false, step_failed: 'menu_items' };
    for (const opts of [{ editor_host: 'docked' }, { editorHost: 'docked' }]) {
      const d = legendFallbackDecision(native, opts);
      assert.equal(d.fallback, false);
      assert.match(d.skip_reason, /only relink the OVERLAY editor/);
    }
  });

  it("runs when the caller pinned editor_host='overlay' (both spellings)", () => {
    const native = { relinked: false, step_failed: 'menu_items' };
    assert.equal(legendFallbackDecision(native, { editor_host: 'overlay' }).fallback, true);
    assert.equal(legendFallbackDecision(native, { editorHost: 'Overlay' }).fallback, true);
  });

  it('A2-N1: a pinned TARGET is refused too — hostSelector treats it as host selection', () => {
    // `target` selects the host BY the script it already links (typically the
    // docked one). Running the legend route there relinks the OVERLAY instead —
    // the same "satisfied in a host the caller did not choose" substitution the
    // editor_host='docked' refusal exists to prevent.
    const native = { relinked: false, step_failed: 'menu_items' };
    const d = legendFallbackDecision(native, { target: JS_MID });
    assert.equal(d.fallback, false);
    assert.match(d.skip_reason, /pinned target/);
    assert.match(d.skip_reason, /only relink the OVERLAY editor/);
    // An explicit overlay pin alongside the target AUTHORIZES it.
    assert.equal(legendFallbackDecision(native, { target: JS_MID, editor_host: 'overlay' }).fallback, true);
    // An empty-string target is not a target (mirrors hostSelector's normalization).
    assert.equal(legendFallbackDecision(native, { target: '   ' }).fallback, true);
  });

  it('a missing/malformed native result never triggers a click-driving flow', () => {
    assert.equal(legendFallbackDecision(null).fallback, false);
    assert.equal(legendFallbackDecision(undefined).fallback, false);
    assert.equal(legendFallbackDecision({}).fallback, false);
  });
});

// ── G. Result-shape honesty ─────────────────────────────────────────────────
describe('legendFailureResult — UNCHANGED only before the first click', () => {
  const meta = { name: RT, script_id: 'USER;abc', native_attempt: { step_failed: 'menu_items', reason: 'no Open script item' } };

  it('a pre-click failure may claim the save target is UNCHANGED', () => {
    const r = legendFailureResult(tabNotVisibleResult('hidden'), meta);
    assert.equal(r.success, false);
    assert.equal(r.save_target_state, 'UNCHANGED');
    assert.equal(r.step_failed, 'tab_not_visible');
    assert.equal(r.visibility_state, 'hidden');
    assert.match(r.error, /BEFORE anything was clicked/);
    assert.match(r.error, /nothing was loaded and the save target is unchanged/);
  });

  it('CRITICAL: once clicks have landed the state is UNKNOWN, never "unchanged"', () => {
    // Clicks here are aimed at COORDINATES; a stale coordinate lands somewhere on
    // the live chart. Claiming the link survived is the false reassurance the
    // 2026-08-04 menu_clicked rule removed from the native flow.
    const r = legendFailureResult({
      step_failed: 'overlay_link_verify',
      save_target_state: 'UNKNOWN',
      clicks_performed: ['legend_more', 'source_code_item'],
      reason: 'the overlay editor header shows "JS MidnightEST"',
      editor_host: 'overlay',
    }, meta);
    assert.equal(r.save_target_state, 'UNKNOWN');
    assert.match(r.error, /AFTER dispatching pointer clicks/);
    assert.match(r.error, /may or may not have changed/);
    assert.doesNotMatch(r.error, /save target is unchanged/);
    assert.match(r.error, /VERIFY the editor-linked title before ANY save/);
    assert.deepEqual(r.clicks_performed, ['legend_more', 'source_code_item']);
  });

  it('carries the NATIVE route label when the shared precondition aborts before either route', () => {
    // openScript checks OS-visibility once, before the native flow's first click,
    // so the same failure shape must be able to speak for that route too.
    const r = legendFailureResult(tabNotVisibleResult('hidden', { method: 'native_open' }), meta);
    assert.equal(r.method, 'native_open');
    assert.match(r.error, /^Native Open flow failed at step "tab_not_visible" BEFORE anything was clicked/);
    assert.equal(r.save_target_state, 'UNCHANGED');
  });

  it('always carries the native attempt detail (the dead primary route stays visible)', () => {
    const r = legendFailureResult({ step_failed: 'legend_row', save_target_state: 'UNCHANGED' }, meta);
    assert.deepEqual(r.native_attempt, { step_failed: 'menu_items', reason: 'no Open script item' });
    assert.equal(r.method, 'legend_source_code');
    assert.equal(r.save_target_relinked, false);
    assert.equal(r.name, RT);
    assert.equal(r.script_id, 'USER;abc');
  });

  it('passes the diagnostics through: menu items seen, legend rows seen', () => {
    const r = legendFailureResult({
      step_failed: 'legend_menu_render', save_target_state: 'UNKNOWN',
      clicks_performed: ['legend_more'], menu_items_seen: DEAD_TAB_MENU, row_texts: [RT.toLowerCase()],
    }, meta);
    assert.deepEqual(r.legend_menu_items, DEAD_TAB_MENU);
    assert.deepEqual(r.legend_rows_seen, [RT.toLowerCase()]);
  });

  it('passes the STEP diagnostics through: controls_seen, studies_seen, study_ambiguous, editor_linked_title', () => {
    // F4/F5/F6: every one of these is set by a failing step and was discarded by
    // this shape — and CLAUDE.md's honesty contract names controls_seen
    // explicitly, so the promise and the shape have to agree.
    const controls = legendFailureResult({
      step_failed: 'legend_controls', save_target_state: 'UNCHANGED',
      controls_seen: ['Hide', 'Settings', 'Remove'], row_texts: [RT.toLowerCase()],
    }, meta);
    assert.deepEqual(controls.controls_seen, ['Hide', 'Settings', 'Remove']);

    const study = legendFailureResult({
      step_failed: 'study_ambiguous_on_chart', save_target_state: 'UNCHANGED',
      studies_seen: [RT, JS_MID], study_ambiguous: true,
    }, meta);
    assert.deepEqual(study.studies_seen, [RT, JS_MID]);
    assert.equal(study.study_ambiguous, true);

    const overlay = legendFailureResult({
      step_failed: 'overlay_link_verify', save_target_state: 'UNKNOWN',
      clicks_performed: ['legend_more', 'source_code_item'], editor_host: 'overlay',
      editor_linked_title: JS_MID,
    }, meta);
    assert.equal(overlay.editor_linked_title, JS_MID, 'the wrong-title fact is the whole diagnosis');
    assert.equal(overlay.menu_clicked, false, "the legend attempt's own flag, reported either way");
  });

  it('F1/F13: the FIVE newer step diagnostics survive the seam — warnings above all', () => {
    // Every one of these is set by a step written in this delta and was dropped
    // HERE, so the delta manufactured failure detail no caller could ever read.
    // `warnings` is the non-negotiable one: it carries the A2-N4 disclosure that
    // this route replaced an already-open overlay's UNSAVED buffer, and it is the
    // only one of the five with no fallback in the `error` prose.
    const occluder = { kind: 'pine_editor', host: 'overlay', cls: 'editorBaseLayoutContainer-dialog-mImut1T6' };
    const occluded = legendFailureResult({
      step_failed: 'legend_occluded', save_target_state: 'UNCHANGED',
      warnings: ['an OVERLAY Pine editor was ALREADY OPEN with an UNSAVED buffer'],
      occluded_by: occluder,
    }, meta);
    assert.deepEqual(occluded.warnings, ['an OVERLAY Pine editor was ALREADY OPEN with an UNSAVED buffer']);
    assert.deepEqual(occluded.occluded_by, occluder, 'WHAT is in the way is the actionable half of the remedy');

    const confirm = legendFailureResult({
      step_failed: 'confirm_dialog', save_target_state: 'UNKNOWN',
      clicks_performed: ['legend_more', 'source_code_item'],
      confirm_dialog_text: 'Do you want to save changes to the script?',
      confirm_dialog_cancelled: false,
    }, meta);
    assert.match(confirm.confirm_dialog_text, /save changes/);
    assert.equal(confirm.confirm_dialog_cancelled, false,
      'a FALSE cancellation is exactly the one a caller must see — the prompt is still up');

    const row = legendFailureResult({
      step_failed: 'legend_row', save_target_state: 'UNCHANGED',
      study_short_title: 'NQ Odds',
      // N-2: the wrapper probe's shape diagnostics claim IN THEIR OWN COMMENTS to
      // be reported; the seam has to carry them or the claim is false.
      row_titles: ['Vol', 'InsideNite'], anchored_row_count: 2, toggler_label: 'Hide indicators legend',
    }, meta);
    assert.equal(row.study_short_title, 'NQ Odds');
    assert.deepEqual(row.row_titles, ['Vol', 'InsideNite']);
    assert.equal(row.anchored_row_count, 2);
    assert.equal(row.toggler_label, 'Hide indicators legend');
  });

  it('and they stay ABSENT when the step never set them (no manufactured nulls)', () => {
    const r = legendFailureResult({ step_failed: 'legend_row', save_target_state: 'UNCHANGED' }, meta);
    for (const k of ['warnings', 'occluded_by', 'confirm_dialog_text', 'confirm_dialog_cancelled',
      'study_short_title', 'row_titles', 'anchored_row_count', 'toggler_label']) {
      assert.equal(k in r, false, `${k} must not appear when no step set it`);
    }
  });

  it('CRITICAL REGRESSION (F1): a NATIVE menu click makes the state UNKNOWN even when the legend route clicked nothing', () => {
    // openScript checks visibility, runs the native flow (which CLICKS the docked
    // editor's script menu and then reports the dead-menu signature), and only
    // then hands off. A legend step that fails before its own first click —
    // study_not_on_chart, a wrapper-absent legend_collapsed, legend_row, the
    // route's own tab_not_visible re-check — therefore follows a click INTO the
    // editor's menu. Claiming UNCHANGED there is the exact false reassurance the
    // 2026-08-04 review removed from the native flow, in the family that destroyed
    // live scripts on 2026-05-30 and 2026-07-11.
    const r = legendFailureResult(
      { step_failed: 'study_not_on_chart', save_target_state: 'UNCHANGED' },
      { ...meta, native_attempt: { step_failed: 'menu_items', menu_clicked: true } },
    );
    assert.equal(r.save_target_state, 'UNKNOWN');
    assert.doesNotMatch(r.error, /BEFORE anything was clicked/);
    // …and it must not claim the legend clicked either — it did not.
    assert.doesNotMatch(r.error, /AFTER dispatching pointer clicks/);
    assert.match(r.error, /native Open flow had ALREADY CLICKED the editor's script menu/);
    assert.match(r.error, /may or may not have changed/);
    assert.match(r.error, /VERIFY the editor-linked title before ANY save/);
    assert.deepEqual(r.clicks_performed, [], 'the legend route itself clicked nothing, and says so');
    assert.equal(r.native_attempt.menu_clicked, true);
  });

  it('a native attempt WITHOUT a menu click leaves a clean pre-click failure UNCHANGED', () => {
    // The mirror of the case above: the honesty rule must not over-fire, or every
    // fail-closed precondition stops being reportable as a genuine no-op.
    const r = legendFailureResult(
      { step_failed: 'legend_row', save_target_state: 'UNCHANGED' },
      { ...meta, native_attempt: { step_failed: 'open_menu', menu_clicked: false } },
    );
    assert.equal(r.save_target_state, 'UNCHANGED');
    assert.match(r.error, /BEFORE anything was clicked/);
  });
});

// ── H. Structural locks (the invariants a refactor must not quietly drop) ───
// ── F. SHORTTITLE row matching (LIVE FINDING 1, 2026-08-11) ─────────────────
// The legend renders study SHORTTITLES, not script names. Proven live: the row
// for "[L.G.C. Trades] NQ Odds Panel" reads "NQ Odds", and round 1's first live
// run failed at step_failed:'legend_row' with
//   row_texts ["3","vol107∅nq oddsinsidenite","vol107∅","vol","107∅","107","nq odds","insidenite"]
// — a name-only matcher against shorttitle rows, over a row set that included the
// toggler's counter text and concatenated containers. Both halves are locked here.
const NQ = { name: '[L.G.C. Trades] NQ Odds Panel', short: 'NQ Odds' };
const NITE = { name: '[L.G.C. Trades] Inside Night Flag', short: 'InsideNite' };
const VOL = { name: 'Volume', short: 'Vol', values: '287∅' };

describe('legendRowScanJs — SHORTTITLE matching (the round-1 live failure)', () => {
  it('REGRESSION (live 2026-08-11): a name-only scan CANNOT match a shorttitle row', () => {
    mountDocument(legendFixture({ studies: [VOL, NQ, NITE] }));
    const r = run(legendRowScanJs({ name: NQ.name }));
    assert.equal(r.row_found, false, 'this is exactly what failed live — the defect, pinned');
    assert.equal(r.match_reason, 'no_match');
    assert.deepEqual(r.row_texts, ['vol', 'nq odds', 'insidenite'], 'the legend shows shorttitles');
    assert.deepEqual(r.wanted, [NQ.name], 'and the scan reports what it looked FOR, next to what it saw');
  });

  it('passing the SHORTTITLE matches the row EXACTLY (live: match_type "exact")', () => {
    mountDocument(legendFixture({ studies: [VOL, NQ, NITE] }));
    const r = run(legendRowScanJs({ name: NQ.name, shortTitle: NQ.short }));
    assert.equal(r.row_found, true);
    assert.equal(r.match_type, 'exact');
    assert.equal(r.more.y, 148, 'row 1 of 3 — the NQ Odds row, not its neighbours');
  });

  it('F20: exact=true STILL matches via the shorttitle (the safety flag no longer disables the route)', () => {
    // Graded MODERATE-conditional by A3: a caller passing exact=true to defend
    // against substring ambiguity would, on the live DOM, have guaranteed a
    // legend_row refusal. Verified live 2026-08-11: match_type 'exact' with
    // exact=true, for both studies on the probe chart.
    mountDocument(legendFixture({ studies: [VOL, NQ, NITE] }));
    const r = run(legendRowScanJs({ name: NQ.name, shortTitle: NQ.short, exact: true }));
    assert.equal(r.row_found, true);
    assert.equal(r.match_type, 'exact');
  });

  it('a row that shows VALUES still matches exactly (the title node is matched, not the row text)', () => {
    // Live: the Volume row's textContent is "Vol287∅" — an exact test against the
    // whole row text can never match a shorttitle on a values-bearing row.
    mountDocument(legendFixture({ studies: [VOL, NQ] }));
    const r = run(legendRowScanJs({ name: 'Volume', shortTitle: 'Vol', exact: true }));
    assert.equal(r.row_found, true);
    assert.equal(r.match_type, 'exact');
    assert.equal(r.more.y, 124);
  });

  it('AMBIGUITY still refuses on shorttitles (verified live: wanted "n" → 2 candidates)', () => {
    mountDocument(legendFixture({ studies: [VOL, NQ, NITE] }));
    const r = run(legendRowScanJs({ name: 'n' }));
    assert.equal(r.row_found, false);
    assert.equal(r.match_reason, 'ambiguous');
    assert.equal(r.candidates, 2, 'both "nq odds" and "insidenite" contain "n" — refuse, never pick');
  });

  it('the EXACT tier runs across ALL wanted strings before ANY substring test', () => {
    // shortTitle exactly equals one row while the NAME loosely matches another:
    // interleaving the tiers would classify the certain match as 'substring'.
    mountDocument(legendFixture({ studies: [{ name: 'x', short: 'Odds' }, { name: 'y', short: 'NQ Odds Extra' }] }));
    const r = run(legendRowScanJs({ name: 'NQ Odds', shortTitle: 'Odds' }));
    assert.equal(r.row_found, true);
    assert.equal(r.match_type, 'exact');
    assert.equal(r.more.y, 124, 'the row whose shorttitle EQUALS a wanted string');
  });
});

describe('tvmcpLegendRows — the row set never contains counters or concatenated parents', () => {
  it('LIVE FINDING 2: neither the toggler counter ("3") nor the container text is a row', () => {
    const root = legendFixture({ studies: [VOL, NQ, NITE] });
    mountDocument(root);
    const wrapper = root.querySelectorAll('[class*="sourcesWrapper"]')[0];
    const rows = legendChrome().rows(wrapper);
    assert.deepEqual(rows.map((r) => r.title), ['Vol', 'NQ Odds', 'InsideNite']);
    const texts = rows.map((r) => r.text);
    assert.ok(!texts.includes('3'), 'the study COUNT is not a legend row');
    assert.ok(!texts.some((t) => /NQ Odds.*InsideNite/.test(t)), 'a concatenated container is not a legend row');
    assert.equal(rows.length, 3, 'exactly one descriptor per study row');
  });

  it('the degraded text tier also drops containers (deepest-node discipline at collection time)', () => {
    const root = legendFixture({ studies: [VOL, NQ], rowCls: 'churned-Zzz11111', rowRole: null });
    mountDocument(root);
    const wrapper = root.querySelectorAll('[class*="sourcesWrapper"]')[0];
    const rows = legendChrome().rows(wrapper);
    for (const r of rows) {
      assert.ok(!/NQ Odds/.test(r.text) || !/Vol/.test(r.text),
        `no candidate may span two studies (saw ${JSON.stringify(r.text)})`);
    }
  });
});

// ── G. A3-N2: every trusted click is HIT-TESTED first ───────────────────────
describe('legendHitTestJs — no coordinate is clicked without elementFromPoint proof', () => {
  it('PASSES on the revealed More control and returns its FRESH rect', () => {
    mountDocument(legendFixture({ studies: [VOL, NQ], reveal: 'always' }));
    const r = run(legendHitTestJs({ x: 245, y: 148, expect: 'legend_more', name: NQ.name, shortTitle: NQ.short }));
    assert.equal(r.ok, true, r.reason ?? '');
    assert.equal(r.intended.aria, 'More');
    assert.deepEqual({ x: r.rect.x, y: r.rect.y }, { x: 245, y: 148 });
  });

  it('REFUSES when the coordinate is over a DIFFERENT element (occluded/stale)', () => {
    mountDocument(legendFixture({ studies: [VOL, NQ], reveal: 'always' }));
    // The Hide button's coordinate, checked against the More control.
    const r = run(legendHitTestJs({ x: 133, y: 148, expect: 'legend_more', name: NQ.name, shortTitle: NQ.short }));
    assert.equal(r.ok, false);
    assert.equal(r.at_point.aria, 'Hide', 'and it reports WHAT is at the point');
  });

  it('LIVE STATE (2026-08-11): an OVERLAY Pine editor over the legend is classified as the occluder', () => {
    // Measured live: with an overlay editor open, elementFromPoint at the More
    // coordinate returns a Monaco `view-line`. Round 1 would have fired a trusted
    // click INTO A SCRIPT BUFFER. This is the state the route now names.
    const root = legendFixture({ studies: [VOL, NQ], reveal: 'always' });
    const overlay = overlayEditorFixture();
    mountDocument(root, { occluders: [overlay] });
    const r = run(legendHitTestJs({ x: 245, y: 148, expect: 'legend_more', name: NQ.name, shortTitle: NQ.short }));
    assert.equal(r.ok, false);
    assert.equal(r.occluder.kind, 'pine_editor');
    assert.match(r.reason, /COVERED BY A PINE EDITOR/);
  });

  it('REFUSES when the intended control is GONE (freshness, not just occlusion — hardens F10)', () => {
    const root = legendFixture({ studies: [VOL, NQ], reveal: 'never' });
    mountDocument(root);
    const r = run(legendHitTestJs({ x: 245, y: 148, expect: 'legend_more', name: NQ.name, shortTitle: NQ.short }));
    assert.equal(r.ok, false);
    assert.match(r.reason, /no longer resolves|could not be re-resolved/);
  });

  it('resolves the TOGGLER for the expand click (never the wrapper centre)', () => {
    mountDocument(legendFixture({ closed: true }));
    const ok = run(legendHitTestJs({ x: 81, y: 199, expect: 'legend_toggler', name: RT }));
    assert.equal(ok.ok, true, ok.reason ?? '');
    assert.match(ok.intended.aria, /indicators legend/);
    // The wrapper centre — round 1's click target — is out over the chart, and the
    // toggler hit-test correctly refuses it.
    const mid = run(legendHitTestJs({ x: 1246, y: 162, expect: 'legend_toggler', name: RT }));
    assert.equal(mid.ok, false);
  });

  it('resolves the "Source code…" item, and REFUSES a second unrelated one (F3 at click time)', () => {
    mountDocument(menuFixture());
    const one = run(legendHitTestJs({ x: 410, y: 395, expect: 'menu_source_code', name: RT }));
    assert.equal(one.ok, true, one.reason ?? '');
    mountDocument(new El('div', { cls: 'chart-container', children: [menuFixture(), menuFixture()] }));
    const two = run(legendHitTestJs({ x: 410, y: 395, expect: 'menu_source_code', name: RT }));
    assert.equal(two.ok, false);
    assert.match(two.reason, /ambiguous/);
  });
});

// ── H. F3: menu-item ambiguity refusal ──────────────────────────────────────
describe('legendMenuScanJs — F3 ambiguity refusal', () => {
  it('TWO unrelated "Source code…" items refuse instead of clicking one', () => {
    mountDocument(new El('div', { cls: 'chart-container', children: [menuFixture(), menuFixture()] }));
    const r = run(legendMenuScanJs());
    assert.equal(r.found, false, 'no coordinate may be handed to a trusted click');
    assert.equal(r.ambiguous, true);
    assert.equal(r.source_code_candidates, 2);
    assert.deepEqual(r.candidate_texts, ['Source code…', 'Source code…']);
  });

  it('NESTED duplicates of ONE item are not ambiguity (the deepest node is the row)', () => {
    // The item selector mixes role=menuitem with generic item-/row- stems, so one
    // visible row legitimately yields two candidates in an ancestor chain.
    const inner = new El('div', {
      cls: 'row-Poi33445', attrs: { role: 'menuitem' }, text: 'Source code…',
      rect: { left: 300, top: 200, width: 220, height: 26 },
    });
    mountDocument(new El('div', {
      cls: 'chart-container',
      children: [new El('div', {
        cls: 'menuWrap-Poi33445', attrs: { role: 'menu' },
        children: [new El('div', { cls: 'item-Poi33445', rect: { left: 300, top: 200, width: 220, height: 26 }, children: [inner] })],
      })],
    }));
    const r = run(legendMenuScanJs());
    assert.equal(r.found, true);
    assert.equal(r.ambiguous, undefined);
  });
});

// ── I. F7: the confirm-dialog guard, shared with the native flow ────────────
describe('confirmDialogScanJs — a save/replace confirmation is CANCELLED and fails closed', () => {
  // Pressing Cancel DISMISSES the prompt — the stub's default click() only counts,
  // which would leave the post-press re-scan (A2-N4/F12) staring at a dialog the
  // real app has already torn down. `sticky` models the opposite build: the press
  // lands and the prompt is still up, which must NOT be reported as "cancelled".
  const dialog = (text, buttons = ['Cancel', 'Save'], { sticky = false } = {}) => {
    const d = new El('div', {
      cls: 'dialog-Abc12345', attrs: { role: 'dialog' }, text,
      children: buttons.map((b) => new El('button', { text: b })),
    });
    if (!sticky) {
      for (const b of d.children) {
        if (/^(cancel|no)$/i.test(b.ownText)) {
          b.click = function dismiss() { this.clickCount++; d.visible = false; };
        }
      }
    }
    return new El('div', { cls: 'chart-container', children: [d] });
  };

  it('cancels the dialog and reports its text', () => {
    const root = dialog('Do you want to save changes to the script?');
    mountDocument(root);
    const r = run(confirmDialogScanJs());
    assert.equal(r.cancelled, true);
    assert.equal(r.cancel_clicked, true);
    assert.equal(r.still_open, false, 'cancelled:true is a VERIFIED re-scan, not the click itself');
    assert.match(r.text, /save changes/);
    const cancelBtn = root.querySelectorAll('button')[0];
    assert.equal(cancelBtn.clickCount, 1, 'Cancel, never Save — Save would commit a dirty buffer to the OLD link');
  });

  it('A2-N4: a Cancel press that does NOT dismiss the prompt reports cancelled:false, not a guess', () => {
    // The pre-fix code returned cancelled:true off the CLICK, unverified. F1 makes
    // confirm_dialog_cancelled caller-visible, so an unverified assertion here
    // becomes a false reassurance in the tool's own result.
    const root = dialog('Do you want to save changes to the script?', ['Cancel', 'Save'], { sticky: true });
    mountDocument(root);
    const r = run(confirmDialogScanJs());
    assert.equal(r.cancel_clicked, true, 'the press still happened, and is reported');
    assert.equal(r.cancelled, false, 'the prompt survived the press — claiming otherwise would be a guess');
    assert.equal(r.still_open, true);
    assert.equal(root.querySelectorAll('button')[0].clickCount, 1);
  });

  it('reports cancelled:false when there is no Cancel button (operator must dismiss it)', () => {
    mountDocument(dialog('Replace the existing script?', ['Replace']));
    const r = run(confirmDialogScanJs());
    assert.equal(r.cancelled, false);
    assert.equal(r.cancel_clicked, false, 'nothing was pressed — the operator has to dismiss it');
  });

  it('ignores a dialog that CONTAINS the editor (that is the overlay editor, not a prompt)', () => {
    mountDocument(new El('div', {
      cls: 'chart-container',
      children: [new El('div', {
        cls: 'dialog-Abc12345', attrs: { role: 'dialog' }, text: 'unsaved',
        children: [new El('div', { cls: 'monaco-editor' })],
      })],
    }));
    assert.equal(run(confirmDialogScanJs()), null);
  });

  it('returns null when no dialog is up', () => {
    mountDocument(legendFixture());
    assert.equal(run(confirmDialogScanJs()), null);
  });
});

// ── J. F17: the composition seam ────────────────────────────────────────────
describe('composeRelinkOutcome — the openScript composition seam (F17)', () => {
  const MATCH = { name: RT, id: 'PUB;abc', title: RT, match_type: 'exact', version: '1' };
  const deadNative = { relinked: false, step_failed: 'menu_items', reason: 'no Open script item', menu_clicked: true };
  const legendOk = {
    relinked: true, method: 'legend_source_code', editor_host: 'overlay', editor_linked_title: RT,
    study_id: 'st2', study_match_type: 'exact', study_short_title: 'RT', row_match_type: 'exact',
    added_temporarily: false, removed_after: false, legend_expanded: true, layout_left_dirty: true,
    menu_clicked: true, clicks_performed: ['legend_toggler', 'legend_more', 'source_code_item'],
    warnings: ['an OVERLAY Pine editor was ALREADY OPEN with an UNSAVED buffer'],
  };

  it('a FALLBACK success is honest about the route, the clicks and the dead primary', () => {
    const out = composeRelinkOutcome({
      native: deadNative, legend: legendOk, decision: { fallback: true }, match: MATCH,
      verify: { buffer_matches_saved: true, lines: 120 },
    });
    assert.equal(out.success, true);
    assert.equal(out.method, 'legend_source_code');
    assert.equal(out.editor_host, 'overlay');
    // A2-N3: derived from the route that ran — 'native_ui' here would contradict
    // `method` inside the same object.
    assert.equal(out.source, 'legend_source_code_ui');
    assert.equal(out.menu_clicked, true);
    assert.deepEqual(out.clicks_performed, ['legend_toggler', 'legend_more', 'source_code_item']);
    // A3-N3: derived from the clicks, not asserted.
    assert.equal(out.legend_expanded, true);
    assert.equal(out.layout_left_dirty, true);
    // A2-N4: the displaced overlay buffer is disclosed, not swallowed.
    assert.equal(out.warnings.length, 1);
    // The dead primary route rides along.
    assert.deepEqual(out.native_attempt, { step_failed: 'menu_items', reason: 'no Open script item', menu_clicked: true });
    assert.match(out.audit_note, /editor_host="overlay"/);
    assert.equal(out.study_short_title, 'RT');
    // F9: the ROUTE resolves study_match_type and the route-level result carries
    // it; this seam used to drop it, so CLAUDE.md's documented shape and the shape
    // pine_open actually returns disagreed on a field.
    assert.equal(out.study_match_type, 'exact');
  });

  it('N-3: a legally-shaped call with NO native attempt composes instead of throwing', () => {
    // The seam is exported public API (src/core/index.js re-exports pine.*) and its
    // JSDoc invites external callers; `native` was dereferenced unguarded while
    // every other input had a default.
    const out = composeRelinkOutcome({ legend: legendOk, match: MATCH });
    assert.equal(out.success, true);
    assert.equal(out.method, 'legend_source_code');
    assert.equal(out.native_attempt, undefined, 'there was no native attempt to report');
    assert.throws(() => composeRelinkOutcome({ match: MATCH }), /at least one attempt outcome/,
      'no attempt at all is a caller error, and says so');
  });

  it('layout flags are FALSE when the legend never had to be expanded', () => {
    const out = composeRelinkOutcome({
      native: deadNative,
      legend: { ...legendOk, clicks_performed: ['legend_more', 'source_code_item'], legend_expanded: false },
      decision: { fallback: true }, match: MATCH, verify: { lines: 3 },
    });
    assert.equal(out.legend_expanded, false);
    assert.equal(out.layout_left_dirty, false);
    assert.deepEqual(out.clicks_performed, ['legend_more', 'source_code_item']);
  });

  it('F1 CRITICAL: a legend step that clicked NOTHING still reports UNKNOWN after the native menu click', () => {
    const out = composeRelinkOutcome({
      native: deadNative,
      legend: {
        relinked: false, method: 'legend_source_code', step_failed: 'study_not_on_chart',
        reason: 'not on the active chart', save_target_state: 'UNCHANGED',
        menu_clicked: false, clicks_performed: [],
      },
      decision: { fallback: true }, match: MATCH,
    });
    assert.equal(out.success, false);
    assert.equal(out.save_target_state, 'UNKNOWN', 'the NATIVE flow had already clicked the editor menu');
    assert.doesNotMatch(out.error, /BEFORE anything was clicked/);
    assert.match(out.error, /native Open flow had ALREADY CLICKED/);
    assert.equal(out.native_attempt.menu_clicked, true);
  });

  it('an OCCLUDED legend failure is passed through with its step and remedy intact', () => {
    const out = composeRelinkOutcome({
      native: deadNative,
      legend: {
        relinked: false, method: 'legend_source_code', step_failed: 'legend_occluded',
        reason: 'the chart legend is COVERED BY A PINE EDITOR … pine_open(name, editor_host="overlay")',
        save_target_state: 'UNCHANGED', menu_clicked: false, clicks_performed: [],
        occluded_by: { kind: 'pine_editor', host: 'overlay' },
      },
      decision: { fallback: true }, match: MATCH,
    });
    assert.equal(out.step_failed, 'legend_occluded');
    assert.match(out.error, /COVERED BY A PINE EDITOR/);
    assert.match(out.error, /editor_host="overlay"/, 'the remedy names the working post-fallback path');
  });

  it('a DECLINED fallback reports the native failure plus why the fallback did not run', () => {
    const out = composeRelinkOutcome({
      native: deadNative, legend: null,
      decision: { fallback: false, skip_reason: 'the caller pinned editor_host="docked"' },
      match: MATCH,
    });
    assert.equal(out.success, false);
    assert.equal(out.method, 'native_open');
    assert.equal(out.save_target_state, 'UNKNOWN', 'the native flow clicked the script menu');
    assert.match(out.fallback_skipped, /pinned editor_host="docked"/);
    assert.equal(out.native_attempt, undefined, 'there was no fallback attempt to report');
  });

  it('a NATIVE success keeps source:"native_ui" and reports no legend fields', () => {
    const out = composeRelinkOutcome({
      native: { relinked: true, editor_linked_title: RT, editor_host: 'docked', menu_clicked: true },
      legend: null, decision: { fallback: false }, match: MATCH, verify: { buffer_matches_saved: true, lines: 9 },
    });
    assert.equal(out.source, 'native_ui');
    assert.equal(out.method, 'native_open');
    assert.equal(out.legend_expanded, undefined);
    assert.equal(out.study_short_title, undefined);
  });

  it('a binding-ambiguous readback reports buffer_matches_saved: null, never a clean false', () => {
    const out = composeRelinkOutcome({
      native: deadNative, legend: legendOk, decision: { fallback: true }, match: MATCH,
      verify: { bind_error: 'monaco_binding_multiple_hosts_no_target' },
    });
    assert.equal(out.buffer_matches_saved, null);
    assert.match(out.audit_note, /UNKNOWN, not confirmed/);
  });
});

describe('structural locks — pine.js legend route', () => {
  const pineSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'pine.js'), 'utf8');
  const legendBody = pineSrc.slice(
    pineSrc.indexOf('export async function tryOpenScriptViaLegend'),
    pineSrc.indexOf('export async function openScript'),
  );

  it('the visibility precondition runs BEFORE any click', () => {
    assert.ok(legendBody.length > 0, 'tryOpenScriptViaLegend must exist');
    const guard = legendBody.indexOf('requireVisibleTab()');
    const firstClick = legendBody.indexOf('trustedClickAt(');
    assert.ok(guard > 0 && firstClick > guard,
      'a click dispatched on an OS-occluded tab lands with nothing rendered — the guard must come first');
  });

  it('every menu-driving click is a CDP trusted click, not element.click()', () => {
    // Comments are stripped: the body DOCUMENTS why element.click() is wrong.
    const code = legendBody.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.doesNotMatch(code, /\.click\(\)/, 'element.click() does not populate the legend More menu');
    assert.ok(/Input\.dispatchMouseEvent/.test(pineSrc.slice(pineSrc.indexOf('async function trustedClickAt'))),
      'trustedClickAt must use Input.dispatchMouseEvent');
  });

  it('the overlay is verified by KIND and reported as the relinked host', () => {
    assert.match(legendBody, /getEditorState\(\{ editorHost: 'overlay' \}\)/);
    assert.match(legendBody, /editor_host: 'overlay'/);
  });

  it("overlay_link_verify never claims 'unchanged' and never presses Escape", () => {
    assert.match(legendBody, /step !== 'overlay_link_verify'/, 'Escape would dismiss the overlay just opened');
    assert.match(legendBody, /clicks\.length \? 'UNKNOWN' : 'UNCHANGED'/);
  });

  it('Escape is only sent on paths that actually clicked something', () => {
    // A blind Escape on a zero-click failure can dismiss a dialog the operator
    // opened themselves — the cleanup must be scoped to what this route popped.
    assert.match(legendBody, /clicks\.length > 0 && step !== 'overlay_link_verify'/);
  });

  it('auto-add is REFUSED, not forked from chart.js', () => {
    assert.doesNotMatch(pineSrc, /from '\.\/chart\.js'/, 'pine.js must not import the chart module for this');
    assert.match(legendBody, /AUTO-ADD DECISION/);
    assert.match(legendBody, /chart_manage_indicator\(action="add"/, 'the remedy names the tool that owns the add');
    assert.match(legendBody, /added_temporarily: false/);
  });

  it('openScript checks OS-visibility BEFORE the native flow touches the editor', () => {
    const openBody = pineSrc.slice(pineSrc.indexOf('export async function openScript'));
    const guard = openBody.indexOf('requireVisibleTab()');
    const nativeCall = openBody.indexOf('await tryOpenScriptNative(');
    assert.ok(guard > 0 && nativeCall > guard,
      'a frozen tab must cost ZERO clicks — the native flow opens a menu on its first step');
  });

  it('A3-N2: EVERY trusted click in the route is preceded by a hit-test', () => {
    const clickCalls = (legendBody.match(/await trustedClickAt\(/g) || []).length;
    const hitCalls = (legendBody.match(/await hitTested\(/g) || []).length;
    assert.equal(clickCalls, 3, 'toggler, More, Source-code item — no other click exists');
    assert.ok(hitCalls >= clickCalls, `every click needs its own hit-test (${hitCalls} tests, ${clickCalls} clicks)`);
    // Each click must take its coordinate from the hit-test's FRESH rect, never
    // from the remembered scan coordinate.
    assert.match(legendBody, /await trustedClickAt\(t\.x, t\.y\)/);
    assert.match(legendBody, /await trustedClickAt\(h\.x, h\.y\)/);
    assert.match(legendBody, /await trustedClickAt\(hm\.x, hm\.y\)/);
  });

  it('F2/N-1: the expand click is DIRECTION-gated — a zero-row legend is never clicked blind', () => {
    // noRows cannot corroborate a collapse on this build: the degraded text tier
    // picks up the toggler's counter-<hash> text, so a COLLAPSED legend still
    // reports row_count >= 1. Its only reachable regime was therefore an EXPANDED
    // legend whose rows had not resolved — where the toggler click COLLAPSES the
    // operator's legend. The aria-label ("Show …" vs "Hide …") is the direction
    // proof, and without it there is no click.
    assert.doesNotMatch(legendBody, /wrap\.closed \|\| noRows/,
      'the ungated OR was a guard that could only fire when it was wrong');
    assert.match(legendBody, /noRows && togglerSaysShow/);
    assert.match(legendBody, /togglerSaysShow = .*toggler_label/,
      'the direction comes from the toggler\'s own aria-label, not from arithmetic');
  });

  it('A2-N1: an UNREADABLE overlay dirty-badge WARNS — a failed read is never reported as clean', () => {
    // unsaved_badge:null is a documented real state (TV 3.3.0 moved the badge out
    // of the .monaco-editor subtree and the reader fails closed to null). Warning
    // only on === true meant that state produced no warning at all, contradicting
    // the promise in the comment directly above it.
    assert.match(legendBody, /unsaved_badge !== true && overlayBefore\.unsaved_badge !== false/);
    assert.match(legendBody, /UNKNOWN, not "clean"/);
  });

  it('the WRAPPER CENTRE is never a click target (live: it is a point over the chart)', () => {
    assert.doesNotMatch(legendBody, /trustedClickAt\(wrap\.rect/, 'measured live: wrapper centre x1246, mid-chart');
    assert.doesNotMatch(pineSrc, /'sources_wrapper'/, 'the old click token must be gone everywhere');
    assert.match(legendBody, /toggler_rect/, 'the toggler is what expands the legend');
  });

  it('F7: B5 runs the SAME confirm-dialog guard as the native flow (one copy)', () => {
    assert.match(legendBody, /confirmDialogScanJs\(\)/, 'the legend route must run the guard');
    assert.match(legendBody, /step_failed: 'confirm_dialog'|fail\('confirm_dialog'/);
    const nativeBody = pineSrc.slice(
      pineSrc.indexOf('async function tryOpenScriptNative'),
      pineSrc.indexOf('async function pressEscapeKey'),
    );
    assert.match(nativeBody, /evaluate\(confirmDialogScanJs\(\)\)/, 'and the native flow must use the same builder');
    const confirmSel = /document\.querySelectorAll\('\[role="dialog"\], \[class\*="dialog"\], \[class\*="modal"\]'\)/g;
    assert.equal((pineSrc.match(confirmSel) || []).length, 1,
      'exactly ONE copy of the confirm-dialog selector may exist in this module (a forked selector flow is the drift class this repo was bitten by)');
  });

  it('A2-N4: the overlay dirty-buffer state is captured BEFORE the first menu click', () => {
    const capture = legendBody.indexOf('listEditorHosts()');
    const firstClick = legendBody.indexOf('await trustedClickAt(h.x, h.y)');
    assert.ok(capture > 0 && firstClick > capture,
      '"Source code…" replaces the overlay content — what it displaced must be read first');
    assert.match(legendBody, /warnings\.push\(/);
  });

  it('the SHORTTITLE flows from the study scan into every row scan', () => {
    assert.match(legendBody, /const shortTitle = study\.short_title/);
    const scans = legendBody.match(/legendRowScanJs\(\{[^}]*\}\)/g) || [];
    assert.ok(scans.length >= 2);
    for (const scan of scans) {
      assert.match(scan, /shortTitle/, `a row scan without the shorttitle cannot match on this build: ${scan}`);
    }
  });

  it('openScript hands off ONLY through legendFallbackDecision and pins the overlay for verification', () => {
    const openBody = pineSrc.slice(pineSrc.indexOf('export async function openScript'));
    assert.match(openBody, /const decision = legendFallbackDecision\(native, opts\)/);
    assert.match(openBody, /decision\.fallback\s*\n?\s*\?\s*await tryOpenScriptViaLegend/);
    assert.match(openBody, /editorHost: 'overlay', target: attempt\.editor_linked_title/);
    // The caller-facing shape is composed by the PURE seam (F17), so the F1
    // ride-along lives there - and that is where this lock now points.
    assert.match(openBody, /return composeRelinkOutcome\(\{ native, legend, decision, match, verify \}\)/);
    const composer = pineSrc.slice(
      pineSrc.indexOf('export function composeRelinkOutcome'),
      pineSrc.indexOf('export async function openScript'),
    );
    assert.match(composer, /menu_clicked: native\.menu_clicked === true/, 'F1: the native menu_clicked must ride along');
    assert.match(composer, /native_attempt/);
  });
});

// ── EMITTED-PAYLOAD SYNTAX GUARD ─────────────────────────────────────────────
// Everything this module hands to CDP is built by TEMPLATE LITERAL, so the module
// can compile perfectly while the string it emits is not valid JavaScript — and
// nothing else in the suite would notice, because the stub-driven tests call the
// in-page helpers via `new Function` on ONE builder at a time.
//
// This has now bitten three times in one round:
//   1. a comment containing a BACKTICK inside LEGEND_CHROME_JS silently TERMINATED
//      the template literal (module failed to import at all);
//   2. twice more, same cause, while editing those same comments;
//   3. the buffer-verify payload's `\\r\\n` was flattened to `\r\n`, which emits a
//      real CR/LF into the page source and makes `/<CR><LF>/g` an unterminated
//      regex literal — the module imports fine and the failure only appears at
//      runtime, in the browser, as a dead verification.
// So: parse every emitted payload, every run.
describe('emitted in-page payloads are syntactically valid JavaScript', () => {
  const builderArgs = {
    name: 'X', title: 'X', shortTitle: 'x', exact: false, x: 10, y: 10, expect: 'legend_more',
  };

  it('every exported chrome constant and payload builder parses', async () => {
    const mod = await import('../src/core/pine.js');
    const failures = [];
    for (const [key, value] of Object.entries(mod)) {
      let src = null;
      if (typeof value === 'string' && /\bfunction\b|\breturn\b/.test(value)) src = value;
      else if (typeof value === 'function' && /Js$/.test(key)) {
        try { src = value(builderArgs); } catch (e) { failures.push(`${key} threw: ${e.message}`); continue; }
      }
      if (typeof src !== 'string') continue;
      try { new Function(src); } catch (e) { failures.push(`${key}: ${e.message}`); }
    }
    assert.deepEqual(failures, [], `emitted payloads must parse — ${failures.join(' | ')}`);
  });

  it('every legendHitTestJs control class parses', () => {
    for (const expect of ['legend_toggler', 'legend_more', 'menu_source_code']) {
      assert.doesNotThrow(
        () => new Function(legendHitTestJs({ x: 1, y: 1, expect, name: 'X', title: 'X' })),
        `legendHitTestJs(expect=${expect}) must emit parseable JS`);
    }
  });

  it('no raw backtick survives into a chrome constant (it would end the literal)', () => {
    for (const [key, value] of Object.entries({ LEGEND_CHROME_JS })) {
      assert.ok(!value.includes('`'), `${key} must not contain a raw backtick`);
    }
  });

  it('the buffer-verify payload emits ESCAPE SEQUENCES, not literal CR/LF', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'core', 'pine.js'), 'utf8');
    const line = src.split('\n').find((l) => l.includes('function lf(s) { return'));
    assert.ok(line, 'the line-ending normaliser must still exist');
    // In the MODULE source it must be double-escaped, so that the template literal
    // collapses it to a two-character \r escape in the page source.
    assert.match(line, /\/\\\\r\\\\n\/g/,
      'must be written \\\\r\\\\n inside the template literal — \\r\\n emits a real CR/LF and breaks the regex literal');
    const emitted = new Function('return `' + line.trim() + '`')();
    assert.ok(!/[\r\n]/.test(emitted.replace(/\n$/, '')), 'the emitted line must contain no literal CR/LF');
    assert.doesNotThrow(() => new Function(emitted));
    const lf = new Function(`${emitted} return lf;`)();
    assert.equal(lf('a\r\nb'), 'a\nb', 'and it must actually normalise CRLF');
  });
});

// ── The CSS-gated control strip, and the hover ANCHOR ────────────────────────
// LIVE-SETTLED 2026-08-11 (round 2, second pass), against the running app.
//
// The live failure this covers, verbatim from the probe:
//   step_failed 'legend_controls' — "the coordinate for the row's More control
//   did not pass its hit-test ... element at the point: CANVAS Chart for
//   CME_MINI:NQ1!, 5 minutes ... intended: BUTTON aria More"
//
// The row matched, the strip was "seen" (Hide|Settings|Remove|More) and the More
// button re-resolved — yet its own centre answered the CHART. The reason is not
// that the strip unmounted: it is laid out the whole time at
// pointer-events:none / opacity:0, and only a CDP-TRUSTED mouseMoved sets the CSS
// :hover that un-gates it. Synthetic dispatched events never could.
//
// Measured, both states, same button:
//   real pointer OFF the legend   → pointer-events:none, opacity:0, h24, and
//                                   elementFromPoint(centre) = CANVAS
//   real pointer ON the row TITLE → pointer-events:auto, opacity:1, h22, and
//                                   elementFromPoint(centre) = the button's svg
// The height change is why the rect must be RE-MEASURED under the real hover
// rather than reused from the un-hovered scan.
describe('legend control strip — CSS-gated, not hover-mounted (live 2026-08-11 r2)', () => {
  const NQ = { name: '[L.G.C. Trades] NQ Odds Panel', short: 'NQ Odds', values: '287' };
  const mountCss = (realHover) => {
    installComputedStyle();
    return mountDocument(legendFixture({ studies: [NQ, 'Vol'], reveal: 'css', realHover }));
  };

  it('reports more_interactive:false while the strip is un-hovered — even though controls_seen lists it', () => {
    mountCss(false);
    const r = run(legendRowScanJs({ name: NQ.name, shortTitle: NQ.short }));
    assert.equal(r.row_found, true);
    assert.ok(r.more, 'the button HAS a box the whole time — that is the trap');
    assert.deepEqual(r.controls_seen, ['Hide', 'Settings', 'Remove', 'More']);
    assert.equal(r.more_interactive, false,
      'laid out is not the same as actionable — this is the field that distinguishes them');
  });

  it('the un-hovered More coordinate FAILS its hit-test, landing on the chart canvas', () => {
    mountCss(false);
    const r = run(legendRowScanJs({ name: NQ.name, shortTitle: NQ.short }));
    const hit = run(legendHitTestJs({
      x: r.more.x, y: r.more.y, expect: 'legend_more', name: NQ.name, shortTitle: NQ.short,
    }));
    assert.equal(hit.ok, false, 'the live defect: the coordinate is not on the button');
    // F11: the point falls through the whole CSS-gated legend to the chart canvas
    // — the live at_point verbatim, and the reason a trusted click there would
    // have hit the CHART rather than doing nothing.
    assert.equal(hit.at_point?.tag, 'CANVAS');
    assert.match(hit.at_point?.aria ?? '', /Chart for CME_MINI:NQ1!/);
    assert.equal(hit.occluder, null,
      'nothing is COVERING it — the button is simply not hit-testable, so this must NOT be reported as legend_occluded');
  });

  it('under a REAL hover the same button becomes interactive and its coordinate passes', () => {
    mountCss(true);
    const r = run(legendRowScanJs({ name: NQ.name, shortTitle: NQ.short, hover: false }));
    assert.equal(r.more_interactive, true);
    const hit = run(legendHitTestJs({
      x: r.more.x, y: r.more.y, expect: 'legend_more', name: NQ.name, shortTitle: NQ.short,
    }));
    assert.equal(hit.ok, true, 'this is the state the press must be dispatched in');
  });

  it('the hover ANCHOR is the row TITLE, and it is chosen by hit-test', () => {
    mountCss(false);
    const a = run(legendRowHoverPointJs({ name: NQ.name, shortTitle: NQ.short }));
    assert.equal(a.ok, true);
    assert.match(a.anchor.cls, /titlesWrapper/);
    assert.equal(a.anchor.text, 'NQ Odds');
    assert.ok(a.x > 0 && a.y > 0, 'it must be a point the pointer can actually land on');
  });

  it('the anchor is NEVER the row centre — the row is pointer-events:none and spans the chart', () => {
    mountCss(false);
    const r = run(legendRowScanJs({ name: NQ.name, shortTitle: NQ.short }));
    const a = run(legendRowHoverPointJs({ name: NQ.name, shortTitle: NQ.short }));
    assert.equal(a.ok, true);
    assert.notEqual(a.x, r.row_rect.x,
      'the row rect spans the whole chart width, so its centre is a point over the CHART — '
      + 'moving the real pointer there hovers the canvas and reveals nothing');
    assert.ok(a.x < r.row_rect.x, 'the hoverable surface is the title cluster on the left');
  });

  it('refuses (rather than guessing a coordinate) when the row has no hit-testable interior', () => {
    installComputedStyle();
    const root = legendFixture({ studies: [NQ, 'Vol'], reveal: 'css', realHover: false });
    for (const el of root.descendants()) {
      if (/titlesWrapper|noWrapWrapper/.test(String(el.className))) el.style = { pointerEvents: 'none' };
    }
    mountDocument(root);
    const a = run(legendRowHoverPointJs({ name: NQ.name, shortTitle: NQ.short }));
    assert.equal(a.ok, false);
    assert.match(a.reason, /no hit-testable point/i);
    assert.match(a.reason, /pointer-events:none/);
    assert.ok(Array.isArray(a.tried), 'the points it tried are reported, so a drift is diagnosable');
  });

  it('the route drives the anchor BEFORE the More hit-test, and re-measures under the real hover', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'core', 'pine.js'), 'utf8');
    const body = src.slice(src.indexOf('export async function tryOpenScriptViaLegend'));
    const route = body.slice(0, body.indexOf('\nexport '));
    const anchorAt = route.indexOf('revealRowControls()');
    const hitAt = route.indexOf('hitTested(\'legend_more\'');
    assert.ok(anchorAt > 0 && hitAt > 0);
    assert.ok(anchorAt < hitAt, 'the real pointer must be on the row BEFORE the button is hit-tested');
    assert.match(route, /row = rev\.row/,
      'the freshly re-measured (really-hovered) row must supersede the un-hovered scan — the rect changes');
    assert.match(route, /hover: false/,
      'the re-measure runs without synthetic dispatch: the real pointer is doing the work');
  });

  it('the pointer is SUSTAINED into the menu before the Source-code item is pressed', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'core', 'pine.js'), 'utf8');
    const fn = src.slice(src.indexOf('const hitTested = async'));
    const decl = fn.slice(0, fn.indexOf('const hitFailReason'));
    assert.match(decl, /menu_source_code/,
      'the menu item is hover-gated too: the pointer must follow the click into the menu');
    assert.match(decl, /trustedMoveTo\(x, y\)/);
  });
});
