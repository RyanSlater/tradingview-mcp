import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/health.js';
import { captureBuildInfo } from '../build-info.js';

function serverBuildFields() {
  const b = captureBuildInfo();
  return { server_build: b.build, server_started: b.started };
}

export function registerHealthTools(server) {
  server.tool('tv_health_check', 'Check CDP connection to TradingView and return current chart state. Also reports server_build/server_started — the git build this server process loaded at spawn (a long-lived process does NOT pick up repo updates until restarted).', {}, async () => {
    try { return jsonResult(await core.healthCheck()); }
    catch (err) { return jsonResult({ success: false, ...serverBuildFields(), error: err.message, hint: 'TradingView is not running with CDP enabled. Use the tv_launch tool to start it automatically.' }, true); }
  });

  server.tool('tv_discover', 'Report which known TradingView API paths are available and their methods', {}, async () => {
    try { return jsonResult(await core.discover()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('tv_ui_state', 'Get current UI state: which panels are open, what buttons are visible/enabled/disabled', {}, async () => {
    try { return jsonResult(await core.uiState()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('tv_launch', 'Launch TradingView Desktop with Chrome DevTools Protocol (remote debugging) enabled. Auto-detects install location on Mac, Windows (incl. Microsoft Store/MSIX installs), and Linux. If TradingView is already running WITH CDP it is reused; if running WITHOUT CDP the tool REFUSES (launching over a running instance cannot enable the port) unless kill_existing=true.', {
    port: z.coerce.number().optional().describe('CDP port (default 9222)'),
    kill_existing: z.boolean().optional().describe('Force-kill a running TradingView and relaunch (default false). Applies ONLY when TradingView is running WITHOUT CDP — an instance already answering on the CDP port is always reused as-is and never killed, even if this is true. A running non-CDP instance is otherwise refused, to protect unsaved work.'),
  }, async ({ port, kill_existing }) => {
    try { return jsonResult(await core.launch({ port, kill_existing })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
