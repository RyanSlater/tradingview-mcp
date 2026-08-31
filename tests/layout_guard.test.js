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
        assert.match(body, /layout_guard/, `${fn} does not surface a layout_guard record`);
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
