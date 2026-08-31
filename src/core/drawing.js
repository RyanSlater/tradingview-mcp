/**
 * Core drawing logic.
 */
import { evaluate, getChartApi } from '../connection.js';
import { guardLayoutMutation } from './layout_guard.js';

export async function drawShape({ shape, point, point2, overrides: overridesRaw, text, expect_layout }) {
  const overrides = overridesRaw ? (typeof overridesRaw === 'string' ? JSON.parse(overridesRaw) : overridesRaw) : {};
  // Guard AFTER the pure argument checks (review fix, 2026-08-31): a bad
  // argument must not cost a CDP round-trip, and its clean error must not be
  // maskable by a connection error.
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'draw_shape' });
  const apiPath = await getChartApi();

  // G2 fix (2026-07-15): horizontal_line only needs a price — when time is
  // omitted, fill it with the last bar's timestamp (any valid time works for
  // a horizontal line). Every other shape genuinely needs a time.
  //
  // Review fix (Fable, 2026-07-15): treat a NON-POSITIVE/invalid time as
  // "missing", not just undefined/null. The schema uses z.coerce.number(),
  // which turns JSON null and "" into 0 BEFORE this guard — so a client
  // sending "time": null on a non-horizontal shape would otherwise draw
  // silently at epoch 0. A real bar time is a positive unix timestamp.
  const timeMissing = point && (point.time === undefined || point.time === null || !Number.isFinite(point.time) || point.time <= 0);
  if (timeMissing) {
    if (shape === 'horizontal_line') {
      const lastTime = await evaluate(`
        (function() {
          try {
            var bars = ${apiPath}._chartWidget.model().mainSeries().bars();
            var v = bars.valueAt(bars.lastIndex());
            return v ? v[0] : null;
          } catch(e) { return null; }
        })()
      `);
      if (lastTime == null) throw new Error('horizontal_line: time omitted and the chart has no bars to derive one from.');
      point = { ...point, time: lastTime };
    } else {
      throw new Error(`shape "${shape}" requires a positive point.time (only horizontal_line may omit it — it is price-only). Received time=${JSON.stringify(point?.time)} (note: null/"" coerce to 0 and are rejected here).`);
    }
  }
  const overridesStr = JSON.stringify(overrides || {});
  const textStr = text ? JSON.stringify(text) : '""';

  const before = await evaluate(`${apiPath}.getAllShapes().map(function(s) { return s.id; })`);

  if (point2) {
    await evaluate(`
      ${apiPath}.createMultipointShape(
        [{ time: ${point.time}, price: ${point.price} }, { time: ${point2.time}, price: ${point2.price} }],
        { shape: ${JSON.stringify(String(shape))}, overrides: ${overridesStr}, text: ${textStr} }
      )
    `);
  } else {
    await evaluate(`
      ${apiPath}.createShape(
        { time: ${point.time}, price: ${point.price} },
        { shape: ${JSON.stringify(String(shape))}, overrides: ${overridesStr}, text: ${textStr} }
      )
    `);
  }

  await new Promise(r => setTimeout(r, 200));
  const after = await evaluate(`${apiPath}.getAllShapes().map(function(s) { return s.id; })`);
  const newId = (after || []).find(id => !(before || []).includes(id)) || null;
  const result = { entity_id: newId };
  return { success: true, shape, entity_id: result?.entity_id, layout_guard };
}

export async function listDrawings() {
  const apiPath = await getChartApi();
  const shapes = await evaluate(`
    (function() {
      var api = ${apiPath};
      var all = api.getAllShapes();
      return all.map(function(s) { return { id: s.id, name: s.name }; });
    })()
  `);
  return { success: true, count: shapes?.length || 0, shapes: shapes || [] };
}

export async function getProperties({ entity_id }) {
  const apiPath = await getChartApi();
  const result = await evaluate(`
    (function() {
      var api = ${apiPath};
      var eid = ${JSON.stringify(String(entity_id))};
      var props = { entity_id: eid };
      var shape = api.getShapeById(eid);
      if (!shape) return { error: 'Shape not found: ' + eid };
      var methods = [];
      try { for (var key in shape) { if (typeof shape[key] === 'function') methods.push(key); } props.available_methods = methods; } catch(e) {}
      try { var pts = shape.getPoints(); if (pts) props.points = pts; } catch(e) { props.points_error = e.message; }
      try { var ovr = shape.getProperties(); if (ovr) props.properties = ovr; } catch(e) {
        try { var ovr2 = shape.properties(); if (ovr2) props.properties = ovr2; } catch(e2) { props.properties_error = e2.message; }
      }
      try { props.visible = shape.isVisible(); } catch(e) {}
      try { props.locked = shape.isLocked(); } catch(e) {}
      try { props.selectable = shape.isSelectionEnabled(); } catch(e) {}
      try {
        var all = api.getAllShapes();
        for (var i = 0; i < all.length; i++) { if (all[i].id === eid) { props.name = all[i].name; break; } }
      } catch(e) {}
      return props;
    })()
  `);
  if (result?.error) throw new Error(result.error);
  return { success: true, ...result };
}

export async function removeOne({ entity_id, expect_layout }) {
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'draw_remove_one' });
  const apiPath = await getChartApi();
  const result = await evaluate(`
    (function() {
      var api = ${apiPath};
      var eid = ${JSON.stringify(String(entity_id))};
      var before = api.getAllShapes();
      var found = false;
      for (var i = 0; i < before.length; i++) { if (before[i].id === eid) { found = true; break; } }
      if (!found) return { removed: false, error: 'Shape not found: ' + eid, available: before.map(function(s) { return s.id; }) };
      api.removeEntity(eid);
      var after = api.getAllShapes();
      var stillExists = false;
      for (var j = 0; j < after.length; j++) { if (after[j].id === eid) { stillExists = true; break; } }
      return { removed: !stillExists, entity_id: eid, remaining_shapes: after.length };
    })()
  `);
  if (result?.error) throw new Error(result.error);
  return { success: true, entity_id: result?.entity_id, removed: result?.removed, remaining_shapes: result?.remaining_shapes, layout_guard };
}

export async function clearAll({ expect_layout } = {}) {
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'draw_clear' });
  const apiPath = await getChartApi();
  await evaluate(`${apiPath}.removeAllShapes()`);
  return { success: true, action: 'all_shapes_removed', layout_guard };
}
