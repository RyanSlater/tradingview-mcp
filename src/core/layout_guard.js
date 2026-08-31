/**
 * Layout-identity guard for layout-MUTATING tools.
 *
 * WHY THIS EXISTS (measured 2026-08-11, TV Desktop, server build 1f90433):
 * after `TradingViewApi.createNewLayout()` the URL advanced to the NEW layout
 * slug while the in-page `TradingViewApi` kept reporting the OLD `layoutId()` /
 * `layoutName()`. `renameChart()` + `saveChartToServer()` then silently
 * retargeted the PREVIOUS layout — a live saved layout (`Wave3 Paste Test`,
 * slug `I70S4Hgf`) was overwritten twice before it was restored. `tab_bind`
 * does NOT refresh the stale values; only a hard `window.location.href` reload
 * does. The measured guard was: assert
 *
 *     location.pathname.split('/').filter(Boolean)[1] === api.layoutId()
 *
 * before every layout mutation. Applied live, it caught nothing further.
 *
 * Ryan RULED/ADOPTED this 2026-08-12 (nine-rulings set, item 2): "layout-
 * mutating tools must self-verify slug == layoutId() and refuse to act on
 * stale identity". This module is that rule; the guarded tools call
 * `guardLayoutMutation` before they mutate anything.
 *
 * ── The honesty contract ────────────────────────────────────────────────────
 * The guard refuses only when it can PROVE incoherence, and it never reports a
 * clean pass it did not earn:
 *   - both identities readable and slug-shaped, and they DISAGREE  -> REFUSE
 *   - the caller pinned `expect_layout` and the live layout is not it -> REFUSE
 *   - the caller pinned `expect_layout` and identity is unreadable  -> REFUSE
 *     (a pin that cannot be checked must not be reported as honoured)
 *   - identity unreadable / not comparable, no pin  -> PROCEED, and say so:
 *     the returned record carries `checked:false` plus the reason, which the
 *     calling tool surfaces as `layout_guard` in its result.
 *
 * ── UNVERIFIED, and deliberately not treated as a mismatch ──────────────────
 * On the measured build `layoutId()` returns the URL SLUG, so the equality
 * above is meaningful. What happens on a build where it returns the NUMERIC
 * layout id (e.g. 200292006) has NOT been observed. Refusing there would brick
 * every mutating tool, so a numeric-vs-slug pair is classified
 * `identity_incomparable` (proceed + disclose), not `stale_layout_identity`.
 * A pair differing ONLY in case is `identity_case_mismatch`, on the same
 * reasoning. Both branches need live confirmation — see LIVE-VERIFICATION NOTES
 * below. Everything else that disagrees within one id space IS staleness and IS
 * refused, whatever the values look like.
 *
 * LIVE-VERIFICATION NOTES (nothing here was exercised against a running app;
 * the tradingview MCP server was down when this landed, 2026-08-31):
 *   1. Confirm `TradingViewApi.layoutId()` returns the slug on the current
 *      build (`ui_evaluate` "window.TradingViewApi.layoutId()").
 *   2. Reproduce the stale state (`createNewLayout()`), then confirm a guarded
 *      tool REFUSES with `stale_layout_identity` instead of mutating.
 *   3. Confirm the guard is silent (no refusal) in normal single-layout use.
 */
import { evaluate } from '../connection.js';

/**
 * In-page identity read. Exported so the offline suites can materialize it with
 * `new Function` and drive it against the DOM stub (the pine.js convention).
 */
