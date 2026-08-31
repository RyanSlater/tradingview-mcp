/**
 * Layout-identity guard (Ryan ruling 2026-08-12, nine-rulings set item 2:
 * "layout-mutating tools must self-verify slug == layoutId() and refuse to act
 * on stale identity").
 *
 * The damage this prevents was measured 2026-08-11 on TV Desktop, server build
 * 1f90433: after `createNewLayout()` the URL advanced to the NEW slug while the
 * in-page `TradingViewApi` kept reporting the OLD `layoutId()`, so `renameChart`
 * + `saveChartToServer` silently retargeted the PREVIOUS layout and overwrote a
 * live saved one (`Wave3 Paste Test`, slug `I70S4Hgf`) twice.
 *
 * Three layers are covered here, all offline:
 *   1. the in-page identity payload, materialized with `new Function` and run
 *      against a stubbed `window` (the pine.js/_dom_stub convention);
 *   2. `decideLayoutGuard`, the pure refusal decision;
 *   3. a WIRING guard — every core function named in `GUARDED_MUTATORS` must
 *      actually call `guardLayoutMutation` and must actually return the record.
 *      An unwired mutator is precisely the failure this module exists to stop,
 *      and a comment claiming otherwise is not evidence.
 *
 * NOT covered offline, and NOT claimed: that `TradingViewApi.layoutId()`
 * returns the slug on the CURRENT build, and that a real stale state is caught.
 * Both need a live session — see the LIVE-VERIFICATION NOTES in
 * src/core/layout_guard.js.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LAYOUT_IDENTITY_JS,
  slugFromPath,
  normalizeExpectation,
  decideLayoutGuard,
  GUARDED_MUTATORS,
  UNGUARDED_BY_DESIGN,
} from '../src/core/layout_guard.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');

// ── 1. The in-page payload, run for real ────────────────────────────────────
// The snippet begins with a newline, so the parens are load-bearing: `return`
// followed by a line break ASIs into `return;` (pine_editor_chrome.test.js:33).
const runIdentity = () => new Function(`return (${LAYOUT_IDENTITY_JS});`)();

/** Install a minimal `window` for the payload. */
function mountWindow({ href, pathname, layoutId, layoutName, api = true, throwOnId }) {
  const tvApi = api
    ? {
      layoutId: layoutId === undefined ? undefined : () => {
        if (throwOnId) throw new Error(throwOnId);
        return layoutId;
      },
      layoutName: layoutName === undefined ? undefined : () => layoutName,
    }
    : null;
  globalThis.window = {
    location: { href, pathname },
    ...(tvApi ? { TradingViewApi: tvApi } : {}),
  };
}

afterEach(() => { delete globalThis.window; });

