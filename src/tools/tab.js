import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/tab.js';

export function registerTabTools(server) {
  server.tool('tab_list', 'List all open TradingView chart tabs', {}, async () => {
    try { return jsonResult(await core.list()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('tab_new', 'Open a new chart tab', {}, async () => {
    try { return jsonResult(await core.newTab()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('tab_close', 'Close the current chart tab', {}, async () => {
    try { return jsonResult(await core.closeTab()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('tab_switch', 'Switch to a chart tab by index: fronts it AND re-points the CDP binding to it (verified from inside the new binding). All subsequent tools act on this tab.', {
    index: z.coerce.number().describe('Tab index (0-based, from tab_list)'),
  }, async ({ index }) => {
    try { return jsonResult(await core.switchTab({ index })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('tab_bind', 'Bind the CDP connection to a specific tab WITHOUT fronting it — all subsequent tools act on the bound tab (sticky across reconnects until it closes or another bind/switch). Identify the tab by index, chart_id, or raw CDP target id.', {
    index: z.coerce.number().optional().describe('Tab index (0-based, from tab_list)'),
    chart_id: z.string().optional().describe('Chart id from the tab URL (tab_list reports it)'),
    target_id: z.string().optional().describe('Raw CDP target id (tab_list reports it as id)'),
  }, async ({ index, chart_id, target_id }) => {
    try { return jsonResult(await core.bindTab({ index, chart_id, target_id })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
