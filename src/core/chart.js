/**
 * Core chart control logic.
 */
import { evaluate, evaluateAsync, getClient } from '../connection.js';
import { waitForChartReady } from '../wait.js';
import { guardLayoutMutation } from './layout_guard.js';

const CHART_API = 'window.TradingViewApi._activeChartWidgetWV.value()';

export async function getState() {
  const state = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var studies = [];
      try {
        var allStudies = chart.getAllStudies();
        studies = allStudies.map(function(s) {
          return { id: s.id, name: s.name || s.title || 'unknown' };
        });
      } catch(e) {}
      return {
        symbol: chart.symbol(),
        resolution: chart.resolution(),
        chartType: chart.chartType(),
        studies: studies,
      };
    })()
  `);
  return { success: true, ...state };
}

export async function setSymbol({ symbol, expect_layout }) {
  // CWE-94 (A3 finding NEW-1, 2026-08-31): a caller-supplied value must never
  // reach a JS string literal via `.replace(/'/g, ...)` — a caller-supplied
  // BACKSLASH escapes the escape and closes the literal. JSON.stringify emits
  // the whole literal and handles quotes, backslashes and line terminators.
  const symbolLit = JSON.stringify(String(symbol));
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'chart_set_symbol' });
  await evaluateAsync(`
    (function() {
      var chart = ${CHART_API};
      return new Promise(function(resolve) {
        chart.setSymbol(${symbolLit}, {});
        setTimeout(resolve, 500);
      });
    })()
  `);
  const ready = await waitForChartReady(symbol);
  return { success: true, symbol, chart_ready: ready, layout_guard };
}

export async function setTimeframe({ timeframe, expect_layout }) {
  const tfLit = JSON.stringify(String(timeframe));
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'chart_set_timeframe' });
  await evaluate(`
    (function() {
      var chart = ${CHART_API};
      chart.setResolution(${tfLit}, {});
    })()
  `);
  const ready = await waitForChartReady(null, timeframe);
  return { success: true, timeframe, chart_ready: ready, layout_guard };
}

export async function setType({ chart_type, expect_layout }) {
  const typeMap = {
    'Bars': 0, 'Candles': 1, 'Line': 2, 'Area': 3,
    'Renko': 4, 'Kagi': 5, 'PointAndFigure': 6, 'LineBreak': 7,
    'HeikinAshi': 8, 'HollowCandles': 9,
  };
  const typeNum = typeMap[chart_type] ?? Number(chart_type);
  if (isNaN(typeNum)) {
    throw new Error(`Unknown chart type: ${chart_type}. Use a name (Candles, Line, etc.) or number (0-9).`);
  }
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'chart_set_type' });
  await evaluate(`
    (function() {
      var chart = ${CHART_API};
      chart.setChartType(${typeNum});
    })()
  `);
  return { success: true, chart_type, type_num: typeNum, layout_guard };
}

// Adds a USER (saved Pine) script via the Indicators dialog UI. createStudy()
// only resolves built-in study names, so user scripts go through the dialog:
// open → search → click the matching row → verify by study-id diff → close.
// Every step re-queries the DOM (no handles across CDP evaluations) and the
// dialog is closed via Escape on every exit path.
//
// Resolve the Indicators dialog SPECIFICALLY: the data-name is authoritative;
// only fall back to a role="dialog" that actually contains an <input> (its
// search box), so an unrelated modal using role="dialog" cannot be mistaken for
// it and driven by accident.
const FIND_DIALOG = `(function() {
  var d = document.querySelector('[data-name="indicators-dialog"]');
  if (d && d.offsetParent !== null) return d;
  var ds = document.querySelectorAll('[role="dialog"]');
  for (var i = 0; i < ds.length; i++) { if (ds[i].offsetParent !== null && ds[i].querySelector('input')) return ds[i]; }
  return null;
})()`;

