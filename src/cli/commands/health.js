import { register } from '../router.js';
import * as core from '../../core/health.js';

register('status', {
  description: 'Check CDP connection to TradingView',
  handler: () => core.healthCheck(),
});

// 2026-08-13: this used to pass `kill_existing: !opts['no-kill']` — i.e. TRUE by
// default — which was already out of step with core's own default (core: "kill_existing
// now defaults FALSE, was true"), and became a hard break once core started REFUSING
// kill_existing against a healthy CDP-enabled instance: `tv launch`, the most common
// invocation, would have thrown instead of reusing the running app. Both flags are now
// opt-in and named the same as the MCP tool's.
register('launch', {
  description: 'Launch TradingView with CDP enabled',
  options: {
    port: { type: 'string', short: 'p', description: 'CDP port (default 9222)' },
    'kill-existing': { type: 'boolean', description: 'Force-kill a TradingView that is BLOCKING the debug port, then relaunch (portless instances only)' },
    restart: { type: 'boolean', description: 'Force-kill and relaunch even a healthy CDP-enabled instance. DESTRUCTIVE: unsaved chart/layout/Pine-editor state is lost and all tab bindings go stale' },
  },
  handler: (opts) => core.launch({
    port: opts.port ? Number(opts.port) : undefined,
    kill_existing: opts['kill-existing'] === true,
    restart: opts.restart === true,
  }),
});
