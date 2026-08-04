/**
 * Unit tests for the OVERLAY-HOST layer (2026-08-04).
 *
 * Defect: TV Desktop 3.3.0's chart-legend {} → "Source code" — TradingView's
 * PRIMARY open-a-script action — opens the script in a SECOND, OVERLAY Pine
 * editor while the DOCKED bottom-panel editor keeps its own separate link.
 * Title resolution anchored on `data-qa-id="scripteditor"` (absent from the
 * overlay) and the Monaco finder both resolved ONLY the docked host, so with a
 * script open clean in the overlay the guards read the DOCKED script's name and
 * every guarded operation refused. Worse, the two resolutions could DISAGREE:
 * the legacy <h2> tier searched `document`, and on this build the only <h2> in
 * the page is the OVERLAY's title — so a docked-bound Monaco could be paired
 * with the overlay's title.
 *
 * THE INVARIANT UNDER TEST: the linked TITLE and the bound MONACO must resolve
 * as a COHERENT PAIR from the SAME host. A guard that verifies one script and
 * writes another destroys a live indicator; that has happened four times.
 *
 * Live DOM captured this evening, which every fixture below mirrors exactly:
 *   docked : editorBaseLayoutContainer-bottom-mImut1T6, inside layout__area--bottom
 *            title = [data-qa-id="scripteditor"] → "JS MidnightEST"
 *            dirty = a visible "Unsaved version" badge
 *   overlay: editorBaseLayoutContainer-dialog-mImut1T6, inside .tv-script-widget
 *            title = [data-qa-id="pine-script-title-button"] → "[R.S.] Regime Tile - Universal"
 *            clean = [data-qa-id="pine-script-save-button"], disabled + saved-<hash>
 *   plus a DETACHED 0x0 .monaco-editor.pine-editor-monaco parented to <body>.
 * Both host containers carry id="pine-editor-dialog" — a DUPLICATE id, so the
 * id is deliberately never used as a discriminator.
 *
 * Run: node --test tests/pine_editor_hosts.test.js
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EDITOR_CHROME_JS, compileClickJS, hostSelector, openScriptMenuJs } from '../src/core/pine.js';
import { El, mountDocument } from './_dom_stub.js';

afterEach(() => { delete globalThis.document; });

const chrome = () => new Function(`${EDITOR_CHROME_JS}
  return { hosts: tvmcpHosts, report: tvmcpHostReport, select: tvmcpSelectHost,
           readHostTitle: tvmcpReadHostTitle, badge: tvmcpHostBadge,
           readLinkedTitle: tvmcpReadLinkedTitle };`)();

const RT = '[R.S.] Regime Tile - Universal';
const JS = 'JS MidnightEST';

/** The docked presentation. `dirty` renders the sticky "Unsaved version" badge. */
function dockedFixture(title = JS, { dirty = true, monacoW, monacoH } = {}) {
  const mkTab = (t, qa) => new El('div', {
    cls: 'tab-hvcu2Y0t isActive-hvcu2Y0t',
    children: [new El('button', {
      cls: 'container-hvcu2Y0t',
      attrs: qa ? { 'data-qa-id': qa, 'aria-label': 'Close Pine Editor' } : {},
      children: [new El('span', { cls: 'titleText-hvcu2Y0t', text: t })],
    })],
  });
  return new El('div', {
    cls: 'layout__area--bottom',
    children: [
      new El('div', {
        cls: 'footerPanel-tQ8Kilpy',
        children: [new El('div', {
          cls: 'tabbar-e9wUhp2L',
          children: [
            new El('div', { cls: 'tabs-e9wUhp2L', children: [mkTab(title, 'scripteditor')] }),
            // The overflow-measuring mirror: identical markup, reports visible.
            new El('div', { cls: 'tabs-e9wUhp2L fakeTabs-e9wUhp2L', children: [mkTab(title, null)] }),
          ],
        })],
      }),
      new El('div', {
        cls: 'bottom-widgetbar-content scripteditor tv-script-widget',
        children: [new El('div', {
          cls: 'editorBaseLayoutContainer-bottom-mImut1T6',
          attrs: { id: 'pine-editor-dialog' },
          children: [
            new El('div', {
              cls: 'editorWrapper-mImut1T6',
              children: [new El('div', { cls: 'monaco-editor pine-editor-monaco', width: monacoW, height: monacoH })],
            }),
            ...(dirty ? [new El('button', { cls: 'button-pmSHA9qQ', text: 'Unsaved version' })] : []),
          ],
        })],
      }),
    ],
  });
}