async function openIndicatorsDialog() {
  // Two attempts: the toolbar button occasionally misses on the first click
  // when a prior dialog is still tearing down.
  for (let attempt = 0; attempt < 2; attempt++) {
    const opened = await evaluate(`
      (function() {
        var existing = ${FIND_DIALOG};
        if (existing) {
          // Already open — NEVER re-click the toolbar toggle on the retry: that
          // would TOGGLE a mid-render dialog closed. Just wait for its input.
          return existing.querySelector('input')
            ? { opened: true, already: true }
            : { opened: true, already: true, awaiting_input: true };
        }
        var btn = document.querySelector('[data-name="open-indicators-dialog"]')
          || document.querySelector('[aria-label*="Indicators"]')
          || document.querySelector('[data-tooltip*="Indicators"]');
        if (!btn) return { opened: false, reason: 'indicators-dialog button not found (tried data-name="open-indicators-dialog", aria-label*="Indicators", data-tooltip*="Indicators")' };
        btn.click();
        return { opened: true };
      })()
    `);
    if (!opened?.opened) return opened;
    // Wait for the dialog + its search input to actually render.
    for (let i = 0; i < 12; i++) {
      await new Promise(r => setTimeout(r, 250));
      const ready = await evaluate(`
        (function() {
          var dlg = ${FIND_DIALOG};
          return !!(dlg && dlg.querySelector('input'));
        })()
      `);
      if (ready) return { opened: true };
    }
  }
  return { opened: false, reason: 'dialog did not render a search input within timeout' };
}

// Drive the dialog's search box the way TradingView's React form actually
// accepts input (proven live 2026-08-13, after the tool reported "0 rows
// scanned" because no search had ever run):
//
//   1. FOCUS IT WITH A REAL TRUSTED CLICK. A CDP Input.dispatchMouseEvent, not
//      element.click() — the coordinate is hit-tested first, so a click can
//      never land on whatever happens to be under a stale rect.
//   2. Write through React's OWN native value setter
//      (Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set)
//      and dispatch BOTH 'input' and 'change'. Assigning input.value directly is
//      invisible to React: the component re-renders from its own state and the
//      search never fires.
//   3. NEVER clear with Ctrl+A. TradingView swallows it, so the selection never
//      happens and the new text APPENDS to the old — live, that produced the
//      query "ICT 2022 Model RebuildICT 2022". The native setter replaces the
//      whole value, so no clear step is needed at all.
//
// The value is then READ BACK, so "the search box holds what we meant" is an
// observation rather than an assumption.
async function focusSearchInput() {
  const probe = await evaluate(`
    (function() {
      var dlg = ${FIND_DIALOG};
      if (!dlg) return { ok: false, reason: 'dialog did not appear' };
      var input = dlg.querySelector('input[type="text"], input[placeholder*="earch"], input');
      if (!input) return { ok: false, reason: 'search input not found in dialog' };
      var r = input.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return { ok: false, reason: 'search input has a zero-area rect (dialog not laid out)' };
      var cx = Math.round(r.left + r.width / 2), cy = Math.round(r.top + r.height / 2);
      var at = document.elementFromPoint(cx, cy);
      var hit = at === input || (at && input.contains(at));
      return {
        ok: true, x: cx, y: cy, hit: hit,
        at_tag: at ? at.tagName : null,
        at_class: at ? String(at.className).substring(0, 60) : null
      };
    })()
  `);
  if (!probe?.ok) return { focused: false, reason: probe?.reason || 'could not locate the search input' };

  const warnings = [];
  if (probe.hit) {
    const c = await getClient();
    await c.Input.dispatchMouseEvent({ type: 'mouseMoved', x: probe.x, y: probe.y });
    await c.Input.dispatchMouseEvent({ type: 'mousePressed', x: probe.x, y: probe.y, button: 'left', buttons: 1, clickCount: 1 });
    await c.Input.dispatchMouseEvent({ type: 'mouseReleased', x: probe.x, y: probe.y, button: 'left', clickCount: 1 });
    await new Promise(r => setTimeout(r, 120));
  } else {
    // Something is over the input. Say so rather than clicking blind, and fall
    // back to a programmatic focus, which is weaker but harmless.
    warnings.push(`the search input's centre hit-tested to ${probe.at_tag}${probe.at_class ? ` .${probe.at_class}` : ''}, not the input — used a programmatic focus() instead of a trusted click`);
    await evaluate(`
      (function() {
        var dlg = ${FIND_DIALOG};
        var input = dlg && dlg.querySelector('input[type="text"], input[placeholder*="earch"], input');
        if (input) input.focus();
        return true;
      })()
    `);
  }
  return { focused: true, warnings };
}

