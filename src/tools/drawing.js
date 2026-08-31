import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/drawing.js';

export function registerDrawingTools(server) {
  server.tool('draw_shape', 'Draw a shape/line on the chart. For horizontal_line, point.time may be omitted (price-only — the tool fills in the last bar time).', {
    shape: z.string().describe('Shape type: horizontal_line, vertical_line, trend_line, rectangle, text'),
    point: z.object({ time: z.coerce.number().optional(), price: z.coerce.number() }).describe('{ time: unix_timestamp (optional for horizontal_line), price: number }'),
    point2: z.object({ time: z.coerce.number(), price: z.coerce.number() }).optional().describe('Second point for two-point shapes (trend_line, rectangle)'),
    overrides: z.string().optional().describe('JSON string of style overrides (e.g., \'{"linecolor": "#ff0000", "linewidth": 2}\')'),
    text: z.string().optional().describe('Text content for text shapes'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ shape, point, point2, overrides, text, expect_layout }) => {
    try { return jsonResult(await core.drawShape({ shape, point, point2, overrides, text, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('draw_list', 'List all shapes/drawings on the chart', {}, async () => {
    try { return jsonResult(await core.listDrawings()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('draw_clear', 'Remove all drawings from the chart', {
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ expect_layout } = {}) => {
    try { return jsonResult(await core.clearAll({ expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('draw_remove_one', 'Remove a specific drawing by entity ID', {
    entity_id: z.string().describe('Entity ID of the drawing to remove (from draw_list)'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ entity_id, expect_layout }) => {
    try { return jsonResult(await core.removeOne({ entity_id, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('draw_get_properties', 'Get properties and points of a specific drawing', {
    entity_id: z.string().describe('Entity ID of the drawing (from draw_list)'),
  }, async ({ entity_id }) => {
    try { return jsonResult(await core.getProperties({ entity_id })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