describe('LAYOUT_IDENTITY_JS — the in-page read', () => {
  it('reads the slug and the API layout id from a coherent page', () => {
    mountWindow({
      href: 'https://www.tradingview.com/chart/aYDzKK7A/',
      pathname: '/chart/aYDzKK7A/',
      layoutId: 'aYDzKK7A',
      layoutName: 'NQ Daily Feed',
    });
    const out = runIdentity();
    assert.equal(out.url_slug, 'aYDzKK7A');
    assert.equal(out.api_layout_id, 'aYDzKK7A');
    assert.equal(out.api_layout_name, 'NQ Daily Feed');
    assert.deepEqual(out.errors, []);
  });

  it('reports the STALE state verbatim — new slug in the URL, old id from the API', () => {
    // The 2026-08-11 shape: createNewLayout() advanced the URL, the API did not.
    mountWindow({
      href: 'https://www.tradingview.com/chart/aYDzKK7A/',
      pathname: '/chart/aYDzKK7A/',
      layoutId: 'I70S4Hgf',
      layoutName: 'Wave3 Paste Test',
    });
    const out = runIdentity();
    assert.equal(out.url_slug, 'aYDzKK7A');
    assert.equal(out.api_layout_id, 'I70S4Hgf');
  });

  it('names the failure instead of throwing when TradingViewApi is absent', () => {
    mountWindow({ href: 'https://www.tradingview.com/chart/aYDzKK7A/', pathname: '/chart/aYDzKK7A/', api: false });
    const out = runIdentity();
    assert.equal(out.url_slug, 'aYDzKK7A');
    assert.equal(out.api_layout_id, null);
    assert.ok(out.errors.some((e) => /TradingViewApi unavailable/.test(e)), JSON.stringify(out.errors));
  });

  it('names the failure when layoutId is missing', () => {
    mountWindow({ href: 'x', pathname: '/chart/aYDzKK7A/', layoutId: undefined });
    const out = runIdentity();
    assert.ok(out.errors.some((e) => /layoutId is not a function/.test(e)), JSON.stringify(out.errors));
  });

  it('names the failure when layoutId throws', () => {
    mountWindow({ href: 'x', pathname: '/chart/aYDzKK7A/', layoutId: 'x', throwOnId: 'detached' });
    const out = runIdentity();
    assert.equal(out.api_layout_id, null);
    assert.ok(out.errors.some((e) => /layoutId: detached/.test(e)), JSON.stringify(out.errors));
  });

  it('coerces a numeric layout id to a string rather than dropping it', () => {
    mountWindow({ href: 'x', pathname: '/chart/aYDzKK7A/', layoutId: 200292006 });
    assert.equal(runIdentity().api_layout_id, '200292006');
  });

  it('survives a layout with no slug at all (an unsaved chart)', () => {
    mountWindow({ href: 'https://www.tradingview.com/chart/', pathname: '/chart/', layoutId: null });
    const out = runIdentity();
    assert.equal(out.url_slug, null);
    assert.equal(out.api_layout_id, null);
  });
});

describe('slugFromPath', () => {
  it('matches the measured expression on a plain chart path', () => {
    const measured = (p) => p.split('/').filter(Boolean)[1];
    for (const p of ['/chart/aYDzKK7A/', '/chart/I70S4Hgf', '/chart/abc/extra/']) {
      assert.equal(slugFromPath(p), measured(p), p);
    }
  });
  it('anchors on the chart segment, so a locale prefix still resolves', () => {
    assert.equal(slugFromPath('/en/chart/aYDzKK7A/'), 'aYDzKK7A');
  });
  it('returns null where there is no slug', () => {
    assert.equal(slugFromPath('/chart/'), null);
    assert.equal(slugFromPath('/'), null);
    assert.equal(slugFromPath(''), null);
    assert.equal(slugFromPath(null), null);
  });
});

describe('normalizeExpectation', () => {
  it('accepts a bare slug, a path, and a full URL', () => {
    assert.equal(normalizeExpectation('aYDzKK7A'), 'aYDzKK7A');
    assert.equal(normalizeExpectation('/chart/aYDzKK7A/'), 'aYDzKK7A');
    assert.equal(normalizeExpectation('https://www.tradingview.com/chart/aYDzKK7A/?symbol=NQ1!'), 'aYDzKK7A');
  });
  it('accepts a numeric id and a layout name unchanged', () => {
    assert.equal(normalizeExpectation('200292006'), '200292006');
    assert.equal(normalizeExpectation('NQ Daily Feed'), 'NQ Daily Feed');
  });
  it('treats empty input as no pin', () => {
    assert.equal(normalizeExpectation(''), null);
    assert.equal(normalizeExpectation('   '), null);
    assert.equal(normalizeExpectation(null), null);
    assert.equal(normalizeExpectation(undefined), null);
  });
});

// ── 2. The decision ─────────────────────────────────────────────────────────
const coherent = { url_slug: 'aYDzKK7A', api_layout_id: 'aYDzKK7A', api_layout_name: 'NQ Daily Feed', errors: [] };
const stale = { url_slug: 'aYDzKK7A', api_layout_id: 'I70S4Hgf', api_layout_name: 'Wave3 Paste Test', errors: [] };

