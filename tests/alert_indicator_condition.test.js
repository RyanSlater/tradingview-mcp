/**
 * alert_create — indicator-condition support (todo-log L136).
 *
 * The gap, found live 2026-08-12 creating an Inside Night Flag alert
 * (`learnings/tools/2026-08-12-tv-alert-dialog-and-navigation-footguns.md`):
 * `alert_create` drove only the price-alert OPERATOR dropdown and could not
 * select an indicator in the dialog's FIRST, SOURCE dropdown. It failed SAFE.
 *
 * SCOPE OF THIS SUITE — read before trusting it. Everything here is OFFLINE.
 * The DOM shape of the real SOURCE dropdown is not known to this repo (no
 * selector for it exists in the codebase or the KB, and the tradingview MCP
 * server was down when this landed), so the fixtures below are MODELLED, not
 * captured. What they can and do prove:
 *
 *   - the matching rules (shorttitle, version suffix, ambiguity refusal) —
 *     these are pure and fully proven here;
 *   - the form locator no longer depends on the operator label set, i.e. it
 *     still finds the form once a study is selected and the operator dropdown
 *     has been replaced by alertcondition names — that regression is the first
 *     thing indicator support has to fix, and it IS proven here;
 *   - the source control is identified structurally (the dropdown-like control
 *     preceding the operator one) against a modelled dialog;
 *   - the price gate does not fire on a request that asked for no price;
 *   - the fail-safe contract: every unmet request cancels and creates nothing.
 *
 * What it CANNOT prove, and does not claim: that the real dialog matches the
 * fixture. See LIVE-VERIFICATION NOTES in src/core/alerts.js.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  matchOption,
  stripVersionSuffix,
  normLabel,
  resolveTriggerLabel,
  TRIGGER_LABELS,
  priceIsRequired,
  selectCreatedAlert,
  LOCATE_CREATE_FORM_JS,
  READ_DROPDOWN_OPTIONS_JS,
  clickFormControlJs,
  pickDropdownOptionJs,
} from '../src/core/alerts.js';
import { El, mountDocument } from './_dom_stub.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');

// ── 1. Matching (pure — this is the load-bearing new logic) ─────────────────
describe('matchOption — the SOURCE list renders studies by shorttitle + version', () => {
  // The live shape from the 2026-08-12 record: the legend and the alert source
  // list render "[L.G.C. Trades] Inside Night Flag" as "InsideNite v1.0".
  const SOURCE_OPTIONS = ['NQ1!', 'InsideNite v1.0', 'NQ Odds v2.1', 'Volume', 'Relative Strength Index'];

  it('matches the versioned label exactly', () => {
    const m = matchOption(SOURCE_OPTIONS, 'InsideNite v1.0');
    assert.equal(m.index, 1);
    assert.equal(m.match_type, 'exact');
  });

  it('matches the SHORTTITLE without the version the caller does not know', () => {
    const m = matchOption(SOURCE_OPTIONS, 'InsideNite');
    assert.equal(m.index, 1);
    assert.equal(m.matched, 'InsideNite v1.0');
    assert.equal(m.match_type, 'exact_ignoring_version');
  });

  it('is case- and whitespace-insensitive', () => {
    assert.equal(matchOption(SOURCE_OPTIONS, '  insidenite   V1.0 ').index, 1);
    assert.equal(matchOption(SOURCE_OPTIONS, 'nq odds').index, 2);
  });

  it('matches a shorttitle PREFIX (the "NQ Odds Panel" -> "NQ Odds" case)', () => {
    const m = matchOption(SOURCE_OPTIONS, 'NQ Odds Panel');
    assert.equal(m.matched, 'NQ Odds v2.1');
    assert.equal(m.match_type, 'prefix');
  });

  it('REFUSES an ambiguous match instead of guessing, and names the candidates', () => {
    const m = matchOption(['InsideNite v1.0', 'InsideNite v2.0'], 'InsideNite');
    assert.equal(m.index, -1);
    assert.equal(m.ambiguous, true);
    assert.deepEqual(m.candidates, ['InsideNite v1.0', 'InsideNite v2.0']);
  });

  it('exact:true declines the loose tiers', () => {
    assert.equal(matchOption(SOURCE_OPTIONS, 'NQ Odds Panel', { exact: true }).index, -1);
    assert.equal(matchOption(SOURCE_OPTIONS, 'NQ Odds', { exact: true }).index, 2);
  });

  it('misses cleanly on a name that is not there', () => {
    const m = matchOption(SOURCE_OPTIONS, 'Ichimoku Cloud');
    assert.equal(m.index, -1);
    assert.equal(m.ambiguous, false);
    assert.equal(m.matched, null);
  });

  it('handles empty and missing input without throwing', () => {
    assert.equal(matchOption([], 'x').index, -1);
    assert.equal(matchOption(null, 'x').index, -1);
    assert.equal(matchOption(['a'], '').index, -1);
    assert.equal(matchOption(['a'], null).index, -1);
  });

  it('still matches the price OPERATOR labels it always did', () => {
    const OPS = ['Crossing', 'Crossing Up', 'Crossing Down', 'Greater Than', 'Less Than'];
    assert.equal(matchOption(OPS, 'Greater Than').index, 3);
    assert.equal(matchOption(OPS, 'Crossing').match_type, 'exact', 'exact must win over the prefix tier');
    assert.equal(matchOption(OPS, 'Crossing').index, 0);
  });
});

describe('stripVersionSuffix / normLabel', () => {
  it('strips a trailing v<semver> only', () => {
    assert.equal(stripVersionSuffix('InsideNite v1.0'), 'InsideNite');
    assert.equal(stripVersionSuffix('InsideNite v12'), 'InsideNite');
    assert.equal(stripVersionSuffix('InsideNite v1.2.3'), 'InsideNite');
    assert.equal(stripVersionSuffix('Volume'), 'Volume');
    assert.equal(stripVersionSuffix('MA v Cross'), 'MA v Cross', 'a bare "v" mid-label is not a version');
  });
  it('collapses whitespace', () => {
    assert.equal(normLabel('  a   b \n c '), 'a b c');
    assert.equal(normLabel(null), '');
    assert.equal(normLabel(undefined), '');
  });
});

// ── 2. Trigger frequency ────────────────────────────────────────────────────
describe('resolveTriggerLabel — the "Only Once" default is a ONE-SHOT', () => {
  it('maps the keywords', () => {
    assert.equal(resolveTriggerLabel('once_per_bar_close'), 'Once Per Bar Close');
    assert.equal(resolveTriggerLabel('once'), 'Only Once');
    assert.equal(resolveTriggerLabel('every_time'), 'Every Time');
  });
  it('accepts spaced and hyphenated forms', () => {
    assert.equal(resolveTriggerLabel('once per bar close'), 'Once Per Bar Close');
    assert.equal(resolveTriggerLabel('once-per-bar-close'), 'Once Per Bar Close');
    assert.equal(resolveTriggerLabel('ONCE PER BAR'), 'Once Per Bar');
  });
  it('passes an unrecognized label through, so a live label can always be named', () => {
    assert.equal(resolveTriggerLabel('Once Per Bar Close (UTC)'), 'Once Per Bar Close (UTC)');
  });
  it('treats no trigger as no trigger', () => {
    assert.equal(resolveTriggerLabel(undefined), null);
    assert.equal(resolveTriggerLabel(null), null);
    assert.equal(resolveTriggerLabel(''), null);
  });
  it('offers the standing-alert frequency the KB record names', () => {
    assert.ok(Object.values(TRIGGER_LABELS).includes('Once Per Bar Close'));
  });
});

// ── 3. The price gate must not fire on a price nobody asked for ─────────────
describe('priceIsRequired', () => {
  it('a price alert requires the price', () => {
    assert.equal(priceIsRequired({ price: undefined, indicator: undefined }), true);
    assert.equal(priceIsRequired({ price: 21000, indicator: undefined }), true);
  });
  it('an indicator alert with no price skips the price step entirely', () => {
    assert.equal(priceIsRequired({ price: undefined, indicator: 'InsideNite' }), false);
    assert.equal(priceIsRequired({ price: null, indicator: 'InsideNite' }), false);
  });
  it('an indicator alert that DOES name a price still gates on it', () => {
    assert.equal(priceIsRequired({ price: 21000, indicator: 'InsideNite' }), true);
  });
  it('price 0 is a price, not an omission', () => {
    assert.equal(priceIsRequired({ price: 0, indicator: 'InsideNite' }), true);
  });
});

// ── 4. Attribution ──────────────────────────────────────────────────────────
describe('selectCreatedAlert — attribution stays inside the fresh set', () => {
  const a = (id, created, condition, message) => ({ alert_id: id, created, condition, message });

  it('one fresh alert is the answer', () => {
    assert.equal(selectCreatedAlert([a(1, '2026-08-31T10:00:00Z', { type: 'cross' })]).alert_id, 1);
  });
  it('empty fresh set attributes nothing', () => {
    assert.equal(selectCreatedAlert([]), null);
    assert.equal(selectCreatedAlert(null), null);
  });
  it('prefers the fresh alert whose condition names the study', () => {
    const picked = selectCreatedAlert([
      a(1, '2026-08-31T10:00:00Z', { type: 'cross' }, 'unrelated'),
      a(2, '2026-08-31T09:00:00Z', { pine_id: 'USER;54788ad7', short_title: 'InsideNite' }),
    ], { sourceHint: 'InsideNite v1.0' });
    assert.equal(picked.alert_id, 2, 'the older-but-matching alert wins over newest-overall');
  });
  it('falls back to the condition type for a price alert', () => {
    const picked = selectCreatedAlert([
      a(1, '2026-08-31T10:00:00Z', { type: 'cross' }),
      a(2, '2026-08-31T09:00:00Z', { type: 'greater' }),
    ], { wantedType: 'greater' });
    assert.equal(picked.alert_id, 2);
  });
  it('falls back to newest fresh when nothing discriminates', () => {
    const picked = selectCreatedAlert([
      a(1, '2026-08-31T09:00:00Z', { type: 'cross' }),
      a(2, '2026-08-31T10:00:00Z', { type: 'cross' }),
    ], { wantedType: 'cross' });
    assert.equal(picked.alert_id, 2);
  });
  it('never invents an alert from an unserializable condition', () => {
    const cyclic = {};
    cyclic.self = cyclic;
    const picked = selectCreatedAlert([
      a(1, '2026-08-31T10:00:00Z', cyclic),
      a(2, '2026-08-31T09:00:00Z', { type: 'cross' }),
    ], { sourceHint: 'InsideNite' });
    assert.ok(picked, 'a cyclic condition must not throw');
  });
});

// ── 5. The in-page payloads, run against a modelled dialog ──────────────────
const runLocate = () => new Function(`return (${LOCATE_CREATE_FORM_JS});`)();
const runReadOptions = () => new Function(`return (${READ_DROPDOWN_OPTIONS_JS});`)();
const runClick = (which) => new Function(`return (${clickFormControlJs(which)});`)();
const runPick = (i, label) => new Function(`return (${pickDropdownOptionJs(i, label)});`)();

afterEach(() => { delete globalThis.window; });

/**
 * A create-alert dialog, modelled. `conditionLabel` is what the second dropdown
 * shows: a price OPERATOR before a study is chosen, an ALERTCONDITION name
 * after — the state the old locator could not see.
 */
