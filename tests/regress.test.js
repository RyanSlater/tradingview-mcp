/**
 * REGRESSION SUITE — per-defect assertions for the TVMCP overhaul (2026-07)
 * PLUS the 72a1e38 defect fixes and its review-pass safety fixes.
 *
 * Offline-only (no TradingView / CDP). A future refactor that reintroduces any
 * of these defects fails here. This is the fix-verifying suite: the e2e smoke
 * tests pass regardless of tool correctness, so correctness lives HERE.
 *
 * Run: node --test tests/regress.test.js   (or: npm run test:regress)
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sourceChecksum, toAsciiJson } from '../src/core/pine.js';
import * as connection from '../src/connection.js';
import * as pineCore from '../src/core/pine.js';
import * as tabCore from '../src/core/tab.js';

// ── Mock MCP server that captures each tool's (name, description, shape) ──
function captureTools(registerFn) {
  const tools = {};
  const server = {
    tool(name, description, shape, handler) {
      tools[name] = { name, description, shape: shape || {}, handler };
    },
  };
  registerFn(server);
  return tools;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('REGRESSION — TVMCP overhaul + 72a1e38', () => {

  // ─────────────────────────────────────────────────────────────────────
  // 72a1e38 review-pass safety fixes: z.boolean (NOT z.coerce.boolean) on
  // every safety flag, so the STRING "false" cannot coerce to true.
  // z.boolean().safeParse("false") → fails;  z.coerce.boolean() would PASS
  // (Boolean("false") === true), which is the footgun this guards.
  // ─────────────────────────────────────────────────────────────────────
  describe('safety flags reject the string "false" (z.boolean, not coerce)', () => {
    let pineTools, healthTools, alertTools;
    before(async () => {
      pineTools = captureTools((await import('../src/tools/pine.js')).registerPineTools);
      healthTools = captureTools((await import('../src/tools/health.js')).registerHealthTools);
      alertTools = captureTools((await import('../src/tools/alerts.js')).registerAlertTools);
    });

    const assertBooleanFlag = (schema, label) => {
      assert.ok(schema, `${label}: schema present`);
      assert.equal(schema.safeParse('false').success, false, `${label}: string "false" must be REJECTED (not coerced to true)`);
      assert.equal(schema.safeParse('true').success, false, `${label}: string "true" must be REJECTED`);
      assert.equal(schema.safeParse(true).success, true, `${label}: real boolean true accepted`);
      assert.equal(schema.safeParse(false).success, true, `${label}: real boolean false accepted`);
      assert.equal(schema.safeParse(undefined).success, true, `${label}: undefined accepted (optional)`);
    };

    it('pine_compile.commit', () => assertBooleanFlag(pineTools.pine_compile.shape.commit, 'pine_compile.commit'));
    it('pine_smart_compile.commit', () => assertBooleanFlag(pineTools.pine_smart_compile.shape.commit, 'pine_smart_compile.commit'));
    it('pine_open.exact', () => assertBooleanFlag(pineTools.pine_open.shape.exact, 'pine_open.exact'));
    it('pine_open.relink', () => assertBooleanFlag(pineTools.pine_open.shape.relink, 'pine_open.relink'));
    it('tv_launch.kill_existing', () => assertBooleanFlag(healthTools.tv_launch.shape.kill_existing, 'tv_launch.kill_existing'));
    it('alert_delete.delete_all', () => assertBooleanFlag(alertTools.alert_delete.shape.delete_all, 'alert_delete.delete_all'));
  });

  // ─────────────────────────────────────────────────────────────────────
  // B1 — pine_get_source special-character transport fingerprint.
  // Oracle = a disk file read UTF-8-correct (stands in for the disk-source +
  // clipboard round-trip oracle the charter requires). We verify the TRANSPORT
  // armor (toAsciiJson) round-trips the oracle byte-exact with a matching
  // checksum, and that the armored payload is pure ASCII (immune to
  // UTF-8-as-Latin1 double-decode). We do NOT call pine_get_source (which would
  // be circular — it is the thing under repair).
  // ─────────────────────────────────────────────────────────────────────
  describe('B1 pine_get_source special-char round-trip (disk oracle, not pine_get_source)', () => {
    const SPECIAL = '//@version=6\nindicator("B1 fixture ® © ━ ─ ▲ ▼ § ≤ ≈")\n// box drawing ┌─┐│└─┘ and arrows ↑↓ and RT tokens YES↑( NO↓(\nplot(close)\n';
    let fixturePath;

    before(() => {
      fixturePath = join(__dirname, `_b1_fixture_${process.pid}.pine`);
      writeFileSync(fixturePath, SPECIAL, { encoding: 'utf8' });
    });

    it('disk oracle read UTF-8-correct preserves all special chars', () => {
      const oracle = readFileSync(fixturePath, 'utf8');
      assert.equal(oracle, SPECIAL, 'disk round-trip is byte-exact');
      assert.ok(oracle.includes('®') && oracle.includes('━') && oracle.includes('≤') && oracle.includes('↑'), 'special chars intact in oracle');
      unlinkSync(fixturePath);
    });

    it('sourceChecksum is deterministic and counts non-ASCII', () => {
      const a = sourceChecksum(SPECIAL);
      const b = sourceChecksum(SPECIAL);
      assert.deepEqual(a, b, 'checksum deterministic');
      assert.equal(a.chars, SPECIAL.length, 'char count matches');
      const expectedNonAscii = [...SPECIAL].filter(c => c.charCodeAt(0) > 127).length;
      assert.equal(a.non_ascii, expectedNonAscii, `non_ascii count = ${expectedNonAscii}`);
      assert.ok(a.non_ascii > 0, 'fixture has non-ASCII');
    });

    it('toAsciiJson armor is pure ASCII and round-trips byte-exact', () => {
      const armored = toAsciiJson(SPECIAL);
      assert.ok(/^[\x00-\x7f]*$/.test(armored), 'armored payload is pure ASCII (no byte can be Latin1-misdecoded)');
      const recovered = JSON.parse(armored);
      assert.equal(recovered, SPECIAL, 'armor → parse reproduces the source byte-exact');
      const fp1 = sourceChecksum(SPECIAL);
      const fp2 = sourceChecksum(recovered);
      assert.equal(fp1.sum32, fp2.sum32, 'transport preserves the checksum');
      assert.equal(fp1.non_ascii, fp2.non_ascii, 'transport preserves non-ASCII count');
    });

    it('a mojibaked payload is DETECTED by the fingerprint (negative control)', () => {
      // Simulate the UTF-8-as-Latin1 double-decode the defect produced.
      const mojibake = Buffer.from(SPECIAL, 'utf8').toString('latin1');
      const good = sourceChecksum(SPECIAL);
      const bad = sourceChecksum(mojibake);
      assert.notEqual(good.sum32, bad.sum32, 'mojibake has a different checksum → caught');
      assert.ok(bad.non_ascii !== good.non_ascii || bad.chars !== good.chars, 'mojibake inflates char/non-ASCII counts → caught');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // Family A/B/C — new save-safety API surface exists (structural guards
  // against a refactor silently dropping a fix).
  // ─────────────────────────────────────────────────────────────────────
  describe('new API surface present', () => {
    it('B1/G3: pine core exports transport helpers', () => {
      assert.equal(typeof pineCore.sourceChecksum, 'function');
      assert.equal(typeof pineCore.toAsciiJson, 'function');
      assert.equal(typeof pineCore.getEditorPresentation, 'function', 'A3 presentation reader');
      assert.equal(typeof pineCore.neutralizeBuffer, 'function', 'A4 buffer-neutralize helper');
    });
    it('C1/C2: connection exports the CDP re-point API', () => {
      assert.equal(typeof connection.connectTo, 'function', 'connectTo re-points the CDP WS');
      assert.equal(typeof connection.getBoundTargetId, 'function');
    });
    it('C2: tab core exports bindTab', () => {
      assert.equal(typeof tabCore.bindTab, 'function', 'tab_bind capability');
    });
    it('pine_open exposes relink (A1 native-open) + pine_neutralize_buffer registered', async () => {
      const pineTools = captureTools((await import('../src/tools/pine.js')).registerPineTools);
      assert.ok(pineTools.pine_open.shape.relink, 'pine_open has relink param');
      assert.ok(pineTools.pine_neutralize_buffer, 'pine_neutralize_buffer tool registered');
    });
    it('tab_bind + tab_switch registered', async () => {
      const tabTools = captureTools((await import('../src/tools/tab.js')).registerTabTools);
      assert.ok(tabTools.tab_bind, 'tab_bind registered');
      assert.ok(tabTools.tab_switch, 'tab_switch registered');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // C1 — tab_switch docstring/behavior: switchTab must actually re-point CDP.
  // (The old code documented "Reconnects CDP" but never did; the fix wires
  // connectTo. We assert the source no longer carries the false claim and DOES
  // call connectTo.)
  // ─────────────────────────────────────────────────────────────────────
  describe('C1 tab_switch re-points CDP (code + docstring)', () => {
    const tabSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'tab.js'), 'utf8');
    it('switchTab calls connectTo (real re-point, not just /json/activate)', () => {
      assert.ok(/connectTo\(/.test(tabSrc), 'tab.js calls connectTo');
      const switchBody = tabSrc.slice(tabSrc.indexOf('export async function switchTab'));
      assert.ok(/bindAndVerify|connectTo/.test(switchBody), 'switchTab re-points + verifies');
    });
    it('the false "Reconnects CDP to the new target" docstring is gone', () => {
      assert.ok(!/Switch to a tab by index\. Reconnects CDP to the new target\./.test(tabSrc), 'stale false docstring removed');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // E — alert condition type map + delete transport content-type.
  // ─────────────────────────────────────────────────────────────────────
  describe('E alert fixes (structural)', () => {
    const alertSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'alerts.js'), 'utf8');
    it('E3 delete uses CORS-simple text/plain content-type', () => {
      const delBody = alertSrc.slice(alertSrc.indexOf('export async function deleteAlerts'));
      // The delete's fetch Content-Type header must be text/plain (not
      // application/json, which the pricealerts host rejects at preflight).
      const ctHeader = delBody.match(/'Content-Type':\s*'([^']+)'/);
      assert.ok(ctHeader, 'delete fetch sets a Content-Type header');
      assert.match(ctHeader[1], /text\/plain/, 'delete Content-Type is text/plain');
      assert.doesNotMatch(ctHeader[1], /application\/json/, 'delete Content-Type is NOT application/json');
    });
    it('E3 delete verifies by re-listing (no silent success)', () => {
      const delBody = alertSrc.slice(alertSrc.indexOf('export async function deleteAlerts'));
      assert.ok(/verified INCOMPLETE|still present after/.test(delBody), 'delete throws when ids remain');
    });
    it('E1 create applies the condition (no silent default)', () => {
      const createBody = alertSrc.slice(alertSrc.indexOf('export async function create'));
      assert.ok(/condition_applied|condition_verified/.test(createBody), 'create reports condition application');
      assert.ok(/NO alert created/.test(createBody), 'create cancels rather than making a wrong-condition alert');
    });
    // Review-fix locks (Fable Tier-2, 2026-07-15): these catch a regression to
    // the confirmed defects (mis-attribution, ungated price, silent delete).
    it('E create snapshots BEFORE submit and never mis-attributes (review fix)', () => {
      const createBody = alertSrc.slice(alertSrc.indexOf('export async function create'), alertSrc.indexOf('export async function list'));
      assert.ok(/beforeIds/.test(createBody), 'create captures a before-set of alert ids');
      assert.ok(/!beforeIds\.has/.test(createBody), 'created alert must be an id absent from the before-set');
      assert.doesNotMatch(createBody, /new Date\(a\.created\) > new Date\(newest\.created\)/, 'no "newest overall" attribution');
      assert.ok(/created_alert_id: null/.test(createBody), 'failure path sets created_alert_id null');
    });
    it('E create gates submission on price (review fix)', () => {
      const createBody = alertSrc.slice(alertSrc.indexOf('export async function create'), alertSrc.indexOf('export async function list'));
      assert.ok(/value_after|formPriceNum/.test(createBody), 'price value is compared against the request');
      assert.ok(/NO alert created \(submitting|wrong-price alert/.test(createBody), 'price-set failure cancels, creating nothing');
    });
    it('E delete checks before-membership + apiOk + list errors (review fix)', () => {
      const delBody = alertSrc.slice(alertSrc.indexOf('export async function deleteAlerts'));
      assert.ok(/beforeIds\.has\(id\)/.test(delBody), 'delete only counts ids present before');
      assert.ok(/apiOk/.test(delBody) && /did not return ok/.test(delBody), 'delete requires apiOk');
      assert.ok(/state UNKNOWN|deletion state would be UNKNOWN/.test(delBody), 'delete hard-fails on a failed list read');
    });
    it('list() reflects read failure in success (review fix)', () => {
      const listBody = alertSrc.slice(alertSrc.indexOf('export async function list'), alertSrc.indexOf('export async function deleteAlerts'));
      assert.ok(/success: !err/.test(listBody), 'list success is false when error populated');
    });
  });

  // Review-fix locks for A/B/C/D/F/G confirmed findings.
  describe('review-fix locks (Fable Tier-2/Tier-1, 2026-07-15)', () => {
    const pineSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'pine.js'), 'utf8');
    const connSrc = readFileSync(join(__dirname, '..', 'src', 'connection.js'), 'utf8');
    const indSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'indicators.js'), 'utf8');
    const waitSrc = readFileSync(join(__dirname, '..', 'src', 'wait.js'), 'utf8');
    const batchSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'batch.js'), 'utf8');
    const uiSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'ui.js'), 'utf8');

    it('A: save() verifies focus + refuses hidden presentation', () => {
      const saveBody = pineSrc.slice(pineSrc.indexOf('export async function save'), pineSrc.indexOf('export async function getConsole'));
      // focusVerifyJs(sel) is the 2026-08-04 host-paired successor to the old
      // FOCUS_VERIFY_JS constant: same guard, now pinned to one editor host.
      assert.ok(/focusVerifyJs\(sel\)/.test(saveBody), 'save uses verified focus');
      assert.ok(/presentation === 'hidden'/.test(saveBody), 'save refuses a hidden editor');
      assert.ok(/guardPostSaveDialogs/.test(saveBody), 'save runs the post-save dialog guards');
      // The focus target, the fingerprint and the reported save_target must all
      // derive from the SAME host selector — the pairing invariant.
      assert.ok(/const sel = hostSelector\(opts, state\?\.linked_title\)/.test(saveBody),
        'save pins the host selector to the title it read');
      assert.ok(/captureSavePreState\(sel\)/.test(saveBody), 'pre-save fingerprint is host-paired');
    });
    it('A: the host option boundary goes through hostSelector (no inline copies)', () => {
      // hostSelector is the ONE place that accepts both the snake_case
      // `editor_host` the MCP tools send and the camelCase `editorHost` used
      // internally. Inline copies reading a single spelling silently turned the
      // parameter into a no-op twice on 2026-08-04 (review A1 + A2).
      for (const fn of ['getEditorState', 'getEditorPresentation']) {
        const start = pineSrc.indexOf(`export async function ${fn}(`);
        assert.ok(start > 0, `${fn} must exist`);
        const body = pineSrc.slice(start, start + 400);
        assert.ok(/const sel = hostSelector\(opts\)/.test(body), `${fn} must resolve options via hostSelector`);
        assert.ok(!/kind:\s*opts\.editorHost/.test(body), `${fn} must not inline an editorHost read`);
      }
      assert.ok(/opts\.editorHost \?\? opts\.editor_host/.test(pineSrc),
        'hostSelector must accept BOTH spellings');
    });

    it('A: a caller-supplied target is validated regardless of host count', () => {
      // The single-host short-circuit must not precede the target comparison,
      // or a stated target is silently discarded (review 2026-08-04, A3 CRITICAL).
      const start = pineSrc.indexOf('function tvmcpSelectHost');
      assert.ok(start > 0, 'tvmcpSelectHost must exist');
      const sel = pineSrc.slice(start, pineSrc.indexOf('\n  }', start + 100));
      const shortCircuit = sel.indexOf('if (hosts.length === 1) return ok(0);');
      const noTargetGuard = sel.indexOf('if (!target) {');
      assert.ok(noTargetGuard > 0, 'the !target guard must exist');
      assert.ok(shortCircuit > noTargetGuard,
        'the single-host short-circuit must live INSIDE the !target guard, or a supplied target is silently discarded');
    });

    it('A: commit-mode compile refuses dirty-no-controls (no Ctrl+Enter bypass)', () => {
      // both compile() and smartCompile() must compute dirtyNoControls outside the !commit branch
      assert.ok(/refusing even with commit=true/.test(pineSrc), 'dirty-no-controls refusal fires in commit mode');
      assert.ok((pineSrc.match(/guardPostSaveDialogs\(\)/g) || []).length >= 3, 'post-save guards run on commit paths too');
    });
    it('B: setSource throws on fingerprint mismatch (no success-while-corrupt)', () => {
      const setBody = pineSrc.slice(pineSrc.indexOf('export async function setSource'), pineSrc.indexOf('export async function compile'));
      assert.ok(/verification FAILED/.test(setBody), 'setSource throws when the buffer fingerprint mismatches');
      assert.doesNotMatch(setBody.slice(setBody.indexOf('const verified')), /success: true,\s*\n\s*lines_set[\s\S]*buffer_verified: verified/, 'no success:true with buffer_verified:false');
    });
    it('C: findChartTarget throws on lost binding (no silent fallback)', () => {
      assert.ok(/CDP binding lost/.test(connSrc), 'lost bound target throws instead of falling back');
      assert.doesNotMatch(connSrc, /boundTargetId = null; \/\/ bound tab closed — fall back/, 'no silent fallback comment/path');
    });
    it('C: layoutSwitch requires arrival at the requested slug', () => {
      assert.ok(/NOT to the requested layout/.test(uiSrc), 'layoutSwitch verifies arrival, not just any URL change');
    });
    it('D: batch checks readiness result; wait matches exact short-symbol', () => {
      assert.ok(/const ready = await waitForChartReady/.test(batchSrc), 'batch checks the readiness return');
      assert.ok(/EXACT short-symbol match/.test(waitSrc) || /activeShort === want/.test(waitSrc), 'wait uses exact short-symbol match (micro/mini safe)');
    });
    it('F: indicator guard fails CLOSED on unreadable identity + refuses USER/PUB', () => {
      assert.ok(/identity_resolved/.test(indSrc), 'guard tracks whether identity resolved');
      assert.ok(/could not resolve the identity/.test(indSrc), 'unreadable identity is refused (fail closed)');
      assert.ok(/\^\(USER\|PUB\);/.test(indSrc), 'both USER and PUB Pine studies refused');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // F1 — indicator_set_inputs refuses USER Pine studies (chart-wide corruption).
  // ─────────────────────────────────────────────────────────────────────
  describe('F1 indicator_set_inputs guards user Pine studies', () => {
    const indSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'indicators.js'), 'utf8');
    it('refuses when scriptIdPart is USER;*', () => {
      assert.ok(/USER;/.test(indSrc) && /REFUSED for safety/.test(indSrc), 'user-script refusal present');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // G1/G2 — quote_get symbol-mismatch error; draw_shape horizontal_line time.
  // ─────────────────────────────────────────────────────────────────────
  describe('G ergonomics/honesty fixes (structural)', () => {
    const dataSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'data.js'), 'utf8');
    const drawSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'drawing.js'), 'utf8');
    it('G1 quote_get errors on a symbol mismatch instead of mislabeling', () => {
      const q = dataSrc.slice(dataSrc.indexOf('export async function getQuote'));
      assert.ok(/reads the ACTIVE chart only|Refusing to mislabel/.test(q), 'quote_get refuses a mismatched symbol');
    });
    it('G2 draw_shape fills time for horizontal_line only', () => {
      assert.ok(/horizontal_line/.test(drawSrc) && /price-only/.test(drawSrc), 'horizontal_line time-optional handling present');
    });
    it('D2 data_get_ohlcv warns when fewer bars than requested are loaded', () => {
      assert.ok(/data-window limit/.test(dataSrc), 'OHLCV honesty warning present');
    });
    it('D5 pine graphics filter is case-insensitive with exact option', () => {
      assert.ok(/toLowerCase\(\)/.test(dataSrc) && /exactFilter/.test(dataSrc), 'case-insensitive + exact filter');
    });
    it('D1 pine graphics reads bar_time drawings (both xloc buckets)', () => {
      assert.ok(/bar_time/.test(dataSrc) && /collect\(true/.test(dataSrc), 'bar_time collection present');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // A5 — scripts/pine_push.js now carries a save-target guard.
  // ─────────────────────────────────────────────────────────────────────
  describe('A5 pine_push.js save-target guard', () => {
    const pushSrc = readFileSync(join(__dirname, '..', 'scripts', 'pine_push.js'), 'utf8');
    it('requires --expect-target for a commit and refuses on mismatch', () => {
      assert.ok(/--expect-target/.test(pushSrc), 'expect-target guard present');
      assert.ok(/Refusing --commit/.test(pushSrc), 'refuses commit without a matching linked title');
      assert.ok(/save-free/.test(pushSrc), 'defaults to save-free');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // 72a1e38 defect #1/#2/#3 — save-target safety (structural, still present).
  // ─────────────────────────────────────────────────────────────────────
  describe('72a1e38 save-target safety still enforced', () => {
    const pineSrc = readFileSync(join(__dirname, '..', 'src', 'core', 'pine.js'), 'utf8');
    it('pine_new refuses (blank-buffer overwrite trap)', () => {
      assert.ok(/pine_new is disabled for safety/.test(pineSrc), 'newScript refuses');
    });
    it('smartCompile is save-free by default (commit gate)', () => {
      const sc = pineSrc.slice(pineSrc.indexOf('export async function smartCompile'));
      assert.ok(/commit = false/.test(sc) && /needs_commit/.test(sc), 'save-free default + commit gate');
    });
    it('addToChart never commits a save', () => {
      const atc = pineSrc.slice(pineSrc.indexOf('export async function addToChart'));
      assert.ok(/committed_save: false/.test(atc), 'add_to_chart is strictly save-free');
    });
  });
});