export const LAYOUT_IDENTITY_JS = `
  (function() {
    function tvmcpSlugFromPath(p) {
      var raw = String(p || '').split('/');
      var parts = [];
      for (var i = 0; i < raw.length; i++) { if (raw[i]) parts.push(raw[i]); }
      for (var j = 0; j < parts.length; j++) {
        if (parts[j] === 'chart') return parts[j + 1] || null;
      }
      return parts.length > 1 ? parts[1] : null;
    }
    var out = { url: null, url_slug: null, api_layout_id: null, api_layout_name: null, errors: [] };
    try {
      out.url = window.location.href;
      out.url_slug = tvmcpSlugFromPath(window.location.pathname);
    } catch (e) { out.errors.push('location: ' + (e && e.message)); }
    var api = null;
    try { api = window.TradingViewApi || null; } catch (e) { out.errors.push('api: ' + (e && e.message)); }
    if (!api) {
      out.errors.push('TradingViewApi unavailable');
      return out;
    }
    if (typeof api.layoutId === 'function') {
      try {
        var v = api.layoutId();
        var vs = (v === null || v === undefined) ? '' : String(v);
        // An EMPTY read is UNREADABLE, not an identity (A2 finding OWN-1). The
        // first cut only nulled null/undefined, so a transient '' became a real
        // id that disagreed with every slug — and refused every guarded tool.
        out.api_layout_id = vs.trim() === '' ? null : vs;
        if (vs.trim() === '') out.errors.push('layoutId returned an empty value');
      }
      catch (e) { out.errors.push('layoutId: ' + (e && e.message)); }
    } else { out.errors.push('layoutId is not a function on TradingViewApi'); }
    if (typeof api.layoutName === 'function') {
      try { var n = api.layoutName(); out.api_layout_name = (n === null || n === undefined) ? null : String(n); }
      catch (e) { out.errors.push('layoutName: ' + (e && e.message)); }
    }
    return out;
  })()`;

const NUMERIC_ID = /^[0-9]+$/;

/**
 * The URL slug from a `/chart/<slug>/` pathname. Pure.
 * A strict superset of the measured `split('/').filter(Boolean)[1]`: it anchors
 * on the `chart` segment so a locale-prefixed path resolves correctly, and
 * falls back to index 1 when there is no `chart` segment.
 */
export function slugFromPath(pathname) {
  const parts = String(pathname || '').split('/').filter(Boolean);
  const at = parts.indexOf('chart');
  if (at !== -1) return parts[at + 1] || null;
  return parts.length > 1 ? parts[1] : null;
}

/**
 * Normalize a caller-supplied `expect_layout` pin.
 * Accepts a bare slug, a numeric id, a `/chart/<slug>/` path, or a full URL.
 * Pure.
 */
