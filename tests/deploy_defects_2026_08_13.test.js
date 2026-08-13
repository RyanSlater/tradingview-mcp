/**
 * The four defects found by the 2026-08-13 attended deploy attempt
 * (TV Desktop 3.3.0.7992, server build 3a1a53e). Evidence record:
 * Knowledge-Base/outputs/ict-2022-model/ce-line-2026-08-13/DEPLOY-2026-08-13.md
 *
 *   1. pine_open died server-side with "SyntaxError: Invalid regular expression:
 *      missing /" on the overlay and legend-fallback relink routes — a malformed
 *      in-page payload, caller-independent. The payload itself is covered by
 *      tests/payload_syntax.test.js; what is covered HERE is the seam that let
 *      the failure destroy an already-completed relink.
 *   2. chart_manage_indicator(add): search box driven without React events, a
 *      ~5s post-add poll that timed out on a 90KB script that HAD landed, and a
 *      "0 rows" message that could not distinguish a TV render failure from an
 *      empty result set.
 *   3. tab_close returned success while closing nothing (8 tabs → 8 tabs).
 *   4. tv_launch(kill_existing=true) silently no-opped against a CDP-enabled
 *      instance, leaving no supported restart path.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { composeRelinkOutcome } from '../src/core/pine.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');

// ── Defect 1 — a failed buffer verification must not erase the relink ────────
describe('D1 pine_open: the buffer verification is not allowed to destroy the relink outcome', () => {
  const relinkedLegend = {
    relinked: true,
    method: 'legend_source_code',
    editor_host: 'overlay',
    editor_linked_title: 'ICT 2022 Model Rebuild',
    study_id: 'gMLrYz',
    study_short_title: 'ICT2022RB',
    menu_clicked: true,
    clicks_performed: ['legend_more', 'source_code_item'],
  };
  const match = { name: 'ICT 2022 Model Rebuild', id: 'USER;54788ad7', match_type: 'exact', version: '5.0' };

  it('a THROWN verification still reports the relink, with the readback marked unknown', () => {
    const out = composeRelinkOutcome({
      legend: relinkedLegend, native: { step_failed: 'menu_items', reason: 'no Open script item', menu_clicked: true },
      decision: { fallback: true }, match,
      verify: { verify_error: 'JS evaluation error: SyntaxError: Invalid regular expression: missing /' },
    });
    // The load-bearing facts survive.
    assert.equal(out.success, true);
    assert.equal(out.save_target_relinked, true);
    assert.equal(out.editor_linked_title, 'ICT 2022 Model Rebuild');
    assert.equal(out.editor_host, 'overlay');
    assert.deepEqual(out.clicks_performed, ['legend_more', 'source_code_item']);
    // The unknown is named, not laundered into a silent null.
    assert.equal(out.buffer_matches_saved, null);
    assert.match(out.buffer_verify_error, /Invalid regular expression/);
    assert.match(out.audit_note, /did not run to completion/);
    assert.match(out.audit_note, /RELINK itself is confirmed/);
  });

  it('an IN-PAGE verification failure is reported the same way', () => {
    const out = composeRelinkOutcome({
      legend: relinkedLegend, decision: { fallback: true }, match,
      verify: { error: 'Failed to fetch' },
    });
    assert.equal(out.save_target_relinked, true);
    assert.equal(out.buffer_matches_saved, null);
    assert.equal(out.buffer_verify_error, 'Failed to fetch');
  });

  it('a CLEAN verification is still reported as a clean pass', () => {
    const out = composeRelinkOutcome({
      legend: relinkedLegend, decision: { fallback: true }, match,
      verify: { buffer_matches_saved: true, lines: 2100, buffer_chars: 90490, saved_chars: 90490 },
    });
    assert.equal(out.buffer_matches_saved, true);
    assert.equal(out.lines, 2100);
    assert.ok(!('buffer_verify_error' in out), 'no verify error on a clean pass');
    assert.ok(!/did not run to completion/.test(out.audit_note));
  });

  it('a Monaco BIND error keeps its own distinct reason (not folded into verify_error)', () => {
    const out = composeRelinkOutcome({
      legend: relinkedLegend, decision: { fallback: true }, match,
      verify: { bind_error: 'monaco_binding_multiple_hosts_no_target', saved_chars: 90490 },
    });
    assert.equal(out.buffer_matches_saved, null);
    assert.equal(out.buffer_verify_bind_error, 'monaco_binding_multiple_hosts_no_target');
    assert.match(out.audit_note, /could not bind a single Monaco instance/);
  });

  it('openScript catches the verification throw instead of letting it escape', () => {
    const src = read('src', 'core', 'pine.js');
    const body = src.slice(src.indexOf('export async function openScript'));
    const guard = body.slice(body.indexOf('if (attempt.relinked)'), body.indexOf('return composeRelinkOutcome'));
    assert.match(guard, /try\s*\{/, 'the verification evaluation is wrapped in try');
    assert.match(guard, /catch\s*\([\w$]+\)\s*\{\s*\n?\s*verify = \{ verify_error/,
      'and its catch degrades to verify_error rather than rethrowing');
  });
});

// ── Defect 2 — chart_manage_indicator(add) via the Indicators dialog ─────────
describe('D2 chart_manage_indicator: dialog search, poll window, and failure classification', () => {
  const chartSrc = read('src', 'core', 'chart.js');
  const dialogBody = chartSrc.slice(
    chartSrc.indexOf('async function focusSearchInput'),
    chartSrc.indexOf('async function pressEscape'));

  it('writes through React\'s native value setter and dispatches BOTH input and change', () => {
    assert.match(dialogBody, /Object\.getOwnPropertyDescriptor\(window\.HTMLInputElement\.prototype, 'value'\)\.set/);
    assert.match(dialogBody, /dispatchEvent\(new Event\('input', \{ bubbles: true \}\)\)/);
    assert.match(dialogBody, /dispatchEvent\(new Event\('change', \{ bubbles: true \}\)\)/,
      'the change event was missing — React re-rendered from its own state and no search ran');
  });

  it('focuses the field with a HIT-TESTED trusted CDP click, not element.click()', () => {
    assert.match(dialogBody, /document\.elementFromPoint\(/, 'the coordinate is hit-tested first');
    assert.match(dialogBody, /Input\.dispatchMouseEvent\(\{ type: 'mousePressed'/, 'a real trusted press is dispatched');
  });

  it('never sends Ctrl+A to clear the field (TradingView swallows it and the text APPENDS)', () => {
    assert.ok(!/selectAll|ctrlKey|KeyA/i.test(dialogBody),
      'no select-all in the dialog path — the native setter replaces the value outright');
  });

  it('reads the search value back instead of assuming the query registered', () => {
    assert.match(dialogBody, /value_after: input\.value/);
    assert.match(dialogBody, /typed\.value_after !== scriptName/, 'and refuses when it does not match');
  });

  it('the post-add poll is caller-tunable and defaults to 30s, not ~5s', () => {
    assert.match(chartSrc, /settleTimeoutMs = 30000/, 'default settle window is 30s');
    assert.match(chartSrc, /Number\(settle_timeout_ms\) > 0 \? Number\(settle_timeout_ms\) : 30000/);
    assert.ok(!/for \(let i = 0; i < 8; i\+\+\)[\s\S]{0,400}?rowClicked/.test(dialogBody),
      'the fixed 8-iteration poll is gone from the dialog path');
    const toolSrc = read('src', 'tools', 'chart.js');
    assert.match(toolSrc, /settle_timeout_ms: z\.coerce\.number\(\)\.optional\(\)/,
      'and the tool exposes it');
  });

  it('a clicked row that has not settled is "study_pending", NOT "result_row"', () => {
    assert.match(dialogBody, /step_failed: 'study_pending'/);
    assert.match(dialogBody, /Check chart_get_state BEFORE retrying/,
      'because retrying on a study that did land double-adds it');
  });

  it('a dead content pane is classified apart from an empty result set', () => {
    assert.match(dialogBody, /step_failed: renderFailed \? 'dialog_render_failed' : 'result_row'/);
    assert.match(dialogBody, /dialog_text_len/, 'the render-failure evidence is measured');
    assert.match(dialogBody, /rows_scanned/, 'and reported alongside the row count');
    assert.match(dialogBody, /do not retry with a different name/,
      'a render failure must not send the caller hunting for the right script name');
    // Review 2026-08-13 (A3-C8): rows.length counts nodes the match loop SKIPPED
    // as invisible, so one leftover hidden [data-title] in a dead pane would
    // misclassify as "rows rendered, none matched".
    assert.match(dialogBody, /\(d\.rows_visible \?\? d\.rows_scanned\) === 0/,
      'the classifier keys on VISIBLE rows');
    assert.match(dialogBody, /rows_visible: visible/, 'and the payload counts them');
  });

  it('waited_ms is a real clock reading, not a poll-count estimate', () => {
    // Review 2026-08-13 (A3-C5/C6): polls * 600 ignores each CDP round-trip, and
    // this number is exactly what a caller uses to size settle_timeout_ms.
    assert.match(dialogBody, /const waitedMs = Date\.now\(\) - started;/);
    assert.ok(!/polls \* 600/.test(dialogBody), 'the poll-count estimate is gone');
  });
});

// ── Defect 3 — tab_close must not claim a close it did not make ─────────────
describe('D3 tab_close: verified by target-id diff, honest when nothing closed', () => {
  const tabSrc = read('src', 'core', 'tab.js');
  const closeBody = tabSrc.slice(tabSrc.indexOf('export async function closeTab'), tabSrc.indexOf('async function bindAndVerify'));

  it('the unconditional success return is gone', () => {
    assert.ok(!/await new Promise\(r => setTimeout\(r, 1000\)\);\s*\n\s*const after = await list\(\);\s*\n\s*return \{ success: true/.test(closeBody),
      'closeTab no longer returns success after a fixed sleep without comparing the counts');
  });

  it('verifies by comparing CDP target ids before and after', () => {
    assert.match(closeBody, /findGone/, 'it polls for a target that actually disappeared');
    assert.match(closeBody, /before\.tabs\.filter\(t => !now\.tabs\.some\(n => n\.id === t\.id\)\)/);
  });

  it('fails honestly with both counts when nothing closed', () => {
    assert.match(closeBody, /success: false,\s*\n\s*action: 'tab_close_failed'/);
    assert.match(closeBody, /tabs_before: before\.tab_count/);
    assert.match(closeBody, /tabs_after: after\.tab_count/);
    assert.match(closeBody, /Nothing is claimed closed/);
  });

  it('closes via window.close() on the BOUND tab, and never fires it blind', () => {
    assert.match(closeBody, /window\.close\(\)/);
    assert.match(closeBody, /if \(boundTab\) \{/, 'window.close() is guarded on a resolved bound tab');
    assert.match(closeBody, /must never fire at a tab the caller did not choose/,
      'and says so when it skips');
    assert.match(closeBody, /cdp_binding/, 'the resulting binding loss is reported, not hidden');
  });

  // The PRECISE route must be tried first. tab_bind re-points CDP WITHOUT
  // fronting a tab, so "bound" and "OS-fronted" legitimately differ — and the
  // Ctrl+W accelerator acts on the fronted one. Accelerator-first therefore
  // risked destroying a tab the caller never named. (review 2026-08-13, A3-C4)
  it('tries the target-precise route BEFORE the OS-fronted accelerator', () => {
    const closeIdx = closeBody.indexOf('window.close()');
    const accelIdx = closeBody.indexOf('dispatchKeyEvent');
    assert.ok(closeIdx > 0 && accelIdx > 0, 'both routes exist');
    assert.ok(closeIdx < accelIdx,
      'window.close() (names the tab by CDP target) must be attempted before Ctrl+W (acts on whatever the OS fronted)');
    assert.match(closeBody, /Fallback only/, 'and the accelerator is documented as the fallback');
  });

  it('a wrong-tab close is NOT reported as a success', () => {
    assert.match(closeBody, /const wrongTab = !!\(boundId && closedBound === false\)/);
    assert.match(closeBody, /success: !wrongTab/);
    assert.match(closeBody, /action: wrongTab \? 'tab_close_wrong_tab' : 'tab_closed'/);
    assert.match(closeBody, /NOT the one this connection is bound to/);
    assert.match(closeBody, /A tab WAS destroyed — do not blindly retry/,
      'and the caller is warned off a blind retry, because something did close');
  });
});

// ── Defect 4 — tv_launch restart path ───────────────────────────────────────
describe('D4 tv_launch: no silent no-op, and a real restart path', () => {
  const healthSrc = read('src', 'core', 'health.js');
  const launchBody = healthSrc.slice(healthSrc.indexOf('export async function launch'));

  it('kill_existing against a live CDP instance REFUSES instead of returning a no-op success', () => {
    assert.match(launchBody, /if \(alive && restart !== true\) \{\s*\n\s*if \(kill_existing === true\) \{\s*\n\s*throw new Error\(/,
      'the ignored-flag case now throws');
    assert.match(launchBody, /has NOTHING to do here/);
    assert.match(launchBody, /Nothing was killed and nothing was launched/);
  });

  it('restart=true force-kills and relaunches a healthy CDP instance', () => {
    assert.match(launchBody, /if \(alive && restart === true\)/);
    assert.match(healthSrc, /async function forceKillTradingView/);
    assert.match(launchBody, /restarted = true/);
  });

  it('documents that WM_CLOSE is not an option (the app ignores it)', () => {
    assert.match(healthSrc, /ignores WM_CLOSE/);
  });

  it('waits for the port to be released and refuses to relaunch over a survivor', () => {
    assert.match(healthSrc, /port_released/);
    assert.match(launchBody, /STILL responding[\s\S]{0,120}did not go down/);
  });

  // Review 2026-08-13 (A3-C1). The CLI passed `kill_existing: !opts['no-kill']`
  // — TRUE by default — so the new refusal turned `tv launch`, the most common
  // invocation, into a hard error against a perfectly healthy TradingView. A
  // core-level guard is worthless if the shipped consumer opts everyone into it.
  it('the CLI does not opt every `tv launch` into kill_existing', () => {
    const cliSrc = read('src', 'cli', 'commands', 'health.js');
    // Scoped to the register block: the comment ABOVE it quotes the old code on
    // purpose, and a whole-file negative match would score its own history as a defect.
    const launchBlock = cliSrc.slice(cliSrc.indexOf("register('launch'"));
    assert.ok(!/!opts\['no-kill'\]/.test(launchBlock), "the inverted 'no-kill' default is gone");
    assert.match(launchBlock, /kill_existing: opts\['kill-existing'\] === true/, 'kill_existing is opt-in');
    assert.match(launchBlock, /restart: opts\.restart === true/, 'and restart is exposed and opt-in');
  });

  // Review 2026-08-13 (A3-C5). forceKillTradingView computed `still_running` and
  // both call sites threw it away. On the PORTLESS path the port was never
  // answering, so a port-only check returns on the first poll having confirmed
  // nothing — and relaunching over a survivor hands off to it without enabling
  // the debug port, the exact trap the function exists to avoid.
  it('the force-kill waits for the PROCESSES to go, and both call sites act on it', () => {
    assert.match(healthSrc, /if \(!isTvProcessRunning\(platform\)\) return \{ port_released: true, still_running: false \}/,
      'the wait loop requires the processes to be gone, not just the port');
    // `await` excludes the function's own declaration, which the bare name matches too.
    const sites = healthSrc.match(/await forceKillTradingView\(platform, cdpPort\)/g) || [];
    assert.equal(sites.length, 2, 'both call sites present');
    assert.ok(!/await forceKillTradingView\(platform, cdpPort\);\s*\n\s*restarted = true;/.test(healthSrc),
      'no call site discards the result');
    assert.equal((healthSrc.match(/killed\.still_running/g) || []).length, 2,
      'both call sites check still_running');
  });

  it('reports the restart and its consequences in the result', () => {
    assert.match(launchBody, /restarted,/);
    assert.match(launchBody, /every CDP tab binding from before the restart is stale/);
    const toolSrc = read('src', 'tools', 'health.js');
    assert.match(toolSrc, /restart: z\.boolean\(\)\.optional\(\)/, 'the tool exposes restart');
    assert.match(toolSrc, /DESTRUCTIVE/, 'and says what it costs');
  });
});
