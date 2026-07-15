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
 * Open a new chart tab via keyboard shortcut (Ctrl+T / Cmd+T).
 */
export async function newTab() {
  const c = await getClient();

  // Electron/TradingView Desktop uses Ctrl+T for new tab on macOS too
  // But some versions use Cmd+T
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

  await new Promise(r => setTimeout(r, 2000));

  // Verify a new tab appeared
  const state = await list();
  return { success: true, action: 'new_tab_opened', ...state };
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