export function normalizeExpectation(expect) {
  if (expect == null) return null;
  const s = String(expect).trim();
  if (!s) return null;
  const m = s.match(/\/chart\/([^/?#]+)/);
  if (m) return m[1];
  return s.replace(/^\/+|\/+$/g, '');
}

/**
 * Decide whether a layout mutation may proceed. PURE — no I/O, no CDP.
 *
 * @param {object|null} identity   the LAYOUT_IDENTITY_JS result (or null)
 * @param {object} [opts]
 * @param {string} [opts.expect_layout]  slug / id / name the caller pinned
 * @param {string} [opts.tool]           tool name, for the refusal text
 * @returns {{ok: boolean, checked: boolean, coherent: boolean|null, reason: string,
 *            message: string|null, url_slug: string|null, api_layout_id: string|null,
 *            api_layout_name: string|null, expect_layout: string|null,
 *            read_errors: string[]}}
 */
export function decideLayoutGuard(identity, { expect_layout, tool } = {}) {
  const pin = normalizeExpectation(expect_layout);
  const where = tool ? `${tool}: ` : '';

  // Belt-and-braces against the same class arriving from anywhere else: an
  // empty or whitespace-only value is an ABSENT identity, never a mismatching
  // one. Refusing on an empty read would contradict this module's own contract
  // (refuse only when incoherence can be PROVED) — A2 finding OWN-1.
  const blankToNull = (v) => (v == null || String(v).trim() === '' ? null : String(v));
  const slug = blankToNull(identity?.url_slug);
  const apiId = blankToNull(identity?.api_layout_id);
  const apiName = blankToNull(identity?.api_layout_name);
  const readErrors = Array.isArray(identity?.errors) ? identity.errors.slice() : [];

  const base = {
    ok: true, checked: false, coherent: null, reason: 'unchecked', message: null,
    url_slug: slug, api_layout_id: apiId, api_layout_name: apiName,
    expect_layout: pin, read_errors: readErrors,
  };

  // ── 1. Coherence: the URL slug vs the API's own idea of the live layout ────
  let coherent = null;
  let reason = 'identity_unreadable';
  if (slug != null && apiId != null) {
    // Review fix (A1 findings 2 + 3, 2026-08-31). The first cut gated the
    // REFUSAL on both sides matching a slug SHAPE regex calibrated off a single
    // observed slug — so a genuinely stale pair whose slug fell outside that
    // 6-16-char window silently reclassified to "incomparable" and PROCEEDED,
    // which is the exact incident this guard exists to prevent. The shape regex
    // is gone: what matters is whether the two values are in the same ID SPACE,
    // and a same-space disagreement is staleness whatever the values look like.
    const sameIdSpace = NUMERIC_ID.test(slug) === NUMERIC_ID.test(apiId);
    if (slug === apiId) {
      coherent = true;
      reason = 'coherent';
    } else if (slug.toLowerCase() === apiId.toLowerCase()) {
      // Case-only difference. REFUSING here would block a valid single-layout
      // session over a casing normalization nobody has observed in either
      // direction; calling it COHERENT would hide a real difference in what may
      // be a case-sensitive id space. Proceed and disclose — the honest middle.
      reason = 'identity_case_mismatch';
    } else if (!sameIdSpace) {
      // Different id SPACES (numeric id vs slug) — not evidence of staleness.
      reason = 'identity_incomparable';
    } else {
      coherent = false;
      reason = 'stale_layout_identity';
    }
  } else if (slug != null || apiId != null) {
    reason = 'identity_partial';
  }

  if (coherent === false) {
    return {
      ...base, ok: false, checked: true, coherent: false, reason,
      message:
        `${where}STALE LAYOUT IDENTITY — refusing to mutate. The URL says layout "${slug}" but the in-page `
        + `TradingViewApi still reports "${apiId}"${apiName ? ` ("${apiName}")` : ''}. Mutating now writes to whatever `
        + 'layout the API is still pointing at, not the one the URL shows — this is the state that overwrote a live '
        // NB: the remedy fragment is a single-quoted string, not a template —
        // tests/payload_syntax.test.js classifies a template containing
        // `window.<x>.` as an in-page payload and tries to PARSE it, and this
        // is prose. Same class as the 2026-08-13 comment-that-broke-a-payload.
        + 'saved layout on 2026-08-11. tab_bind does NOT clear it; reload the tab hard (set '
        + 'the tab location to /chart/' + slug + '/ ) and retry.',
    };
  }

  // ── 2. The caller's pin ───────────────────────────────────────────────────
  if (pin != null) {
    // The pin is matched against a DISJUNCTION of the three readable identity
    // fields (A3 finding NEW-6). A same-id-space disagreement has already been
    // refused above, so the residual window is the incomparable/partial
    // branches, where a pin can be honoured by a value that is itself stale.
    // `pin_matched_field` names WHICH one answered so a caller can see it.
    const candidates = [slug, apiId, apiName].filter((v) => v != null);
    if (candidates.length === 0) {
      return {
        ...base, ok: false, checked: false, coherent, reason: 'pin_uncheckable',
        message:
          `${where}refusing to mutate: expect_layout="${pin}" was pinned but the live layout identity could not be `
          + `read at all${readErrors.length ? ` (${readErrors.join('; ')})` : ''}. A pin that cannot be checked must `
          + 'not be reported as honoured. Run tv_health_check, or drop expect_layout to proceed unpinned.',
      };
    }
    const matchedField = [['url_slug', slug], ['api_layout_id', apiId], ['api_layout_name', apiName]]
      .find(([, v]) => v != null && String(v).toLowerCase() === pin.toLowerCase());
    const hit = !!matchedField;
    if (!hit) {
      return {
        ...base, ok: false, checked: true, coherent, reason: 'layout_pin_mismatch',
        message:
          `${where}refusing to mutate: the live layout is not the one you pinned. expect_layout="${pin}", live `
          + `slug=${JSON.stringify(slug)}, layoutId=${JSON.stringify(apiId)}, layoutName=${JSON.stringify(apiName)}. `
          + 'Switch with layout_switch first, or correct expect_layout.',
      };
    }
    // A3 finding NEW-5: this used to return checked:true with no message even
    // when coherence was never established — so the OPT-IN fail-closed mode
    // disclosed LESS than the unpinned path, contradicting this module's own
    // contract ("it never reports a clean pass it did not earn"). `checked` now
    // tracks whether COHERENCE was proven; the pin's own result is carried
    // separately as `pin_checked`, and the unverified message is carried
    // through instead of being dropped.
    const pinProven = coherent === true;
    return {
      ...base,
      ok: true,
      checked: pinProven,
      pin_checked: true,
      coherent,
      reason: pinProven ? 'pin_ok_coherent' : `pin_ok_${reason}`,
      pin_matched_field: matchedField ? matchedField[0] : null,
      message: pinProven ? null
        : `${where}the pin "${pin}" matched what could be READ, but the layout identity itself was NOT `
          + `verified (${reason}${readErrors.length ? `: ${readErrors.join('; ')}` : ''}). `
          + 'Treat this as an honoured pin over an unproven identity, not as a clean pass.',
    };
  }

  // ── 3. Unpinned ───────────────────────────────────────────────────────────
  if (coherent === true) return { ...base, ok: true, checked: true, coherent: true, reason: 'coherent' };
  return {
    ...base, ok: true, checked: false, coherent, reason,
    message:
      `${where}layout identity was NOT verified (${reason}`
      + `${readErrors.length ? `: ${readErrors.join('; ')}` : ''}). Proceeding unverified — this is disclosed, not a `
      + 'clean pass. Pin expect_layout to make an unreadable identity a refusal.',
  };
}

/**
 * Read the live layout identity and decide. Throws on refusal.
 *
 * @param {object} [opts]
 * @param {string} [opts.expect_layout]
 * @param {string} [opts.tool]
 * @returns {Promise<object>} the guard record, for the caller to return as `layout_guard`
 */
export async function guardLayoutMutation({ expect_layout, tool } = {}) {
  let identity = null;
  let readError = null;
  try {
    identity = await evaluate(LAYOUT_IDENTITY_JS);
  } catch (err) {
    readError = err?.message || String(err);
  }
  if (identity && readError == null && !Array.isArray(identity.errors)) identity.errors = [];
  if (readError != null) identity = { url: null, url_slug: null, api_layout_id: null, api_layout_name: null, errors: [readError] };

  const decision = decideLayoutGuard(identity, { expect_layout, tool });
  if (!decision.ok) {
    const err = new Error(decision.message);
    err.layout_guard = decision;
    throw err;
  }
  return decision;
}

/**
 * The tools this guard is wired into, and the ones it deliberately is not.
 * Exported as DATA so the test suite can assert the wiring rather than trusting
 * a comment — an unwired mutator is exactly the failure this module prevents.
 */
export const GUARDED_MUTATORS = Object.freeze({
  'src/core/chart.js': ['setSymbol', 'setTimeframe', 'setType', 'manageIndicator', 'setVisibleRange', 'scrollToDate'],
  'src/core/pane.js': ['setLayout', 'setSymbol'],
  'src/core/drawing.js': ['drawShape', 'removeOne', 'clearAll'],
  'src/core/indicators.js': ['setInputs', 'toggleVisibility'],
  'src/core/pine.js': ['addToChart'],
});

/**
 * Mutating-looking tools that are NOT guarded, each with the reason. Kept next
 * to the guarded list so an omission is a deliberate, reviewable decision.
 */
export const UNGUARDED_BY_DESIGN = Object.freeze({
  layoutSwitch: 'It CHANGES the layout identity on purpose — a pre-mutation coherence check would refuse the very '
    + 'navigation that repairs a stale binding. It already verifies its own arrival (slug_arrival).',
  paneFocus: 'Focus is transient UI selection, not layout content.',
  replay: 'Replay mode is a transient chart mode; it writes no layout content.',
  watchlistAdd: 'Watchlists are account-level, not part of a chart layout.',
  pineSave: 'Saves a SCRIPT, not a layout. The Pine surface has its own save-target linkage guard '
    + '(editor_linked_title / expect_title pairing proof).',
});
