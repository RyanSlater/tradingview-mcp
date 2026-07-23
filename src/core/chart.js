/**
 * Core chart control logic.
 */
import { evaluate, evaluateAsync } from '../connection.js';
import { waitForChartReady } from '../wait.js';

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

export async function setSymbol({ symbol }) {
  await evaluateAsync(`
    (function() {
      var chart = ${CHART_API};
      return new Promise(function(resolve) {
        chart.setSymbol('${symbol.replace(/'/g, "\\'")}', {});
        setTimeout(resolve, 500);
      });
    })()
  `);
  const ready = await waitForChartReady(symbol);
  return { success: true, symbol, chart_ready: ready };
}

export async function setTimeframe({ timeframe }) {
  await evaluate(`
    (function() {
      var chart = ${CHART_API};
      chart.setResolution('${timeframe.replace(/'/g, "\\'")}', {});
    })()
  `);
  const ready = await waitForChartReady(null, timeframe);
  return { success: true, timeframe, chart_ready: ready };
}

export async function setType({ chart_type }) {
  const typeMap = {
    'Bars': 0, 'Candles': 1, 'Line': 2, 'Area': 3,
    'Renko': 4, 'Kagi': 5, 'PointAndFigure': 6, 'LineBreak': 7,
    'HeikinAshi': 8, 'HollowCandles': 9,
  };
  const typeNum = typeMap[chart_type] ?? Number(chart_type);
  if (isNaN(typeNum)) {
    throw new Error(`Unknown chart type: ${chart_type}. Use a name (Candles, Line, etc.) or number (0-9).`);
  }
  await evaluate(`
    (function() {
      var chart = ${CHART_API};
      chart.setChartType(${typeNum});
    })()
  `);
  return { success: true, chart_type, type_num: typeNum };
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

async function addUserScriptViaDialog(scriptName, beforeIds) {
  const escapedName = JSON.stringify(scriptName);

  const opened = await openIndicatorsDialog();
  if (!opened?.opened) {
    return { success: false, action: 'add', indicator: scriptName, method: 'user_script_dialog', step_failed: 'open_dialog', error: opened?.reason || 'Could not open the indicators dialog.' };
  }

  const typed = await evaluate(`
    (function() {
      var dlg = ${FIND_DIALOG};
      if (!dlg) return { typed: false, reason: 'dialog did not appear' };
      var input = dlg.querySelector('input[type="text"], input[placeholder*="earch"], input');
      if (!input) return { typed: false, reason: 'search input not found in dialog' };
      var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${escapedName});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return { typed: true };
    })()
  `);
  if (!typed?.typed) {
    await pressEscape();
    return { success: false, action: 'add', indicator: scriptName, method: 'user_script_dialog', step_failed: 'search_input', error: typed?.reason || 'Could not type into the dialog search box.' };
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
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].offsetParent === null) continue;
        var t = norm(rows[i].getAttribute('data-title') || rows[i].textContent).toLowerCase();
        if (!t) continue;
        if (t === target) { exact = rows[i]; break; }
        if (t.indexOf(target) !== -1) contains.push(rows[i]);
      }
      var pick = exact || (contains.length > 0 ? contains[0] : null);
      if (!pick) return { clicked: false, reason: 'no result row matched "' + target + '" (' + rows.length + ' rows scanned)' };
      var title = norm(pick.getAttribute('data-title') || pick.textContent).substring(0, 80);
      pick.click();
      return { clicked: true, row_title: title, match: exact ? 'exact' : 'contains' };
    })()
  `);

  if (!rowClicked?.clicked) {
    await pressEscape();
    return { success: false, action: 'add', indicator: scriptName, method: 'user_script_dialog', step_failed: 'result_row', error: rowClicked?.reason || 'No matching row in the indicators dialog.' };
  }

  // The study lands ASYNC — polling for a new id is required (a single fixed
  // wait false-negatives; observed live 2026-07-14, adds surfaced >1.5s later).
  let newIds = [];
  for (let i = 0; i < 8; i++) {
    await new Promise(r => setTimeout(r, 600));
    const after = await evaluate(`${CHART_API}.getAllStudies().map(function(s) { return s.id; })`);
    newIds = (after || []).filter(id => !(beforeIds || []).includes(id));
    if (newIds.length > 0) break;
  }

  await pressEscape();

  return {
    success: newIds.length > 0,
    action: 'add',
    indicator: scriptName,
    method: 'user_script_dialog',
    row_clicked: rowClicked.row_title,
    row_match: rowClicked.match,
    entity_id: newIds[0] || null,
    new_study_count: newIds.length,
    error: newIds.length === 0 ? 'Dialog row "' + rowClicked.row_title + '" was clicked but no new study appeared within ~5s. If the script is already on the chart, TradingView may suppress a duplicate; otherwise verify manually.' : undefined,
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

export async function manageIndicator({ action, indicator, entity_id, inputs: inputsRaw }) {
  const inputs = inputsRaw ? (typeof inputsRaw === 'string' ? JSON.parse(inputsRaw) : inputsRaw) : undefined;

  if (action === 'add') {
    const inputArr = inputs ? Object.entries(inputs).map(([k, v]) => ({ id: k, value: v })) : [];
    const before = await evaluate(`${CHART_API}.getAllStudies().map(function(s) { return s.id; })`);
    await evaluate(`
      (function() {
        var chart = ${CHART_API};
        chart.createStudy('${indicator.replace(/'/g, "\\'")}', false, false, ${JSON.stringify(inputArr)});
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
      return { success: true, action: 'add', indicator, method: 'createStudy', entity_id: newIds[0] || null, new_study_count: newIds.length };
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
      return addUserScriptViaDialog(scriptName, before);
    }
    if (subMatches.length > 1) {
      return {
        success: false, action: 'add', indicator,
        error: `No built-in study matched, and ${subMatches.length} saved user scripts match "${indicator}" (by name or title): ${JSON.stringify(subMatches.map(s => s.name || s.title))}. Re-run with the exact, unique script name.`,
      };
    }
    return {
      success: false, action: 'add', indicator, new_study_count: 0,
      error: `No study appeared. "${indicator}" matched no built-in (createStudy needs FULL names, e.g. "Relative Strength Index" not "RSI") and no saved user script (pine_list_scripts shows what exists).`,
    };
  } else if (action === 'remove') {
    if (!entity_id) throw new Error('entity_id required for remove action. Use chart_get_state to find study IDs.');
    await evaluate(`
      (function() {
        var chart = ${CHART_API};
        chart.removeEntity('${entity_id.replace(/'/g, "\\'")}');
      })()
    `);
    return { success: true, action: 'remove', entity_id };
  } else {
    throw new Error('action must be "add" or "remove"');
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

export async function setVisibleRange({ from, to }) {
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
  return { success: true, requested: { from, to }, actual: actual || { from: 0, to: 0 } };
}

export async function scrollToDate({ date }) {
  let timestamp;
  if (/^\d+$/.test(date)) timestamp = Number(date);
  else timestamp = Math.floor(new Date(date).getTime() / 1000);
  if (isNaN(timestamp)) throw new Error(`Could not parse date: ${date}. Use ISO format (2024-01-15) or unix timestamp.`);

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
  return { success: true, date, centered_on: timestamp, resolution, window: { from, to } };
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
