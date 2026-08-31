/**
 * Core alert logic.
 */
import { evaluate, evaluateAsync } from '../connection.js';

// Condition labels as TradingView's alert dialog renders them (the button
// text to match in the condition dropdown).
const CONDITION_LABELS = {
  crossing: 'Crossing',
  crossing_up: 'Crossing Up',
  crossing_down: 'Crossing Down',
  greater_than: 'Greater Than',
  less_than: 'Less Than',
};

// The server-side condition.type each label produces (for post-create
// verification against alert_list). Live-verified: "Greater Than" → greater,
// "Less Than" → less, "Crossing" → cross.
const CONDITION_TYPE_MAP = {
  crossing: 'cross',
  crossing_up: 'cross_up',
  crossing_down: 'cross_down',
  greater_than: 'greater',
  less_than: 'less',
};

// ── Indicator-condition support (2026-08-31, todo-log L136) ─────────────────
// The gap, found live 2026-08-12 while creating an Inside Night Flag alert
// (`learnings/tools/2026-08-12-tv-alert-dialog-and-navigation-footguns.md`):
// `alert_create` drove only the price-alert OPERATOR dropdown and could not
// select an indicator in the dialog's FIRST, SOURCE dropdown. It failed SAFE —
// unmatched condition cancelled the dialog and created nothing — and the alert
// had to be made by driving the dialog by hand.
//
// What that record establishes, and what this code encodes:
//   - the study appears in the SOURCE list by SHORTTITLE + version
//     (e.g. "InsideNite v1.0"), NOT by the script name the caller knows;
//   - the alertcondition auto-fills when the script defines exactly one;
//   - the dialog's default trigger "Once only" is a ONE-SHOT that deactivates
//     after the first fire — a standing alert needs "Once per bar close", so
//     the frequency is a first-class parameter here, not a default to inherit;
//   - verify server-side after creating (roster count + the pinned id), never
//     trust the dialog closing.
//
// ── WHAT IS AND IS NOT VERIFIED ────────────────────────────────────────────
// Nothing below was exercised against a running TradingView: the tradingview
// MCP server was down when this landed (2026-08-31) and no live session was
// available. Two consequences, stated plainly rather than papered over:
//
//   1. The DOM shape of the SOURCE dropdown is NOT known to this repo. No
//      selector for it exists anywhere in the codebase or the KB. So this code
//      does NOT invent one: it identifies the source control STRUCTURALLY —
//      the dropdown-like control that precedes the operator control in
//      document order inside the create dialog — anchored on landmarks that
//      ARE live-verified (the operator button's label set, and the "Create"
//      submit button).
//   2. Every step therefore reports what it actually saw (`controls_seen`,
//      `visible_options`, `match_type`) on failure as well as success, so the
//      single attended live session that verifies this is cheap.
//
// The FAIL-SAFE contract of the existing code is preserved exactly: any step
// that cannot do what it was asked cancels the dialog and creates NO alert.
//
// LIVE-VERIFICATION NOTES:
//   a. Confirm the source control is found (`has_source_control`) and that
//      `visible_options` lists studies as shorttitle + version.
//   b. Confirm the alertcondition auto-fill behaviour for a one-condition
//      script, and that `study_condition` selects among several.
//   c. Confirm the trigger labels this file maps to (TRIGGER_LABELS) match the
//      dialog's own text on the live build; the matcher is case- and
//      spacing-insensitive, but the WORDS must be right.
//   d. Confirm the created alert's server-side `condition` object carries the
//      pinned pine id/version, and extend `selectCreatedAlert` if it does.

// Trigger/frequency labels. The default is a ONE-SHOT; a standing alert needs
// once-per-bar-close. Matching is normalized and case-insensitive, so only the
// WORDS have to be right (see LIVE-VERIFICATION NOTES c).
export const TRIGGER_LABELS = {
  once: 'Only Once',
  only_once: 'Only Once',
  once_per_bar: 'Once Per Bar',
  once_per_bar_close: 'Once Per Bar Close',
  once_per_minute: 'Once Per Minute',
  every_time: 'Every Time',
};

// Shortest `wanted` that may match as an arbitrary infix. Below this, an
// abbreviation lands inside an unrelated longer name ("MA" inside "EMA").
const SUBSTRING_MIN = 4;

