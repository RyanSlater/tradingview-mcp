/**
 * Core tab management logic.
 * Controls TradingView Desktop tabs via CDP and Electron keyboard shortcuts.
 */
import { getClient, evaluate, connectTo } from '../connection.js';

const CDP_HOST = 'localhost';
const CDP_PORT = 9222;

/**
 * List all open chart tabs (CDP page targets).
 */
export async function list() {
  const resp = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/list`);
  const targets = await resp.json();

  const tabs = targets
    .filter(t => t.type === 'page' && /tradingview\.com\/chart/i.test(t.url))
    .map((t, i) => ({
      index: i,
      id: t.id,
      title: t.title.replace(/^Live stock.*charts on /, ''),
      url: t.url,
      chart_id: t.url.match(/\/chart\/([^/?]+)/)?.[1] || null,
    }));

  return { success: true, tab_count: tabs.length, tabs };
}

/**
 * Open a new chart tab. Route 1: the Ctrl+T / Cmd+T accelerator. Route 2
 * (fallback): in-page window.open with the CURRENT page's full chart-slug
 * URL — bare chart URLs are popup-blocked on TV Desktop, full slugs open
 * (2026-07-22 tab-restore-via-window-open finding).
 *
 * Creation is VERIFIED by CDP target-id diff. This function previously
 * returned success unconditionally after a 2s sleep; on long-uptime TV the
 * accelerator is silently swallowed and the tool false-succeeded (OQ-4 of
 * the 2026-08-01 OBPB backtest run — blocked every fenced-harvest session).
 * Known-dead routes, do not re-add: CDP `PUT /json/new` (HTTP 500 on TV
 * Desktop), `Target.createTarget` ("Not supported"), window.open with a
 * bare chart URL (blocked).
 */
export async function newTab() {
  const before = await list();
  const beforeIds = new Set(before.tabs.map(t => t.id));

  const findNew = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 500));
      const now = await list();
      const fresh = now.tabs.filter(t => !beforeIds.has(t.id));
      if (fresh.length) return { state: now, fresh };
    }
    return null;
  };

  const c = await getClient();
  const isMac = process.platform === 'darwin';
  const mod = isMac ? 4 : 2; // 4 = meta (Cmd), 2 = ctrl
  await c.Input.dispatchKeyEvent({
    type: 'keyDown',
    modifiers: mod,
    key: 't',
    code: 'KeyT',
    windowsVirtualKeyCode: 84,
  });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 't', code: 'KeyT' });

  const DEAD_ROUTES_NOTE = 'Known-dead routes (do not retry): CDP /json/new (HTTP 500), Target.createTarget (unsupported), window.open with a bare chart URL (blocked). Restarting TradingView via tv_launch has restored the accelerator route in the past.';
  const fail = (routeErrors) => ({
    success: false,
    action: 'new_tab_failed',
    route_errors: routeErrors,
    tab_count: before.tab_count,
    note: DEAD_ROUTES_NOTE,
  });

  let hit = await findNew(4000);
  let route = 'accelerator_ctrl_t';
  const accErr = 'no new CDP target within the ~4s poll window';

  if (!hit) {
    let href = null;
    try {
      href = await evaluate('window.location.href');
    } catch (e) {
      return fail({ accelerator_ctrl_t: accErr, window_open_full_slug: `href read threw: ${e.message}` });
    }
    const slug = (href || '').match(/\/chart\/([^/?]+)/)?.[1];
    if (!slug) {
      return fail({ accelerator_ctrl_t: accErr, window_open_full_slug: 'skipped — current page has no /chart/<slug>/ URL to reuse' });
    }
    try {
      await evaluate(`window.open('https://www.tradingview.com/chart/${slug}/', '_blank')`);
      hit = await findNew(6000);
    } catch (e) {
      return fail({ accelerator_ctrl_t: accErr, window_open_full_slug: `window.open threw: ${e.message}` });
    }
    route = 'window_open_full_slug';
  }

  if (!hit) {
    return fail({
      accelerator_ctrl_t: accErr,
      window_open_full_slug: 'no new CDP target within the ~6s poll window',
    });
  }

  return {
    success: true,
    action: 'new_tab_opened',
    route,
    new_tab: hit.fresh[0],
    ...(hit.fresh.length > 1 ? { additional_new_tabs: hit.fresh.slice(1), note: 'More than one new target appeared (slow accelerator + fallback both landed); new_tab is the first by target-diff.' } : {}),
    verified: true,
    ...hit.state,
  };
}

/**
 * Close the current tab via keyboard shortcut (Ctrl+W / Cmd+W).
 */
export async function closeTab() {
  const before = await list();
  if (before.tab_count <= 1) {
    throw new Error('Cannot close the last tab. Use tv_launch to restart TradingView instead.');
  }

  const c = await getClient();
  const isMac = process.platform === 'darwin';
  const mod = isMac ? 4 : 2;

  await c.Input.dispatchKeyEvent({
    type: 'keyDown',
    modifiers: mod,
    key: 'w',
    code: 'KeyW',
    windowsVirtualKeyCode: 87,
  });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'w', code: 'KeyW' });

  await new Promise(r => setTimeout(r, 1000));

  const after = await list();
  return { success: true, action: 'tab_closed', tabs_before: before.tab_count, tabs_after: after.tab_count };
}

/** Re-point the CDP client to a target and PROVE it by reading the page's own
 *  location from inside the new binding. */
async function bindAndVerify(target) {
  await connectTo(target.id);
  const href = await evaluate('window.location.href');
  const chartIdInPage = (href || '').match(/\/chart\/([^/?]+)/)?.[1] || null;
  const verified = target.chart_id ? chartIdInPage === target.chart_id : href === target.url || !!href;
  return { href, chart_id_in_page: chartIdInPage, verified };
}

/**
 * Switch to a tab by index: activates it in the UI (/json/activate) AND
 * re-points the CDP WebSocket to it via connectTo(), verifying from inside
 * the new binding that the page is the expected chart. (C1 fix, 2026-07-15:
 * the old implementation only activated visually — every subsequent call
 * kept executing on the OLD tab.)
 */
export async function switchTab({ index }) {
  const tabs = await list();
  const idx = Number(index);

  if (idx >= tabs.tab_count) {
    throw new Error(`Tab index ${idx} out of range (have ${tabs.tab_count} tabs)`);
  }

  const target = tabs.tabs[idx];

  // Bring the tab to front (visual), then re-point the CDP binding (real).
  try {
    await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/activate/${target.id}`);
  } catch (e) {
    throw new Error(`Failed to activate tab ${idx}: ${e.message}`);
  }
  const bind = await bindAndVerify(target);
  return {
    success: true, action: 'switched', index: idx, tab_id: target.id, chart_id: target.chart_id,
    cdp_repointed: true, verified: bind.verified, page_url: bind.href,
  };
}

/**
 * Bind the CDP connection to a specific tab WITHOUT changing which tab is
 * visually in front (C2: the capability that was missing entirely). Accepts
 * an index (from tab_list), a chart_id, or a raw CDP target id.
 */
export async function bindTab({ index, chart_id, target_id }) {
  const tabs = await list();
  let target = null;
  if (target_id) target = tabs.tabs.find(t => t.id === target_id) || { id: target_id, chart_id: null, url: null };
  else if (chart_id) target = tabs.tabs.find(t => t.chart_id === chart_id);
  else if (index !== undefined && index !== null) target = tabs.tabs[Number(index)];
  if (!target) {
    throw new Error(`No tab matched (index=${index ?? 'n/a'}, chart_id=${chart_id ?? 'n/a'}, target_id=${target_id ?? 'n/a'}). tab_list shows ${tabs.tab_count} tabs.`);
  }
  const bind = await bindAndVerify(target);
  return {
    success: true, action: 'bound', tab_id: target.id, chart_id: target.chart_id ?? bind.chart_id_in_page,
    verified: bind.verified, page_url: bind.href,
    note: 'CDP is now bound to this tab for ALL subsequent tools (sticky across reconnects until the tab closes or another bind/switch).',
  };
}