describe('decideLayoutGuard — the ruled refusal', () => {
  it('REFUSES on the stale-identity state, unpinned', () => {
    const d = decideLayoutGuard(stale, { tool: 'chart_set_symbol' });
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'stale_layout_identity');
    assert.equal(d.checked, true);
    assert.equal(d.coherent, false);
    assert.match(d.message, /STALE LAYOUT IDENTITY/);
    // The refusal must carry BOTH observed identities — a refusal you cannot
    // diagnose is a refusal you will work around.
    assert.match(d.message, /aYDzKK7A/);
    assert.match(d.message, /I70S4Hgf/);
    assert.match(d.message, /chart_set_symbol/);
    assert.match(d.message, /tab_bind does NOT clear it/);
  });

  it('PASSES the coherent state', () => {
    const d = decideLayoutGuard(coherent, { tool: 'draw_shape' });
    assert.equal(d.ok, true);
    assert.equal(d.checked, true);
    assert.equal(d.coherent, true);
    assert.equal(d.reason, 'coherent');
    assert.equal(d.message, null);
  });

  it('does NOT call a numeric id vs a slug "stale" — that is a different id space', () => {
    const d = decideLayoutGuard({ url_slug: 'aYDzKK7A', api_layout_id: '200292006', errors: [] }, {});
    assert.equal(d.ok, true);
    assert.equal(d.reason, 'identity_incomparable');
    assert.equal(d.checked, false, 'an unproven identity must not be reported as checked');
    assert.match(d.message, /NOT verified/);
  });

  it('proceeds-and-discloses when the identity cannot be read, unpinned', () => {
    const d = decideLayoutGuard({ url_slug: null, api_layout_id: null, errors: ['TradingViewApi unavailable'] }, {});
    assert.equal(d.ok, true);
    assert.equal(d.checked, false);
    assert.equal(d.reason, 'identity_unreadable');
    assert.match(d.message, /Proceeding unverified/);
    assert.match(d.message, /TradingViewApi unavailable/);
  });

  it('proceeds-and-discloses on a partial read (slug only)', () => {
    const d = decideLayoutGuard({ url_slug: 'aYDzKK7A', api_layout_id: null, errors: [] }, {});
    assert.equal(d.ok, true);
    assert.equal(d.checked, false);
    assert.equal(d.reason, 'identity_partial');
  });

  it('handles a null identity object without throwing', () => {
    const d = decideLayoutGuard(null, {});
    assert.equal(d.ok, true);
    assert.equal(d.reason, 'identity_unreadable');
  });
});

describe('decideLayoutGuard — the caller pin', () => {
  it('accepts a pin matching the slug', () => {
    const d = decideLayoutGuard(coherent, { expect_layout: 'aYDzKK7A' });
    assert.equal(d.ok, true);
    assert.equal(d.reason, 'pin_ok_coherent');
    assert.equal(d.expect_layout, 'aYDzKK7A');
  });

  it('accepts a pin given as a /chart/<slug>/ URL', () => {
    const d = decideLayoutGuard(coherent, { expect_layout: 'https://www.tradingview.com/chart/aYDzKK7A/' });
    assert.equal(d.ok, true);
  });

  it('accepts a pin matching the layout NAME, case-insensitively', () => {
    const d = decideLayoutGuard(coherent, { expect_layout: 'nq daily feed' });
    assert.equal(d.ok, true);
  });

  it('REFUSES when the live layout is not the pinned one', () => {
    const d = decideLayoutGuard(coherent, { expect_layout: 'I70S4Hgf', tool: 'pane_set_symbol' });
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'layout_pin_mismatch');
    assert.match(d.message, /pane_set_symbol/);
    assert.match(d.message, /I70S4Hgf/);
    assert.match(d.message, /layout_switch/);
  });

  it('REFUSES a pin it cannot check — an unverifiable pin is never reported as honoured', () => {
    const d = decideLayoutGuard(
      { url_slug: null, api_layout_id: null, api_layout_name: null, errors: ['TradingViewApi unavailable'] },
      { expect_layout: 'aYDzKK7A', tool: 'draw_clear' }
    );
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'pin_uncheckable');
    assert.equal(d.checked, false);
    assert.match(d.message, /TradingViewApi unavailable/);
  });

  it('stale identity outranks a matching pin — the pin cannot authorize a stale mutation', () => {
    // The pin matches the URL slug, but the API is still on the old layout:
    // acting would write to I70S4Hgf while the caller believes it is on aYDzKK7A.
    const d = decideLayoutGuard(stale, { expect_layout: 'aYDzKK7A' });
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'stale_layout_identity');
  });

  it('an incomparable identity still honours a pin that matches one side', () => {
    const d = decideLayoutGuard(
      { url_slug: 'aYDzKK7A', api_layout_id: '200292006', api_layout_name: 'NQ Daily Feed', errors: [] },
      { expect_layout: '200292006' }
    );
    assert.equal(d.ok, true);
    assert.equal(d.reason, 'pin_ok_identity_incomparable');
  });
});