/** The overlay presentation. `clean` renders the disabled/"saved-" save button. */
function overlayFixture(title = RT, { clean = true, withH2 = true, monacoW, monacoH } = {}) {
  return new El('div', {
    cls: 'tv-script-widget',
    children: [new El('div', {
      cls: 'editorBaseLayoutContainer-dialog-mImut1T6',
      attrs: { id: 'pine-editor-dialog' },
      children: [
        new El('div', {
          cls: 'nameButton-YoyW4Og1',
          attrs: { 'data-qa-id': 'pine-script-title-button', role: 'button' },
          text: title,
        }),
        // The overlay owns the ONLY <h2> in the live document. The legacy tier
        // must never hand this to the DOCKED host.
        ...(withH2 ? [new El('h2', { cls: 'label-YoyW4Og1', text: title })] : []),
        new El('button', {
          cls: clean ? 'saveButton-lN2I26jn saved-lN2I26jn' : 'saveButton-lN2I26jn',
          attrs: { 'data-qa-id': 'pine-script-save-button' },
          text: clean ? 'SavedSaved' : 'Save',
        }),
        new El('div', {
          cls: 'editorWrapper-mImut1T6',
          children: [new El('div', { cls: 'monaco-editor pine-editor-monaco', width: monacoW, height: monacoH })],
        }),
      ],
    })],
  });
}

/** The detached 0x0 phantom: parented to <body>, inside no host at all. */
const phantom = () => new El('div', {
  cls: 'monaco-editor pine-editor-monaco', width: 0, height: 0, detached: true,
});

/** A docked editor with NO readable title (no qa anchor, no tab bar, no h2). */
function anonymousDockedFixture() {
  return new El('div', {
    cls: 'layout__area--bottom',
    children: [new El('div', {
      cls: 'bottom-widgetbar-content scripteditor',
      children: [new El('div', {
        cls: 'editorBaseLayoutContainer-bottom-mImut1T6',
        children: [new El('div', { cls: 'monaco-editor pine-editor-monaco' })],
      })],
    })],
  });
}

function mountBoth({ docked = {}, overlay = {}, withPhantom = true } = {}) {
  const ph = phantom();
  const root = new El('body', {
    cls: 'chart-page',
    children: [
      dockedFixture(docked.title ?? JS, docked),
      overlayFixture(overlay.title ?? RT, overlay),
    ],
  });
  mountDocument(root, { detachedNodes: withPhantom ? [ph] : [] });
  return root;
}

const byHost = (rep, kind) => rep.find((r) => r.editor_host === kind);

describe('editor hosts — docked + overlay resolve independently', () => {
  it('finds exactly two hosts and classifies each one', () => {
    mountBoth();
    const hs = chrome().hosts();
    assert.equal(hs.length, 2, 'both presentations must be seen');
    assert.deepEqual(hs.map((h) => h.kind).sort(), ['docked', 'overlay']);
  });

  it('reads each host its OWN title — the whole point of the layer', () => {
    mountBoth();
    const c = chrome();
    const rep = c.report(c.hosts());
    assert.equal(byHost(rep, 'docked').linked_title, JS);
    assert.equal(byHost(rep, 'overlay').linked_title, RT);
    assert.equal(byHost(rep, 'docked').title_ambiguous, false);
    assert.equal(byHost(rep, 'overlay').title_ambiguous, false);
  });

  it('names the tier that answered, per host', () => {
    mountBoth();
    const c = chrome();
    const rep = c.report(c.hosts());
    assert.equal(byHost(rep, 'docked').title_source, 'qa_id_scripteditor');
    assert.equal(byHost(rep, 'overlay').title_source, 'qa_id_title_button');
  });

  it('CRITICAL: the overlay <h2> never leaks into the DOCKED host', () => {
    // Pre-fix the legacy tier searched `document`, and the only <h2> on this
    // build is the overlay's title. A docked-bound Monaco paired with that
    // title is the catastrophic cross-host mix this layer exists to prevent.
    mountBoth();
    const c = chrome();
    const hs = c.hosts();
    const docked = hs.find((h) => h.kind === 'docked');
    const t = c.readHostTitle(docked, hs);
    assert.equal(t.title, JS, 'docked host must report its OWN script');
    assert.notEqual(t.title, RT, 'and never the overlay\'s');
  });

  it('SPECIFICITY: exactly one title/save anchor exists per host', () => {
    mountBoth();
    assert.equal(document.querySelectorAll('[data-qa-id="scripteditor"]').length, 1);
    assert.equal(document.querySelectorAll('[data-qa-id="pine-script-title-button"]').length, 1);
    assert.equal(document.querySelectorAll('[data-qa-id="pine-script-save-button"]').length, 1);
  });

  it('the fakeTabs mirror stays excluded with both hosts open', () => {
    // If the mirror were counted the docked read would look ambiguous (two
    // identical candidates) instead of resolving.
    mountBoth();
    const c = chrome();
    const rep = c.report(c.hosts());
    assert.equal(byHost(rep, 'docked').title_ambiguous, false);
    assert.equal(byHost(rep, 'docked').linked_title, JS);
  });

  it('the duplicate id="pine-editor-dialog" is not used to discriminate hosts', () => {
    mountBoth();
    // Both containers carry it; a resolver keyed on the id would collapse them.
    const dupes = document.querySelectorAll('[id="pine-editor-dialog"]');
    assert.equal(dupes.length, 2, 'fixture reproduces the live duplicate id');
    assert.equal(chrome().hosts().length, 2, 'hosts still resolve as two');
  });
});

