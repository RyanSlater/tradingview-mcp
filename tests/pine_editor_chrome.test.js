/**
 * Unit tests for the editor-chrome / linked-title resolution fix (2026-08-03).
 *
 * Defect: TradingView Desktop 3.3.0 moved the Pine editor's linked-script title
 * out of the <h2> header into the bottom-panel tab bar. The document then holds
 * ZERO <h2> elements, so every h2-based selector returned null on a healthy
 * editor — G1 (editor_linked_title) became unsatisfiable and every guarded save
 * path refused. These tests lock in the resolution chain and, more importantly,
 * the two structural rules that keep it from ever returning the WRONG title.
 *
 * The repo carries no DOM dependency (and no devDependencies at all), so the
 * suite's existing convention is used: materialize the in-page source with
 * `new Function` and drive it against a minimal DOM stub. The stub implements
 * only the selector forms EDITOR_CHROME_JS actually uses. Ground truth for the
 * fixture shapes was captured from the live app (TV Desktop 3.3.0.7992).
 *
 * Run: node --test tests/pine_editor_chrome.test.js
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EDITOR_CHROME_JS, OPEN_SCRIPT_MENU_JS } from '../src/core/pine.js';

// ── Minimal DOM stub ────────────────────────────────────────────────────────
// Supports: tag, .class, [attr="v"], [attr*="v"], comma groups, and a single
// descendant combinator — the complete set used by EDITOR_CHROME_JS.
class El {
  constructor(tag, { cls = '', attrs = {}, text = '', visible = true, children = [] } = {}) {
    this.tagName = tag.toUpperCase();
    this.className = cls;
    this.attrs = { ...attrs, class: cls };
    this.ownText = text;
    this.visible = visible;
    this.children = children;
    this.parentElement = null;
    this.clickCount = 0;
    for (const c of children) c.parentElement = this;
  }
  click() { this.clickCount++; }
  get offsetParent() { return this.visible ? {} : null; }
  get textContent() {
    return this.ownText + this.children.map((c) => c.textContent).join('');
  }
  getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null; }
  descendants() {
    const out = [];
    for (const c of this.children) { out.push(c); out.push(...c.descendants()); }
    return out;
  }
  matchesSimple(sel) {
    sel = sel.trim();
    let m;
    if ((m = sel.match(/^\[([\w-]+)\*="([^"]*)"\]$/))) {
      const v = this.getAttribute(m[1]);
      return typeof v === 'string' && v.includes(m[2]);
    }
    if ((m = sel.match(/^\[([\w-]+)="([^"]*)"\]$/))) return this.getAttribute(m[1]) === m[2];
    if ((m = sel.match(/^\[([\w-]+)\]$/))) return this.getAttribute(m[1]) != null;
    if ((m = sel.match(/^\.([\w-]+)$/))) return String(this.className).split(/\s+/).includes(m[1]);
    if ((m = sel.match(/^([a-zA-Z0-9]+)$/))) return this.tagName === m[1].toUpperCase();
    // compound like h2[class*="label"] or .monaco-editor.pine-editor-monaco
    const parts = sel.match(/^[a-zA-Z0-9]+|\.[\w-]+|\[[^\]]+\]/g) || [];
    return parts.length > 0 && parts.every((p) => this.matchesSimple(p));
  }
  matches(sel) {
    return sel.split(',').some((group) => {
      const steps = group.trim().split(/\s+(?![^[]*\])/);
      if (!this.matchesSimple(steps[steps.length - 1])) return false;
      if (steps.length === 1) return true;
      let anc = this.parentElement;
      while (anc) { if (anc.matchesSimple(steps[0])) return true; anc = anc.parentElement; }
      return false;
    });
  }
  querySelectorAll(sel) { return this.descendants().filter((e) => e.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) {
    let n = this;
    while (n) { if (n.matches(sel)) return n; n = n.parentElement; }
    return null;
  }
}

function mountDocument(root) {
  const doc = {
    body: root,
    querySelectorAll: (s) => root.querySelectorAll(s),
    querySelector: (s) => root.querySelector(s),
  };
  globalThis.document = doc;
  return doc;
}
afterEach(() => { delete globalThis.document; });

const chrome = () => new Function(`${EDITOR_CHROME_JS}
  return { readLinkedTitle: tvmcpReadLinkedTitle, decide: tvmcpDecide, hosts: tvmcpEditorHosts,
           activeTabs: tvmcpActiveEditorTabs, scriptTabs: tvmcpScriptTabButtons, isActiveTab: tvmcpIsActiveTab };`)();

// The extracted step-1 snippet of the native Open flow, driven against the stub.
// The snippet starts with a newline, so the parens are load-bearing: `return`
// followed by a line break would ASI into `return;` and silently yield undefined.
const openScriptMenu = () => new Function(`return (${OPEN_SCRIPT_MENU_JS});`)();

// ── Fixture: the live TV Desktop 3.3.0 shape ────────────────────────────────
// bottom area ─ footerPanel ─ tabbar ─┬─ tabs      ─ tab.isActive ─ button[data-qa-id=scripteditor] ─ span.titleText
//                                     └─ fakeTabs  ─ (identical mirror, no data-qa-id)
//              └ tv-script-widget ─ editorWrapper ─ .monaco-editor.pine-editor-monaco
function tabFixture(title, {
  qaId = 'scripteditor', fakeMirror = true, extraTabs = [],
  menuTrigger = true, tabButtonAttrs = {}, activeCls = 'isActive-hvcu2Y0t',
} = {}) {
  const mkTab = (t, qa) => new El('div', {
    cls: `tab-hvcu2Y0t ${activeCls} tab-e9wUhp2L`,
    children: [
      new El('button', {
        cls: 'container-hvcu2Y0t',
        attrs: { ...(qa ? { 'data-qa-id': qa } : {}), ...tabButtonAttrs },
        children: [new El('span', { cls: 'titleText-hvcu2Y0t site-hvcu2Y0t', text: t })],
      }),
      ...(menuTrigger
        ? [new El('button', { cls: 'menuButton-ReTy_Xt0', attrs: { 'data-qa-id': 'tab-menu-trigger', 'aria-haspopup': 'menu' } })]
        : []),
    ],
  });
  const realTabs = [mkTab(title, qaId), ...extraTabs];
  const strips = [new El('div', { cls: 'tabs-e9wUhp2L', children: realTabs })];
  if (fakeMirror) strips.push(new El('div', { cls: 'tabs-e9wUhp2L fakeTabs-e9wUhp2L', children: [mkTab(title, null)] }));
  return new El('div', {
    cls: 'layout__area--bottom',
    children: [
      new El('div', { cls: 'footerPanel-tQ8Kilpy', children: [new El('div', { cls: 'tabbar-e9wUhp2L', children: strips })] }),
      new El('div', {
        cls: 'bottom-widgetbar-content scripteditor tv-script-widget',
        children: [new El('div', { cls: 'editorWrapper-mImut1T6', children: [new El('div', { cls: 'monaco-editor pine-editor-monaco' })] })],
      }),
    ],
  });
}

describe('tvmcpDecide — fail-closed ambiguity rule', () => {
  it('resolves a single candidate', () => {
    assert.deepEqual(chrome().decide(['JS MidnightEST'], 'src'), { title: 'JS MidnightEST', source: 'src', ambiguous: false });
  });

  it('collapses identical duplicates (the fakeTabs mirror) to one answer', () => {
    const d = chrome().decide(['JS MidnightEST', 'JS MidnightEST'], 'src');
    assert.equal(d.title, 'JS MidnightEST');
    assert.equal(d.ambiguous, false);
  });

  it('SAFETY: conflicting candidates resolve to null, never a guess', () => {
    const d = chrome().decide(['JS MidnightEST', '[R.S.] Regime Tile - Universal'], 'src');
    assert.equal(d.title, null, 'a guard must never be handed one of two conflicting script names');
    assert.equal(d.ambiguous, true);
    assert.deepEqual(d.candidates, ['JS MidnightEST', '[R.S.] Regime Tile - Universal']);
  });

  it('returns null (no candidates) so the caller can fall through to the next tier', () => {
    assert.equal(chrome().decide([], 'src'), null);
  });
});

describe('tvmcpReadLinkedTitle — TV Desktop 3.3.0 tab bar', () => {
  it('regression 2026-08-03: resolves the title with ZERO h2 elements present', () => {
    mountDocument(tabFixture('JS MidnightEST'));
    assert.equal(globalThis.document.querySelectorAll('h2').length, 0, 'fixture must reproduce the h2-less build');
    const r = chrome().readLinkedTitle();
    assert.equal(r.title, 'JS MidnightEST');
    assert.equal(r.source, 'qa_id_scripteditor');
    assert.equal(r.ambiguous, false);
  });

  it('excludes the fakeTabs measuring mirror (else the read looks ambiguous)', () => {
    mountDocument(tabFixture('JS MidnightEST', { fakeMirror: true }));
    const r = chrome().readLinkedTitle();
    assert.equal(r.ambiguous, false, 'the duplicated tab strip must not register as a second candidate');
    assert.equal(r.title, 'JS MidnightEST');
  });

  it('SAFETY: never returns a sibling bottom-panel tab (Strategy Tester) as the linked script', () => {
    const strategyTab = new El('div', {
      cls: 'tab-hvcu2Y0t isActive-hvcu2Y0t tab-e9wUhp2L',
      children: [new El('button', {
        cls: 'container-hvcu2Y0t',
        attrs: { 'data-qa-id': 'backtesting' },
        children: [new El('span', { cls: 'titleText-hvcu2Y0t', text: 'Strategy Tester' })],
      })],
    });
    mountDocument(tabFixture('JS MidnightEST', { extraTabs: [strategyTab] }));
    const r = chrome().readLinkedTitle();
    assert.equal(r.title, 'JS MidnightEST');
    assert.notEqual(r.title, 'Strategy Tester');
  });

  it('G1 exactness: returns the FULL name even when the tab clips it with CSS ellipsis', () => {
    const long = '[L.G.C. Trades] OBPB_TS_JS_SB - Universal v6.2.6';
    mountDocument(tabFixture(long));
    // text-overflow:ellipsis + max-width clip visually only; textContent stays whole.
    assert.equal(chrome().readLinkedTitle().title, long);
  });

  it('falls back to the tab bar when the QA id churns away', () => {
    mountDocument(tabFixture('JS MidnightEST', { qaId: null }));
    const r = chrome().readLinkedTitle();
    assert.equal(r.title, 'JS MidnightEST');
    assert.equal(r.source, 'tabbar_active', 'must degrade to the structural tab-bar tier, not to null');
  });

  it('still reads the legacy <h2> header (pre-3.3.0 builds / if TV reverts)', () => {
    mountDocument(new El('div', {
      cls: 'layout__area--bottom',
      children: [
        new El('h2', { cls: 'label-k49p41Es', text: 'Legacy Script' }),
        new El('div', { cls: 'tv-script-widget', children: [new El('div', { cls: 'monaco-editor pine-editor-monaco' })] }),
      ],
    }));
    const r = chrome().readLinkedTitle();
    assert.equal(r.title, 'Legacy Script');
    assert.equal(r.source, 'legacy_h2');
  });

  it('returns null when the editor is genuinely closed (no chrome at all)', () => {
    mountDocument(new El('div', { cls: 'chart-container', children: [new El('div', { cls: 'some-other-panel', text: 'unrelated' })] }));
    const r = chrome().readLinkedTitle();
    assert.equal(r.title, null);
    assert.equal(r.source, 'none');
  });

  it('ignores a hidden (collapsed) editor tab rather than reporting a stale title', () => {
    const root = tabFixture('JS MidnightEST');
    for (const e of [root, ...root.descendants()]) e.visible = false;
    mountDocument(root);
    assert.equal(chrome().readLinkedTitle().title, null);
  });
});

// ── Two-tab documents: the states where a naive resolver picks the WRONG one ─
// One live script + one throwaway in the same bottom-panel tab bar. `qaId=null`
// models the Tier-1 QA-id having churned away, which is the whole reason Tier 2
// exists — so Tier 2's correctness in this shape is load-bearing, not academic.
const LIVE = '[R.S.] Regime Tile - Universal';
const OTHER = 'JS MidnightEST';
function twoTabDoc({ liveCls, otherCls, qaId = null }) {
  const mkTab = (t, cls, qa) => new El('div', {
    cls: `tab-hvcu2Y0t ${cls}`,
    children: [
      new El('button', {
        cls: 'container-hvcu2Y0t',
        attrs: qa ? { 'data-qa-id': qa } : {},
        children: [new El('span', { cls: 'titleText-hvcu2Y0t', text: t })],
      }),
      new El('button', { cls: 'menuButton-ReTy_Xt0', attrs: { 'data-qa-id': 'tab-menu-trigger' } }),
    ],
  });
  return new El('div', {
    cls: 'layout__area--bottom',
    children: [
      new El('div', { cls: 'tabbar-e9wUhp2L', children: [new El('div', {
        cls: 'tabs-e9wUhp2L',
        children: [mkTab(LIVE, liveCls, qaId), mkTab(OTHER, otherCls, qaId)],
      })] }),
      new El('div', {
        cls: 'bottom-widgetbar-content scripteditor tv-script-widget',
        children: [new El('div', { cls: 'monaco-editor pine-editor-monaco' })],
      }),
    ],
  });
}

describe('tvmcpIsActiveTab — token-anchored active marking', () => {
  const isActive = (cls) => chrome().isActiveTab({ className: cls });

  it('REGRESSION 2026-08-03: "inactive-<hash>" must NOT read as active', () => {
    // "inactive" CONTAINS "active"; a substring test says true here, and that
    // is what let Tier 2 return a dead tab's title as the live save target.
    assert.equal(isActive('tab-hvcu2Y0t inactive-hvcu2Y0t'), false);
    assert.equal(isActive('isInactive-hvcu2Y0t'), false);
  });

  it('matches the live TV marking (isActive-<hash>) and a bare active token', () => {
    assert.equal(isActive('tab-hvcu2Y0t isActive-hvcu2Y0t tab-e9wUhp2L'), true);
    assert.equal(isActive('active'), true);
    assert.equal(isActive('active-hvcu2Y0t'), true);
  });

  it('matches nothing it does not recognise, so the tier yields no candidate', () => {
    assert.equal(isActive('tab-hvcu2Y0t selected-hvcu2Y0t'), false);
    assert.equal(isActive(''), false);
    assert.equal(isActive(undefined), false);
  });
});

describe('SAFETY: Tier 2 never reports an INACTIVE tab as the linked script', () => {
  it('CRITICAL regression 2026-08-03: selected-/inactive- vocabulary resolves to null, not the dead tab', () => {
    // TV marks the LIVE tab "selected-" and the dead one "inactive-". A
    // substring /active/i test matches ONLY "inactive-" → the guards would be
    // told the save target is the throwaway while the editor is linked to the
    // live indicator: a wrong NON-NULL title on a healthy editor. Must be null.
    mountDocument(twoTabDoc({ liveCls: 'selected-hvcu2Y0t', otherCls: 'inactive-hvcu2Y0t' }));
    const r = chrome().readLinkedTitle();
    assert.notEqual(r.title, OTHER, 'the explicitly INACTIVE tab must never be reported as the save target');
    assert.equal(r.title, null, 'an unrecognised active-marking must fail CLOSED, not guess');
    assert.equal(chrome().activeTabs().length, 0);
  });

  it('still resolves the genuinely active tab when TV marks it isActive-', () => {
    mountDocument(twoTabDoc({ liveCls: 'isActive-hvcu2Y0t', otherCls: '' }));
    const r = chrome().readLinkedTitle();
    assert.equal(r.title, LIVE);
    assert.equal(r.source, 'tabbar_active');
    assert.equal(r.ambiguous, false);
  });

  it('two tabs both marked active are ambiguous → null', () => {
    mountDocument(twoTabDoc({ liveCls: 'isActive-hvcu2Y0t', otherCls: 'isActive-hvcu2Y0t' }));
    const r = chrome().readLinkedTitle();
    assert.equal(r.title, null);
    assert.equal(r.ambiguous, true);
  });
});

describe('SAFETY: Tier 1 refuses rather than guesses on two visible script tabs', () => {
  it('reports null plus BOTH candidates instead of picking the active-looking one', () => {
    // Locked by decision (A3 review 2026-08-03): Tier 1 is deliberately NOT
    // active-tab-aware. The two-script-tab DOM has never been observed live, so
    // narrowing by an "active" class would trade a deterministic refusal for a
    // guess. If this test is ever changed, live DOM evidence must justify it.
    mountDocument(twoTabDoc({ liveCls: 'isActive-hvcu2Y0t', otherCls: '', qaId: 'scripteditor' }));
    const r = chrome().readLinkedTitle();
    assert.equal(chrome().scriptTabs().length, 2, 'both anchors must be collected, not filtered');
    assert.equal(r.title, null, 'a guard must be handed null, never one of two possible save targets');
    assert.equal(r.source, 'qa_id_scripteditor');
    assert.equal(r.ambiguous, true);
    assert.deepEqual(r.candidates, [LIVE, OTHER], 'both names must be reported so the operator can fix the state');
  });
});

describe('OPEN_SCRIPT_MENU_JS — step 1 must never click the CLOSE control', () => {
  it('clicks the tab-menu-trigger caret inside the QA-anchored tab', () => {
    const root = tabFixture('JS MidnightEST');
    mountDocument(root);
    const res = openScriptMenu();
    const carets = root.querySelectorAll('[data-qa-id="tab-menu-trigger"]');
    assert.equal(res.clicked, true);
    assert.equal(res.via, 'tab-menu-trigger');
    assert.equal(carets[0].clickCount, 1, 'the real tab strip\'s caret is the one clicked');
    assert.equal(carets[1].clickCount, 0, 'the fakeTabs mirror must never be clicked');
    assert.equal(root.querySelector('[data-qa-id="scripteditor"]').clickCount, 0, 'the CLOSE control must stay unclicked');
  });

  it('SAFETY: refuses the tab button even when it advertises aria-haspopup="menu"', () => {
    // The tab button IS the close control on TV Desktop 3.3.0 (aria-label
    // "Close Pine Editor"); the old code clicked exactly this. If it ever also
    // carries the menu affordance, isCloseControl must still veto it.
    const root = tabFixture('JS MidnightEST', {
      menuTrigger: false,
      tabButtonAttrs: { 'aria-haspopup': 'menu', 'aria-label': 'Close Pine Editor' },
    });
    mountDocument(root);
    const res = openScriptMenu();
    assert.equal(res.clicked, false, 'refusing to open the menu beats closing the editor');
    assert.match(res.reason, /trigger not found/);
    assert.equal(root.querySelector('[data-qa-id="scripteditor"]').clickCount, 0);
  });

  it('falls back to the active editor tab when the QA id churns away', () => {
    const root = tabFixture('JS MidnightEST', { qaId: null });
    mountDocument(root);
    const res = openScriptMenu();
    assert.equal(res.clicked, true);
    assert.equal(res.via, 'tab-menu-trigger');
    assert.equal(root.querySelectorAll('[data-qa-id="tab-menu-trigger"]')[0].clickCount, 1);
  });

  it('reports clicked:false with a diagnostic reason when the editor is closed', () => {
    mountDocument(new El('div', { cls: 'chart-container', children: [new El('div', { cls: 'x' })] }));
    const res = openScriptMenu();
    assert.equal(res.clicked, false);
    assert.match(res.reason, /no tab-menu-trigger caret/);
  });
});