function dialogFixture({ sourceLabel = 'NQ1!', conditionLabel = 'Crossing', triggerLabel = 'Only Once', withSource = true } = {}) {
  const controls = [];
  if (withSource) controls.push(new El('button', { text: sourceLabel }));
  controls.push(new El('button', { text: conditionLabel }));
  controls.push(new El('button', { text: triggerLabel }));
  return new El('div', {
    attrs: { role: 'dialog' },
    children: [
      ...controls,
      new El('input', { attrs: { inputmode: 'decimal' } }),
      new El('button', { text: 'Cancel' }),
      new El('button', { text: 'Create' }),
    ],
  });
}

// The stub's document.querySelectorAll searches DESCENDANTS, so the dialog
// element itself has to hang below the mounted root to be findable — exactly
// as it does in the real document under <body>.
function mount(root) {
  globalThis.window = {};
  mountDocument(new El('div', { children: [root] }));
}

describe('LOCATE_CREATE_FORM_JS — source-agnostic form location', () => {
  it('finds the form and identifies all three controls on a price-alert dialog', () => {
    mount(dialogFixture());
    const r = runLocate();
    assert.equal(r.found, true);
    assert.equal(r.route, 'create_dialog');
    assert.equal(r.source_now, 'NQ1!');
    assert.equal(r.condition_now, 'Crossing');
    assert.equal(r.trigger_now, 'Only Once');
    assert.equal(r.has_source_control, true);
    assert.equal(r.has_trigger_control, true);
    // Action buttons are never offered as dropdowns.
    assert.ok(!r.controls_seen.includes('Create'));
    assert.ok(!r.controls_seen.includes('Cancel'));
  });

  it('STILL finds the form once a study is selected and the operator list is gone', () => {
    // This is the regression that blocked indicator support: with an
    // alertcondition name in the second dropdown, the pre-2026-08-31 locator
    // matched nothing at all and create() aborted with "form did not render".
    mount(dialogFixture({ sourceLabel: 'InsideNite v1.0', conditionLabel: 'Inside Night Flag Long' }));
    const r = runLocate();
    assert.equal(r.found, true);
    assert.equal(r.source_now, 'InsideNite v1.0');
    assert.equal(r.condition_now, 'Inside Night Flag Long');
    assert.equal(r.has_source_control, true);
  });

  it('proves the OLD locator would have failed on that same dialog', () => {
    // Reconstructed from the pre-fix source: it scanned document-wide for a
    // button whose whole text is one of the price OPERATOR labels.
    const OPERATOR_RE = /^(crossing|crossing up|crossing down|greater than|less than|entering channel|exiting channel|inside channel|outside channel|moving up|moving down|moving up %|moving down %)$/i;
    mount(dialogFixture({ sourceLabel: 'InsideNite v1.0', conditionLabel: 'Inside Night Flag Long' }));
    const btns = globalThis.document.querySelectorAll('button');
    const hit = Array.from(btns).find((b) => b.offsetParent !== null && OPERATOR_RE.test((b.textContent || '').trim()));
    assert.equal(hit, undefined, 'probe is dead: the old anchor still matches, so nothing was fixed');
  });

  it('falls back to the operator ancestor walk when no Create dialog is found', () => {
    // No [role=dialog]: only the old anchor exists. The locator must degrade to
    // the pre-fix route rather than losing a form it used to find.
    const wrapper = new El('div', {
      rect: { left: 0, top: 0, width: 600, height: 400 },
      children: [new El('button', { text: 'Greater Than' }), new El('input', {})],
    });
    mount(new El('div', { children: [wrapper] }));
    const r = runLocate();
    assert.equal(r.found, true);
    assert.equal(r.route, 'operator_ancestor_walk');
    assert.equal(r.condition_now, 'Greater Than');
  });

  it('reports found:false, with diagnostics, when there is no form at all', () => {
    mount(new El('div', { children: [new El('button', { text: 'Something Else' })] }));
    const r = runLocate();
    assert.equal(r.found, false);
    assert.deepEqual(r.controls_seen, []);
  });

  it('reports has_source_control:false when the dialog has only one dropdown', () => {
    mount(dialogFixture({ withSource: false }));
    const r = runLocate();
    assert.equal(r.found, true);
    assert.equal(r.has_source_control, false);
  });

  it('skips a hidden dialog', () => {
    const hidden = dialogFixture({ sourceLabel: 'HIDDEN' });
    hidden.visible = false;
    const visible = dialogFixture({ sourceLabel: 'NQ1!' });
    mount(new El('div', { children: [hidden, visible] }));
    const r = runLocate();
    assert.equal(r.source_now, 'NQ1!');
  });
});

