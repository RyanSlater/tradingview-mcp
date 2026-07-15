/**
 * Core alert logic.
 */
import { evaluate, evaluateAsync, getClient } from '../connection.js';

// Condition labels as TradingView's alert dialog renders them (the button
// text to match in the condition dropdown).
const CONDITION_LABELS = {
  crossing: 'Crossing',
  crossing_up: 'Crossing Up',
  crossing_down: 'Crossing Down',
  greater_than: 'Greater Than',
  less_than: 'Less Than',
};

// The server-side condition.type each label produces (for post-create
// verification against alert_list). Live-verified: "Greater Than" → greater,
// "Less Than" → less, "Crossing" → cross.
const CONDITION_TYPE_MAP = {
  crossing: 'cross',
  crossing_up: 'cross_up',
  crossing_down: 'cross_down',
  greater_than: 'greater',
  less_than: 'less',
};

async function cancelAlertDialog() {
  await evaluate(`
    (function() {
      var ds = document.querySelectorAll('[role="dialog"], [class*="dialog"]');
      for (var i = 0; i < ds.length; i++) {
        if (ds[i].offsetParent === null) continue;
        var btns = ds[i].querySelectorAll('button');
        for (var b = 0; b < btns.length; b++) {
          if (/^cancel$/i.test(btns[b].textContent.trim())) { btns[b].click(); return true; }
        }
        var closer = ds[i].querySelector('[data-name="close"], [aria-label="Close"]');
        if (closer) { closer.click(); return true; }
      }
      return false;
    })()
  `).catch(() => {});
}

// Locate the create-alert form root: the ancestor of the condition button
// ("Crossing"/"Greater Than"/"Less Than") that also holds the price input.
// Stashed on window for reuse across evaluations within one create().
const LOCATE_CREATE_FORM = `
  (function() {
    function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
    var btns = document.querySelectorAll('button');
    var condBtn = null;
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].offsetParent === null) continue;
      if (/^(crossing|crossing up|crossing down|greater than|less than|entering channel|exiting channel|inside channel|outside channel|moving up|moving down|moving up %|moving down %)$/i.test(norm(btns[i].textContent))) { condBtn = btns[i]; break; }
    }
    if (!condBtn) return { found: false };
    var root = condBtn;
    for (var d = 0; d < 12; d++) { if (!root.parentElement) break; root = root.parentElement; if (root.querySelectorAll('input').length >= 1 && root.getBoundingClientRect().height > 250) break; }
    window.__tvmcpAlertForm = { root: root, condBtn: condBtn };
    return { found: true, condition_now: norm(condBtn.textContent) };
  })()`;

