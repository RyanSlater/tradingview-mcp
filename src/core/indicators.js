/**
 * Core indicator settings logic.
 */
import { evaluate } from '../connection.js';
import { guardLayoutMutation } from './layout_guard.js';

const CHART_API = 'window.TradingViewApi._activeChartWidgetWV.value()';

export async function setInputs({ entity_id, inputs: inputsRaw, expect_layout }) {
  const inputs = inputsRaw ? (typeof inputsRaw === 'string' ? JSON.parse(inputsRaw) : inputsRaw) : undefined;
  if (!entity_id) throw new Error('entity_id is required. Use chart_get_state to find study IDs.');
  if (!inputs || typeof inputs !== 'object' || Object.keys(inputs).length === 0) {
    throw new Error('inputs must be a non-empty object, e.g. { length: 50 }');
  }
  // Guard AFTER the pure argument checks (review fix, 2026-08-31): a bad
  // argument must not cost a CDP round-trip, and its clean error must not be
  // maskable by a connection error.
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'indicator_set_inputs' });

  const escapedId = JSON.stringify(entity_id);
  const inputsJson = JSON.stringify(inputs);

  // F1 guard (2026-07-15): on USER Pine scripts, setInputValues() corrupted
  // BOTH open user studies chart-wide into "Runtime error: Can't parse pine"
  // from a single boolean flip (SESSION-B-LOG, 2026-07-14) — and corrupted
  // studies do NOT self-heal on visibility toggle; they need remove + re-add.
  // This tool refuses Pine studies; built-ins remain fully supported.
  //
  // Review fix (Fable Tier-2, 2026-07-15): FAIL CLOSED. The guard previously
  // only refused when scriptIdPart matched /^USER;/ — it PASSED whenever
  // identity could not be resolved (mi === null → scriptIdPart null → guard
  // skipped), which is exactly the case for protected/nonstandard studies. It
  // was also a single-prefix blocklist (PUB; invite-only scripts slipped
  // through). Now: identity MUST resolve; USER;/PUB; are refused; a study whose
  // identity cannot be read AT ALL is refused (cannot prove it is a built-in).
  // Built-ins resolve a metaInfo with a null/STD scriptIdPart and are allowed.
  // The identity read + mutation run in ONE evaluate to close the TOCTOU gap.
  const identity = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var eid = ${escapedId};
      var study = chart.getStudyById(eid);
      if (!study) return { error: 'Study not found: ' + eid };
      var mi = null;
      try { if (typeof study.metaInfo === 'function') mi = study.metaInfo(); } catch(e) {}
      if (!mi) {
        try {
          var srcs = chart._chartWidget.model().model().dataSources();
          for (var i = 0; i < srcs.length; i++) {
            var s = srcs[i];
            try {
              var sid = null;
              try { sid = typeof s.id === 'function' ? s.id() : s.id; } catch(e2) {}
              if (sid === eid && typeof s.metaInfo === 'function') { mi = s.metaInfo(); break; }
            } catch(e3) {}
          }
        } catch(e4) {}
      }
      return {
        found: true,
        identity_resolved: !!mi,
        short_description: mi ? (mi.shortDescription || null) : null,
        description: mi ? (mi.description || null) : null,
        script_id_part: mi ? (mi.scriptIdPart || null) : null,
      };
    })()
  `);
  if (identity?.error) throw new Error(identity.error);
  // Fail closed: identity unreadable → cannot prove built-in → refuse.
  if (!identity?.identity_resolved) {
    throw new Error(
      `REFUSED for safety: could not resolve the identity (metaInfo) of study "${entity_id}", so it cannot be proven to be a safe built-in. `
      + 'setInputValues() corrupts user/Pine studies chart-wide (2026-07-14) and corrupted studies do not self-heal. '
      + 'Change this study\'s inputs via TradingView\'s settings dialog (double-click the study) instead. Only studies with a readable, non-Pine identity are mutated by this tool.'
    );
  }
  // Refuse Pine studies (USER = personal, PUB = published/invite-only e.g. licensed).
  if (identity.script_id_part && /^(USER|PUB);/i.test(identity.script_id_part)) {
    const kind = /^USER;/i.test(identity.script_id_part) ? 'USER' : 'published/invite-only';
    throw new Error(
      `REFUSED for safety: "${identity.description || entity_id}" is a ${kind} Pine script (${identity.script_id_part}). `
      + 'setInputValues() on Pine studies has corrupted every open user study on the chart into "Runtime error: '
      + 'Can\'t parse pine" from one input flip (2026-07-14), and corrupted studies do not self-heal — they need '
      + 'remove + re-add. Change Pine-script inputs via TradingView\'s settings dialog (double-click the study). '
      + 'Built-in indicators remain fully supported by this tool.'
    );
  }

  const result = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var study = chart.getStudyById(${escapedId});
      if (!study) return { error: 'Study not found: ' + ${escapedId} };
      var currentInputs = study.getInputValues();
      var overrides = ${inputsJson};
      var updatedKeys = {};
      for (var i = 0; i < currentInputs.length; i++) {
        if (overrides.hasOwnProperty(currentInputs[i].id)) {
          currentInputs[i].value = overrides[currentInputs[i].id];
          updatedKeys[currentInputs[i].id] = overrides[currentInputs[i].id];
        }
      }
      study.setInputValues(currentInputs);
      return { updated_inputs: updatedKeys };
    })()
  `);

  if (result && result.error) throw new Error(result.error);
  return { success: true, entity_id, study: identity?.description ?? undefined, updated_inputs: result.updated_inputs, layout_guard };
}

export async function toggleVisibility({ entity_id, visible, expect_layout }) {
  if (!entity_id) throw new Error('entity_id is required. Use chart_get_state to find study IDs.');
  // Guard AFTER the pure argument checks (review fix, 2026-08-31): a bad
  // argument must not cost a CDP round-trip, and its clean error must not be
  // maskable by a connection error.
  const layout_guard = await guardLayoutMutation({ expect_layout, tool: 'indicator_toggle_visibility' });
  if (typeof visible !== 'boolean') throw new Error('visible must be a boolean (true or false)');

  // CWE-94 (A3 finding NEW-1, 2026-08-31): a caller-supplied value must never
  // reach a JS string literal via `.replace(/'/g, ...)` — a caller-supplied
  // BACKSLASH escapes the escape and closes the literal. JSON.stringify emits
  // the whole literal and handles quotes, backslashes and line terminators.
  const entityLit = JSON.stringify(String(entity_id));
  const result = await evaluate(`
    (function() {
      var chart = ${CHART_API};
      var eid = ${entityLit};
      var study = chart.getStudyById(eid);
      if (!study) return { error: 'Study not found: ' + eid };
      study.setVisible(${visible});
      var actualVisible = study.isVisible();
      return { visible: actualVisible };
    })()
  `);

  if (result && result.error) throw new Error(result.error);
  return { success: true, entity_id, visible: result.visible, layout_guard };
}
