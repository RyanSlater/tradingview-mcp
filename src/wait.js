import { evaluate } from './connection.js';

const DEFAULT_TIMEOUT = 10000;
const POLL_INTERVAL = 200;

/**
 * Wait until the chart is actually ready. D6 fix (2026-07-15): the old
 * heuristic counted [class*="bar"] DOM nodes — which matches toolbars and
 * unrelated chrome, so it could report "ready" before any DATA loaded. Now
 * readiness is probed from the chart API itself: the main series must hold
 * bars (size() > 0, stable across two polls), the expected symbol must match
 * chart.symbol()/symbolExt() (not a scraped header), and no loading spinner
 * may be visible.
 */
export async function waitForChartReady(expectedSymbol = null, expectedTf = null, timeout = DEFAULT_TIMEOUT) {
  const start = Date.now();
  let lastBarCount = -1;
  let lastBarTime = null;
  let stableCount = 0;

  while (Date.now() - start < timeout) {
    let state = null;
    try {
      state = await evaluate(`
        (function() {
          var out = { api: false };
          try {
            var chart = window.TradingViewApi._activeChartWidgetWV.value();
            out.symbol = chart.symbol();
            try { out.ext_symbol = chart.symbolExt().symbol; } catch(e) {}
            out.resolution = chart.resolution();
            var bars = chart._chartWidget.model().mainSeries().bars();
            out.bar_count = bars.size();
            var lastIdx = bars.lastIndex();
            var v = bars.valueAt(lastIdx);
            out.last_bar_time = v ? v[0] : null;
            out.api = true;
          } catch(e) { out.api_error = e.message; }
          var spinner = document.querySelector('[class*="loader"], [class*="loading"], [data-name="loading"]');
          out.loading = !!(spinner && spinner.offsetParent !== null);
          return out;
        })()
      `);
    } catch { /* CDP context may be mid-navigation */ }

    if (!state || !state.api || state.loading) {
      stableCount = 0;
      await new Promise(r => setTimeout(r, POLL_INTERVAL));
      continue;
    }

    if (expectedSymbol) {
      // Review fix (Fable, 2026-07-15): EXACT short-symbol match, not substring.
      // Micro contracts CONTAIN their e-minis — "CME_MINI:MNQ1!".includes("NQ1!")
      // and "COMEX:MGC1!".includes("GC1!") are both true, and these are exactly
      // Ryan's instrument pairs (NQ/MNQ, GC/MGC). A failed micro→mini switch
      // would pass the gate and let batch label wrong-symbol bars. Mirror
      // quote_get's G1 matcher (compare the segment after ':').
      const want = expectedSymbol.toUpperCase().split(':').pop();
      const active = String(state.symbol || '').toUpperCase();
      const activeShort = active.split(':').pop();
      const extShort = String(state.ext_symbol || '').toUpperCase().split(':').pop();
      const matches = active === want || activeShort === want || extShort === want || active.endsWith(':' + want);
      if (!matches) {
        stableCount = 0;
        await new Promise(r => setTimeout(r, POLL_INTERVAL));
        continue;
      }
    }

    if (expectedTf) {
      const wantTf = String(expectedTf).toUpperCase().replace(/^1(?=[DWM]$)/, '');
      const gotTf = String(state.resolution || '').toUpperCase().replace(/^1(?=[DWM]$)/, '');
      if (wantTf !== gotTf) {
        stableCount = 0;
        await new Promise(r => setTimeout(r, POLL_INTERVAL));
        continue;
      }
    }

    // Bars must exist and be stable (same count AND same last-bar time twice).
    if (state.bar_count > 0 && state.bar_count === lastBarCount && state.last_bar_time === lastBarTime) {
      stableCount++;
    } else {
      stableCount = 0;
    }
    lastBarCount = state.bar_count;
    lastBarTime = state.last_bar_time;

    if (stableCount >= 2) return true;

    await new Promise(r => setTimeout(r, POLL_INTERVAL));
  }

  // Timeout — caller should verify (return value is honest about it)
  return false;
}