async function addUserScriptViaDialog(scriptName, beforeIds, { settleTimeoutMs = 30000 } = {}) {
  const escapedName = JSON.stringify(scriptName);

  const opened = await openIndicatorsDialog();
  if (!opened?.opened) {
    return { success: false, action: 'add', indicator: scriptName, method: 'user_script_dialog', step_failed: 'open_dialog', error: opened?.reason || 'Could not open the indicators dialog.' };
  }

  const focus = await focusSearchInput();
  if (!focus.focused) {
    await pressEscape();
    return { success: false, action: 'add', indicator: scriptName, method: 'user_script_dialog', step_failed: 'search_input', error: focus.reason };
  }
  const warnings = [...(focus.warnings || [])];

  const typed = await evaluate(`
    (function() {
      var dlg = ${FIND_DIALOG};
      if (!dlg) return { typed: false, reason: 'dialog did not appear' };
      var input = dlg.querySelector('input[type="text"], input[placeholder*="earch"], input');
      if (!input) return { typed: false, reason: 'search input not found in dialog' };
      var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${escapedName});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { typed: true, value_after: input.value, focused: document.activeElement === input };
    })()
  `);
  if (!typed?.typed) {
    await pressEscape();
    return {
      success: false, action: 'add', indicator: scriptName, method: 'user_script_dialog',
      step_failed: 'search_input',
      // This is the ONE failure in the dialog path that used to drop `warnings` —
      // i.e. it swallowed the "something is covering the input" note on exactly
      // the failure that note explains.
      ...(warnings.length ? { warnings } : {}),
      error: typed?.reason || 'Could not type into the dialog search box.',
    };
  }
  // The value read-back proves WHAT the box holds; it does not prove the field was
  // focused. A focus-gated handler can still have been skipped, so say so.
  if (typed.focused === false) {
    warnings.push('the search box was NOT the focused element after the click — the query was written through React\'s setter anyway, but a focus-gated handler may not have run');
  }
  if (typed.value_after !== scriptName) {
    await pressEscape();
    return {
      success: false, action: 'add', indicator: scriptName, method: 'user_script_dialog',
      step_failed: 'search_input', search_value: typed.value_after ?? null,
      search_focused: typed.focused ?? null,
      ...(warnings.length ? { warnings } : {}),
      error: `The search box did not take the query: expected ${JSON.stringify(scriptName)}, it reads ${JSON.stringify(typed.value_after ?? null)}. `
        + 'No search was run, so no result can be trusted. (A value that APPENDS rather than replaces is the Ctrl+A-swallowed signature — this tool never sends Ctrl+A, so suspect a second writer to the field.)',
    };
  }

  await new Promise(r => setTimeout(r, 1200));

  const rowClicked = await evaluate(`
    (function() {
      function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
      var target = norm(${escapedName}).toLowerCase();
      var dlg = ${FIND_DIALOG};
      if (!dlg) return { clicked: false, reason: 'dialog disappeared before results rendered' };
      var rows = dlg.querySelectorAll('[data-role="list-item"], [class*="itemRow"], [class*="listItem"], [data-title]');
      var exact = null, contains = [];
      var visible = 0;
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].offsetParent === null) continue;
        visible++;
        var t = norm(rows[i].getAttribute('data-title') || rows[i].textContent).toLowerCase();
        if (!t) continue;
        if (t === target) { exact = rows[i]; break; }
        if (t.indexOf(target) !== -1) contains.push(rows[i]);
      }
      var pick = exact || (contains.length > 0 ? contains[0] : null);
      // Diagnostics that survive the failure seam. "0 rows" has two completely
      // different causes and the old message could not tell them apart:
      //   - the search genuinely matched nothing, or
      //   - TradingView rendered NO CONTENT PANE AT ALL (live 2026-08-13: the
      //     whole indicators-dialog element had textContent.length == 161, i.e.
      //     the sidebar and nothing else, for built-ins as well as user scripts).
      // The second is a TV render failure that a restart clears; the first is a
      // caller-side naming problem. Telling a caller to fix its script name when
      // the dialog is broken sends it down a dead end, so both numbers are
      // reported and the classification is stated as an inference.
      var input = dlg.querySelector('input[type="text"], input[placeholder*="earch"], input');
      var diag = {
        rows_scanned: rows.length,
        // VISIBLE rows are what the classifier must key on: rows.length counts
        // nodes the match loop skipped as invisible, so one leftover hidden
        // [data-title] node in a dead pane would read as "the dialog rendered
        // rows, none matched" — the exact misdirection this diagnostic exists
        // to prevent.
        rows_visible: visible,
        dialog_text_len: (dlg.textContent || '').length,
        search_value: input ? input.value : null
      };
      if (!pick) return { clicked: false, reason: 'no result row matched "' + target + '"', diag: diag };
      var title = norm(pick.getAttribute('data-title') || pick.textContent).substring(0, 80);
      pick.click();
      return { clicked: true, row_title: title, match: exact ? 'exact' : 'contains', diag: diag };
    })()
  `);

  if (!rowClicked?.clicked) {
    await pressEscape();
    const d = rowClicked?.diag || {};
    // Sidebar-only is the observed render-failure shape: no rows at all AND
    // almost no text in the entire dialog. A healthy dialog that simply matched
    // nothing still renders its result pane, its empty-state copy and its
    // categories, which is far more than this.
    const renderFailed = (d.rows_visible ?? d.rows_scanned) === 0
      && typeof d.dialog_text_len === 'number' && d.dialog_text_len <= 400;
    return {
      success: false, action: 'add', indicator: scriptName, method: 'user_script_dialog',
      step_failed: renderFailed ? 'dialog_render_failed' : 'result_row',
      rows_scanned: d.rows_scanned ?? null,
      rows_visible: d.rows_visible ?? null,
      dialog_text_len: d.dialog_text_len ?? null,
      search_value: d.search_value ?? null,
      ...(warnings.length ? { warnings } : {}),
      error: renderFailed
        ? `The Indicators dialog rendered NO content pane: 0 rows and only ${d.dialog_text_len} characters of text in the entire dialog (sidebar only). `
          + `The search box does hold ${JSON.stringify(d.search_value ?? null)}, so the query registered — TradingView simply drew nothing, for built-ins as well as user scripts. `
          + 'This is a TradingView render failure, NOT a wrong script name: do not retry with a different name. It was cleared by restarting the app (tv_launch with restart=true).'
        : `${rowClicked?.reason || 'No matching row in the indicators dialog'} — ${d.rows_scanned} rows matched the row selector (${d.rows_visible} visible and scanned), `
          + `with ${JSON.stringify(d.search_value ?? null)} in the search box. The dialog IS rendering (${d.dialog_text_len} chars of content), so this looks like a name mismatch: check pine_list_scripts for the exact saved name.`,
    };
  }

  // The study lands ASYNC — polling for a new id is required (a single fixed
  // wait false-negatives; observed live 2026-07-14, adds surfaced >1.5s later).
  //
  // The old window was 8 x 600ms ≈ 5s, and it was simply too short for a large
  // script. Live 2026-08-13: a 90KB user script was clicked (row_match "exact"),
  // TradingView compiled and applied it successfully, and chart_get_state
  // immediately afterwards showed it on the chart — but the poll had already
  // given up, so the tool reported failure for a study that WAS added. A caller
  // that retries on that report double-adds. The window is now caller-tunable
  // and defaults to 30s; compile time scales with source size, so no fixed
  // number is right for every script.
  const started = Date.now();
  const deadline = started + Math.max(1000, settleTimeoutMs);
  let newIds = [];
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 600));
    const after = await evaluate(`${CHART_API}.getAllStudies().map(function(s) { return s.id; })`);
    newIds = (after || []).filter(id => !(beforeIds || []).includes(id));
    if (newIds.length > 0) break;
  }
  // Real elapsed time, not polls x 600: each iteration also pays a CDP
  // round-trip, so a poll-count estimate understates the wait — and this number
  // is exactly what a caller uses to decide whether to raise settle_timeout_ms.
  const waitedMs = Date.now() - started;

  await pressEscape();

  if (newIds.length === 0) {
    // NOT the same failure as "no row matched" — the row WAS clicked, so this
    // add may still be in flight. Naming it separately matters: the remedy is to
    // look at the chart, never to click another row.
    return {
      success: false,
      action: 'add',
      indicator: scriptName,
      method: 'user_script_dialog',
      step_failed: 'study_pending',
      row_clicked: rowClicked.row_title,
      row_match: rowClicked.match,
      entity_id: null,
      new_study_count: 0,
      waited_ms: waitedMs,
      ...(warnings.length ? { warnings } : {}),
      error: `The dialog row "${rowClicked.row_title}" was clicked (match: ${rowClicked.match}) but no new study id appeared within ~${Math.round(waitedMs / 1000)}s. `
        + 'This is NOT "the script was not found" — the click landed. Either it is still compiling (large scripts take longer; re-run with a bigger settle_timeout_ms), '
        + 'or TradingView suppressed it as a duplicate because the script is already on the chart. '
        + 'Check chart_get_state BEFORE retrying — retrying on a study that did land will add a SECOND copy.',
    };
  }

  return {
    success: true,
    action: 'add',
    indicator: scriptName,
    method: 'user_script_dialog',
    row_clicked: rowClicked.row_title,
    row_match: rowClicked.match,
    entity_id: newIds[0],
    new_study_count: newIds.length,
    waited_ms: waitedMs,
    ...(warnings.length ? { warnings } : {}),
  };
}

