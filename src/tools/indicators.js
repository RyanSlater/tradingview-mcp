import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/indicators.js';

export function registerIndicatorTools(server) {
  server.tool('indicator_set_inputs', 'Change indicator/study input values (e.g., length, source, period)', {
    entity_id: z.string().describe('Entity ID of the study (from chart_get_state)'),
    inputs: z.string().describe('JSON string of input overrides, e.g. \'{"length": 50, "source": "close"}\'. Keys are input IDs, values are the new values.'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ entity_id, inputs, expect_layout }) => {
    try { return jsonResult(await core.setInputs({ entity_id, inputs, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });

  server.tool('indicator_toggle_visibility', 'Show or hide an indicator/study on the chart', {
    entity_id: z.string().describe('Entity ID of the study (from chart_get_state)'),
    visible: z.coerce.boolean().describe('true to show, false to hide'),
    expect_layout: z.string().optional().describe('Optional layout PIN. The slug (e.g. "aYDzKK7A"), numeric id, name, or /chart/<slug>/ URL of the layout this call is meant to act on. Supplied, the tool REFUSES if the live layout is not that one, or if the live layout identity cannot be read at all. Regardless of this input, the tool always refuses when the URL slug and the in-page TradingViewApi.layoutId() DISAGREE (stale layout identity after createNewLayout - the state that silently overwrote a live saved layout on 2026-08-11). Every result carries a layout_guard record.'),
  }, async ({ entity_id, visible, expect_layout }) => {
    try { return jsonResult(await core.toggleVisibility({ entity_id, visible, expect_layout })); }
    catch (err) { return jsonResult({ success: false, error: err.message, ...(err.layout_guard ? { layout_guard: err.layout_guard } : {}) }, true); }
  });
}
