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
 * 14→15); the CODE under test here has NOT executed against the live app.
 *
 * Live measurements every fixture below mirrors (2026-08-11) — RECORDED, with
 * geometry, menu roster, input findings and reproduction count, in
 * Knowledge-Base/outputs/regime-dashboard/fb13-dfii-obs/DEPLOY-RECORD.md
 * §Legend-route measurements (2026-08-11). Cite that section, not this comment,
 * when the next selector drift is investigated:
 *   legend  : div[class*="sourcesWrapper"], carrying a "closed" class token when
 *             collapsed; a trusted click at its centre expands it
 *   row     : x60 y136 h24; hover reveals a control strip whose aria-labels are
 *             Hide x84 / Settings x112 / Remove x168 / More x196, all w28
 *   menu    : role=menuitem rows — Add alert on RT… / Add indicator/strategy on
 *             RT… / Add this indicator to favorites / Visual order / Visibility
 *             on intervals / Move to / Pin to scale / Source code… / Copy / Hide
 *             / Remove / Object tree / Settings…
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
} from '../src/core/pine.js';

import { El, mountDocument } from './_dom_stub.js';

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
// `reveal`: 'hover' (TV's real behaviour — the strip mounts on pointer events),
// 'never' (the controls-never-appear failure), 'always' (already hovered).
function legendFixture({
  closed = false, studies = [RT, JS_MID], reveal = 'hover',
  rowCls = 'sourceItem-Qwe12345', doubleMore = false, labels = ['Hide', 'Settings', 'Remove', 'More'],
} = {}) {
  const rows = studies.map((name, i) => {
    const top = 124 + i * 24;
    const lefts = { Hide: 70, Settings: 98, Remove: 154, More: 182 };
    const btnLabels = doubleMore ? [...labels, 'More'] : labels;
    const buttons = btnLabels.map((lab, k) => new El('button', {
      cls: 'button-Zxc98765',
      attrs: { 'aria-label': lab },
      visible: reveal === 'always',
      rect: { left: lefts[lab] ?? (240 + k * 28), top, width: 28, height: 24 },
    }));
    const row = new El('div', {
      cls: rowCls,
      rect: { left: 8, top, width: 240, height: 24 },
      children: [
        new El('span', { cls: 'title-Qwe12345', text: name, rect: { left: 20, top, width: 120, height: 24 } }),
        ...buttons,
      ],
      onEvent: (type) => {
        if (reveal !== 'hover') return;
        if (/^(pointerover|pointerenter|mouseover|mouseenter|mousemove)$/.test(type)) {
          for (const b of buttons) b.visible = true;
        }
      },
    });
    return row;
  });
  const wrapper = new El('div', {
    cls: `sourcesWrapper-Asd45678${closed ? ' closed-Fgh90123' : ''}`,
    rect: { left: 8, top: 120, width: 240, height: closed ? 20 : 24 * studies.length },
    children: rows,
  });
  return new El('div', {
    cls: 'chart-container',
    children: [new El('div', { cls: 'legend-Jkl11223', children: [wrapper] })],
  });
}

// The menu texts measured on 2026-08-11, in order (13 role=menuitem rows at x201;
// y-coordinates and the full roster are recorded in DEPLOY-RECORD.md §Legend-route
// measurements (2026-08-11) — see the header note).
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

  it('reports the COLLAPSED wrapper plus the centre coordinate that expands it', () => {
    mountDocument(legendFixture({ closed: true }));
    const r = run(legendWrapperJs());
    assert.equal(r.closed, true);
    assert.match(r.class_name, /closed-/);
    assert.deepEqual({ x: r.rect.x, y: r.rect.y }, { x: 128, y: 130 }, 'centre of the collapsed strip');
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
    assert.deepEqual(r.more, { x: 196, y: 136, w: 28, h: 24 }, 'the measured More button centre (x196,y136,w28)');
    assert.deepEqual(r.row_rect, { x: 128, y: 136, w: 240, h: 24 });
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
    // Row 0 is JS MidnightEST (top 124 → centre y136); RT is row 1 (centre y160).
    assert.equal(r.more.y, 160, 'the More control measured must belong to the RT row');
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
    assert.equal(loose.more.y, 136);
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

  it('falls through to the text tier when the row class stem churns away', () => {
    // Row anchors were never captured from the live DOM (see the provenance note
    // in pine.js), so the broad tier is load-bearing, not academic.
    mountDocument(legendFixture({ rowCls: 'someOtherRow-Qwe12345' }));
    const r = run(legendRowScanJs({ name: RT }));
    assert.equal(r.row_found, true);
    assert.equal(r.more.x, 196, 'the deepest text match still walks UP to the row that owns More');
  });

  it('an EXACT hit still wins over a substring sibling (resolveSavedScript order)', () => {
    mountDocument(legendFixture({ studies: [RT, `${RT} copy`] }));
    const r = run(legendRowScanJs({ name: RT, exact: false }));
    assert.equal(r.match_type, 'exact');
    assert.equal(r.more.y, 136, 'the exactly-named row, not its "copy" neighbour');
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
function stubChart(studies, { api = 'activeChart' } = {}) {
  const chart = { getAllStudies: () => studies };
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

  it('openScript hands off ONLY through legendFallbackDecision and pins the overlay for verification', () => {
    const openBody = pineSrc.slice(pineSrc.indexOf('export async function openScript'));
    assert.match(openBody, /const decision = legendFallbackDecision\(native, opts\)/);
    assert.match(openBody, /decision\.fallback\s*\n?\s*\?\s*await tryOpenScriptViaLegend/);
    assert.match(openBody, /editorHost: 'overlay', target: attempt\.editor_linked_title/);
    assert.match(openBody, /native_attempt/);
  });
});