async function pressEscape() {
  try {
    await evaluate(`
      (function() {
        var e = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true });
        document.dispatchEvent(e);
        var e2 = new KeyboardEvent('keyup', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true });
        document.dispatchEvent(e2);
        return true;
      })()
    `);
  } catch { /* dialog may already be closed */ }
}

export async function manageIndicator({ action, indicator, entity_id, inputs: inputsRaw, settle_timeout_ms, expect_layout }) {
  const inputs = inputsRaw ? (typeof inputsRaw === 'string' ? JSON.parse(inputsRaw) : inputsRaw) : undefined;
  const settleTimeoutMs = Number(settle_timeout_ms) > 0 ? Number(settle_timeout_ms) : 30000;
  // Argument validation BEFORE the guard's CDP round-trip (review fix,
  // 2026-08-31). These two throws used to live inside the action branches,
  // below the guard; a bad argument then cost a round-trip and its clean error
  // could be masked by a connection error.
  if (action !== 'add' && action !== 'remove') throw new Error('action must be "add" or "remove"');
  if (action === 'remove' && !entity_id) throw new Error('entity_id required for remove action. Use chart_get_state to find study IDs.');
  // Guard AFTER the pure argument checks (review fix, 2026-08-31): a bad
  // argument must not cost a CDP round-trip, and its clean error must not be
  // maskable by a connection error.
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'chart_manage_indicator' });

  if (action === 'add') {
    const inputArr = inputs ? Object.entries(inputs).map(([k, v]) => ({ id: k, value: v })) : [];
    const before = await evaluate(`${CHART_API}.getAllStudies().map(function(s) { return s.id; })`);
    await evaluate(`
      (function() {
        var chart = ${CHART_API};
        chart.createStudy(${JSON.stringify(String(indicator))}, false, false, ${JSON.stringify(inputArr)});
      })()
    `);
    // createStudy lands ASYNC. Poll for the new study instead of a single fixed
    // wait — a slow built-in that surfaces after a fixed 1500ms would otherwise
    // false-negative here and fall through to the user-script dialog, which
    // could add a SECOND study (double-add) if a saved name also matched.
    let newIds = [];
    for (let i = 0; i < 8; i++) {
      await new Promise(r => setTimeout(r, 500));
      const after = await evaluate(`${CHART_API}.getAllStudies().map(function(s) { return s.id; })`);
      newIds = (after || []).filter(id => !(before || []).includes(id));
      if (newIds.length > 0) break;
    }
    if (newIds.length > 0) {
      return { success: true, action: 'add', indicator, method: 'createStudy', entity_id: newIds[0] || null, new_study_count: newIds.length, layout_guard };
    }

    // createStudy resolves built-ins only. Check the user's saved Pine
    // scripts before failing: exact name/title match, else unique substring.
    const saved = await evaluateAsync(`
      fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include', cache: 'no-store' })
        .then(function(r) { return r.json(); })
        .then(function(data) { return Array.isArray(data) ? data.map(function(s) { return { name: s.scriptName || '', title: s.scriptTitle || '' }; }) : []; })
        .catch(function() { return []; })
    `);
    const target = indicator.trim().toLowerCase();
    const exactMatches = (saved || []).filter(s => s.name.toLowerCase() === target || s.title.toLowerCase() === target);
    const subMatches = exactMatches.length > 0 ? exactMatches
      : (saved || []).filter(s => s.name.toLowerCase().includes(target) || s.title.toLowerCase().includes(target));

    if (subMatches.length === 1) {
      const scriptName = subMatches[0].name || subMatches[0].title;
      return { ...(await addUserScriptViaDialog(scriptName, before, { settleTimeoutMs })), layout_guard };
    }
    if (subMatches.length > 1) {
      return {
        success: false, action: 'add', indicator, layout_guard,
        error: `No built-in study matched, and ${subMatches.length} saved user scripts match "${indicator}" (by name or title): ${JSON.stringify(subMatches.map(s => s.name || s.title))}. Re-run with the exact, unique script name.`,
      };
    }
    return {
      success: false, action: 'add', indicator, new_study_count: 0, layout_guard,
      error: `No study appeared. "${indicator}" matched no built-in (createStudy needs FULL names, e.g. "Relative Strength Index" not "RSI") and no saved user script (pine_list_scripts shows what exists).`,
    };
  } else {
    await evaluate(`
      (function() {
        var chart = ${CHART_API};
        chart.removeEntity(${JSON.stringify(String(entity_id))});
      })()
    `);
    return { success: true, action: 'remove', entity_id, layout_guard };
  }
}