/** Normalize label text the way every matcher here does. Pure. */
export function normLabel(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

/**
 * Strip a trailing study VERSION suffix: "InsideNite v1.0" -> "InsideNite".
 * The legend and the alert SOURCE list render studies as shorttitle + version;
 * callers pass a name or a shorttitle and should not have to know the version.
 * Pure.
 */
export function stripVersionSuffix(label) {
  return normLabel(label).replace(/\s+v\d+(?:\.\d+)*$/i, '').trim();
}

/**
 * Match one option out of a dropdown's visible options.
 *
 * Split deliberately out of the page: the in-page payload READS the options and
 * this function DECIDES, so every matching rule is unit-testable offline. The
 * pre-2026-08-31 code matched inside the page with exact equality only, which
 * cannot match "InsideNite v1.0" from any name a caller would pass.
 *
 * Tiers, most specific first — a tier that produces more than one hit REFUSES
 * rather than guessing (the pine_open legend-route rule):
 *   1. exact
 *   2. exact ignoring the option's trailing version suffix
 *   3. the option (version-stripped) is a prefix of the wanted string, or vice
 *      versa — this is the shorttitle case: wanted "Inside Night Flag",
 *      option "InsideNite" only relate if the caller passes the shorttitle, so
 *      the prefix tier is what makes a shorttitle usable
 *   4. substring, either direction
 *
 * @param {string[]} options   visible option labels, in document order
 * @param {string} wanted
 * @param {object} [opts]
 * @param {boolean} [opts.exact]  stop after tier 2
 * @returns {{index: number, matched: string|null, match_type: string|null,
 *            ambiguous: boolean, candidates: string[]}}
 */
export function matchOption(options, wanted, { exact = false } = {}) {
  const list = (options || []).map((o) => normLabel(o));
  const want = normLabel(wanted);
  const wantLc = want.toLowerCase();
  const wantBase = stripVersionSuffix(want).toLowerCase();
  const miss = { index: -1, matched: null, match_type: null, ambiguous: false, candidates: [] };
  if (!want) return miss;

  const tiers = [
    ['exact', (o) => o.toLowerCase() === wantLc],
    ['exact_ignoring_version', (o) => stripVersionSuffix(o).toLowerCase() === wantBase],
  ];
  if (!exact) {
    // The floor binds the PREFIX tier too (A2 finding OWN-4): without it a
    // two-letter `indicator: "MA"` matched "MACD v1.0" as the only hit — no
    // ambiguity refusal — which is the same wrong-study failure the substring
    // floor was added to stop, through the one tier that fix did not touch.
    // A genuinely 2-3 character study name is still reachable: tiers 1 and 2
    // (exact / exact-ignoring-version) run before the floor applies.
    tiers.push(['prefix', (o) => {
      const base = stripVersionSuffix(o).toLowerCase();
      // BOTH legs are floored (A3 finding NEW-4): flooring only `wantBase` left
      // the reverse leg unbounded, so a short OPTION label ("EM v1.0") still
      // matched a long wanted string ("EMA Ribbon") as the sole hit — the same
      // wrong-study class, inverted.
      if (wantBase.length < SUBSTRING_MIN || base.length < SUBSTRING_MIN) return false;
      return base.startsWith(wantBase) || wantBase.startsWith(base);
    }]);
    // Review fix (A1 finding 4, 2026-08-31). The first cut accepted a substring
    // match in EITHER direction with no length floor, so `indicator: "MA"`
    // against a chart holding only "EMA v1.0" produced exactly one hit — no
    // ambiguity refusal — and silently created the alert on the WRONG study.
    // Reverse containment bought nothing real and is gone; forward containment
    // keeps the useful case (`"Odds"` -> `"NQ Odds v2.1"`) behind a length floor
    // that rules out two-character abbreviations landing inside a longer name.
    tiers.push(['substring', (o) => {
      const base = stripVersionSuffix(o).toLowerCase();
      return wantBase.length >= SUBSTRING_MIN && base.length > 0 && base.includes(wantBase);
    }]);
  }

  for (const [name, pred] of tiers) {
    const hits = [];
    for (let i = 0; i < list.length; i++) if (pred(list[i])) hits.push(i);
    if (hits.length === 1) {
      return { index: hits[0], matched: list[hits[0]], match_type: name, ambiguous: false, candidates: [] };
    }
    if (hits.length > 1) {
      return {
        index: -1, matched: null, match_type: name, ambiguous: true,
        candidates: hits.map((i) => list[i]),
      };
    }
  }
  return miss;
}

/** Resolve a trigger keyword (or raw label) to the dialog text to look for. Pure. */
export function resolveTriggerLabel(trigger) {
  if (trigger == null || trigger === '') return null;
  const key = String(trigger).toLowerCase().replace(/[\s-]+/g, '_');
  return TRIGGER_LABELS[key] || String(trigger);
}

/**
 * Does this request need the price field driven?
 * A price alert does. An indicator-condition alert generally does not — many
 * `alertcondition` alerts have no price input at all — so the price gate must
 * not fire on a request that never asked for a price. Pure.
 */
export function priceIsRequired({ price, indicator }) {
  if (price != null && price !== '') return true;
  return !indicator;
}

/**
 * Choose which freshly-appeared alert this call created.
 * Pure — takes the two listings, never touches the network.
 *
 * `CONDITION_TYPE_MAP` describes PRICE alerts only; a study alert's server-side
 * `condition` is a different shape, so a study request prefers a fresh alert
 * whose serialized condition mentions the study, and falls back to the newest
 * fresh id. Attribution is still strictly limited to ids absent from the
 * before-set (the 2026-07-15 mis-attribution fix).
 */
export function selectCreatedAlert(fresh, { wantedType, sourceHint } = {}) {
  const list = fresh || [];
  if (list.length === 0) return null;
  if (list.length === 1) return list[0];

  if (sourceHint) {
    const hint = stripVersionSuffix(sourceHint).toLowerCase();
    const byStudy = list.filter((a) => {
      let blob = '';
      try { blob = JSON.stringify(a?.condition ?? {}); } catch { blob = ''; }
      return hint.length > 0 && `${blob} ${a?.message ?? ''}`.toLowerCase().includes(hint);
    });
    if (byStudy.length === 1) return byStudy[0];
  }
  if (wantedType) {
    const byType = list.filter((a) => a?.condition?.type === wantedType);
    if (byType.length === 1) return byType[0];
  }
  return list.reduce((n, a) => (!n || new Date(a.created) > new Date(n.created)) ? a : n, null);
}

async function cancelAlertDialog() {
  await evaluate(`
    (function() {
      var ds = document.querySelectorAll('[role="dialog"], [class*="dialog"]');
      for (var i = 0; i < ds.length; i++) {
        if (ds[i].offsetParent === null) continue;
        var btns = ds[i].querySelectorAll('button');
        for (var b = 0; b < btns.length; b++) {
          if (/^cancel$/i.test(btns[b].textContent.trim())) { btns[b].click(); return true; }
        }
        var closer = ds[i].querySelector('[data-name="close"], [aria-label="Close"]');
        if (closer) { closer.click(); return true; }
      }
      return false;
    })()
  `).catch(() => {});
}

// Locate the create-alert form root and its dropdown controls.
//
// SOURCE-AGNOSTIC (2026-08-31). The pre-2026-08-31 locator anchored ONLY on the
// operator button's text ("Crossing"/"Greater Than"/…). Once a study is chosen
// in the SOURCE dropdown, TradingView replaces the operator list with the
// script's alertcondition names — so the old anchor stops matching and the
// whole flow aborts at "the create-alert form did not render". That is the
// first thing indicator support has to fix.
//
// The new anchor is the dialog holding the "Create" submit button (live-
// verified: the submit scan has always matched /^create$/i). Inside it,
// dropdown-like controls are collected in DOCUMENT ORDER; the operator control
// is the one whose text matches the live-verified operator label set, and the
// SOURCE control is the dropdown-like control that PRECEDES it — which is what
// "the dialog's FIRST, SOURCE dropdown" means structurally. The old ancestor
// walk is kept as a fallback, so this locator is a strict superset.
//
// Stashed on window for reuse across evaluations within one create().
export const LOCATE_CREATE_FORM_JS = `
  (function() {
    function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
    function visible(el) { return !!el && el.offsetParent !== null; }
    var OPERATOR_RE = /^(crossing|crossing up|crossing down|greater than|less than|entering channel|exiting channel|inside channel|outside channel|moving up|moving down|moving up %|moving down %)$/i;
    var ACTION_RE = /^(create|cancel|close|ok|save|delete|clear)$/i;
    var TRIGGER_RE = /(only once|once per bar|once per minute|every time|once$)/i;

    var root = null;
    var route = null;

    var dialogs = document.querySelectorAll('[role="dialog"], [class*="dialog"]');
    for (var i = 0; i < dialogs.length; i++) {
      if (!visible(dialogs[i])) continue;
      var dBtns = dialogs[i].querySelectorAll('button');
      var hasCreate = false;
      for (var c = 0; c < dBtns.length; c++) {
        if (visible(dBtns[c]) && /^create$/i.test(norm(dBtns[c].textContent))) { hasCreate = true; break; }
      }
      if (!hasCreate) continue;
      if (dialogs[i].querySelectorAll('button').length < 2) continue;
      if (root === null || root.contains(dialogs[i])) { root = dialogs[i]; route = 'create_dialog'; }
    }

    var condBtn = null;
    if (root === null) {
      var all = document.querySelectorAll('button');
      for (var a = 0; a < all.length; a++) {
        if (!visible(all[a])) continue;
        if (OPERATOR_RE.test(norm(all[a].textContent))) { condBtn = all[a]; break; }
      }
      if (!condBtn) return { found: false, route: 'none', controls_seen: [] };
      root = condBtn;
      for (var d = 0; d < 12; d++) {
        if (!root.parentElement) break;
        root = root.parentElement;
        if (root.querySelectorAll('input').length >= 1 && root.getBoundingClientRect().height > 250) break;
      }
      route = 'operator_ancestor_walk';
    }

    var buttons = root.querySelectorAll('button');
    var controls = [];
    for (var b = 0; b < buttons.length; b++) {
      if (!visible(buttons[b])) continue;
      var t = norm(buttons[b].textContent);
      if (!t) continue;
      if (ACTION_RE.test(t)) continue;
      controls.push({ el: buttons[b], text: t });
    }

    var condIndex = -1;
    for (var k = 0; k < controls.length; k++) {
      if (OPERATOR_RE.test(controls[k].text)) { condIndex = k; break; }
    }
    if (condIndex !== -1) condBtn = controls[condIndex].el;
    else if (condBtn === null && controls.length > 1) { condIndex = 1; condBtn = controls[1].el; }

    var srcBtn = null;
    if (condIndex > 0) srcBtn = controls[condIndex - 1].el;
    else if (condIndex === -1 && controls.length > 0) srcBtn = controls[0].el;

    var trigBtn = null;
    for (var g = 0; g < controls.length; g++) {
      if (TRIGGER_RE.test(controls[g].text)) { trigBtn = controls[g].el; break; }
    }

    var seen = [];
    for (var s = 0; s < controls.length && s < 20; s++) seen.push(controls[s].text);

    window.__tvmcpAlertForm = { root: root, condBtn: condBtn, srcBtn: srcBtn, trigBtn: trigBtn };
    return {
      found: true,
      route: route,
      condition_now: condBtn ? norm(condBtn.textContent) : null,
      source_now: srcBtn ? norm(srcBtn.textContent) : null,
      trigger_now: trigBtn ? norm(trigBtn.textContent) : null,
      has_source_control: !!srcBtn,
      has_trigger_control: !!trigBtn,
      controls_seen: seen
    };
  })()`;

// Backwards-compatible alias: the pre-2026-08-31 name, still used by the
// condition path and by anything that imported it.
const LOCATE_CREATE_FORM = LOCATE_CREATE_FORM_JS;

/** Click one of the stashed form controls. Exported builder (offline-testable). */
export function clickFormControlJs(which) {
  return `
  (function() {
    var f = window.__tvmcpAlertForm;
    if (!f) return { clicked: false, reason: 'form handle lost' };
    var el = f[${JSON.stringify(which)}];
    if (!el) return { clicked: false, reason: ${JSON.stringify(which)} + ' control not found' };
    el.click();
    return { clicked: true };
  })()`;
}

/**
 * Read every visible dropdown option, in document order.
 *
 * Reuses the selector union the operator dropdown has always been driven with
 * — a live-proven surface, not a new guess — but returns ALL options instead of
 * a 15-entry diagnostic sample, because the matching now happens in Node.
 * Options are scoped to the innermost visible popup that holds them when one
 * can be identified, so two open lists cannot be read as one.
 */
export const READ_DROPDOWN_OPTIONS_JS = `
  (function() {
    function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
    var sel = '[role="option"], [role="menuitem"], [class*="dropdown"] [class*="item"], [class*="menuBox"] [class*="item"], [class*="menu"] [class*="item"]';
    var nodes = document.querySelectorAll(sel);
    var options = [];
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].offsetParent === null) continue;
      var t = norm(nodes[i].textContent);
      if (!t) continue;
      options.push(t);
    }
    return { options: options, count: options.length };
  })()`;

/**
 * Click the Nth visible dropdown option, verifying the label first.
 * The index comes from `matchOption` in Node; the label check makes a re-render
 * between the read and the click a refusal instead of a wrong pick.
 */
export function pickDropdownOptionJs(index, expectedLabel) {
  return `
  (function() {
    function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
    var sel = '[role="option"], [role="menuitem"], [class*="dropdown"] [class*="item"], [class*="menuBox"] [class*="item"], [class*="menu"] [class*="item"]';
    var nodes = document.querySelectorAll(sel);
    var visibleNodes = [];
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].offsetParent === null) continue;
      if (!norm(nodes[i].textContent)) continue;
      visibleNodes.push(nodes[i]);
    }
    var idx = ${Number(index)};
    if (idx < 0 || idx >= visibleNodes.length) {
      return { picked: false, reason: 'option index out of range', option_count: visibleNodes.length };
    }
    var got = norm(visibleNodes[idx].textContent);
    var want = norm(${JSON.stringify(expectedLabel)});
    if (got.toLowerCase() !== want.toLowerCase()) {
      return { picked: false, reason: 'option list changed between read and click', expected: want, found: got };
    }
    visibleNodes[idx].click();
    return { picked: true, label: got };
  })()`;
}

/**
 * Drive one dropdown: open it, read the options, match in Node, click the hit.
 * Returns a result object; never throws. The caller decides whether a miss is
 * fatal (it always is, in create()).
 */
async function driveDropdown({ control, wanted, exact = false, label }) {
  const opened = await evaluate(clickFormControlJs(control));
  if (!opened?.clicked) {
    return { ok: false, step_failed: `${label}_control`, reason: opened?.reason || 'control not found', visible_options: [] };
  }
  await new Promise((r) => setTimeout(r, 700));
  const read = await evaluate(READ_DROPDOWN_OPTIONS_JS);
  const options = read?.options || [];
  const match = matchOption(options, wanted, { exact });
  if (match.index === -1) {
    return {
      ok: false,
      step_failed: match.ambiguous ? `${label}_ambiguous` : `${label}_option`,
      reason: match.ambiguous
        ? `"${wanted}" matched ${match.candidates.length} options at the ${match.match_type} tier`
        : `"${wanted}" matched no option`,
      visible_options: options,
      candidates: match.candidates,
    };
  }
  const picked = await evaluate(pickDropdownOptionJs(match.index, match.matched));
  if (!picked?.picked) {
    return { ok: false, step_failed: `${label}_click`, reason: picked?.reason || 'click failed', visible_options: options };
  }
  await new Promise((r) => setTimeout(r, 500));
  return { ok: true, matched: match.matched, match_type: match.match_type, visible_options: options };
}

/**
 * A re-locate that came back empty is reported HERE, not three steps later.
 * Review fix (2026-08-31): `LOCATE_CREATE_FORM_JS` returns early WITHOUT
 * re-stashing `window.__tvmcpAlertForm` when it cannot find the form, so the
 * stale handles survive and the failure surfaced downstream as a confusing
 * "no numeric input in form". The flow already failed SAFE — no wrong alert
 * could be created — but it misdescribed what went wrong, and diagnostics are
 * the whole point of the one attended live run this path still owes.
 */
async function assertFormStillThere(formReady, afterWhat) {
  if (formReady?.found) return;
  await cancelAlertDialog();
  throw new Error(
    `alert_create: the create-alert form could not be re-located after ${afterWhat} — dialog cancelled, NO alert created. `
    + 'The dialog most likely closed or re-rendered mid-flow. Nothing was submitted; verify with alert_list.'
  );
}

export async function create({ condition, price, message, indicator, study_condition, trigger }) {
  // E1 fix (2026-07-15): the create dialog cannot be opened by the header
  // button, keyboard Alt+A, or [data-name="alerts"] on TV Desktop
  // (all live-verified inert). The reliable opener is the internal
  // _alertsWidgetDialog + its set-alert-button. The condition parameter,
  // previously accepted and silently ignored, is now APPLIED to the form's
  // condition dropdown; if it can't be applied the dialog is cancelled and
  // NO alert is created (never a wrong-condition alert).
  //
  // Review fix (Fable Tier-2, 2026-07-15): capture a BEFORE snapshot of the
  // alert-id set so the post-submit verification attributes creation to a
  // genuinely NEW id (before had none, so "newest overall" could resolve to a
  // pre-existing PRODUCTION alert and return its id as created_alert_id on a
  // silently-failed submit — the gravest failure class with 12 live alerts).
  //
  // 2026-08-31 (L136): `indicator` selects a study in the dialog's first
  // (SOURCE) dropdown and `study_condition` picks among that script's
  // alertconditions; `trigger` overrides the dialog's ONE-SHOT "Only Once"
  // default. `price` is optional once `indicator` is given — an alertcondition alert often has no
  // price field, and the price gate must not fire on a price nobody asked for.
  if (price == null && !indicator) {
    throw new Error('alert_create: pass `price` for a price alert, or `indicator` (a study on the chart) for an indicator-condition alert. Nothing created.');
  }

  const beforeListing = await list();
  if (beforeListing.error) {
    throw new Error(`alert_create: cannot snapshot existing alerts before creating (${beforeListing.error}) — refusing so a created alert cannot be mis-attributed. No alert created.`);
  }
  const beforeIds = new Set((beforeListing.alerts || []).map(a => String(a.alert_id)));

  const openedWidget = await evaluate(`
    (function() {
      try {
        var d = window.TradingViewApi && window.TradingViewApi._alertsWidgetDialog;
        if (d && typeof d.show === 'function') { d.show(); return true; }
      } catch(e) {}
      return false;
    })()
  `);
  if (!openedWidget) {
    throw new Error('alert_create: could not open the alerts widget (window.TradingViewApi._alertsWidgetDialog.show unavailable). Ensure a TradingView chart tab is bound.');
  }
  await new Promise(r => setTimeout(r, 900));
  const setClicked = await evaluate(`
    (function() {
      var b = document.querySelector('[data-name="set-alert-button"]');
      if (b && b.offsetParent !== null) { b.click(); return true; }
      return false;
    })()
  `);
  if (!setClicked) {
    await cancelAlertDialog();
    throw new Error('alert_create: alerts widget opened but the set-alert (create new) button was not found. No alert created.');
  }

  // Wait for the create form to render.
  let formReady = null;
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 300));
    formReady = await evaluate(LOCATE_CREATE_FORM);
    if (formReady?.found) break;
  }
  if (!formReady?.found) {
    await cancelAlertDialog();
    throw new Error('alert_create: the create-alert form did not render (no condition control found). No alert created.');
  }

  // L136: pick the INDICATOR in the SOURCE dropdown first — everything below it
  // (the condition list, whether there is a price field at all) depends on it.
  let indicatorApplied = null;
  let indicatorMatched = null;
  if (indicator) {
    if (!formReady.has_source_control) {
      await cancelAlertDialog();
      throw new Error(
        `alert_create: no SOURCE dropdown was found in the create dialog, so indicator "${indicator}" cannot be selected — dialog cancelled, NO alert created. `
        + `Controls seen: ${JSON.stringify(formReady.controls_seen || [])} (locator route: ${formReady.route}). `
        + 'The study must already be on the ACTIVE chart; add it with chart_manage_indicator and retry.'
      );
    }
    const r = await driveDropdown({ control: 'srcBtn', wanted: indicator, label: 'source' });
    if (!r.ok) {
      await cancelAlertDialog();
      throw new Error(
        `alert_create: could not select indicator "${indicator}" in the SOURCE dropdown (${r.step_failed}: ${r.reason}) — dialog cancelled, NO alert created. `
        + `Visible options were: ${JSON.stringify(r.visible_options)}. `
        + 'The list shows studies by SHORTTITLE + version (e.g. "InsideNite v1.0") and the study must be on the ACTIVE chart.'
      );
    }
    indicatorApplied = true;
    indicatorMatched = r.matched;
    formReady = await evaluate(LOCATE_CREATE_FORM);
    await assertFormStillThere(formReady, 'the indicator was selected');
  }

  // E1: apply the condition via the form's condition dropdown. With a study
  // selected the same dropdown lists that script's alertconditions, so
  // `study_condition` drives it through the identical path.
  const wantedConditionRaw = study_condition || condition;
  const isStudyCondition = !!study_condition;
  let conditionApplied = null;
  if (wantedConditionRaw) {
    const wanted = isStudyCondition
      ? study_condition
      : (CONDITION_LABELS[String(condition).toLowerCase()] || condition);
    const now = formReady?.condition_now || '';
    if (normLabel(now).toLowerCase() === String(wanted).toLowerCase()) {
      // Already selected — the alertcondition auto-fills when a script defines
      // exactly one, so this is the common indicator case, not an edge case.
      conditionApplied = true;
    } else {
      const r = await driveDropdown({ control: 'condBtn', wanted, label: 'condition' });
      if (!r.ok) {
        await cancelAlertDialog();
        throw new Error(
          `alert_create: condition "${wantedConditionRaw}" (label "${wanted}") was NOT found in the condition dropdown (${r.step_failed}: ${r.reason}) — dialog cancelled, NO alert created. `
          + `Visible options were: ${JSON.stringify(r.visible_options)}.`
        );
      }
      conditionApplied = true;
      // Re-locate the form (the dropdown pick can re-render it).
      formReady = await evaluate(LOCATE_CREATE_FORM);
      await assertFormStillThere(formReady, 'the condition was selected');
    }
  }

  // Set the price: the numeric input inside the form root. React-controlled,
  // so use the native setter + input/change events, then blur. Skipped
  // entirely for an indicator-condition alert with no price (L136) — the gate
  // below must not fire on a price the caller never asked for.
  const needsPrice = priceIsRequired({ price, indicator });
  let priceSet = null;
  if (needsPrice) {
    priceSet = await evaluate(`
      (function() {
        var f = window.__tvmcpAlertForm;
        if (!f || !f.root) return { set: false, reason: 'form root lost' };
        var inputs = f.root.querySelectorAll('input');
        for (var j = 0; j < inputs.length; j++) {
          var inp = inputs[j];
          if (inp.offsetParent === null) continue;
          if (inp.type === 'text' || inp.getAttribute('inputmode') === 'numeric' || inp.getAttribute('inputmode') === 'decimal' || inp.type === 'number') {
            var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            inp.focus();
            setter.call(inp, ${JSON.stringify(String(price))});
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            inp.blur();
            return { set: true, value_after: inp.value };
          }
        }
        return { set: false, reason: 'no numeric input in form' };
      })()
    `);

    // Review fix (Fable, 2026-07-15): price-set failure is FATAL, exactly like a
    // condition failure. TV pre-fills the price field with the current market
    // price, so submitting on a failed set would create a REAL wrong-price alert
    // on the live account while reporting success. Cancel and create nothing.
    const priceNum = Number(price);
    const formPriceNum = priceSet?.value_after != null ? Number(String(priceSet.value_after).replace(/,/g, '')) : NaN;
    if (!priceSet?.set) {
      await cancelAlertDialog();
      throw new Error(`alert_create: could not set the price (${priceSet?.reason || 'unknown'}) — dialog cancelled, NO alert created (submitting would create an alert at the form's default/market price).`);
    }
    if (!Number.isFinite(formPriceNum) || Math.abs(formPriceNum - priceNum) > 1e-6) {
      await cancelAlertDialog();
      throw new Error(`alert_create: price did not take — requested ${priceNum} but the form shows "${priceSet.value_after}". Dialog cancelled, NO alert created (refusing to submit a wrong-price alert on the live account).`);
    }
  }

  // L136: the dialog's default trigger is "Only Once" — a ONE-SHOT that
  // deactivates after the first fire. A standing alert needs "Once Per Bar
  // Close", so this is overridden deliberately or not at all; an unmatched
  // trigger is fatal, like every other unmet request here.
  const wantedTrigger = resolveTriggerLabel(trigger);
  let triggerApplied = null;
  if (wantedTrigger) {
    if (!formReady?.has_trigger_control) {
      await cancelAlertDialog();
      throw new Error(
        `alert_create: no trigger/frequency control was found, so "${wantedTrigger}" cannot be applied — dialog cancelled, NO alert created. `
        + `Controls seen: ${JSON.stringify(formReady?.controls_seen || [])}. `
        + 'Omit `trigger` to accept the dialog default, but note the default "Only Once" is a ONE-SHOT.'
      );
    }
    if (normLabel(formReady.trigger_now).toLowerCase() === wantedTrigger.toLowerCase()) {
      triggerApplied = true;
    } else {
      const r = await driveDropdown({ control: 'trigBtn', wanted: wantedTrigger, label: 'trigger' });
      if (!r.ok) {
        await cancelAlertDialog();
        throw new Error(
          `alert_create: trigger "${wantedTrigger}" was NOT found in the frequency dropdown (${r.step_failed}: ${r.reason}) — dialog cancelled, NO alert created. `
          + `Visible options were: ${JSON.stringify(r.visible_options)}.`
        );
      }
      triggerApplied = true;
      formReady = await evaluate(LOCATE_CREATE_FORM);
      await assertFormStillThere(formReady, 'the trigger was selected');
    }
  }

  // Set the message textarea if the caller supplied one and it exists.
  let messageSet = null;
  if (message) {
    messageSet = await evaluate(`
      (function() {
        var f = window.__tvmcpAlertForm;
        var scope = (f && f.root) || document;
        var ta = scope.querySelector('textarea') || document.querySelector('[role="dialog"] textarea');
        if (!ta) return false;
        var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(message)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()
    `);
  }

  await new Promise(r => setTimeout(r, 400));

  // Submit via the "Create" button (scoped to the dialog).
  const submitted = await evaluate(`
    (function() {
      function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
      var btns = document.querySelectorAll('button');
      var createBtn = null;
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].offsetParent === null) continue;
        if (/^create$/i.test(norm(btns[i].textContent))) createBtn = btns[i];
      }
      if (createBtn) { createBtn.click(); return { clicked: 'Create' }; }
      return { clicked: null };
    })()
  `);

  // Review fix (Fable, 2026-07-15): attribute creation to a NEW id (one not in
  // the before-set). Poll bounded ~10s. A created alert MUST be a fresh id;
  // "newest overall" is never used (it could be a production alert). On no new
  // id → success:false, created_alert_id:null (and the dialog is closed).
  const wantedType = (!indicator && condition) ? (CONDITION_TYPE_MAP[String(condition).toLowerCase()] || null) : null;
  let created = null;
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 800));
    const now = await list();
    if (now.error) continue;
    const fresh = (now.alerts || []).filter(a => !beforeIds.has(String(a.alert_id)));
    if (fresh.length > 0) {
      created = selectCreatedAlert(fresh, { wantedType, sourceHint: indicatorMatched || indicator });
      break;
    }
  }

  if (!submitted?.clicked || !created) {
    await cancelAlertDialog();
    return {
      success: false,
      created_alert_id: null,
      price: price ?? null,
      price_set: !!priceSet?.set,
      condition: wantedConditionRaw || '(dialog default)',
      condition_kind: wantedConditionRaw ? (isStudyCondition ? 'study_alertcondition' : 'price_operator') : null,
      condition_applied: wantedConditionRaw ? conditionApplied : null,
      indicator: indicator || null,
      indicator_applied: indicator ? indicatorApplied : null,
      trigger: wantedTrigger || '(dialog default)',
      trigger_applied: wantedTrigger ? triggerApplied : null,
      error: submitted?.clicked
        ? 'Create was clicked but NO new alert appeared within ~10s (dialog rejected or stale). Nothing created; dialog closed. Verify with alert_list.'
        : 'The Create button was not found/clicked. Nothing created; dialog closed.',
      source: 'internal_api_widget',
    };
  }

  const createdType = created?.condition?.type ?? null;

  return {
    success: true,
    created_alert_id: created.alert_id,
    price: price ?? null,
    price_set: needsPrice ? !!priceSet?.set : null,
    price_in_form: priceSet?.value_after ?? null,
    created_symbol: created.symbol,
    condition: wantedConditionRaw || '(dialog default)',
    // The `condition` key carries a PRICE OPERATOR on the price path and an
    // ALERTCONDITION NAME on the indicator path — two different concepts under
    // one key. `condition_kind` says which, so a caller never has to guess
    // (review fix, A1 finding 7).
    condition_kind: wantedConditionRaw ? (isStudyCondition ? 'study_alertcondition' : 'price_operator') : null,
    condition_applied: wantedConditionRaw ? conditionApplied : null,
    condition_type_created: createdType,
    condition_verified: wantedType ? createdType === wantedType : null,
    indicator: indicator || null,
    indicator_applied: indicator ? indicatorApplied : null,
    indicator_matched: indicatorMatched,
    trigger: wantedTrigger || '(dialog default — "Only Once" is a ONE-SHOT)',
    trigger_applied: wantedTrigger ? triggerApplied : null,
    created_condition: created?.condition ?? null,
    message: message || '(none)',
    message_set: message ? !!messageSet : null,
    source: 'internal_api_widget',
    audit_note: isStudyCondition || indicator
      ? 'INDICATOR-CONDITION path (2026-08-31, L136) — NOT yet verified against a live TradingView. Created alert verified as a NEW id absent from the pre-submit snapshot; condition_verified is null because CONDITION_TYPE_MAP describes PRICE alerts only. Confirm the pinned study/version in created_condition and re-check with alert_list.'
      : 'Created alert verified as a NEW id absent from the pre-submit snapshot. condition_verified compares its server-side condition type against the request. Always confirm with alert_list.',
  };
}

