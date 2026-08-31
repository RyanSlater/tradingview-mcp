import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/alerts.js';

export function registerAlertTools(server) {
  server.tool('alert_create', 'Create an alert. PRICE alert: pass `price` (+ optional `condition`). INDICATOR-CONDITION alert: pass `indicator` — the study must already be on the ACTIVE chart, and the dialog lists it by SHORTTITLE + version ("InsideNite v1.0"), which this tool matches from a name, a shorttitle, or the versioned label. The script\'s alertcondition auto-fills when it defines exactly one; name it with `study_condition` when it defines several. `trigger` overrides the dialog default "Only Once", which is a ONE-SHOT that deactivates after the first fire — a standing alert needs once_per_bar_close. Every step FAILS SAFE: anything it cannot do cancels the dialog and creates NO alert, reporting what it saw. The indicator path is NOT yet live-verified (added 2026-08-31 with the tradingview MCP server down) — check the created alert with alert_list.', {
    condition: z.string().optional().describe('Price-alert condition: crossing, crossing_up, crossing_down, greater_than, less_than — or the exact label text the dialog shows. Omit for the dialog default.'),
    price: z.coerce.number().optional().describe('Price level. REQUIRED for a price alert; optional (and usually omitted) for an indicator-condition alert, which often has no price field. When supplied, the value is read back from the form and a mismatch cancels the dialog.'),
    indicator: z.string().optional().describe('Study/indicator to alert on — selects it in the dialog\'s FIRST (SOURCE) dropdown. Pass the script name, its shorttitle, or the versioned label the dialog shows. The study must already be on the ACTIVE chart (add it with chart_manage_indicator). An ambiguous match REFUSES and lists the candidates rather than guessing.'),
    study_condition: z.string().optional().describe('Which of the indicator\'s alertconditions to use, when the script defines more than one. Omit when it defines exactly one — TradingView auto-fills it.'),
    trigger: z.string().optional().describe('Trigger frequency: once (= "Only Once", the dialog DEFAULT and a ONE-SHOT), once_per_bar, once_per_bar_close, once_per_minute, every_time — or the exact dialog label. A standing daily alert needs once_per_bar_close.'),
    message: z.string().optional().describe('Alert message'),
  }, async ({ condition, price, indicator, study_condition, trigger, message }) => {
    try { return jsonResult(await core.create({ condition, price, indicator, study_condition, trigger, message })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('alert_list', 'List active alerts', {}, async () => {
    try { return jsonResult(await core.list()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('alert_delete', 'Delete alerts by id (from alert_list) or ALL alerts. Verified by re-listing: an id still present after the call is reported as a failure, never as a silent success.', {
    alert_ids: z.array(z.coerce.number()).optional().describe('Alert ids to delete (from alert_list)'),
    delete_all: z.boolean().optional().describe('Delete ALL alerts (z.boolean, not coerced: the string "false" must NOT flip to true on a deletion-intent flag)'),
  }, async ({ alert_ids, delete_all }) => {
    try { return jsonResult(await core.deleteAlerts({ alert_ids, delete_all })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
