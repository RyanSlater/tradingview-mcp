import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/data.js';

export function registerDataTools(server) {
  server.tool('data_get_ohlcv', 'Get OHLCV bar data from the chart. Use summary=true for compact stats instead of all bars (saves context).', {
    count: z.coerce.number().optional().describe('Number of bars to retrieve (max 500, default 100)'),
    summary: z.coerce.boolean().optional().describe('Return summary stats (high, low, open, close, avg volume, range) instead of all bars — much smaller output'),
  }, async ({ count, summary }) => {
    try { return jsonResult(await core.getOhlcv({ count, summary })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('data_get_indicator', 'Get indicator/study info and input values', {
    entity_id: z.string().describe('Study entity ID (from chart_get_state)'),
  }, async ({ entity_id }) => {
    try { return jsonResult(await core.getIndicator({ entity_id })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('data_get_strategy_results', 'Get strategy performance metrics from Strategy Tester', {}, async () => {
    try { return jsonResult(await core.getStrategyResults()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('data_get_trades', 'Get trade list from Strategy Tester', {
    max_trades: z.coerce.number().optional().describe('Maximum trades to return'),
  }, async ({ max_trades }) => {
    try { return jsonResult(await core.getTrades({ max_trades })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('data_get_equity', 'Get equity curve data from Strategy Tester', {}, async () => {
    try { return jsonResult(await core.getEquity()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('quote_get', 'Get real-time quote data from the ACTIVE chart (price, OHLC, volume). There is no per-symbol API: passing symbol only VERIFIES it matches the active chart — a mismatch is an error (the tool used to silently mislabel the active chart\'s data as the requested symbol).', {
    symbol: z.string().optional().describe('Expected symbol — errors if it does not match the active chart (omit to quote whatever is active)'),
  }, async ({ symbol }) => {
    try { return jsonResult(await core.getQuote({ symbol })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('depth_get', 'Get order book / DOM (Depth of Market) data from the chart', {}, async () => {
    try { return jsonResult(await core.getDepth()); }
    catch (err) { return jsonResult({ success: false, error: err.message, hint: 'Open the DOM panel in TradingView before using this tool.' }, true); }
  });

  const STUDY_FILTER_DESC = 'Match study name, case-INsensitive substring (e.g., "profiler" matches "Volume Profiler"). Omit for all.';
  const EXACT_FILTER_DESC = 'Require the study name to equal study_filter exactly (case-insensitive) instead of substring matching (default false)';

  server.tool('data_get_pine_lines', 'Read price levels drawn by Pine Script indicators (line.new) — BOTH xloc.bar_index and xloc.bar_time drawings. Returns deduplicated horizontal levels per study (verbose adds every line with real time coordinates).', {
    study_filter: z.string().optional().describe(STUDY_FILTER_DESC),
    exact_filter: z.boolean().optional().describe(EXACT_FILTER_DESC),
    verbose: z.coerce.boolean().optional().describe('Return raw line data with IDs, coordinates, times, colors (default false — returns only unique price levels)'),
  }, async ({ study_filter, exact_filter, verbose }) => {
    try { return jsonResult(await core.getPineLines({ study_filter, exact_filter, verbose })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('data_get_pine_labels', 'Read text labels drawn by Pine Script indicators (label.new) — BOTH xloc.bar_index and xloc.bar_time drawings. Returns text + price + time per label.', {
    study_filter: z.string().optional().describe(STUDY_FILTER_DESC),
    exact_filter: z.boolean().optional().describe(EXACT_FILTER_DESC),
    max_labels: z.coerce.number().optional().describe('Max labels per study (default 50). Set higher if you need all.'),
    verbose: z.coerce.boolean().optional().describe('Return raw label data with IDs, colors, positions (default false — returns text + price + time)'),
  }, async ({ study_filter, exact_filter, max_labels, verbose }) => {
    try { return jsonResult(await core.getPineLabels({ study_filter, exact_filter, max_labels, verbose })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('data_get_pine_tables', 'Read table data drawn by Pine Script indicators (table.new). Returns formatted text rows per table.', {
    study_filter: z.string().optional().describe(STUDY_FILTER_DESC),
    exact_filter: z.boolean().optional().describe(EXACT_FILTER_DESC),
  }, async ({ study_filter, exact_filter }) => {
    try { return jsonResult(await core.getPineTables({ study_filter, exact_filter })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('data_get_pine_boxes', 'Read box/zone boundaries drawn by Pine Script indicators (box.new) — BOTH xloc.bar_index and xloc.bar_time drawings. Returns deduplicated {high, low} price zones (verbose adds times and text).', {
    study_filter: z.string().optional().describe(STUDY_FILTER_DESC),
    exact_filter: z.boolean().optional().describe(EXACT_FILTER_DESC),
    verbose: z.coerce.boolean().optional().describe('Return all boxes with IDs, coordinates, times, text (default false — returns unique price zones)'),
  }, async ({ study_filter, exact_filter, verbose }) => {
    try { return jsonResult(await core.getPineBoxes({ study_filter, exact_filter, verbose })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('data_get_study_values', 'Get current indicator values from the data window for all visible studies (RSI, MACD, Bollinger Bands, EMAs, custom indicators with plot()).', {}, async () => {
    try { return jsonResult(await core.getStudyValues()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