export async function create({ condition, price, message }) {
  // E1 fix (2026-07-15): the create dialog cannot be opened by the header
  // button, keyboard Alt+A, or [data-name="alerts"] on TV Desktop
  // (all live-verified inert). The reliable opener is the internal
  // _alertsWidgetDialog + its set-alert-button. The condition parameter,
  // previously accepted and silently ignored, is now APPLIED to the form's
  // condition dropdown; if it can't be applied the dialog is cancelled and
  // NO alert is created (never a wrong-condition alert).
  //
  // Review fix (Fable Tier-2, 2026-07-15): capture a BEFORE snapshot of the
  // alert-id set so the post-submit verification attributes creation to a
  // genuinely NEW id (before had none, so "newest overall" could resolve to a
  // pre-existing PRODUCTION alert and return its id as created_alert_id on a
  // silently-failed submit — the gravest failure class with 12 live alerts).
  const beforeListing = await list();
  if (beforeListing.error) {
    throw new Error(`alert_create: cannot snapshot existing alerts before creating (${beforeListing.error}) — refusing so a created alert cannot be mis-attributed. No alert created.`);
  }
  const beforeIds = new Set((beforeListing.alerts || []).map(a => String(a.alert_id)));

  const openedWidget = await evaluate(`
    (function() {
      try {
        var d = window.TradingViewApi && window.TradingViewApi._alertsWidgetDialog;
        if (d && typeof d.show === 'function') { d.show(); return true; }
      } catch(e) {}
      return false;
    })()
  `);
  if (!openedWidget) {
    throw new Error('alert_create: could not open the alerts widget (window.TradingViewApi._alertsWidgetDialog.show unavailable). Ensure a TradingView chart tab is bound.');
  }
  await new Promise(r => setTimeout(r, 900));
  const setClicked = await evaluate(`
    (function() {
      var b = document.querySelector('[data-name="set-alert-button"]');
      if (b && b.offsetParent !== null) { b.click(); return true; }
      return false;
    })()
  `);
  if (!setClicked) {
    await cancelAlertDialog();
    throw new Error('alert_create: alerts widget opened but the set-alert (create new) button was not found. No alert created.');
  }

  // Wait for the create form to render (its condition button appears).
  let formReady = null;
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 300));
    formReady = await evaluate(LOCATE_CREATE_FORM);
    if (formReady?.found) break;
  }
  if (!formReady?.found) {
    await cancelAlertDialog();
    throw new Error('alert_create: the create-alert form did not render (no condition control found). No alert created.');
  }

  // E1: apply the condition via the form's condition dropdown.
  let conditionApplied = null;
  if (condition) {
    const wanted = CONDITION_LABELS[String(condition).toLowerCase()] || condition;
    if (formReady.condition_now.toLowerCase() === String(wanted).toLowerCase()) {
      conditionApplied = true;
    } else {
      await evaluate(`(function() { var f = window.__tvmcpAlertForm; if (f && f.condBtn) f.condBtn.click(); return true; })()`);
      await new Promise(r => setTimeout(r, 700));
      const picked = await evaluate(`
        (function() {
          function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim().toLowerCase(); }
          var want = norm(${JSON.stringify(wanted)});
          var opts = document.querySelectorAll('[role="option"], [role="menuitem"], [class*="dropdown"] [class*="item"], [class*="menuBox"] [class*="item"], [class*="menu"] [class*="item"]');
          var seen = [];
          for (var i = 0; i < opts.length; i++) {
            if (opts[i].offsetParent === null) continue;
            var t = norm(opts[i].textContent);
            if (!t) continue;
            if (seen.indexOf(t) === -1 && seen.length < 15) seen.push(t);
            if (t === want) { opts[i].click(); return { picked: true }; }
          }
          return { picked: false, visible_options: seen };
        })()
      `);
      if (picked?.picked) {
        conditionApplied = true;
      } else {
        await cancelAlertDialog();
        throw new Error(
          `alert_create: condition "${condition}" (label "${wanted}") was NOT found in the condition dropdown — dialog cancelled, NO alert created. `
          + `Visible options were: ${JSON.stringify(picked?.visible_options || [])}.`
        );
      }
      await new Promise(r => setTimeout(r, 500));
      // Re-locate the form (the dropdown pick can re-render it).
      await evaluate(LOCATE_CREATE_FORM);
    }
  }

  // Set the price: the numeric input inside the form root. React-controlled,
  // so use the native setter + input/change events, then blur.
  const priceSet = await evaluate(`
    (function() {
      var f = window.__tvmcpAlertForm;
      if (!f || !f.root) return { set: false, reason: 'form root lost' };
      var inputs = f.root.querySelectorAll('input');
      for (var j = 0; j < inputs.length; j++) {
        var inp = inputs[j];
        if (inp.offsetParent === null) continue;
        if (inp.type === 'text' || inp.getAttribute('inputmode') === 'numeric' || inp.getAttribute('inputmode') === 'decimal' || inp.type === 'number') {
          var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          inp.focus();
          setter.call(inp, ${JSON.stringify(String(price))});
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          inp.blur();
          return { set: true, value_after: inp.value };
        }
      }
      return { set: false, reason: 'no numeric input in form' };
    })()
  `);

  // Review fix (Fable, 2026-07-15): price-set failure is FATAL, exactly like a
  // condition failure. TV pre-fills the price field with the current market
  // price, so submitting on a failed set would create a REAL wrong-price alert
  // on the live account while reporting success. Cancel and create nothing.
  const priceNum = Number(price);
  const formPriceNum = priceSet?.value_after != null ? Number(String(priceSet.value_after).replace(/,/g, '')) : NaN;
  if (!priceSet?.set) {
    await cancelAlertDialog();
    throw new Error(`alert_create: could not set the price (${priceSet?.reason || 'unknown'}) — dialog cancelled, NO alert created (submitting would create an alert at the form's default/market price).`);
  }
  if (!Number.isFinite(formPriceNum) || Math.abs(formPriceNum - priceNum) > 1e-6) {
    await cancelAlertDialog();
    throw new Error(`alert_create: price did not take — requested ${priceNum} but the form shows "${priceSet.value_after}". Dialog cancelled, NO alert created (refusing to submit a wrong-price alert on the live account).`);
  }

  // Set the message textarea if the caller supplied one and it exists.
  let messageSet = null;
  if (message) {
    messageSet = await evaluate(`
      (function() {
        var f = window.__tvmcpAlertForm;
        var scope = (f && f.root) || document;
        var ta = scope.querySelector('textarea') || document.querySelector('[role="dialog"] textarea');
        if (!ta) return false;
        var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(message)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()
    `);
  }

  await new Promise(r => setTimeout(r, 400));

  // Submit via the "Create" button (scoped to the dialog).
  const submitted = await evaluate(`
    (function() {
      function norm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
      var btns = document.querySelectorAll('button');
      var createBtn = null;
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].offsetParent === null) continue;
        if (/^create$/i.test(norm(btns[i].textContent))) createBtn = btns[i];
      }
      if (createBtn) { createBtn.click(); return { clicked: 'Create' }; }
      return { clicked: null };
    })()
  `);

  // Review fix (Fable, 2026-07-15): attribute creation to a NEW id (one not in
  // the before-set). Poll bounded ~10s. A created alert MUST be a fresh id;
  // "newest overall" is never used (it could be a production alert). On no new
  // id → success:false, created_alert_id:null (and the dialog is closed).
  let created = null;
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 800));
    const now = await list();
    if (now.error) continue;
    const fresh = (now.alerts || []).filter(a => !beforeIds.has(String(a.alert_id)));
    if (fresh.length > 0) {
      // Prefer a fresh alert whose condition type matches the request; else the newest fresh.
      const wantedTypeInner = condition ? (CONDITION_TYPE_MAP[String(condition).toLowerCase()] || null) : null;
      created = (wantedTypeInner && fresh.find(a => a?.condition?.type === wantedTypeInner))
        || fresh.reduce((n, a) => (!n || new Date(a.created) > new Date(n.created)) ? a : n, null);
      break;
    }
  }

  if (!submitted?.clicked || !created) {
    await cancelAlertDialog();
    return {
      success: false,
      created_alert_id: null,
      price,
      price_set: !!priceSet?.set,
      condition: condition || '(dialog default)',
      condition_applied: condition ? conditionApplied : null,
      error: submitted?.clicked
        ? 'Create was clicked but NO new alert appeared within ~10s (dialog rejected or stale). Nothing created; dialog closed. Verify with alert_list.'
        : 'The Create button was not found/clicked. Nothing created; dialog closed.',
      source: 'internal_api_widget',
    };
  }

  const createdType = created?.condition?.type ?? null;
  const wantedType = condition ? (CONDITION_TYPE_MAP[String(condition).toLowerCase()] || null) : null;

  return {
    success: true,
    created_alert_id: created.alert_id,
    price,
    price_set: !!priceSet?.set,
    price_in_form: priceSet?.value_after ?? null,
    created_symbol: created.symbol,
    condition: condition || '(dialog default)',
    condition_applied: condition ? conditionApplied : null,
    condition_type_created: createdType,
    condition_verified: wantedType ? createdType === wantedType : null,
    message: message || '(none)',
    message_set: message ? !!messageSet : null,
    source: 'internal_api_widget',
    audit_note: 'Created alert verified as a NEW id absent from the pre-submit snapshot. condition_verified compares its server-side condition type against the request. Always confirm with alert_list.',
  };
}