export async function getVisibleRange() {
  const result = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      return { visible_range: chart.getVisibleRange(), bars_range: chart.getVisibleBarsRange() };
    })()
  `);
  return { success: true, visible_range: result.visible_range, bars_range: result.bars_range };
}

export async function setVisibleRange({ from, to, expect_layout }) {
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'chart_set_visible_range' });
  await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var m = chart._chartWidget.model();
      var ts = m.timeScale();
      var bars = m.mainSeries().bars();
      var startIdx = bars.firstIndex();
      var endIdx = bars.lastIndex();
      var fromIdx = startIdx, toIdx = endIdx;
      for (var i = startIdx; i <= endIdx; i++) {
        var v = bars.valueAt(i);
        if (v && v[0] >= ${from} && fromIdx === startIdx) fromIdx = i;
        if (v && v[0] <= ${to}) toIdx = i;
      }
      ts.zoomToBarsRange(fromIdx, toIdx);
    })()
  `);
  await new Promise(r => setTimeout(r, 500));
  const actual = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      try { var r = chart.getVisibleRange(); return { from: r.from || 0, to: r.to || 0 }; }
      catch(e) { return { from: 0, to: 0, error: e.message }; }
    })()
  `);
  return { success: true, requested: { from, to }, actual: actual || { from: 0, to: 0 }, layout_guard };
}

export async function scrollToDate({ date, expect_layout }) {
  let timestamp;
  if (/^\d+$/.test(date)) timestamp = Number(date);
  else timestamp = Math.floor(new Date(date).getTime() / 1000);
  if (isNaN(timestamp)) throw new Error(`Could not parse date: ${date}. Use ISO format (2024-01-15) or unix timestamp.`);
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'chart_scroll_to_date' });

  const resolution = await evaluate(`${CHART_API}.resolution()`);
  let secsPerBar = 60;
  const res = String(resolution);
  if (res === 'D' || res === '1D') secsPerBar = 86400;
  else if (res === 'W' || res === '1W') secsPerBar = 604800;
  else if (res === 'M' || res === '1M') secsPerBar = 2592000;
  else { const mins = parseInt(res, 10); if (!isNaN(mins)) secsPerBar = mins * 60; }

  const halfWindow = 25 * secsPerBar;
  const from = timestamp - halfWindow;
  const to = timestamp + halfWindow;

  await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var m = chart._chartWidget.model();
      var ts = m.timeScale();
      var bars = m.mainSeries().bars();
      var startIdx = bars.firstIndex();
      var endIdx = bars.lastIndex();
      var fromIdx = startIdx, toIdx = endIdx;
      for (var i = startIdx; i <= endIdx; i++) {
        var v = bars.valueAt(i);
        if (v && v[0] >= ${from} && fromIdx === startIdx) fromIdx = i;
        if (v && v[0] <= ${to}) toIdx = i;
      }
      ts.zoomToBarsRange(fromIdx, toIdx);
    })()
  `);
  await new Promise(r => setTimeout(r, 500));
  return { success: true, date, centered_on: timestamp, resolution, window: { from, to }, layout_guard };
}

