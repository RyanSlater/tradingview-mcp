/**
 * Core health/discovery/launch logic.
 */
import { getClient, getTargetInfo, evaluate } from '../connection.js';
import { getEditorPresentation } from './pine.js';
import { captureBuildInfo } from '../build-info.js';
import { existsSync } from 'fs';
import { execSync, spawn } from 'child_process';

export async function healthCheck() {
  await getClient();
  const target = await getTargetInfo();

  const state = await evaluate(`
    (function() {
      var result = { url: window.location.href, title: document.title };
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value();
        result.symbol = chart.symbol();
        result.resolution = chart.resolution();
        result.chartType = chart.chartType();
        result.apiAvailable = true;
      } catch(e) {
        result.symbol = 'unknown';
        result.resolution = 'unknown';
        result.chartType = null;
        result.apiAvailable = false;
        result.apiError = e.message;
      }
      return result;
    })()
  `);

  const buildInfo = captureBuildInfo();
  return {
    success: true,
    cdp_connected: true,
    server_build: buildInfo.build,
    server_started: buildInfo.started,
    target_id: target.id,
    target_url: target.url,
    target_title: target.title,
    chart_symbol: state?.symbol || 'unknown',
    chart_resolution: state?.resolution || 'unknown',
    chart_type: state?.chartType ?? null,
    api_available: state?.apiAvailable ?? false,
  };
}

export async function discover() {
  const paths = await evaluate(`
    (function() {
      var results = {};
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value();
        var methods = [];
        for (var k in chart) { if (typeof chart[k] === 'function') methods.push(k); }
        results.chartApi = { available: true, path: 'window.TradingViewApi._activeChartWidgetWV.value()', methodCount: methods.length, methods: methods.slice(0, 50) };
      } catch(e) { results.chartApi = { available: false, error: e.message }; }
      try {
        var col = window.TradingViewApi._chartWidgetCollection;
        var colMethods = [];
        for (var k in col) { if (typeof col[k] === 'function') colMethods.push(k); }
        results.chartWidgetCollection = { available: !!col, path: 'window.TradingViewApi._chartWidgetCollection', methodCount: colMethods.length, methods: colMethods.slice(0, 30) };
      } catch(e) { results.chartWidgetCollection = { available: false, error: e.message }; }
      try {
        var ws = window.ChartApiInstance;
        var wsMethods = [];
        for (var k in ws) { if (typeof ws[k] === 'function') wsMethods.push(k); }
        results.chartApiInstance = { available: !!ws, path: 'window.ChartApiInstance', methodCount: wsMethods.length, methods: wsMethods.slice(0, 30) };
      } catch(e) { results.chartApiInstance = { available: false, error: e.message }; }
      try {
        var bwb = window.TradingView && window.TradingView.bottomWidgetBar;
        var bwbMethods = [];
        if (bwb) { for (var k in bwb) { if (typeof bwb[k] === 'function') bwbMethods.push(k); } }
        results.bottomWidgetBar = { available: !!bwb, path: 'window.TradingView.bottomWidgetBar', methodCount: bwbMethods.length, methods: bwbMethods.slice(0, 20) };
      } catch(e) { results.bottomWidgetBar = { available: false, error: e.message }; }
      try {
        var replay = window.TradingViewApi._replayApi;
        results.replayApi = { available: !!replay, path: 'window.TradingViewApi._replayApi' };
      } catch(e) { results.replayApi = { available: false, error: e.message }; }
      try {
        var alerts = window.TradingViewApi._alertService;
        results.alertService = { available: !!alerts, path: 'window.TradingViewApi._alertService' };
      } catch(e) { results.alertService = { available: false, error: e.message }; }
      return results;
    })()
  `);

  const available = Object.values(paths).filter(v => v.available).length;
  const total = Object.keys(paths).length;

  return { success: true, apis_available: available, apis_total: total, apis: paths };
}