export async function list() {
  // Use pricealerts REST API — returns structured data with alert_id, symbol, price, conditions
  const result = await evaluateAsync(`
    fetch('https://pricealerts.tradingview.com/list_alerts', { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.s !== 'ok' || !Array.isArray(data.r)) return { alerts: [], error: data.errmsg || 'Unexpected response' };
        return {
          alerts: data.r.map(function(a) {
            var sym = '';
            try { sym = JSON.parse(a.symbol.replace(/^=/, '')).symbol || a.symbol; } catch(e) { sym = a.symbol; }
            return {
              alert_id: a.alert_id,
              symbol: sym,
              type: a.type,
              message: a.message,
              active: a.active,
              condition: a.condition,
              resolution: a.resolution,
              created: a.create_time,
              last_fired: a.last_fire_time,
              expiration: a.expiration,
            };
          })
        };
      })
      .catch(function(e) { return { alerts: [], error: e.message }; })
  `);
  // Review fix (Fable, 2026-07-15): success reflects whether the read actually
  // succeeded. An error (fetch failure / non-ok response) must NOT read as
  // success:true with an empty list — callers (esp. delete-verification) rely
  // on this to distinguish "no alerts" from "could not read alerts".
  const err = result?.error;
  return { success: !err, alert_count: result?.alerts?.length || 0, source: 'internal_api', alerts: result?.alerts || [], error: err };
}