// ── 3. The wiring ───────────────────────────────────────────────────────────
describe('wiring — every declared mutator actually calls the guard', () => {
  for (const [file, fns] of Object.entries(GUARDED_MUTATORS)) {
    const src = read(...file.split('/'));
    it(`${file} imports guardLayoutMutation`, () => {
      assert.match(src, /import \{ guardLayoutMutation \} from '\.\/layout_guard\.js';/);
    });
    for (const fn of fns) {
      it(`${file} :: ${fn} calls the guard before mutating`, () => {
        const start = src.indexOf(`export async function ${fn}(`);
        assert.notEqual(start, -1, `${fn} not found in ${file}`);
        // Bound the slice at the next top-level export so a neighbouring
        // function's guard cannot satisfy this assertion.
        const nextExport = src.indexOf('\nexport ', start + 1);
        const body = src.slice(start, nextExport === -1 ? src.length : nextExport);
        assert.match(body, /guardLayoutMutation\(/, `${fn} does not call guardLayoutMutation`);
        // A3 finding NEW-3: the old assertion was `assert.match(body,
        // /layout_guard/)`, which the ASSIGNMENT `const layout_guard = await
        // guardLayoutMutation(...)` satisfies on its own. It proved the guard
        // was CALLED while its failure message claimed the record was
        // RETURNED — and that gap is exactly how pane_set_layout shipped
        // computing the record and dropping it, through three review passes.
        // Strip the assignment, then require the identifier to still appear.
        const withoutAssignment = body.replace(/const layout_guard = await guardLayoutMutation\([^;]*\);/g, '');
        assert.match(
          withoutAssignment, /layout_guard/,
          `${fn} computes a layout_guard record but never returns it`
        );
      });
    }
  }

  it('every guarded tool exposes expect_layout in its MCP schema', async () => {
    const registered = new Map();
    const server = { tool: (name, _desc, shape) => registered.set(name, shape || {}) };
    for (const [mod, fn] of [
      ['../src/tools/chart.js', 'registerChartTools'],
      ['../src/tools/pane.js', 'registerPaneTools'],
      ['../src/tools/drawing.js', 'registerDrawingTools'],
      ['../src/tools/indicators.js', 'registerIndicatorTools'],
      ['../src/tools/pine.js', 'registerPineTools'],
    ]) {
      (await import(mod))[fn](server);
    }
    const expected = [
      'chart_set_symbol', 'chart_set_timeframe', 'chart_set_type', 'chart_manage_indicator',
      'chart_set_visible_range', 'chart_scroll_to_date',
      'pane_set_layout', 'pane_set_symbol',
      'draw_shape', 'draw_clear', 'draw_remove_one',
      'indicator_set_inputs', 'indicator_toggle_visibility',
      'pine_add_to_chart',
    ];
    for (const name of expected) {
      assert.ok(registered.has(name), `${name} is not registered`);
      assert.ok(registered.get(name).expect_layout, `${name} has no expect_layout input`);
    }
  });

  it('read-only tools are NOT given the input (it would imply a guard they do not run)', async () => {
    const registered = new Map();
    const server = { tool: (name, _desc, shape) => registered.set(name, shape || {}) };
    for (const [mod, fn] of [
      ['../src/tools/chart.js', 'registerChartTools'],
      ['../src/tools/pane.js', 'registerPaneTools'],
      ['../src/tools/drawing.js', 'registerDrawingTools'],
    ]) {
      (await import(mod))[fn](server);
    }
    for (const name of ['chart_get_state', 'chart_get_visible_range', 'draw_list', 'pane_list', 'symbol_info']) {
      assert.ok(registered.has(name), `${name} is not registered`);
      assert.ok(!registered.get(name).expect_layout, `${name} is read-only and must not advertise expect_layout`);
    }
  });

  it('the deliberately-unguarded set is documented with a reason each', () => {
    for (const [name, reason] of Object.entries(UNGUARDED_BY_DESIGN)) {
      assert.ok(typeof reason === 'string' && reason.length > 40, `${name} has no real reason`);
    }
    // layout_switch is the one that MUST stay unguarded — it is the remedy.
    assert.ok(UNGUARDED_BY_DESIGN.layoutSwitch);
    const uiSrc = read('src', 'core', 'ui.js');
    const body = uiSrc.slice(uiSrc.indexOf('export async function layoutSwitch'));
    assert.ok(!/guardLayoutMutation\(/.test(body), 'layoutSwitch must not pre-guard the navigation that repairs staleness');
  });
});

// ── Review-chain fixes (Tier-2 A1 findings 2 + 3, applied 2026-08-31) ───────
describe('decideLayoutGuard — the coherence classification after the review', () => {
  it('a case-ONLY difference proceeds-and-discloses instead of refusing valid work', () => {
    // A1 finding 2: the first cut compared slug/layoutId case-SENSITIVELY while
    // the pin path compared case-insensitively. A casing normalization anywhere
    // in the stack would have refused every mutation in a valid session.
    const d = decideLayoutGuard(
      { url_slug: 'aYDzKK7A', api_layout_id: 'aydzkk7a', api_layout_name: 'NQ Daily Feed', errors: [] },
      { tool: 'chart_set_symbol' }
    );
    assert.equal(d.ok, true, 'must NOT refuse a case-only difference');
    assert.equal(d.reason, 'identity_case_mismatch');
    assert.equal(d.checked, false, 'and must not claim it verified anything');
    assert.match(d.message, /NOT verified/);
  });

  it('a stale pair OUTSIDE the old slug-shape window is now refused', () => {
    // A1 finding 3: the refusal used to require BOTH sides to match
    // /^[A-Za-z0-9_-]{6,16}$/, a regex calibrated off one observed slug — so a
    // real stale pair with a short or unusual slug silently PROCEEDED.
    for (const [slug, apiId] of [
      ['abc', 'xyz'],                                   // shorter than 6
      ['a-very-long-layout-slug-value', 'I70S4Hgf'],    // longer than 16
      ['aYDz.KK7A', 'I70S4Hgf'],                        // char outside the class
      ['aYDzKK7A', 'I70S4Hgf'],                         // the originally-covered case
    ]) {
      const d = decideLayoutGuard({ url_slug: slug, api_layout_id: apiId, errors: [] }, {});
      assert.equal(d.ok, false, `must refuse ${slug} vs ${apiId}`);
      assert.equal(d.reason, 'stale_layout_identity');
      assert.equal(d.coherent, false);
    }
  });

  it('two DIFFERENT numeric ids are the same id space, so a disagreement is staleness', () => {
    const d = decideLayoutGuard({ url_slug: '200292006', api_layout_id: '199111222', errors: [] }, {});
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'stale_layout_identity');
  });

  it('the numeric-vs-slug escape hatch still proceeds (it is the UNVERIFIED branch)', () => {
    const d = decideLayoutGuard({ url_slug: 'aYDzKK7A', api_layout_id: '200292006', errors: [] }, {});
    assert.equal(d.ok, true);
    assert.equal(d.reason, 'identity_incomparable');
  });

  it('the slug-shape regex is gone from the module', () => {
    const src = read('src', 'core', 'layout_guard.js');
    assert.ok(!/SLUG_SHAPE/.test(src), 'SLUG_SHAPE gated the refusal and was removed');
  });
});

describe('wiring — the refusal record survives the tool boundary', () => {
  it('every guarded tool re-attaches err.layout_guard in its catch arm', () => {
    for (const [file, count] of [
      ['chart.js', 6], ['pane.js', 2], ['drawing.js', 3], ['indicators.js', 2], ['pine.js', 1],
    ]) {
      const src = read('src', 'tools', file);
      const hits = (src.match(/err\.layout_guard \? \{ layout_guard: err\.layout_guard \}/g) || []).length;
      assert.equal(hits, count, `src/tools/${file} should surface the refusal record ${count}x, saw ${hits}`);
    }
  });

  it('the guard is called AFTER pure argument validation, not before it', () => {
    // A CDP round-trip must not be the cost of a typo, and a clean argument
    // error must not be maskable by a connection error.
    const ind = read('src', 'core', 'indicators.js');
    const indBody = ind.slice(ind.indexOf('export async function setInputs'));
    assert.ok(
      indBody.indexOf("throw new Error('entity_id is required") < indBody.indexOf('guardLayoutMutation('),
      'setInputs must validate entity_id before the guard'
    );
    const ch = read('src', 'core', 'chart.js');
    const chBody = ch.slice(ch.indexOf('export async function manageIndicator'));
    assert.ok(
      chBody.indexOf("action must be") < chBody.indexOf('guardLayoutMutation('),
      'manageIndicator must validate action before the guard'
    );
    const dr = read('src', 'core', 'drawing.js');
    const drBody = dr.slice(dr.indexOf('export async function drawShape'));
    assert.ok(
      drBody.indexOf('JSON.parse(overridesRaw)') < drBody.indexOf('guardLayoutMutation('),
      'drawShape must parse its overrides before the guard'
    );
  });

  it('manageIndicator surfaces layout_guard on its non-throwing failure returns too', () => {
    const ch = read('src', 'core', 'chart.js');
    const body = ch.slice(ch.indexOf('export async function manageIndicator'), ch.indexOf('export async function getVisibleRange'));
    const returns = body.match(/return \{[^}]*success: false[^}]*\}/gs) || [];
    assert.ok(returns.length >= 2, 'expected the add-path failure returns');
    for (const r of returns) {
      assert.match(r, /layout_guard/, `a success:false return omits layout_guard: ${r.slice(0, 90)}`);
    }
  });
});

