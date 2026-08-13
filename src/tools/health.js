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

  server.tool('tv_launch', 'Launch TradingView Desktop with Chrome DevTools Protocol (remote debugging) enabled. Auto-detects install location on Mac, Windows (incl. Microsoft Store/MSIX installs), and Linux. If TradingView is already running WITH CDP it is reused; if running WITHOUT CDP the tool REFUSES (launching over a running instance cannot enable the port) unless kill_existing=true. To RESTART a healthy CDP-enabled instance (e.g. to clear a wedged Indicators dialog), pass restart=true — kill_existing does not do that and now says so instead of silently no-opping.', {
    port: z.coerce.number().optional().describe('CDP port (default 9222)'),
    kill_existing: z.boolean().optional().describe('Force-kill a running TradingView that is BLOCKING the debug port, then relaunch (default false). Applies only when TradingView is running WITHOUT CDP. If CDP is already answering, this flag has nothing to do and the call now REFUSES with an explanation rather than returning a silent no-op success — use restart=true for that case.'),
    restart: z.boolean().optional().describe('Force-kill TradingView and relaunch it EVEN IF it is healthy and already CDP-enabled (default false). This is the supported restart path; TradingView Desktop ignores WM_CLOSE, so force-kill is the only route. DESTRUCTIVE: unsaved chart/layout/Pine-editor state is lost and every existing tab binding goes stale (re-bind with tab_list + tab_bind/tab_switch afterwards). If both restart and kill_existing are passed, restart governs and kill_existing is ignored.'),
  }, async ({ port, kill_existing, restart }) => {
    try { return jsonResult(await core.launch({ port, kill_existing, restart })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
