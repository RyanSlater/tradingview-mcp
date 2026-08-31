/**
 * Core batch execution logic.
 */
import { evaluate, getClient, getChartApi, getChartCollection } from '../connection.js';
import { waitForChartReady } from '../wait.js';
import { getOhlcv } from './data.js';
import { resolveScreenshotPath, safeSegment, SCREENSHOT_DIR } from './capture.js';
import { writeFileSync, mkdirSync } from 'fs';

export async function batchRun({ symbols, timeframes, action, delay_ms, ohlcv_count }) {
  const tfs = timeframes && timeframes.length > 0 ? timeframes : [null];
  const delay = delay_ms || 2000;
  const results = [];

  let colPath, apiPath;
  try { colPath = await getChartCollection(); } catch {}
  try { apiPath = await getChartApi(); } catch {}

  for (const symbol of symbols) {
    for (const tf of tfs) {
      const combo = { symbol, timeframe: tf };
      try {
        // CWE-94 (found 2026-08-31 by the Tier-2 review chain over the CWE-22
        // batch; PRE-EXISTING, not introduced by it). `symbol` and `tf` are
        // caller-supplied batch_run inputs and were interpolated UNESCAPED into
        // a JS string literal handed to CDP Runtime.evaluate — a symbol of
        // `x'); fetch(...); //` closed the literal and ran arbitrary code in the
        // TradingView renderer. Every sibling call site escapes (chart.js
        // setSymbol/setTimeframe, manageIndicator); this one never did.
        // JSON.stringify is used rather than the siblings' .replace(/'/g, ...)
        // because it escapes backslashes and line terminators too.
        const symbolLit = JSON.stringify(String(symbol));
        if (colPath) await evaluate(`${colPath}.setSymbol(${symbolLit})`);
        else if (apiPath) await evaluate(`${apiPath}.setSymbol(${symbolLit})`);

        if (tf) {
          const tfLit = JSON.stringify(String(tf));
          if (colPath) await evaluate(`${colPath}.setResolution(${tfLit})`);
          else if (apiPath) await evaluate(`${apiPath}.setResolution(${tfLit})`);
        }

        // Review fix (Fable, 2026-07-15): CHECK the readiness result. D6 made
        // waitForChartReady return an honest false on timeout/not-ready; batch
        // ignored it and would extract the PREVIOUS symbol's data labelled as
        // the requested one (the mislabeling class G1 fixed elsewhere).
        const ready = await waitForChartReady(symbol, tf);
        if (!ready) {
          results.push({ ...combo, success: false, error: `chart did not become ready for ${symbol}${tf ? ' @ ' + tf : ''} (symbol switch failed or timed out) — skipped to avoid returning the previous symbol's data mislabeled.` });
          continue;
        }
        await new Promise(r => setTimeout(r, delay));

        let actionResult;
        if (action === 'screenshot') {
          mkdirSync(SCREENSHOT_DIR, { recursive: true });
          const client = await getClient();
          const { data } = await client.Page.captureScreenshot({ format: 'png' });
          const ts = new Date().toISOString().replace(/[:.]/g, '-');
          // CWE-22 (2026-08-31): `symbol` and `tf` are caller-supplied and were
          // interpolated straight into the path — the same escape fixed in
          // core/capture.js, one level down. Both components are reduced to
          // inert single segments and the result is containment-checked.
          const { file_path: filePath } = resolveScreenshotPath({
            filename: `batch_${safeSegment(symbol, 'symbol')}_${safeSegment(tf || 'default', 'default')}_${ts}`,
            dir: SCREENSHOT_DIR,
          });
          writeFileSync(filePath, Buffer.from(data, 'base64'));
          actionResult = { file_path: filePath };
        } else if (action === 'get_ohlcv') {
          // D4 fix (2026-07-15): batch used exportData() while the standalone
          // data_get_ohlcv reads bars.valueAt() — two non-equivalent surfaces
          // under one name. Batch now calls the SAME core extraction.
          const limit = Math.min(ohlcv_count || 100, 500);
          const r = await getOhlcv({ count: limit });
          actionResult = {
            bar_count: r.bar_count,
            last_bar: r.bars[r.bars.length - 1] || null,
            total_available: r.total_available,
            warning: r.warning,
            source: 'direct_bars (same surface as data_get_ohlcv)',
          };
        } else if (action === 'get_strategy_results') {
          await new Promise(r => setTimeout(r, 1000));
          actionResult = await evaluate(`
            (function() {
              var metrics = {};
              var panel = document.querySelector('[data-name="backtesting"]') || document.querySelector('[class*="strategyReport"]');
              if (!panel) return { error: 'Strategy Tester not found' };
              var items = panel.querySelectorAll('[class*="reportItem"], [class*="metric"]');
              items.forEach(function(item) {
                var label = item.querySelector('[class*="label"]');
                var value = item.querySelector('[class*="value"]');
                if (label && value) metrics[label.textContent.trim()] = value.textContent.trim();
              });
              return { metric_count: Object.keys(metrics).length, metrics: metrics };
            })()
          `);
        } else {
          actionResult = { error: 'Unknown action or API not available: ' + action };
        }
        results.push({ ...combo, success: true, result: actionResult });
      } catch (err) {
        results.push({ ...combo, success: false, error: err.message });
      }
    }
  }

  const successCount = results.filter(r => r.success).length;
  return { success: true, total_iterations: results.length, successful: successCount, failed: results.length - successCount, results };
}