describe('phantom exclusion holds PER HOST', () => {
  it('the detached 0x0 Monaco creates no host of its own', () => {
    mountBoth({ withPhantom: true });
    const hs = chrome().hosts();
    assert.equal(hs.length, 2, 'the phantom must not appear as a third host');
    for (const h of hs) assert.ok(h.monaco.offsetWidth > 0 && h.monaco.offsetHeight > 0);
  });

  it('a zero-area docked editor is not treated as a host', () => {
    mountBoth({ docked: { monacoW: 0, monacoH: 0 } });
    assert.deepEqual(chrome().hosts().map((h) => h.kind), ['overlay']);
  });

  it('with only the phantom present, no host resolves at all', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [] }), { detachedNodes: [phantom()] });
    assert.equal(chrome().hosts().length, 0);
    assert.equal(chrome().select(null, null).error, 'no_editor_host');
  });
});

describe('per-host dirty badge', () => {
  it('reads the docked badge dirty and the overlay clean SIMULTANEOUSLY', () => {
    // The live state. A document-wide OR would report the overlay dirty too and
    // block a legitimate overlay save for as long as the docked badge sticks.
    mountBoth({ docked: { dirty: true }, overlay: { clean: true } });
    const c = chrome();
    const rep = c.report(c.hosts());
    assert.equal(byHost(rep, 'docked').unsaved_badge, true);
    assert.equal(byHost(rep, 'overlay').unsaved_badge, false);
  });

  it('an ENABLED overlay save button reads dirty', () => {
    mountBoth({ docked: { dirty: false }, overlay: { clean: false } });
    const c = chrome();
    assert.equal(byHost(c.report(c.hosts()), 'overlay').unsaved_badge, true);
  });

  it('SAFETY: a host with no local proof inherits the document-wide dirty', () => {
    // The docked presentation renders no save button of its own. With its badge
    // gone it has no host-local evidence either way, so a badge anywhere in the
    // document must still read dirty — a wider scope may only flip clean→dirty.
    mountDocument(new El('body', {
      cls: 'chart-page',
      children: [
        dockedFixture(JS, { dirty: false }),
        new El('div', { cls: 'someOtherPanel', children: [new El('span', { text: 'Unsaved version' })] }),
      ],
    }));
    const c = chrome();
    assert.equal(byHost(c.report(c.hosts()), 'docked').unsaved_badge, true);
  });

  it('reads clean only when no badge exists anywhere in the document', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture(JS, { dirty: false })] }));
    const c = chrome();
    assert.equal(byHost(c.report(c.hosts()), 'docked').unsaved_badge, false);
  });
});