export async function symbolInfo() {
  const result = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var info = chart.symbolExt();
      return {
        symbol: info.symbol, full_name: info.full_name, exchange: info.exchange,
        description: info.description, type: info.type, pro_name: info.pro_name,
        typespecs: info.typespecs, resolution: chart.resolution(), chart_type: chart.chartType()
      };
    })()
  `);
  return { success: true, ...result };
}

export async function symbolSearch({ query, type }) {
  // Use TradingView's public symbol search REST API (works without auth)
  const params = new URLSearchParams({
    text: query,
    hl: '1',
    exchange: '',
    lang: 'en',
    search_type: type || '',
    domain: 'production',
  });

  const resp = await fetch(`https://symbol-search.tradingview.com/symbol_search/v3/?${params}`, {
    headers: { 'Origin': 'https://www.tradingview.com', 'Referer': 'https://www.tradingview.com/' },
  });
  if (!resp.ok) throw new Error(`Symbol search API returned ${resp.status}`);
  const data = await resp.json();

  const strip = s => (s || '').replace(/<\/?em>/g, '');
  const results = (data.symbols || data || []).slice(0, 15).map(r => ({
    symbol: strip(r.symbol),
    description: strip(r.description),
    exchange: r.exchange || r.prefix || '',
    type: r.type || '',
    full_name: r.exchange ? `${r.exchange}:${strip(r.symbol)}` : strip(r.symbol),
  }));

  return { success: true, query, source: 'rest_api', results, count: results.length };
}