// ── Agent-2 findings (applied 2026-08-31) ──────────────────────────────────
describe('decideLayoutGuard — an EMPTY identity is absent, never a mismatch (A2 OWN-1)', () => {
  it('an empty-string layoutId does NOT refuse valid work', () => {
    // The first cut only nulled null/undefined, so a transient '' became a real
    // id that disagreed with every slug and refused all 14 guarded tools.
    const d = decideLayoutGuard({ url_slug: 'I70S4Hgf', api_layout_id: '', errors: [] }, {});
    assert.equal(d.ok, true, 'an empty read must not be treated as staleness');
    assert.notEqual(d.reason, 'stale_layout_identity');
    assert.equal(d.reason, 'identity_partial');
    assert.equal(d.checked, false);
  });

  it('whitespace-only values are absent too, on both sides', () => {
    for (const id of ['', '   ', '\t', '\n']) {
      const d = decideLayoutGuard({ url_slug: 'I70S4Hgf', api_layout_id: id, errors: [] }, {});
      assert.notEqual(d.reason, 'stale_layout_identity', `refused on ${JSON.stringify(id)}`);
      assert.equal(d.api_layout_id, null);
    }
    const d2 = decideLayoutGuard({ url_slug: '  ', api_layout_id: 'I70S4Hgf', errors: [] }, {});
    assert.equal(d2.url_slug, null);
    assert.notEqual(d2.reason, 'stale_layout_identity');
  });

  it('a pin against an empty identity is refused as UNCHECKABLE, not honoured', () => {
    const d = decideLayoutGuard(
      { url_slug: '', api_layout_id: '', api_layout_name: '', errors: [] },
      { expect_layout: 'I70S4Hgf' }
    );
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'pin_uncheckable');
  });

  it('the in-page payload reports an empty layoutId as null AND names it', () => {
    mountWindow({ href: 'x', pathname: '/chart/I70S4Hgf/', layoutId: '' });
    const out = runIdentity();
    assert.equal(out.api_layout_id, null);
    assert.ok(out.errors.some((e) => /layoutId returned an empty value/.test(e)), JSON.stringify(out.errors));
  });

  it('a REAL stale pair is still refused after the empty-value change', () => {
    const d = decideLayoutGuard({ url_slug: 'aYDzKK7A', api_layout_id: 'I70S4Hgf', errors: [] }, {});
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'stale_layout_identity');
  });
});