describe('SAFETY: fail-closed host selection with BOTH editors open', () => {
  it('targeting the overlay\'s script resolves UNIQUELY to the overlay', () => {
    mountBoth();
    const pick = chrome().select(RT, null);
    assert.equal(pick.error, undefined);
    assert.equal(pick.host.kind, 'overlay');
    assert.equal(pick.report.linked_title, RT);
  });

  it('targeting the docked script resolves UNIQUELY to the docked editor', () => {
    mountBoth();
    const pick = chrome().select(JS, null);
    assert.equal(pick.error, undefined);
    assert.equal(pick.host.kind, 'docked');
    assert.equal(pick.report.linked_title, JS);
  });

  it('the OTHER host linking a different script is fine, and is reported', () => {
    mountBoth();
    const pick = chrome().select(RT, null);
    assert.equal(pick.hosts.length, 2, 'both candidates are always reported');
    assert.ok(pick.hosts.some((h) => h.linked_title === JS));
  });

  it('CRITICAL: no target with two hosts REFUSES — never picks by DOM order', () => {
    mountBoth();
    assert.equal(chrome().select(null, null).error, 'multiple_hosts_no_target');
  });

  it('a target linked by NEITHER host refuses cleanly, reporting both', () => {
    mountBoth();
    const pick = chrome().select('Some Other Script', null);
    assert.equal(pick.error, 'target_not_linked_by_any_host');
    assert.equal(pick.hosts.length, 2);
  });

  it('CRITICAL: the SAME title in both hosts is ambiguous → refuse', () => {
    mountBoth({ docked: { title: RT }, overlay: { title: RT } });
    assert.equal(chrome().select(RT, null).error, 'target_linked_by_multiple_hosts');
  });

  it('CRITICAL: an UNREADABLE title in either host refuses, even when the other matches', () => {
    // The overlay matches the target exactly, but the pairing cannot be proven
    // while the other editor is anonymous.
    mountDocument(new El('body', { cls: 'chart-page', children: [anonymousDockedFixture(), overlayFixture(RT)] }));
    assert.equal(chrome().select(RT, null).error, 'host_title_unreadable');
  });

  it('an explicit editor_host selects without a target', () => {
    mountBoth();
    assert.equal(chrome().select(null, 'overlay').host.kind, 'overlay');
    assert.equal(chrome().select(null, 'docked').host.kind, 'docked');
  });

  it('CRITICAL: an explicit host that contradicts the target refuses', () => {
    // Stated intent (target) and stated location (kind) must agree; only a
    // guess could reconcile them.
    mountBoth();
    assert.equal(chrome().select(RT, 'docked').error, 'host_kind_target_mismatch');
    assert.equal(chrome().select(JS, 'overlay').error, 'host_kind_target_mismatch');
  });

  it('a requested host that is not open refuses', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture()] }));
    assert.equal(chrome().select(null, 'overlay').error, 'host_kind_absent');
  });

  it('title matching is whitespace- and case-insensitive but otherwise exact', () => {
    mountBoth();
    assert.equal(chrome().select('  js midnightest  ', null).host.kind, 'docked');
    assert.equal(chrome().select('JS Midnight', null).error, 'target_not_linked_by_any_host',
      'a PREFIX must not match — substring targeting is how the wrong script gets picked');
  });
});

describe('REGRESSION: single-host behavior is unchanged', () => {
  it('one docked editor still resolves with no target supplied', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture()] }));
    const c = chrome();
    const pick = c.select(null, null);
    assert.equal(pick.error, undefined);
    assert.equal(pick.host.kind, 'docked');
    assert.equal(pick.report.linked_title, JS);
    assert.equal(c.readLinkedTitle().title, JS);
  });

  it('one overlay editor resolves with no target supplied', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [overlayFixture()] }));
    const pick = chrome().select(null, null);
    assert.equal(pick.host.kind, 'overlay');
    assert.equal(pick.report.linked_title, RT);
  });

  it('a single host with an unreadable title still SELECTS, leaving G1 to refuse', () => {
    // Unreadable-title handling is the pre-existing G1 guard's job and its
    // diagnostics (title_source/title_ambiguous/title_candidates) must survive.
    // Turning this into a host error here would lose that diagnostic.
    mountDocument(new El('body', { cls: 'chart-page', children: [anonymousDockedFixture()] }));
    const pick = chrome().select(null, null);
    assert.equal(pick.error, undefined, 'a single host is still selected');
    assert.equal(pick.report.linked_title, null, 'and its title is honestly null');
    assert.equal(pick.report.title_source, 'none');
  });

  it('the flat title read reports ambiguity when two hosts disagree', () => {
    mountBoth();
    const t = chrome().readLinkedTitle();
    assert.equal(t.title, null, 'no single answer exists across two different scripts');
    assert.equal(t.ambiguous, true);
    assert.deepEqual([...t.candidates].sort(), [RT, JS].sort());
  });
});

// ── compileClickJS: the CLICK path ──────────────────────────────────────────
// This is the only code that actuates a control, and it had ZERO test coverage
// before 2026-08-04 (review A1). Two defects hid there:
//   • the host-ownership test compared host objects from two SEPARATE
//     tvmcpHosts() calls. Hosts are rebuilt on every call, so identity never
//     matched and EVERY control was rejected as foreign — compiling was broken
//     on an ordinary single-editor page, not just in the two-editor case.
//   • pre-host-layer the scan was document-wide, so a docked-targeted commit
//     could click the OVERLAY's save button (live, that is the only save-class
//     button in the whole document).
const runClick = (mode, sel) => new Function(`return (${compileClickJS(mode, sel)});`)();

/** Appends a toolbar button into a host's chrome subtree. */
function withButton(hostEl, { text, cls = '' } = {}) {
  const b = new El('button', { cls, text });
  b.parentElement = hostEl;
  hostEl.children.push(b);
  return hostEl;
}

