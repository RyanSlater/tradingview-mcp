import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/chart.js';

export function registerChartTools(server) {
  server.tool('chart_get_state', 'Get current chart state (symbol, timeframe, chart type, indicators)', {}, async () => {
    try { return jsonResult(await core.getState()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('chart_set_symbol', 'Change the chart symbol', {
    symbol: z.string().describe('Symbol to set (e.g., BTCUSD, AAPL, ES1!, NYMEX:CL1!)'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ symbol, expect_layout }) => {
    try { return jsonResult(await core.setSymbol({ symbol, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('chart_set_timeframe', 'Change the chart timeframe/resolution', {
    timeframe: z.string().describe('Timeframe (e.g., 1, 5, 15, 60, D, W, M)'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ timeframe, expect_layout }) => {
    try { return jsonResult(await core.setTimeframe({ timeframe, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('chart_set_type', 'Change chart type', {
    chart_type: z.string().describe('Chart type: Bars(0), Candles(1), Line(2), Area(3), Renko(4), Kagi(5), PointAndFigure(6), LineBreak(7), HeikinAshi(8), HollowCandles(9) — pass name or number'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ chart_type, expect_layout }) => {
    try { return jsonResult(await core.setType({ chart_type, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('chart_manage_indicator', 'Add or remove an indicator/study on the chart. Built-in studies are added by full name via createStudy; a saved USER Pine script is added through the Indicators dialog when its exact name (or a unique substring) matches — the result then reports method="user_script_dialog" plus the new entity_id.', {
    action: z.enum(['add', 'remove']).describe('Action: add or remove'),
    indicator: z.string().describe('For built-ins, the FULL name: "Relative Strength Index", "MACD", "Bollinger Bands", "Moving Average Exponential" (short names like RSI/EMA do NOT work). For a saved user Pine script, pass its exact saved name (a unique substring also resolves).'),
    entity_id: z.string().optional().describe('Entity ID to remove (from chart_get_state). Required for remove.'),
    inputs: z.string().optional().describe('JSON string of input overrides for the indicator (e.g., \'{"length": 20}\')'),
    settle_timeout_ms: z.coerce.number().optional().describe('How long to wait for an added USER script to appear on the chart, in ms (default 30000). Compile time scales with source size — a ~90KB Pine script needed well over the old 5s window, and the tool reported failure for a study that had actually landed. On timeout the result is step_failed="study_pending" (the row WAS clicked) — check chart_get_state before retrying, or a retry double-adds.'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ action, indicator, entity_id, inputs, settle_timeout_ms, expect_layout }) => {
    try { return jsonResult(await core.manageIndicator({ action, indicator, entity_id, inputs, settle_timeout_ms, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('chart_get_visible_range', 'Get the visible date range (unix timestamps) and bars range on the chart', {}, async () => {
    try { return jsonResult(await core.getVisibleRange()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('chart_set_visible_range', 'Zoom the chart to a specific date range (unix timestamps)', {
    from: z.coerce.number().describe('Start of range (unix timestamp in seconds)'),
    to: z.coerce.number().describe('End of range (unix timestamp in seconds)'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ from, to, expect_layout }) => {
    try { return jsonResult(await core.setVisibleRange({ from, to, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('chart_scroll_to_date', 'Jump the chart view to center on a specific date', {
    date: z.string().describe('ISO date string (e.g., "2024-01-15") or unix timestamp as a string'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ date, expect_layout }) => {
    try { return jsonResult(await core.scrollToDate({ date, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('symbol_info', 'Get detailed metadata about the current symbol (name, exchange, type, description)', {}, async () => {
    try { return jsonResult(await core.symbolInfo()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('symbol_search', 'Search for symbols by name or keyword', {
    query: z.string().describe('Search query (e.g., "AAPL", "crude oil", "ES")'),
    type: z.string().optional().describe('Filter by type (e.g., "stock", "futures", "crypto", "forex")'),
  }, async ({ query, type }) => {
    try { return jsonResult(await core.symbolSearch({ query, type })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