describe('wiring — guard-after-validation covers EVERY guarded function (A2 OWN-3)', () => {
  const cases = [
    ['indicators.js', 'toggleVisibility', "entity_id is required"],
    ['indicators.js', 'setInputs', "entity_id is required"],
    ['pane.js', 'setLayout', 'Unknown layout'],
    ['chart.js', 'manageIndicator', 'action must be'],
    ['chart.js', 'setType', 'Unknown chart type'],
    ['drawing.js', 'drawShape', 'JSON.parse(overridesRaw)'],
  ];
  for (const [file, fn, marker] of cases) {
    it(`${file} :: ${fn} validates before it pays a CDP round-trip`, () => {
      const src = read('src', 'core', file);
      const start = src.indexOf(`export async function ${fn}(`);
      assert.notEqual(start, -1, `${fn} not found`);
      const nextExport = src.indexOf('\nexport ', start + 1);
      const body = src.slice(start, nextExport === -1 ? src.length : nextExport);
      const at = body.indexOf(marker);
      const guard = body.indexOf('guardLayoutMutation(');
      assert.notEqual(at, -1, `validation marker ${marker} missing from ${fn}`);
      assert.notEqual(guard, -1, `${fn} lost its guard`);
      assert.ok(at < guard, `${fn}: validation must precede guardLayoutMutation`);
    });
  }
});