describe('compileClickJS — host-scoped control actuation', () => {
  it('REGRESSION: clicks a save-free button in a normal SINGLE-editor page', () => {
    // The exact case the object-identity defect broke: one editor, one ordinary
    // "Add to chart" button sitting inside its own chrome.
    const docked = withButton(dockedFixture(JS, { dirty: false }), { text: 'Add to chart' });
    mountDocument(new El('body', { cls: 'chart-page', children: [docked] }));
    const r = runClick('save_free_only', {});
    assert.equal(r.host_error, undefined, `must not refuse: ${JSON.stringify(r)}`);
    assert.equal(r.clicked, 'Add to chart');
    assert.equal(r.committed_save, false);
    assert.equal(r.editor_host, 'docked');
    assert.equal(r.control_scope, 'host');
  });

  it('clicks the overlay own control when the overlay is targeted', () => {
    const root = new El('body', { cls: 'chart-page', children: [dockedFixture(), overlayFixture()] });
    withButton(root.children[1].children[0], { text: 'Update on chart' });
    mountDocument(root);
    const r = runClick('save_free_only', { target: RT });
    assert.equal(r.clicked, 'Update on chart');
    assert.equal(r.editor_host, 'overlay');
  });

  it('CRITICAL: a commit targeting the DOCKED script never clicks the OVERLAY save button', () => {
    // The live shape: the overlay owns the document's only save-class button and
    // the docked presentation renders none at all. Pre-fix this clicked the
    // overlay's button, which would have committed a save to the wrong script.
    const root = new El('body', {
      cls: 'chart-page',
      children: [dockedFixture(JS), overlayFixture(RT, { clean: false })],
    });
    mountDocument(root);
    const r = runClick('commit', { target: JS });
    assert.notEqual(r.clicked, 'Save', 'must never actuate the other editor save control');
    assert.equal(r.committed_save, false, 'no save may be committed for a host with no save control');
    assert.equal(r.host_error, 'controls_belong_to_other_host');
    assert.ok(r.foreign_controls.length > 0, 'and it must SAY which controls it refused');
  });

  it('the overlay save button IS clickable when the overlay is the target', () => {
    const root = new El('body', {
      cls: 'chart-page',
      children: [dockedFixture(JS), overlayFixture(RT, { clean: false })],
    });
    mountDocument(root);
    const r = runClick('commit', { target: RT });
    assert.equal(r.committed_save, true);
    assert.equal(r.editor_host, 'overlay');
  });

  it('save_free_only never commits, even when only save controls exist', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [overlayFixture(RT, { clean: false })] }));
    const r = runClick('save_free_only', {});
    assert.equal(r.clicked, null);
    assert.equal(r.committed_save, false);
    assert.ok(r.save_actions_available.length > 0, 'and it reports what it declined to click');
  });

  it('refuses to click anything when the host cannot be resolved', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture(), overlayFixture()] }));
    const r = runClick('commit', {});
    assert.equal(r.host_error, 'multiple_hosts_no_target');
    assert.equal(r.clicked, null);
    assert.equal(r.committed_save, false);
  });

  it('CRITICAL: refuses when the expected title drifted before the click', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture(JS)] }));
    const r = runClick('commit', { expect_title: RT });
    assert.equal(r.host_error, 'host_title_drift');
    assert.equal(r.clicked, null);
    assert.equal(r.committed_save, false);
  });

  it('save-free is preferred over a save-class control in commit mode', () => {
    // Never lose the chance to render without saving.
    const docked = withButton(dockedFixture(JS, { dirty: false }), { text: 'Add to chart' });
    withButton(docked, { text: 'Save and add to chart' });
    mountDocument(new El('body', { cls: 'chart-page', children: [docked] }));
    const r = runClick('commit', {});
    assert.equal(r.clicked, 'Add to chart');
    assert.equal(r.committed_save, false);
  });
});

// ── hostSelector: the JS/MCP option boundary ────────────────────────────────
describe('hostSelector — caller options actually reach the resolver', () => {
  it('CRITICAL: accepts the snake_case editor_host the MCP tools really send', () => {
    // The tool schema exposes `editor_host`; reading only `editorHost` made the
    // parameter a SILENT NO-OP, so a caller naming a host was served whichever
    // host resolved anyway (review 2026-08-04, A1 CRITICAL).
    assert.equal(hostSelector({ editor_host: 'overlay' }).kind, 'overlay');
    assert.equal(hostSelector({ editorHost: 'overlay' }).kind, 'overlay');
    assert.equal(hostSelector({}).kind, null);
  });

  it('passes the target through, normalizing an empty target to null', () => {
    assert.equal(hostSelector({ target: RT }).target, RT);
    assert.equal(hostSelector({ target: '' }).target, null, 'an empty string is not a target');
    assert.equal(hostSelector({ target: '   ' }).target, null);
  });

  it('arms the pairing proof only when a real title was captured', () => {
    assert.equal(hostSelector({}, RT).expect_title, RT);
    assert.equal('expect_title' in hostSelector({}, null), false, 'a null title must not arm a proof that always passes');
    assert.equal('expect_title' in hostSelector({}, ''), false);
    assert.equal('expect_title' in hostSelector({}, undefined), false);
  });
});

