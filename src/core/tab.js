/**
 * Core tab management logic.
 * Controls TradingView Desktop tabs via CDP and Electron keyboard shortcuts.
 */
import { getClient, evaluate, connectTo, getBoundTargetId, getTargetInfo } from '../connection.js';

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
      // The slug comes from the page's OWN location, not from a caller, so this
      // was not reachable — but `[^/?]+` admits a quote, so the containment was
      // an argument rather than a property. JSON.stringify makes it a property
      // (A3 finding, 2026-08-31).
      const chartUrl = `https://www.tradingview.com/chart/${slug}/`;
      await evaluate(`window.open(${JSON.stringify(chartUrl)}, '_blank')`);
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
 * Close the CDP-bound tab, VERIFIED by target-id diff.
 *
 * This used to return `{ success: true, action: 'tab_closed' }` unconditionally
 * after a 1s sleep — it computed tabs_before and tabs_after and then never
 * compared them. Observed live 2026-08-13: `tabs_before: 8, tabs_after: 8`,
 * tab still present, reported as a success. That is the same false-success
 * defect newTab() was fixed for (OQ-4, 2026-08-01): on long-uptime TradingView
 * the Electron accelerator is silently swallowed.
 *
 * Two routes, same verification. Route 1 is the Ctrl+W / Cmd+W accelerator.
 * Route 2 is window.close() evaluated INSIDE the bound tab, which is the route
 * that worked on 2026-08-13 — and is strictly more precise than the
 * accelerator, because it names the tab by CDP target instead of relying on
 * which tab the OS happens to have fronted.
 *
 * Route 2 necessarily destroys the CDP binding (it closes the page the socket
 * is attached to). That is reported, not hidden: every subsequent tool will
 * throw "CDP binding lost" until the caller re-binds, which is the correct
 * fail-closed behavior and far safer than silently re-pointing at a tab the
 * caller never chose.
 */
export async function closeTab() {
  const before = await list();
  if (before.tab_count <= 1) {
    throw new Error('Cannot close the last tab. Use tv_launch to restart TradingView instead.');
  }

  // Which tab are we actually going to close? An explicit tab_bind/tab_switch
  // binding wins; otherwise it is whichever target the connection resolved to.
  let boundId = getBoundTargetId();
  if (!boundId) {
    try { boundId = (await getTargetInfo())?.id ?? null; } catch { boundId = null; }
  }
  const boundTab = before.tabs.find(t => t.id === boundId) || null;

  const findGone = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 400));
      let now;
      try { now = await list(); } catch { continue; }
      const gone = before.tabs.filter(t => !now.tabs.some(n => n.id === t.id));
      if (gone.length) return { state: now, gone };
    }
    return null;
  };

  const routeErrors = {};
  let hit = null;
  let route = null;
  let bindingLost = false;

  // ROUTE ORDER MATTERS (review 2026-08-13, A3-C4). window.close() goes FIRST
  // because it is the PRECISE route: it names the tab by CDP target. The Ctrl+W
  // accelerator acts on whichever tab the OS has fronted, and bound != fronted is
  // a fully supported state here — `tab_bind` exists specifically to re-point CDP
  // WITHOUT fronting a tab. Trying the accelerator first therefore risked closing
  // a tab the caller never named and reporting success for it.
  if (boundTab) {
    // window.close() closes the page this evaluation runs in, so the socket dies
    // mid-call. A throw here is the EXPECTED outcome, not a failure — the id-diff
    // below is what decides.
    try { await evaluate('window.close()'); } catch { /* socket died with the tab */ }
    bindingLost = true;
    hit = await findGone(4000);
    route = 'window_close_bound_tab';
    if (!hit) routeErrors.window_close = 'window.close() was dispatched but no CDP target disappeared within the ~4s poll window';
  } else {
    routeErrors.window_close = 'skipped — could not identify which CDP target this connection is bound to, and window.close() must never fire at a tab the caller did not choose';
  }

  // Fallback only: the accelerator, for when the bound tab is unknown or the
  // precise route did not take.
  if (!hit) {
    try {
      const c = await getClient();
      const isMac = process.platform === 'darwin';
      const mod = isMac ? 4 : 2;
      await c.Input.dispatchKeyEvent({
        type: 'keyDown', modifiers: mod, key: 'w', code: 'KeyW', windowsVirtualKeyCode: 87,
      });
      await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'w', code: 'KeyW' });
      hit = await findGone(3000);
      route = 'accelerator_ctrl_w';
      if (!hit) routeErrors.accelerator_ctrl_w = 'no CDP target disappeared within the ~3s poll window (Electron swallows the accelerator on long-uptime TradingView)';
    } catch (e) {
      routeErrors.accelerator_ctrl_w = `could not dispatch the accelerator: ${e.message}`;
    }
  }

  if (!hit) {
    const after = await list();
    return {
      success: false,
      action: 'tab_close_failed',
      tabs_before: before.tab_count,
      tabs_after: after.tab_count,
      closed_tab_id: null,
      verified: false,
      route_errors: routeErrors,
      ...(bindingLost ? { cdp_binding: 'possibly_lost' } : {}),
      error: `No tab was closed (${before.tab_count} before, ${after.tab_count} after). Nothing is claimed closed. `
        + 'Close the tab in TradingView directly, or use tab_switch to front the intended tab and retry.',
    };
  }

  const closedIds = hit.gone.map(t => t.id);
  const closedBound = boundId ? closedIds.includes(boundId) : null;
  const warnings = [];
  if (hit.gone.length > 1) {
    warnings.push(`${hit.gone.length} tabs disappeared during this call — only one was requested. Ids: ${closedIds.join(', ')}.`);
  }
  if (boundId && closedBound === false) {
    warnings.push(`The tab that closed (${closedIds.join(', ')}) is NOT the tab this connection was bound to (${boundId}). The accelerator acts on whichever tab the OS has fronted, which may differ from the CDP binding — verify before relying on this.`);
  }

  // A tab closed, but not the one this connection names. That is NOT the close
  // the caller asked for, and reporting it as a success is the exact
  // "success for something that did not happen" shape this tool was fixed for.
  const wrongTab = !!(boundId && closedBound === false);

  return {
    success: !wrongTab,
    action: wrongTab ? 'tab_close_wrong_tab' : 'tab_closed',
    ...(wrongTab
      ? { error: `A tab closed, but NOT the one this connection is bound to (${boundId}); ${closedIds.join(', ')} closed instead. The close you asked for did not happen, and nothing is claimed about the bound tab. A tab WAS destroyed — do not blindly retry.` }
      : {}),
    route,
    verified: true,
    tabs_before: before.tab_count,
    tabs_after: hit.state.tab_count,
    closed_tab_id: closedIds[0],
    ...(closedIds.length > 1 ? { additional_closed_tab_ids: closedIds.slice(1) } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(bindingLost || closedBound
      ? {
        cdp_binding: 'lost',
        note: 'The closed tab was the one CDP was bound to, so the binding is gone. Every subsequent tool will refuse with "CDP binding lost" until you call tab_list + tab_bind/tab_switch — that refusal is deliberate, not a bug.',
      }
      : {}),
  };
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