// ── Agent-3 findings (applied 2026-08-31) ──────────────────────────────────
describe('decideLayoutGuard — a pin must not disclose LESS than no pin (A3 NEW-5)', () => {
  const unreadable = { url_slug: null, api_layout_id: null, api_layout_name: 'NQ Daily Feed', errors: [] };

  it('an honoured pin over an UNPROVEN identity does not claim checked:true', () => {
    const d = decideLayoutGuard(unreadable, { expect_layout: 'NQ Daily Feed' });
    assert.equal(d.ok, true, 'the pin matched, so the call proceeds');
    assert.equal(d.checked, false, 'but coherence was never proven');
    assert.equal(d.pin_checked, true, 'the PIN was checked — that is a separate fact');
    assert.match(d.message, /NOT/, 'and the unverified state is disclosed, not dropped');
  });

  it('a pin over a PROVEN identity still reports a clean, message-free pass', () => {
    const d = decideLayoutGuard(coherent, { expect_layout: 'aYDzKK7A' });
    assert.equal(d.checked, true);
    assert.equal(d.pin_checked, true);
    assert.equal(d.reason, 'pin_ok_coherent');
    assert.equal(d.message, null);
  });

  it('the unpinned path is never MORE disclosing than the pinned one', () => {
    const pinned = decideLayoutGuard(unreadable, { expect_layout: 'NQ Daily Feed' });
    const unpinned = decideLayoutGuard(unreadable, {});
    assert.equal(pinned.checked, unpinned.checked, 'checked must mean the same thing on both paths');
    assert.ok(pinned.message && unpinned.message, 'both must carry a disclosure');
  });

  it('names WHICH identity field answered the pin (A3 NEW-6)', () => {
    assert.equal(decideLayoutGuard(coherent, { expect_layout: 'aYDzKK7A' }).pin_matched_field, 'url_slug');
    assert.equal(decideLayoutGuard(coherent, { expect_layout: 'NQ Daily Feed' }).pin_matched_field, 'api_layout_name');
    assert.equal(
      decideLayoutGuard({ url_slug: 'aYDzKK7A', api_layout_id: '200292006', errors: [] }, { expect_layout: '200292006' })
        .pin_matched_field,
      'api_layout_id'
    );
  });
});