describe('SAFETY: an explicit host does not excuse an unreadable title', () => {
  it('CRITICAL: naming a host with TWO editors open still requires a readable title', () => {
    // Naming the host does not make an anonymous buffer safe to write to.
    mountDocument(new El('body', { cls: 'chart-page', children: [anonymousDockedFixture(), overlayFixture(RT)] }));
    assert.equal(chrome().select(null, 'docked').error, 'host_title_unreadable');
  });

  it('but a SINGLE anonymous host still selects, preserving the G1 diagnostic', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [anonymousDockedFixture()] }));
    const pick = chrome().select(null, 'docked');
    assert.equal(pick.error, undefined);
    assert.equal(pick.report.linked_title, null);
  });

  it('selection exposes the REAL host objects for ownership tests', () => {
    // `list` must be the same objects the resolver used, or an identity-based
    // ownership test silently rejects everything.
    mountBoth();
    const pick = chrome().select(RT, null);
    assert.ok(Array.isArray(pick.list), 'selection returns the host list');
    assert.ok(pick.list.includes(pick.host), 'and the chosen host is one of them');
  });
});

// ── Prelude integrity ───────────────────────────────────────────────────────
// EDITOR_CHROME_JS is a template LITERAL holding in-page JavaScript. A raw
// backtick anywhere inside it — most easily in an explanatory comment quoting
// an identifier — silently TERMINATES the literal and truncates the prelude.
// This bit twice on 2026-08-04. `node --check` does NOT catch it (the file
// still parses in script mode), and every in-page snippet then fails at
// runtime inside the browser where the error is far from the cause.
describe('EDITOR_CHROME_JS integrity', () => {
  it('contains no raw backtick that would truncate the literal', () => {
    assert.equal(EDITOR_CHROME_JS.includes('`'), false,
      'a raw backtick inside the prelude ends the template literal early');
  });

  it('defines every function the module and its callers depend on', () => {
    // If the literal were truncated, the tail of this list would be missing.
    for (const fn of [
      'tvmcpNorm', 'tvmcpVis', 'tvmcpIsFake', 'tvmcpDedupe', 'tvmcpIsActiveTab',
      'tvmcpHostFromMonaco', 'tvmcpHosts', 'tvmcpNearestHost', 'tvmcpOwned',
      'tvmcpTabText', 'tvmcpDecide', 'tvmcpTitleAnchors', 'tvmcpAnchorSource',
      'tvmcpActiveTabsIn', 'tvmcpReadHostTitle', 'tvmcpSaveButtonState',
      'tvmcpHostBadge', 'tvmcpHostReport', 'tvmcpEditorHosts',
      'tvmcpScriptTabButtons', 'tvmcpActiveEditorTabs', 'tvmcpDocPseudoHost',
      'tvmcpReadLinkedTitle', 'tvmcpSelectHost',
    ]) {
      assert.ok(EDITOR_CHROME_JS.includes(`function ${fn}(`), `prelude must define ${fn}`);
    }
  });

  it('materializes as valid JavaScript', () => {
    assert.doesNotThrow(() => new Function(`${EDITOR_CHROME_JS} return typeof tvmcpSelectHost;`));
    assert.equal(new Function(`${EDITOR_CHROME_JS} return typeof tvmcpSelectHost;`)(), 'function');
  });
});

// ── openScriptMenuJs: the RELINK click ──────────────────────────────────────
// This click drives TradingView's native Open flow, the ONLY mechanism that
// RELINKS the save target — the single most destructive thing in this module.
// Pre-2026-08-04 it resolved its trigger from a document-wide union across all
// hosts (the docked anchor was the only one recognised, and the legacy tier
// appended `document`), so with two editors open it deterministically clicked
// the DOCKED caret. Asking to relink the OVERLAY silently relinked the DOCKED
// editor to the requested script, and the flow then reported "nothing was
// loaded and the save target is unchanged" — false, about the one fact that
// decides whether the next save destroys a script (review A2, CRITICAL).
const runMenu = (sel) => new Function(`return (${openScriptMenuJs(sel)});`)();

