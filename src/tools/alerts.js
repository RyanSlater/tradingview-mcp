import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/alerts.js';

export function registerAlertTools(server) {
  server.tool('alert_create', 'Create a price alert via the TradingView alert dialog. The condition is APPLIED to the dialog\'s condition dropdown (result reports condition_applied); if it cannot be applied the dialog is cancelled and NO alert is created. Omit condition to accept the dialog default.', {
    condition: z.string().optional().describe('Alert condition: crossing, crossing_up, crossing_down, greater_than, less_than — or the exact label text the dialog shows. Omit for the dialog default.'),
    price: z.coerce.number().describe('Price level for the alert'),
    message: z.string().optional().describe('Alert message'),
  }, async ({ condition, price, message }) => {
    try { return jsonResult(await core.create({ condition, price, message })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('alert_list', 'List active alerts', {}, async () => {
    try { return jsonResult(await core.list()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('alert_delete', 'Delete alerts by id (from alert_list) via TradingView\'s pricealerts API, VERIFIED by re-listing — ids still present after the call are reported as failures. delete_all=true deletes every alert (use with extreme care).', {
    alert_ids: z.array(z.coerce.number()).optional().describe('Alert ids to delete (from alert_list)'),
    delete_all: z.boolean().optional().describe('Delete ALL alerts (z.boolean, not coerced: the string "false" must NOT flip to true on a deletion-intent flag)'),
  }, async ({ alert_ids, delete_all }) => {
    try { return jsonResult(await core.deleteAlerts({ alert_ids, delete_all })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