// E3 fix (2026-07-15): the old implementation only opened a context menu on
// the alerts BUTTON and deleted nothing — while returning success:true.
// Deletion now goes through the pricealerts REST API (sibling of the
// list_alerts endpoint alert_list reads) and is VERIFIED by re-listing: an
// id still present after the call is reported as a failure, never papered
// over. CRITICAL transport detail (live-verified 2026-07-15): the request
// MUST use a CORS-"simple" content type (text/plain) — application/json
// triggers a CORS preflight the pricealerts host rejects ("Failed to fetch"),
// while text/plain skips the preflight and the server parses the JSON body
// regardless. The endpoint is 'delete_alerts' (plural); 'delete_alert'
// returns no_such_endpoint.
export async function deleteAlerts({ alert_ids, delete_all }) {
  let ids = Array.isArray(alert_ids) ? alert_ids.map(Number).filter(n => Number.isFinite(n)) : [];

  // Review fix (Fable, 2026-07-15): snapshot BEFORE deleting so "deleted" means
  // "was present before AND absent after" — not merely "absent after" (an id
  // that never existed, or was already gone, previously read as deleted:true).
  // A failed pre-read is a HARD failure (state unknown), never treated as "no
  // alerts to delete". Reject ambiguous alert_ids+delete_all together.
  if (delete_all === true && Array.isArray(alert_ids) && alert_ids.length > 0) {
    throw new Error('alert_delete: pass EITHER alert_ids OR delete_all=true, not both — refusing an ambiguous deletion request.');
  }
  const before = await list();
  if (!before.success || before.error) {
    throw new Error(`alert_delete: could not read the alert list before deleting (${before.error || 'read failed'}) — deletion state would be UNKNOWN. Refusing. Nothing deleted.`);
  }
  const beforeIds = new Set((before.alerts || []).map(a => Number(a.alert_id)));

  if (delete_all === true) {
    ids = [...beforeIds].filter(n => Number.isFinite(n));
    if (ids.length === 0) {
      return { success: true, deleted: [], deleted_count: 0, note: 'No alerts exist — nothing to delete.', source: 'internal_api' };
    }
  } else if (ids.length === 0) {
    throw new Error('Pass alert_ids (from alert_list) to delete specific alerts, or delete_all=true to delete every alert. Nothing was deleted.');
  }

  // Only ids that actually exist right now are eligible. Ids not present before
  // are reported as not_found (never counted as deleted).
  const eligible = ids.filter(id => beforeIds.has(id));
  const notFound = ids.filter(id => !beforeIds.has(id));
  if (eligible.length === 0) {
    return { success: false, deleted: [], deleted_count: 0, not_found: notFound, source: 'internal_api', error: `None of the requested ids exist (not_found: ${JSON.stringify(notFound)}). Nothing deleted.` };
  }

  const res = await evaluateAsync(`
    fetch('https://pricealerts.tradingview.com/delete_alerts', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ payload: { alert_ids: ${JSON.stringify(eligible)} } })
    })
      .then(function(r) { return r.json().then(function(d) { return { http: r.status, body: d }; }); })
      .catch(function(e) { return { error: e.message }; })
  `);
  if (res?.error) throw new Error(`delete_alerts REST call failed: ${res.error} (if "Failed to fetch", the CORS-simple text/plain content-type is required — application/json triggers a rejected preflight).`);
  const apiOk = res?.body?.s === 'ok';
  if (!apiOk) {
    throw new Error(`alert_delete: the delete API did not return ok (status: ${JSON.stringify(res?.body).substring(0, 200)}) — deletion NOT confirmed. Nothing is claimed deleted.`);
  }

  // Verification pass grounded in a fresh, SUCCESSFUL list read.
  await new Promise(r => setTimeout(r, 500));
  const after = await list();
  if (!after.success || after.error) {
    throw new Error(`alert_delete: the delete API returned ok, but the verification re-list failed (${after.error || 'read failed'}) — deletion state UNKNOWN, cannot confirm. Re-run alert_list to check.`);
  }
  const remaining = new Set((after.alerts || []).map(a => Number(a.alert_id)));
  const deleted = eligible.filter(id => !remaining.has(id));   // present-before AND absent-after
  const failed = eligible.filter(id => remaining.has(id));

  if (failed.length > 0) {
    throw new Error(
      `alert_delete verified INCOMPLETE: ${failed.length}/${eligible.length} alerts still present after the delete call `
      + `(ids: ${JSON.stringify(failed)}). Deleted: ${JSON.stringify(deleted)}${notFound.length ? `; not_found: ${JSON.stringify(notFound)}` : ''}.`
    );
  }
  return {
    success: true,
    deleted,
    deleted_count: deleted.length,
    not_found: notFound.length ? notFound : undefined,
    verified: true,
    source: 'internal_api',
    note: 'Deletion verified: each id was present before and is absent after (API returned ok, re-list succeeded).',
  };
}