/** Adds the docked tab-bar caret next to the qa-anchored tab button. */
function withDockedCaret(dockedEl) {
  const tab = dockedEl.querySelectorAll('[class*="tab-"]')[0];
  const caret = new El('button', {
    cls: 'menuButton-ReTy_Xt0',
    attrs: { 'data-qa-id': 'tab-menu-trigger', 'aria-haspopup': 'menu' },
  });
  caret.parentElement = tab;
  tab.children.push(caret);
  return dockedEl;
}

/** The overlay's title button IS its menu trigger (role=button, haspopup=menu). */
function withOverlayMenu(overlayEl) {
  const title = overlayEl.querySelectorAll('[data-qa-id="pine-script-title-button"]')[0];
  title.attrs['aria-haspopup'] = 'menu';
  return overlayEl;
}

describe('openScriptMenuJs — the relink click is host-scoped', () => {
  it('CRITICAL: with BOTH editors open it refuses rather than relinking one by DOM order', () => {
    const root = new El('body', {
      cls: 'chart-page',
      children: [withDockedCaret(dockedFixture(JS)), withOverlayMenu(overlayFixture(RT))],
    });
    mountDocument(root);
    const res = runMenu({});
    assert.equal(res.clicked, false, 'must not click any relink trigger');
    assert.equal(res.host_error, 'multiple_hosts_no_target');
    // And nothing was actuated.
    assert.equal(root.querySelectorAll('[data-qa-id="tab-menu-trigger"]')[0].clickCount, 0);
  });

  it('CRITICAL: targeting the OVERLAY never clicks the DOCKED caret', () => {
    // The pre-fix failure exactly: relink the overlay, and the docked editor
    // gets relinked instead while the caller is told nothing happened.
    const root = new El('body', {
      cls: 'chart-page',
      children: [withDockedCaret(dockedFixture(JS)), withOverlayMenu(overlayFixture(RT))],
    });
    mountDocument(root);
    const res = runMenu({ target: RT });
    assert.equal(res.clicked, true);
    assert.equal(res.editor_host, 'overlay', 'the OVERLAY trigger must be the one clicked');
    assert.equal(res.linked_title, RT);
    assert.equal(root.querySelectorAll('[data-qa-id="tab-menu-trigger"]')[0].clickCount, 0,
      'the docked caret must never be clicked when the overlay is the target');
  });

  it('targeting the DOCKED script clicks the docked caret, not the overlay', () => {
    const root = new El('body', {
      cls: 'chart-page',
      children: [withDockedCaret(dockedFixture(JS)), withOverlayMenu(overlayFixture(RT))],
    });
    mountDocument(root);
    const res = runMenu({ target: JS });
    assert.equal(res.clicked, true);
    assert.equal(res.editor_host, 'docked');
    assert.equal(root.querySelectorAll('[data-qa-id="tab-menu-trigger"]')[0].clickCount, 1);
  });

  it('refuses when the SELECTED host has no trigger, instead of borrowing another host\'s', () => {
    // Docked is targeted but has no caret; the overlay has a perfectly good
    // trigger. Borrowing it would relink the wrong editor.
    const root = new El('body', {
      cls: 'chart-page',
      children: [dockedFixture(JS), withOverlayMenu(overlayFixture(RT))],
    });
    mountDocument(root);
    const res = runMenu({ target: JS });
    assert.equal(res.clicked, false);
    assert.equal(res.editor_host, 'docked');
    assert.match(res.reason, /Refusing to click another editor/);
  });

  it('REGRESSION: a single docked editor still opens its own menu', () => {
    const root = new El('body', { cls: 'chart-page', children: [withDockedCaret(dockedFixture(JS))] });
    mountDocument(root);
    const res = runMenu({});
    assert.equal(res.clicked, true);
    assert.equal(res.editor_host, 'docked');
    assert.equal(res.via, 'tab-menu-trigger');
  });

  it('never clicks the CLOSE control', () => {
    // The docked tab button is data-qa-id="scripteditor" / "Close Pine Editor".
    // With no caret present it must refuse, never fall back to that button.
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture(JS)] }));
    const res = runMenu({});
    assert.equal(res.clicked, false);
  });
});