describe('the dropdown driver payloads', () => {
  it('clicking a stashed control clicks the right element', () => {
    const root = dialogFixture({ sourceLabel: 'NQ1!' });
    mount(root);
    runLocate();
    const before = globalThis.window.__tvmcpAlertForm.srcBtn.clickCount;
    const r = runClick('srcBtn');
    assert.equal(r.clicked, true);
    assert.equal(globalThis.window.__tvmcpAlertForm.srcBtn.clickCount, before + 1);
    assert.equal(globalThis.window.__tvmcpAlertForm.condBtn.clickCount, 0, 'the wrong control must not be clicked');
  });

  it('refuses cleanly when the form handle is gone', () => {
    globalThis.window = {};
    const r = runClick('srcBtn');
    assert.equal(r.clicked, false);
    assert.match(r.reason, /form handle lost/);
  });

  it('refuses cleanly when the named control does not exist', () => {
    mount(dialogFixture({ withSource: false }));
    runLocate();
    const r = runClick('srcBtn');
    assert.equal(r.clicked, false);
    assert.match(r.reason, /srcBtn control not found/);
  });

  it('reads every visible option in document order, uncapped', () => {
    const opts = ['NQ1!', 'InsideNite v1.0', 'NQ Odds v2.1', 'Volume'];
    mount(new El('div', {
      children: [
        new El('div', { cls: 'menuBox', children: opts.map((t) => new El('div', { cls: 'item', text: t })) }),
      ],
    }));
    const r = runReadOptions();
    assert.deepEqual(r.options, opts);
    assert.equal(r.count, 4);
  });

  it('skips hidden and empty options', () => {
    const hidden = new El('div', { cls: 'item', text: 'HIDDEN', visible: false });
    mount(new El('div', {
      children: [new El('div', {
        cls: 'menuBox',
        children: [new El('div', { cls: 'item', text: 'A' }), hidden, new El('div', { cls: 'item', text: '  ' })],
      })],
    }));
    assert.deepEqual(runReadOptions().options, ['A']);
  });

  it('clicks the matched option by index, having re-checked its label', () => {
    const items = ['NQ1!', 'InsideNite v1.0', 'Volume'].map((t) => new El('div', { cls: 'item', text: t }));
    mount(new El('div', { children: [new El('div', { cls: 'menuBox', children: items })] }));
    const m = matchOption(runReadOptions().options, 'InsideNite');
    const r = runPick(m.index, m.matched);
    assert.equal(r.picked, true);
    assert.equal(r.label, 'InsideNite v1.0');
    assert.equal(items[1].clickCount, 1);
    assert.equal(items[0].clickCount, 0);
    assert.equal(items[2].clickCount, 0);
  });

  it('REFUSES when the list re-rendered between the read and the click', () => {
    const items = ['NQ1!', 'Volume'].map((t) => new El('div', { cls: 'item', text: t }));
    mount(new El('div', { children: [new El('div', { cls: 'menuBox', children: items })] }));
    const r = runPick(1, 'InsideNite v1.0');
    assert.equal(r.picked, false);
    assert.match(r.reason, /changed between read and click/);
    assert.equal(r.found, 'Volume');
    assert.equal(items[1].clickCount, 0, 'nothing may be clicked on a mismatch');
  });

  it('REFUSES an out-of-range index rather than clicking something else', () => {
    mount(new El('div', { children: [new El('div', { cls: 'menuBox', children: [new El('div', { cls: 'item', text: 'A' })] })] }));
    const r = runPick(7, 'A');
    assert.equal(r.picked, false);
    assert.match(r.reason, /out of range/);
    assert.equal(r.option_count, 1);
  });
});