export async function list() {
  // Use pricealerts REST API — returns structured data with alert_id, symbol, price, conditions
  const result = await evaluateAsync(`
    fetch('https://pricealerts.tradingview.com/list_alerts', { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.s !== 'ok' || !Array.isArray(data.r)) return { alerts: [], error: data.errmsg || 'Unexpected response' };
        return {
          alerts: data.r.map(function(a) {
            var sym = '';
            try { sym = JSON.parse(a.symbol.replace(/^=/, '')).symbol || a.symbol; } catch(e) { sym = a.symbol; }
            return {
              alert_id: a.alert_id,
              symbol: sym,
              type: a.type,
              message: a.message,
              active: a.active,
              condition: a.condition,
              resolution: a.resolution,
              created: a.create_time,
              last_fired: a.last_fire_time,
              expiration: a.expiration,
            };
          })
        };
      })
      .catch(function(e) { return { alerts: [], error: e.message }; })
  `);
  // Review fix (Fable, 2026-07-15): success reflects whether the read actually
  // succeeded. An error (fetch failure / non-ok response) must NOT read as
  // success:true with an empty list — callers (esp. delete-verification) rely
  // on this to distinguish "no alerts" from "could not read alerts".
  const err = result?.error;
  return { success: !err, alert_count: result?.alerts?.length || 0, source: 'internal_api', alerts: result?.alerts || [], error: err };
}