export async function uiState() {
  const state = await evaluate(`
    (function() {
      var ui = {};
      var bottom = document.querySelector('[class*="layout__area--bottom"]');
      ui.bottom_panel = { open: !!(bottom && bottom.offsetHeight > 50), height: bottom ? bottom.offsetHeight : 0 };
      var right = document.querySelector('[class*="layout__area--right"]');
      ui.right_panel = { open: !!(right && right.offsetWidth > 50), width: right ? right.offsetWidth : 0 };
      var monacoEl = document.querySelector('.monaco-editor.pine-editor-monaco');
      ui.pine_editor = { open: !!monacoEl, width: monacoEl ? monacoEl.offsetWidth : 0, height: monacoEl ? monacoEl.offsetHeight : 0 };
      // presentation (docked/overlay/hidden/closed) is merged in from
      // getEditorPresentation() by the caller — the overlay state renders the
      // docked selector 0x0, which used to read as "closed" here (A3).
      var stratPanel = document.querySelector('[data-name="backtesting"]') || document.querySelector('[class*="strategyReport"]');
      ui.strategy_tester = { open: !!(stratPanel && stratPanel.offsetParent) };
      var widgetbar = document.querySelector('[data-name="widgetbar-wrap"]');
      ui.widgetbar = { open: !!(widgetbar && widgetbar.offsetWidth > 50) };
      ui.buttons = {};
      var btns = document.querySelectorAll('button');
      var seen = {};
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.offsetParent === null || b.offsetWidth < 15) continue;
        var text = b.textContent.trim();
        var aria = b.getAttribute('aria-label') || '';
        var dn = b.getAttribute('data-name') || '';
        var label = text || aria || dn;
        if (!label || label.length > 60) continue;
        var key = label.replace(/[^a-zA-Z0-9 ]/g, '').substring(0, 40);
        if (seen[key]) continue;
        seen[key] = true;
        var rect = b.getBoundingClientRect();
        var region = 'other';
        if (rect.y < 50) region = 'top_bar';
        else if (rect.y < 90 && rect.x < 650) region = 'toolbar';
        else if (rect.x < 45) region = 'left_sidebar';
        else if (rect.x > 650 && rect.y < 100) region = 'pine_header';
        else if (rect.y > 750) region = 'bottom_bar';
        if (!ui.buttons[region]) ui.buttons[region] = [];
        ui.buttons[region].push({ label: label.substring(0, 40), disabled: b.disabled, x: Math.round(rect.x), y: Math.round(rect.y) });
      }
      ui.key_buttons = {};
      var keyLabels = {
        'add_to_chart': /add to chart/i, 'save_and_add': /save and add/i,
        'update_on_chart': /update on chart/i, 'save': /^Save(Save)?$/,
        'saved': /^Saved/, 'publish_script': /publish script/i,
        'compile_errors': /error/i, 'unsaved_version': /unsaved version/i,
      };
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.offsetParent === null) continue;
        var text = b.textContent.trim();
        for (var k in keyLabels) {
          if (keyLabels[k].test(text)) {
            ui.key_buttons[k] = { text: text.substring(0, 40), disabled: b.disabled, visible: b.offsetWidth > 0 };
          }
        }
      }
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value();
        ui.chart = { symbol: chart.symbol(), resolution: chart.resolution(), chartType: chart.chartType(), study_count: chart.getAllStudies().length };
      } catch(e) { ui.chart = { error: e.message }; }
      try {
        var replay = window.TradingViewApi._replayApi;
        function unwrap(v) { return (v && typeof v === 'object' && typeof v.value === 'function') ? v.value() : v; }
        ui.replay = { available: unwrap(replay.isReplayAvailable()), started: unwrap(replay.isReplayStarted()) };
      } catch(e) { ui.replay = { error: e.message }; }
      return ui;
    })()
  `);

  // A3: surface the editor presentation. In the overlay (pine-dialog) state
  // the docked selector is absent/0x0 and every pine_* tool used to fail
  // opaquely — now the state is named and the Monaco finder binds it.
  try {
    const pres = await getEditorPresentation();
    if (state && pres) {
      state.pine_editor = Object.assign({}, state.pine_editor, {
        presentation: pres.presentation,
        open: pres.presentation === 'docked' || pres.presentation === 'overlay',
        width: pres.width ?? state.pine_editor?.width ?? 0,
        height: pres.height ?? state.pine_editor?.height ?? 0,
      });
    }
  } catch { /* presentation is best-effort enrichment */ }

  return { success: true, ...state };
}

async function probeCdp(cdpPort) {
  try {
    const http = await import('http');
    const body = await new Promise((resolve) => {
      const req = http.get(`http://localhost:${cdpPort}/json/version`, (res) => {
        let data = '';
        res.on('data', (chunk) => data += chunk);
        res.on('end', () => resolve(data));
      });
      req.on('error', () => resolve(null));
      req.setTimeout(1500, () => { req.destroy(); resolve(null); });
    });
    return body ? JSON.parse(body) : null;
  } catch {
    return null;
  }
}

