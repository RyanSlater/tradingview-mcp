import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/pane.js';

export function registerPaneTools(server) {
  server.tool('pane_list', 'List all chart panes in the current layout with their symbols and active state', {}, async () => {
    try { return jsonResult(await core.list()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pane_set_layout', 'Change the chart grid layout (e.g., single, 2x2, 2h, 3v)', {
    layout: z.string().describe('Layout code: s (single), 2h, 2v, 2-1, 1-2, 3h, 3v, 4 (2x2), 6, 8. Also accepts: single, 2x1, 1x2, 2x2, quad'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ layout, expect_layout }) => {
    try { return jsonResult(await core.setLayout({ layout, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('pane_focus', 'Focus a specific chart pane by index (0-based)', {
    index: z.coerce.number().describe('Pane index (0-based, from pane_list)'),
  }, async ({ index }) => {
    try { return jsonResult(await core.focus({ index })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('pane_set_symbol', 'Set the symbol on a specific pane by index', {
    index: z.coerce.number().describe('Pane index (0-based)'),
    symbol: z.string().describe('Symbol to set (e.g., NQ1!, ES1!, AAPL)'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ index, symbol, expect_layout }) => {
    try { return jsonResult(await core.setSymbol({ index, symbol, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });
}