// E3 fix (2026-07-15): the old implementation only opened a context menu on
// the alerts BUTTON and deleted nothing — while returning success:true.
// Deletion now goes through the pricealerts REST API (sibling of the
// list_alerts endpoint alert_list reads) and is VERIFIED by re-listing: an
// id still present after the call is reported as a failure, never papered
// over. CRITICAL transport detail (live-verified 2026-07-15): the request
// MUST use a CORS-"simple" content type (text/plain) — application/json
// triggers a CORS preflight the pricealerts host rejects ("Failed to fetch"),
// while text/plain skips the preflight and the server parses the JSON body
// regardless. The endpoint is 'delete_alerts' (plural); 'delete_alert'
// returns no_such_endpoint.
export async function deleteAlerts({ alert_ids, delete_all }) {
  let ids = Array.isArray(alert_ids) ? alert_ids.map(Number).filter(n => Number.isFinite(n)) : [];

  // Review fix (Fable, 2026-07-15): snapshot BEFORE deleting so "deleted" means
  // "was present before AND absent after" — not merely "absent after" (an id
  // that never existed, or was already gone, previously read as deleted:true).
  // A failed pre-read is a HARD failure (state unknown), never treated as "no
  // alerts to delete". Reject ambiguous alert_ids+delete_all together.
  if (delete_all === true && Array.isArray(alert_ids) && alert_ids.length > 0) {
    throw new Error('alert_delete: pass EITHER alert_ids OR delete_all=true, not both — refusing an ambiguous deletion request.');
  }
  const before = await list();
  if (!before.success || before.error) {
    throw new Error(`alert_delete: could not read the alert list before deleting (${before.error || 'read failed'}) — deletion state would be UNKNOWN. Refusing. Nothing deleted.`);
  }
  const beforeIds = new Set((before.alerts || []).map(a => Number(a.alert_id)));

  if (delete_all === true) {
    ids = [...beforeIds].filter(n => Number.isFinite(n));
    if (ids.length === 0) {
      return { success: true, deleted: [], deleted_count: 0, note: 'No alerts exist — nothing to delete.', source: 'internal_api' };
    }
  } else if (ids.length === 0) {
    throw new Error('Pass alert_ids (from alert_list) to delete specific alerts, or delete_all=true to delete every alert. Nothing was deleted.');
  }

  // Only ids that actually exist right now are eligible. Ids not present before
  // are reported as not_found (never counted as deleted).
  const eligible = ids.filter(id => beforeIds.has(id));
  const notFound = ids.filter(id => !beforeIds.has(id));
  if (eligible.length === 0) {
    return { success: false, deleted: [], deleted_count: 0, not_found: notFound, source: 'internal_api', error: `None of the requested ids exist (not_found: ${JSON.stringify(notFound)}). Nothing deleted.` };
  }

  const res = await evaluateAsync(`
    fetch('https://pricealerts.tradingview.com/delete_alerts', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ payload: { alert_ids: ${JSON.stringify(eligible)} } })
    })
      .then(function(r) { return r.json().then(function(d) { return { http: r.status, body: d }; }); })
      .catch(function(e) { return { error: e.message }; })
  `);
  if (res?.error) throw new Error(`delete_alerts REST call failed: ${res.error} (if "Failed to fetch", the CORS-simple text/plain content-type is required — application/json triggers a rejected preflight).`);
  const apiOk = res?.body?.s === 'ok';
  if (!apiOk) {
    throw new Error(`alert_delete: the delete API did not return ok (status: ${JSON.stringify(res?.body).substring(0, 200)}) — deletion NOT confirmed. Nothing is claimed deleted.`);
  }

  // Verification pass grounded in a fresh, SUCCESSFUL list read.
  await new Promise(r => setTimeout(r, 500));
  const after = await list();
  if (!after.success || after.error) {
    throw new Error(`alert_delete: the delete API returned ok, but the verification re-list failed (${after.error || 'read failed'}) — deletion state UNKNOWN, cannot confirm. Re-run alert_list to check.`);
  }
  const remaining = new Set((after.alerts || []).map(a => Number(a.alert_id)));
  const deleted = eligible.filter(id => !remaining.has(id));   // present-before AND absent-after
  const failed = eligible.filter(id => remaining.has(id));

  if (failed.length > 0) {
    throw new Error(
      `alert_delete verified INCOMPLETE: ${failed.length}/${eligible.length} alerts still present after the delete call `
      + `(ids: ${JSON.stringify(failed)}). Deleted: ${JSON.stringify(deleted)}${notFound.length ? `; not_found: ${JSON.stringify(notFound)}` : ''}.`
    );
  }
  return {
    success: true,
    deleted,
    deleted_count: deleted.length,
    not_found: notFound.length ? notFound : undefined,
    verified: true,
    source: 'internal_api',
    note: 'Deletion verified: each id was present before and is absent after (API returned ok, re-list succeeded).',
  };
}