// ── 6. Contract / wiring guards ─────────────────────────────────────────────
describe('contract', () => {
  const src = read('src', 'core', 'alerts.js');
  const createBody = src.slice(src.indexOf('export async function create'), src.indexOf('export async function list'));

  it('every new failure path still cancels and creates NO alert', () => {
    for (const marker of ['SOURCE dropdown was found', 'could not select indicator', 'was NOT found in the frequency dropdown']) {
      const at = createBody.indexOf(marker);
      assert.notEqual(at, -1, `missing failure path: ${marker}`);
      const window = createBody.slice(Math.max(0, at - 400), at + 400);
      assert.match(window, /cancelAlertDialog\(\)/, `${marker} does not cancel the dialog`);
      assert.match(window, /NO alert created/, `${marker} does not state that nothing was created`);
    }
  });

  it('the price gate is inside the needsPrice branch, not unconditional', () => {
    assert.match(createBody, /const needsPrice = priceIsRequired\(/);
    const gateAt = createBody.indexOf('refusing to submit a wrong-price alert');
    const branchAt = createBody.indexOf('if (needsPrice) {');
    assert.notEqual(branchAt, -1);
    assert.ok(branchAt < gateAt, 'the wrong-price gate must sit inside the needsPrice branch');
  });

  it('the 2026-07-15 attribution and price-gate locks still hold', () => {
    assert.match(createBody, /beforeIds/);
    assert.match(createBody, /!beforeIds\.has/);
    assert.match(createBody, /created_alert_id: null/);
    assert.match(createBody, /value_after|formPriceNum/);
    assert.doesNotMatch(createBody, /new Date\(a\.created\) > new Date\(newest\.created\)/);
  });

  it('the tool advertises the new inputs and no longer requires price', async () => {
    const tools = new Map();
    const server = { tool: (n, d, shape) => tools.set(n, { shape, description: d }) };
    (await import('../src/tools/alerts.js')).registerAlertTools(server);
    const shape = tools.get('alert_create').shape;
    for (const key of ['indicator', 'study_condition', 'trigger']) {
      assert.ok(shape[key], `alert_create must accept ${key}`);
    }
    assert.equal(shape.price.safeParse(undefined).success, true, 'price must now be optional');
    assert.equal(shape.price.safeParse(21000).success, true);
    assert.match(tools.get('alert_create').description, /NOT yet live-verified/);
  });

  it('the CLI no longer forces condition=crossing onto an indicator alert', () => {
    const cli = read('src', 'cli', 'commands', 'alerts.js');
    assert.match(cli, /opts\.condition \|\| \(opts\.indicator \? undefined : 'crossing'\)/);
    assert.match(cli, /indicator:/);
    assert.match(cli, /trigger:/);
  });

  it('alert_delete can finally delete by id from the CLI', () => {
    const cli = read('src', 'cli', 'commands', 'alerts.js');
    assert.match(cli, /alert_ids:/);
  });

  it('the unverified state is declared in the source, not just in a commit message', () => {
    assert.match(src, /LIVE-VERIFICATION NOTES/);
    assert.match(src, /NOT yet verified against a live TradingView/);
  });
});

// ── Review-chain fixes (Tier-2 A1 findings 4 + 7, applied 2026-08-31) ──────
describe('matchOption — the substring tier after the review', () => {
  it('a two-letter abbreviation no longer selects a longer unrelated study', () => {
    // A1 finding 4: "MA" against a chart holding only "EMA v1.0" used to yield
    // exactly one substring hit — no ambiguity refusal — and silently created
    // the alert on the WRONG study.
    const m = matchOption(['EMA v1.0'], 'MA');
    assert.equal(m.index, -1, 'must not match EMA for MA');
    assert.equal(m.matched, null);
  });

  it('still matches a real word fragment at or above the length floor', () => {
    const m = matchOption(['NQ1!', 'NQ Odds v2.1', 'Volume'], 'Odds');
    assert.equal(m.matched, 'NQ Odds v2.1');
    assert.equal(m.match_type, 'substring');
  });

  it('reverse containment is gone — an option buried INSIDE the wanted string no longer matches', () => {
    // Old behaviour: `wantBase.includes(base)` made option "Nite" match wanted
    // "InsideNiteX". That direction is not a prefix relation and is not a
    // shorttitle relation — it was pure noise, and it is gone.
    const m = matchOption(['Nite'], 'InsideNiteX');
    assert.equal(m.index, -1);
    // The PREFIX tier is deliberately still bidirectional: that is what makes a
    // shorttitle usable ("NQ Odds Panel" -> "NQ Odds v2.1").
    assert.equal(matchOption(['NQ Odds v2.1'], 'NQ Odds Panel').match_type, 'prefix');
  });

  it('the exact and version tiers are untouched by the floor', () => {
    assert.equal(matchOption(['InsideNite v1.0'], 'InsideNite v1.0').match_type, 'exact');
    assert.equal(matchOption(['InsideNite v1.0'], 'InsideNite').match_type, 'exact_ignoring_version');
    // A short name that matches EXACTLY is still fine — the floor only gates
    // the arbitrary-infix tier.
    assert.equal(matchOption(['MA v1.0', 'EMA v1.0'], 'MA').match_type, 'exact_ignoring_version');
  });
});

describe('create() — review fixes', () => {
  const src = read('src', 'core', 'alerts.js');
  const createBody = src.slice(src.indexOf('export async function create'), src.indexOf('export async function list'));

  it('every dropdown re-locate is checked, and a lost form is reported there', () => {
    const relocates = (createBody.match(/formReady = await evaluate\(LOCATE_CREATE_FORM\);/g) || []).length;
    const checks = (createBody.match(/await assertFormStillThere\(/g) || []).length;
    assert.equal(relocates, 4, 'initial locate + 3 re-locates');
    assert.equal(checks, 3, 'each RE-locate is checked');
    assert.match(src, /async function assertFormStillThere/);
    const helper = src.slice(src.indexOf('async function assertFormStillThere'));
    assert.match(helper.slice(0, 500), /cancelAlertDialog\(\)/, 'a lost form cancels the dialog');
    assert.match(helper.slice(0, 500), /NO alert created/);
  });

  it('condition_kind disambiguates the overloaded condition key', () => {
    assert.match(createBody, /condition_kind:/);
    assert.match(createBody, /study_alertcondition/);
    assert.match(createBody, /price_operator/);
  });
});

// ── Agent-2 findings (applied 2026-08-31) ──────────────────────────────────
describe('create() — every re-locate is checked, at its own site (A2 OWN-2)', () => {
  const src = read('src', 'core', 'alerts.js');
  const createBody = src.slice(src.indexOf('export async function create'), src.indexOf('export async function list'));

  it('has exactly one assertFormStillThere per RE-locate, none stacked', () => {
    const lines = createBody.split('\n');
    const idx = [];
    lines.forEach((l, i) => { if (/formReady = await evaluate\(LOCATE_CREATE_FORM\);/.test(l)) idx.push(i); });
    assert.equal(idx.length, 4, 'initial locate + 3 re-locates');
    // The first is the retry loop, guarded by its own `if (formReady?.found) break;`.
    assert.match(lines[idx[0] + 1], /if \(formReady\?\.found\) break;/);
    // Each of the other three is followed IMMEDIATELY by its own check.
    for (const i of idx.slice(1)) {
      assert.match(lines[i + 1], /await assertFormStillThere\(formReady,/, `no check after line ${i}`);
    }
    // And no site carries more than one (the copy-paste failure A2 caught).
    for (const i of idx.slice(1)) {
      assert.doesNotMatch(lines[i + 2] || '', /await assertFormStillThere\(/, `stacked check after line ${i}`);
    }
  });

  it('each check names the step it actually follows', () => {
    const order = (createBody.match(/assertFormStillThere\(formReady, '([^']+)'\)/g) || [])
      .map((m) => m.match(/'([^']+)'/)[1]);
    assert.deepEqual(order, [
      'the indicator was selected',
      'the condition was selected',
      'the trigger was selected',
    ], 'labels must match the flow order, not be copy-pasted');
  });
});

describe('matchOption — the length floor binds the PREFIX tier too (A2 OWN-4)', () => {
  it('a two-letter name no longer prefix-matches a longer study', () => {
    const m = matchOption(['MACD v1.0'], 'MA');
    assert.equal(m.index, -1, 'MA must not select MACD');
  });

  it('a genuinely short study name is still reachable by the exact tiers', () => {
    assert.equal(matchOption(['MA v1.0', 'MACD v1.0'], 'MA').matched, 'MA v1.0');
    assert.equal(matchOption(['MA', 'MACD v1.0'], 'MA').match_type, 'exact');
  });

  it('names at or above the floor still prefix-match as designed', () => {
    assert.equal(matchOption(['NQ Odds v2.1'], 'NQ Odds Panel').match_type, 'prefix');
    assert.equal(matchOption(['InsideNite v1.0'], 'InsideNiteLong').match_type, 'prefix');
  });
});

// ── Agent-3 findings (applied 2026-08-31) ──────────────────────────────────
describe('matchOption — the floor binds BOTH prefix legs (A3 NEW-4)', () => {
  it('a SHORT option label no longer matches a long wanted string', () => {
    // The inverted "MA inside EMA" class: flooring only the caller's string
    // left `wantBase.startsWith(base)` unbounded, so a 2-char option won.
    assert.equal(matchOption(['EM v1.0'], 'EMA Ribbon').index, -1);
    assert.equal(matchOption(['NQ'], 'NQ Odds Panel').index, -1);
  });

  it('both legs still work at or above the floor', () => {
    assert.equal(matchOption(['NQ Odds v2.1'], 'NQ Odds Panel').match_type, 'prefix');
    assert.equal(matchOption(['InsideNiteLong v1.0'], 'InsideNite').match_type, 'prefix');
  });

  it('an exact short name is still reachable — the floor gates only the loose tiers', () => {
    assert.equal(matchOption(['NQ', 'NQ Odds v2.1'], 'NQ').match_type, 'exact');
  });

  it('condition_kind is present on the FAILURE return too (A3 NEW-7)', () => {
    const src = read('src', 'core', 'alerts.js');
    const createBody = src.slice(src.indexOf('export async function create'), src.indexOf('export async function list'));
    const kinds = (createBody.match(/condition_kind:/g) || []).length;
    assert.equal(kinds, 2, 'both the success and the failure return must disambiguate the condition key');
  });
});