function isTvProcessRunning(platform) {
  try {
    if (platform === 'win32') {
      const out = execSync('tasklist /FI "IMAGENAME eq TradingView.exe" /NH', { timeout: 5000 }).toString();
      return /TradingView\.exe/i.test(out);
    }
    execSync('pgrep -f TradingView', { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Force-terminate every TradingView process and wait for the CDP port to be
 * released. This is the ONLY route that works: TradingView Desktop ignores
 * WM_CLOSE (verified 2026-08-13 — CloseMainWindow() left the app running and
 * the process count went 15 → 16), so there is no graceful path to attempt
 * first. Returns whether the port actually went away.
 */
async function forceKillTradingView(platform, cdpPort) {
  try {
    if (platform === 'win32') execSync('taskkill /F /IM TradingView.exe /T', { timeout: 10000 });
    else execSync('pkill -f TradingView', { timeout: 5000 });
  } catch { /* already gone, or raced to exit */ }
  // Both conditions matter, and the PORTLESS case is why. There the port was
  // never answering, so a port-only check returns on the first 500ms poll having
  // confirmed nothing at all — and relaunching over a surviving process just
  // hands off to it WITHOUT enabling the debug port, the exact trap this
  // function exists to avoid. Wait for the processes to be gone too.
  for (let i = 0; i < 15; i++) {
    await new Promise(r => setTimeout(r, 500));
    if (await probeCdp(cdpPort)) continue;
    if (!isTvProcessRunning(platform)) return { port_released: true, still_running: false };
  }
  return { port_released: !(await probeCdp(cdpPort)), still_running: isTvProcessRunning(platform) };
}

export async function launch({ port, kill_existing, restart } = {}) {
  const cdpPort = port || 9222;
  const platform = process.platform;

  // 1) CDP already answering? The running instance is usable as-is — UNLESS the
  //    caller explicitly asked for a restart.
  //
  //    2026-08-13 (defect): `kill_existing: true` was IGNORED entirely in this
  //    branch. It only ever force-killed a PORTLESS instance, so a caller asking
  //    to restart a CDP-enabled TradingView got `already_running` +
  //    "nothing launched, nothing killed" and a silent no-op — there was no
  //    supported restart path at all, and WM_CLOSE is ignored by the app. The
  //    session that hit this had to reach outside the tool and Stop-Process the
  //    tree by hand.
  //
  //    Restarting a HEALTHY instance is a different and more destructive act
  //    than clearing a portless blocker: it discards unsaved chart, layout and
  //    Pine-editor state that was working fine a moment ago. So it gets its own
  //    explicit flag rather than being folded into kill_existing, and
  //    kill_existing REFUSES here instead of pretending to have done something.
  const alive = await probeCdp(cdpPort);
  if (alive && restart !== true) {
    if (kill_existing === true) {
      throw new Error(
        `TradingView is already running WITH CDP enabled on port ${cdpPort}, so kill_existing has NOTHING to do here `
        + '— it only force-kills an instance that is blocking the debug port. Nothing was killed and nothing was launched. '
        + 'If you meant "restart TradingView" (e.g. to clear a wedged Indicators dialog or a stale render), '
        + 'call tv_launch again with restart=true: that force-kills the running instance and relaunches it with the port. '
        + 'It DISCARDS unsaved chart/layout/Pine-editor state — TradingView ignores WM_CLOSE, so there is no graceful alternative. '
        + 'If you meant "just use the running instance", drop kill_existing.'
      );
    }
    return {
      success: true, already_running: true, cdp_ready: true,
      cdp_port: cdpPort, cdp_url: `http://localhost:${cdpPort}`,
      browser: alive.Browser, user_agent: alive['User-Agent'],
      note: 'TradingView is already running with CDP enabled — reusing it (nothing launched, nothing killed). The CDP port was confirmed responding; run tv_health_check to confirm a TradingView chart target is actually present (the port alone does not prove it). Pass restart=true if you need it restarted instead.',
    };
  }

  // 1b) Explicit restart of a CDP-enabled instance.
  let restarted = false;
  if (alive && restart === true) {
    const killed = await forceKillTradingView(platform, cdpPort);
    if (!killed.port_released) {
      throw new Error(
        `restart=true: force-kill was issued but CDP port ${cdpPort} is STILL responding after ~7.5s, so TradingView did not go down. `
        + 'Nothing was relaunched — a second instance over a live one would not take the port anyway. '
        + 'Close TradingView manually and re-run tv_launch.'
      );
    }
    if (killed.still_running) {
      throw new Error(
        `restart=true: CDP port ${cdpPort} was released but TradingView processes are STILL running after ~7.5s. `
        + 'Nothing was relaunched — launching over a surviving instance hands off to it and does NOT enable the debug port. '
        + 'Close TradingView manually and re-run tv_launch.'
      );
    }
    restarted = true;
  }

  // 2) Running WITHOUT the debug port? Launching over a running instance
  //    does NOT enable the port (the new process just hands off to the
  //    existing one), so the only paths are user-closes-it or force-kill.
  //    Force-kill risks unsaved chart/layout/editor state — refuse unless
  //    explicitly told (kill_existing now defaults FALSE, was true).
  const running = !restarted && isTvProcessRunning(platform);
  if (running && kill_existing !== true && restart !== true) {
    throw new Error(
      `TradingView is already running WITHOUT remote debugging (CDP port ${cdpPort} not responding). `
      + 'Launching a second instance would NOT enable the port, so refusing to proceed. Options: '
      + '(1) close TradingView yourself (protects unsaved work), then re-run tv_launch; '
      + '(2) re-run with kill_existing=true (or restart=true) to force-kill and relaunch — unsaved chart/layout/editor state will be lost.'
    );
  }
  if (running && (kill_existing === true || restart === true)) {
    const killed = await forceKillTradingView(platform, cdpPort);
    if (killed.still_running) {
      throw new Error(
        'Force-kill was issued but TradingView processes are STILL running after ~7.5s. Nothing was relaunched: '
        + 'launching over a surviving instance hands off to it and does NOT enable the debug port. '
        + 'Close TradingView manually and re-run tv_launch.'
      );
    }
    restarted = true;
  }

  const pathMap = {
    darwin: [
      '/Applications/TradingView.app/Contents/MacOS/TradingView',
      `${process.env.HOME}/Applications/TradingView.app/Contents/MacOS/TradingView`,
    ],
    win32: [
      `${process.env.LOCALAPPDATA}\\TradingView\\TradingView.exe`,
      `${process.env.PROGRAMFILES}\\TradingView\\TradingView.exe`,
      `${process.env['PROGRAMFILES(X86)']}\\TradingView\\TradingView.exe`,
    ],
    linux: [
      '/opt/TradingView/tradingview',
      '/opt/TradingView/TradingView',
      `${process.env.HOME}/.local/share/TradingView/TradingView`,
      '/usr/bin/tradingview',
      '/snap/tradingview/current/tradingview',
    ],
  };

  let tvPath = null;
  let installKind = 'standard';
  const candidates = pathMap[platform] || pathMap.linux;
  for (const p of candidates) {
    if (p && existsSync(p)) { tvPath = p; break; }
  }

  if (!tvPath) {
    try {
      const cmd = platform === 'win32' ? 'where TradingView.exe' : 'which tradingview';
      tvPath = execSync(cmd, { timeout: 3000 }).toString().trim().split('\n')[0];
      if (tvPath && !existsSync(tvPath)) tvPath = null;
    } catch { /* ignore */ }
  }

  // Windows Store (MSIX) install: not on PATH and not under the standard
  // dirs — resolve via the package manifest. Direct-exe launch from the
  // InstallLocation with the debug flag is the proven recipe.
  if (!tvPath && platform === 'win32') {
    try {
      const loc = execSync(
        'powershell -NoProfile -Command "(Get-AppxPackage -Name \'*TradingView*\' | Select-Object -First 1).InstallLocation"',
        { timeout: 10000 }
      ).toString().trim();
      if (loc) {
        const candidate = `${loc}\\TradingView.exe`;
        if (existsSync(candidate)) { tvPath = candidate; installKind = 'msix'; }
      }
    } catch { /* no MSIX package */ }
  }

  if (!tvPath && platform === 'darwin') {
    try {
      const found = execSync('mdfind "kMDItemFSName == TradingView.app" | head -1', { timeout: 5000 }).toString().trim();
      if (found) {
        const candidate = `${found}/Contents/MacOS/TradingView`;
        if (existsSync(candidate)) tvPath = candidate;
      }
    } catch { /* ignore */ }
  }

  if (!tvPath) {
    throw new Error(`TradingView not found on ${platform}. Searched: ${candidates.join(', ')}${platform === 'win32' ? ', plus Get-AppxPackage (MSIX)' : ''}. Launch manually with: /path/to/TradingView --remote-debugging-port=${cdpPort}`);
  }

  const child = spawn(tvPath, [`--remote-debugging-port=${cdpPort}`], { detached: true, stdio: 'ignore' });
  child.unref();

  for (let i = 0; i < 15; i++) {
    await new Promise(r => setTimeout(r, 1000));
    const info = await probeCdp(cdpPort);
    if (info) {
      return {
        success: true, cdp_ready: true, platform, binary: tvPath, install_kind: installKind, pid: child.pid,
        cdp_port: cdpPort, cdp_url: `http://localhost:${cdpPort}`,
        browser: info.Browser, user_agent: info['User-Agent'],
        restarted,
        ...(restarted
          ? { note: 'A running TradingView was force-killed and relaunched. Unsaved chart/layout/Pine-editor state from the previous instance is GONE, and every CDP tab binding from before the restart is stale — call tab_list + tab_bind/tab_switch before anything else. Run pine_neutralize_buffer if session-restore resurrects a dirty Pine buffer.' }
          : {}),
      };
    }
  }

  return {
    success: true, platform, binary: tvPath, install_kind: installKind, pid: child.pid, cdp_port: cdpPort, cdp_ready: false,
    restarted,
    warning: 'TradingView launched but CDP not responding yet. It may still be loading. Try tv_health_check in a few seconds.'
      + (restarted ? ' A running instance WAS force-killed first — its unsaved state is gone and all prior tab bindings are stale.' : ''),
  };
}
