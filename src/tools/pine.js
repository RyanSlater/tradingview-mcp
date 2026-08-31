import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/pine.js';

// TV Desktop 3.3.0 can present TWO Pine editors at once — the DOCKED bottom
// panel and an OVERLAY dialog (chart legend {} → "Source code", TradingView's
// primary open-a-script action) — each linked to a DIFFERENT script. When both
// are open, every guarded tool REFUSES unless the call says which editor it
// means. These two optional inputs are how it says so.
const HOST_INPUTS = {
  editor_host: z.enum(['docked', 'overlay']).optional()
    .describe('Which Pine editor presentation to act on when TWO are open (docked bottom panel vs overlay dialog). Omit when only one editor is open.'),
  target: z.string().optional()
    .describe('The linked-script title this call is aimed at. With two editors open the call proceeds only if EXACTLY ONE of them links this title; otherwise it refuses and reports both candidates.'),
};

export function registerPineTools(server) {
  server.tool('pine_get_source', 'Get current Pine Script source code from the editor. Reads the VISIBLE editor\'s own Monaco instance (docked, overlay dialog, or split panel) and refuses when the live instances hold different models and none can be bound to the visible container (split-panel phantom state, 2026-07-22).', { ...HOST_INPUTS }, async (a) => {
    try { return jsonResult(await core.getSource(a)); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_set_source', 'Set Pine Script source code in the editor buffer. Writes ONLY the visible editor\'s own Monaco instance (bind_mode reported); refuses when the instances cannot be safely bound (split-panel phantom state, 2026-07-22 — a blind write lands in a detached off-DOM model while the visible editor keeps stale content). NOTE: this does NOT change the editor\'s save target — a save afterwards writes the LINKED script (returned as editor_linked_title), not a new one.', {
    source: z.string().describe('Pine Script source code to inject'),
    ...HOST_INPUTS,
  }, async ({ source, ...a }) => {
    try { return jsonResult(await core.setSource({ source, ...a })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_compile', 'Compile / add the current Pine Script to the chart. SAVE-FREE by default: clicks only "Add to chart"/"Update on chart" and refuses (success=false, needs_commit=true) when the only available action would commit a save. Pass commit=true to explicitly authorize saving to the editor-linked script. Every committed save is VERIFIED SERVER-SIDE against pine-facade (server_verified + server_verification in the result); a save that does not verify returns success=false and must be treated as NOT saved.', {
    commit: z.boolean().optional().describe('Explicitly authorize committing a SAVE to the editor-linked script when no save-free button exists (default false — never saves silently)'),
    ...HOST_INPUTS,
  }, async ({ commit, ...a }) => {
    try { const r = await core.compile({ commit, ...a }); return jsonResult(r, r?.success === false); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_add_to_chart', 'Add/update the current editor buffer on the chart WITHOUT saving — strictly save-free (clicks only "Add to chart"/"Update on chart"; never saves). Those save-free buttons are present in most editor states (including some dirty buffers); when only save-class buttons exist this tool refuses — returning the reason and the editor-linked title — rather than committing a save.', {
    ...HOST_INPUTS,
    expect_layout: z.string().optional().describe('Optional layout PIN — the slug, numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to add the study to. Adding a study is a layout-content mutation, so this tool refuses on a stale layout identity (URL slug vs TradingViewApi.layoutId() disagreement) and, when this pin is supplied, on any layout mismatch. The result carries a layout_guard record.'),
  }, async (a) => {
    try { return jsonResult(await core.addToChart(a)); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('pine_get_errors', 'Get Pine Script compilation errors from Monaco markers', { ...HOST_INPUTS }, async (a) => {
    try { return jsonResult(await core.getErrors(a)); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_save', 'Save the current Pine Script (Ctrl+S) to the editor-LINKED script (returned as save_target). Blocks and cancels TradingView\'s replace-confirmation dialog ("already exists") rather than overwriting an unseen script. The save is VERIFIED SERVER-SIDE against pine-facade (server_verified: the server must now hold the buffer content, version data reported); an unverified save returns success=false — treat it as NOT saved (phantom-save class, 2026-07-22).', { ...HOST_INPUTS }, async (a) => {
    try { const r = await core.save(a); return jsonResult(r, r?.success === false); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_get_console', 'Read Pine Script console/log output (compile messages, log.info(), errors)', {}, async () => {
    try { return jsonResult(await core.getConsole()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_smart_compile', 'Intelligent compile: detects button, compiles, checks errors, reports study changes. SAVE-FREE by default: refuses (success=false, needs_commit=true, editor_linked_title reported) when the only compile path would commit a save. Pass commit=true to explicitly authorize the save — the result then reports committed_save and save_target, and the save is VERIFIED SERVER-SIDE against pine-facade (server_verified); an unverified save returns success=false — treat it as NOT saved (a committed_save:true click with an untouched server slot was the live 2026-07-22 phantom-save incident). Never saves silently.', {
    commit: z.boolean().optional().describe('Explicitly authorize committing a SAVE to the editor-linked script when no save-free button exists (default false — never saves silently)'),
    ...HOST_INPUTS,
  }, async ({ commit, ...a }) => {
    try { const r = await core.smartCompile({ commit, ...a }); return jsonResult(r, r?.success === false); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_new', 'DISABLED FOR SAFETY — always returns the safe alternative instead of acting. It used to blank the editor buffer WITHOUT unlinking the save target, so the next save overwrote an unrelated script (live incidents 2026-05-30, 2026-07-11). Use TradingView\'s native "Make a copy", then pine_open the copy and verify editor_linked_title before saving.', {
    type: z.enum(['indicator', 'strategy', 'library']).describe('Type of script that was going to be created (echoed in the guidance)'),
  }, async ({ type }) => {
    try { return jsonResult(await core.newScript({ type })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_open', 'Open a saved Pine Script by name. Default (relink=true) drives TradingView\'s NATIVE Open flow, which RELINKS the editor\'s save target to the opened script — verified via the editor header title before returning (save_target_relinked=true). relink=false only loads the SOURCE into the buffer WITHOUT relinking (legacy; a save would still write the OLD linked script). Matches exact name/title first; a substring match is used only when UNIQUE (ambiguity is an error listing the candidates; set exact=true to forbid substring matching). '
    + 'FALLBACK (TV Desktop 3.3.0.7992): the docked editor\'s tab caret no longer offers "Open script…", so the native flow fails at step_failed:"menu_items" on every call; on that ONE signature relink=true falls back to the chart legend\'s study row → More → "Source code…". That route relinks the OVERLAY editor, NOT the docked one — so a successful fallback returns editor_host:"overlay" and every follow-up (pine_save / pine_compile / pine_get_source / pine_smart_compile) MUST pass editor_host:"overlay" (or target) or it will act on the docked editor\'s separate link. '
    + 'Fallback requirements: the script\'s study must already be on the ACTIVE chart exactly once (it is NOT auto-added — add it with chart_manage_indicator(action="add", …); step_failed:"study_not_on_chart" lists the studies it saw, "study_ambiguous_on_chart" means remove the duplicate), a SINGLE-chart layout ("legend_pane_ambiguous" refuses a multi-pane one, since every pane owns a legend), the TradingView window AND its native OS tab must be visible ("tab_not_visible" — Electron freezes menus on an occluded tab), and NO Pine editor may be covering the chart legend ("legend_occluded"). '
    + 'The legend matches on the study\'s SHORTTITLE, which is what TradingView renders there — e.g. the row for "[L.G.C. Trades] NQ Odds Panel" reads "NQ Odds" (live-measured 2026-08-11). The shorttitle is resolved from the chart API automatically, so callers still pass the SCRIPT NAME; exact=true stays safe (it matches the shorttitle exactly). On a name miss, step_failed:"legend_row" reports legend_rows_seen (the shorttitles) next to the strings it looked for. '
    + 'The row control strip (Hide | Settings | Remove | More) is laid out permanently but gated by CSS (pointer-events:none; opacity:0) until the row is REALLY hovered — synthetic pointer events cannot set :hover, so the route parks the REAL pointer (CDP mouseMoved) on a hit-tested anchor inside the row, re-measures the More button under that hover (its rect changes), and only then presses. Live-verified 2026-08-11. '
    + 'OCCLUSION: a Pine editor CAN cover the legend ("legend_occluded") — a maximised overlay does; a half-width one does not, and the route relinks fine with an overlay open. It is detected by the hit-test, never predicted from host state. When it does occur, relink through the overlay instead: its title caret carries the native "Open script… (Ctrl+O)" on this build, so pine_open(name, editor_host="overlay") drives the native flow. Or resize / dock ("Move script to bottom") / close the overlay, then retry the legend route. '
    + 'Result fields: method ("native_open" | "legend_source_code"), native_attempt {step_failed, reason, menu_clicked} for the dead primary route, fallback_skipped when the fallback was declined (an explicit editor_host="docked" or a pinned target — both are host selection), study_match_type / study_short_title / row_match_type on a legend success, clicks_performed + menu_clicked (always), legend_expanded / layout_left_dirty (derived from the clicks actually dispatched), warnings (e.g. an already-open overlay whose UNSAVED buffer "Source code…" replaced, or an overlay whose unsaved state could NOT be read — reported on success AND on failure), and on failure save_target_state "UNCHANGED" (nothing clicked by EITHER route) vs "UNKNOWN" (something was clicked — verify editor_linked_title before ANY save) plus the step diagnostics the failing step saw (legend_rows_seen, legend_menu_items, controls_seen, studies_seen, study_ambiguous, occluded_by, confirm_dialog_text/confirm_dialog_cancelled, anchored_row_count/row_titles/toggler_label, editor_linked_title). '
    + 'Every coordinate is hit-tested (document.elementFromPoint) before its trusted click, so a stale, occluded or off-screen coordinate refuses instead of clicking the live chart. VERIFIED LIVE 2026-08-11: this code drove the legend ROUTE (tryOpenScriptViaLegend) end to end against the running app, reproduced 4x (relinked=true, editor_host="overlay", editor_linked_title matched), and selected the correct row per script (a second study returned its own study_id/shorttitle). SCOPE: that run drove the route directly, so the composition layer this tool returns through — the relink-outcome seam, the failure shape and the post-open buffer verification — was NOT in the live path and has unit-test evidence only. NOT exercised live in any round: the collapsed-legend expand branch, the multi-pane/multi-chart refusal, and every failure path other than the hit-test refusals actually hit. This route never saves; still verify editor_linked_title before any save.', {
    name: z.string().describe('Name of the saved script to open (case-insensitive)'),
    exact: z.boolean().optional().describe('Require an exact name/title match; never fall back to substring matching (default false)'),
    relink: z.boolean().optional().describe('Drive the native Open flow so the save target RELINKS to this script (default true). false = buffer-only load, save target unchanged.'),
    ...HOST_INPUTS,
  }, async ({ name, exact, relink, ...a }) => {
    try { return jsonResult(await core.openScript({ name, exact, relink, ...a })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_neutralize_buffer', 'Disarm a dirty editor buffer WITHOUT saving: re-pastes the LINKED script\'s own saved source so content-equality clears the "Unsaved version" flag (proven 2026-07-11). Run this after ANY tv_launch relaunch (TradingView session-restore resurrects dirty buffers) and before save-capable operations when the buffer state is untrusted. Buffer-only changes are discarded by design. Refuses when the linked title is unreadable or ambiguous (use pine_open with relink=true instead).', { ...HOST_INPUTS }, async (a) => {
    try { return jsonResult(await core.neutralizeBuffer(a)); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_list_scripts', 'List saved Pine Scripts — fetched live from pine-facade with the HTTP cache bypassed (cache:no-store), so versions reflect the server truth immediately after a save.', {}, async () => {
    try { return jsonResult(await core.listScripts()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_analyze', 'Run static analysis on Pine Script code WITHOUT compiling — catches array out-of-bounds, unguarded array.first()/last(), bad loop bounds, and implicit bool casts. Works offline, no TradingView connection needed.', {
    source: z.string().describe('Pine Script source code to analyze'),
  }, async ({ source }) => {
    try { return jsonResult(core.analyze({ source })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pine_check', 'Compile Pine Script via TradingView\'s server API without needing the chart open. Returns compilation errors/warnings. Useful for validating code before injecting into the chart.', {
    source: z.string().describe('Pine Script source code to compile/validate'),
  }, async ({ source }) => {
    try { return jsonResult(await core.check({ source })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