// ── The single-host target assertion ────────────────────────────────────────
// CRITICAL, review A3: the single-host short-circuit used to run BEFORE the
// target comparison, so with ONE editor open a caller's stated target was
// silently DISCARDED — a call asserting one script selected an editor linked to
// a different one, and every downstream guard then agreed with itself
// (expect_title is derived from the same host, so it proves only that the host
// still links what it linked a round-trip ago — never that it links what the
// CALLER asked for). The result was a server-verified save to the wrong script,
// reported as success.
//
// This block exists because the ORIGINAL suite encoded the wrong mental model —
// "target matters when two editors are open" — and mounted two hosts for every
// target test. One editor is the ORDINARY state: the overlay is a dismissible
// dialog, the docked editor persists. These cases mount exactly ONE host.
describe('SAFETY: a caller target is enforced with only ONE editor open', () => {
  it('CRITICAL: a target the single editor does NOT link is refused', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture(JS)] }));
    const pick = chrome().select(RT, null);
    assert.equal(pick.error, 'target_not_linked_by_any_host',
      'the caller asserted a different script — selecting anyway is the fail-open');
    assert.equal(pick.host, undefined, 'and no host may be handed back');
  });

  it('a target the single editor DOES link selects normally', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture(JS)] }));
    const pick = chrome().select(JS, null);
    assert.equal(pick.error, undefined);
    assert.equal(pick.host.kind, 'docked');
    assert.equal(pick.report.linked_title, JS);
  });

  it('no target with a single editor still selects (unchanged behavior)', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture(JS)] }));
    assert.equal(chrome().select(null, null).host.kind, 'docked');
  });

  it('the same rule holds for a single OVERLAY editor', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [overlayFixture(RT)] }));
    assert.equal(chrome().select(JS, null).error, 'target_not_linked_by_any_host');
    assert.equal(chrome().select(RT, null).host.kind, 'overlay');
  });

  it('CRITICAL: a PREFIX of the single editor\'s title is not a match', () => {
    // Substring targeting is how the wrong script gets picked; this is the same
    // fail-open class as the 2026-08-03 substring defect.
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture(JS)] }));
    assert.equal(chrome().select('JS Midnight', null).error, 'target_not_linked_by_any_host');
    assert.equal(chrome().select('JS MidnightEST extra', null).error, 'target_not_linked_by_any_host');
  });

  it('a target against a single editor whose title is UNREADABLE refuses', () => {
    // The caller asserted a script; the editor cannot say what it is linked to.
    // That assertion cannot be honoured, so it must not be assumed.
    mountDocument(new El('body', { cls: 'chart-page', children: [anonymousDockedFixture()] }));
    assert.equal(chrome().select(RT, null).error, 'host_title_unreadable');
  });

  it('an explicit host with a contradicting target refuses with ONE editor too', () => {
    mountDocument(new El('body', { cls: 'chart-page', children: [dockedFixture(JS)] }));
    assert.equal(chrome().select(RT, 'docked').error, 'host_kind_target_mismatch');
  });

  it('END TO END: the click path refuses a commit whose target the editor does not link', () => {
    // The concrete four-incident shape: "save my RT changes" while the editor is
    // actually linked to JS MidnightEST.
    const docked = withButton(dockedFixture(JS, { dirty: false }), { text: 'Save and add to chart' });
    mountDocument(new El('body', { cls: 'chart-page', children: [docked] }));
    const r = runClick('commit', { target: RT });
    assert.equal(r.committed_save, false, 'no save may be committed against an unverified target');
    assert.equal(r.clicked, null);
    assert.equal(r.host_error, 'target_not_linked_by_any_host');
  });
});

// ── Coverage for the guards A3 found untested ───────────────────────────────
describe('compileClickJS — unowned save controls may not be committed', () => {
  it('CRITICAL: a commit refuses when the only save control is outside the host chrome', () => {
    // An unowned control sits outside every host chrome, so which editor it
    // belongs to is a GUESS. Guessing is tolerable for a save-free render; for a
    // SAVE it is how a live script is overwritten.
    const root = new El('body', {
      cls: 'chart-page',
      children: [
        dockedFixture(JS, { dirty: false }),
        // Floating toolbar, owned by no host.
        new El('div', { cls: 'floatingToolbar', children: [new El('button', { cls: 'saveButton-x', text: 'Save' })] }),
      ],
    });
    mountDocument(root);
    const r = runClick('commit', {});
    assert.equal(r.committed_save, false);
    assert.equal(r.clicked, null);
    assert.equal(r.host_error, 'save_control_not_owned_by_host');
    assert.equal(root.querySelectorAll('[class*="saveButton"]')[0].clickCount, 0);
  });

  it('but an unowned SAVE-FREE control is still usable, and says so', () => {
    // Refusing here would disable compiling on an unproven DOM assumption.
    const root = new El('body', {
      cls: 'chart-page',
      children: [
        dockedFixture(JS, { dirty: false }),
        new El('div', { cls: 'floatingToolbar', children: [new El('button', { cls: 'x', text: 'Add to chart' })] }),
      ],
    });
    mountDocument(root);
    const r = runClick('save_free_only', {});
    assert.equal(r.clicked, 'Add to chart');
    assert.equal(r.committed_save, false);
    assert.equal(r.control_scope, 'document_unowned', 'the guess must be reported, never silent');
  });
});
