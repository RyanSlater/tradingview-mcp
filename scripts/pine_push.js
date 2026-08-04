#!/usr/bin/env node
// ============================================================================
// pine_push — push scripts/current.pine into the TradingView Pine editor.
//
// ⚠ SAVE-TARGET GUARD (2026-07-15 overhaul, row A5) ⚠
// The previous version of this script auto-clicked "Save and add to chart" /
// the bare save button with NO check of which script the editor was linked
// to — the exact pattern that destroyed live scripts (KB footgun atom
// 2026-05-30 + addenda; 4 live-script destructions). It now:
//   • clicks ONLY save-free buttons ("Add to chart"/"Update on chart") by
//     default and REFUSES when only save-class buttons exist;
//   • allows a save only with BOTH --commit AND --expect-target "<title>",
//     and only after the editor header title matches that target exactly;
//   • never falls back to Ctrl+Enter (it can commit a save).
//
// Usage:
//   node scripts/pine_push.js                        # inject + save-free render only
//   node scripts/pine_push.js --commit --expect-target "My Script"   # guarded save
// ============================================================================
import CDP from 'chrome-remote-interface';
import { readFileSync } from 'fs';
import { FIND_MONACO_FOR, EDITOR_CHROME_JS, compileClickJS } from '../src/core/pine.js';

const args = process.argv.slice(2);
const COMMIT = args.includes('--commit');
const expectIdx = args.indexOf('--expect-target');
const EXPECT_TARGET = expectIdx !== -1 ? args[expectIdx + 1] : null;
const hostIdx = args.indexOf('--editor-host');
const EDITOR_HOST = hostIdx !== -1 ? args[hostIdx + 1] : null;

if (EDITOR_HOST && !['docked', 'overlay'].includes(EDITOR_HOST)) {
  console.error(`--editor-host must be "docked" or "overlay" (got "${EDITOR_HOST}").`);
  process.exit(2);
}

// HOST SELECTOR (2026-08-04). TV Desktop 3.3.0 can show TWO Pine editors at
// once — the docked bottom panel and an overlay dialog — each linked to a
// DIFFERENT script. Every in-page step below is pinned to ONE of them. With no
// selector and two editors open the shared finder REFUSES rather than picking
// by DOM order, so this script fails closed by default.
const SEL = { target: EXPECT_TARGET, kind: EDITOR_HOST };
const FIND_MONACO = FIND_MONACO_FOR(SEL);

if (COMMIT && !EXPECT_TARGET) {
  console.error('Refusing: --commit requires --expect-target "<editor-linked script title>" (the guard that keeps a save from landing on the wrong script).');
  process.exit(2);
}

// F-B8 phantom-save gate (2026-07-22): the finder is now the canonical
// instance-binding FIND_MONACO from src/core/pine.js (R1 ported — binds the
// VISIBLE editor's own instance, refuses on ambiguity), but this script still
// has NO pine-facade server-side save verification (R2). A committed save
// here could still report success while the server slot stays stale, so
// --commit remains refused. Use the MCP tools for saves.
if (COMMIT) {
  console.error('Refusing --commit: pine_push.js has no server-side save verification (R2 unported — F-B8/F-B1, live incident 2026-07-22). Use the MCP tools instead: pine_smart_compile(commit=true) or pine_save, which verify the save against pine-facade. Save-free push (omit --commit) still works.');
  process.exit(2);
}

const srcPath = new URL('../scripts/current.pine', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
const src = readFileSync(srcPath, 'utf-8');

const targets = await (await fetch('http://localhost:9222/json/list')).json();
const t = targets.find(t => t.url?.includes('tradingview.com'));
if (!t) { console.error('No TradingView target'); process.exit(1); }
const c = await CDP({ host: 'localhost', port: 9222, target: t.id });
await c.Runtime.enable();

async function evaluate(expression) {
  const { result, exceptionDetails } = await c.Runtime.evaluate({ expression, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || 'evaluate failed');
  return result?.value;
}

// Guard 0 (F-B8 port, 2026-07-22): the canonical finder must bind cleanly
// BEFORE anything is written — a binding refusal here is the split-panel
// phantom state, and a blind write would land in a detached model.
const bindProbe = await evaluate(`(function(){ var m = ${FIND_MONACO}; if (!m) return { state: 'not_found' }; if (m.error) return { state: 'refused', error: m.error }; return { state: 'ok', bind_mode: m.bind.mode }; })()`);
if (!bindProbe || bindProbe.state === 'not_found') {
  console.error('No Pine editor Monaco container found — open the Pine Editor first.');
  await c.close(); process.exit(1);
}
if (bindProbe.state === 'refused') {
  console.error(`Monaco instance binding refused (${bindProbe.error}) — multiple editor instances hold different models (split-panel/phantom state, F-B8/F-B1). Refusing to write to an arbitrary one.`);
  await c.close(); process.exit(2);
}
console.log(`Monaco bound: ${bindProbe.bind_mode}`);

// Uses the CANONICAL chrome-resolution prelude imported from src/core/pine.js
// rather than a local copy. This file previously carried its own h2-based
// chain, which TV Desktop 3.3.0 killed (zero <h2> in the document) — a private
// copy is how the drift went unnoticed here after the core was fixed.
const READ_HEADER = `(function(){${EDITOR_CHROME_JS}
  var pick = tvmcpSelectHost(${JSON.stringify(SEL.target)}, ${JSON.stringify(SEL.kind)});
  if (pick.error) return { error: pick.error, hosts: pick.hosts };
  return { title: pick.report.linked_title, host: pick.report.editor_host, hosts: pick.hosts };
})()`;

// Guard 1: the editor-linked title must be readable, must come from the SAME
// host the buffer will be written to, and must match the expected target when a
// commit is requested.
const header = await evaluate(READ_HEADER);
if (header?.error) {
  console.error(`Refusing: could not resolve a single Pine editor (${header.error}). Open editors — `
    + (header.hosts || []).map(h => `${h.editor_host}: ${JSON.stringify(h.linked_title)}`).join(' | ')
    + '. Name the target with --expect-target "<title>" and/or --editor-host docked|overlay.');
  await c.close(); process.exit(2);
}
const linkedTitle = header?.title ?? null;
console.log(`Editor-linked script: ${linkedTitle ?? '(unreadable)'} [host: ${header?.host ?? '?'}]`);
if (COMMIT) {
  if (!linkedTitle) {
    console.error('Refusing --commit: the editor-linked title is not readable — a save could land on an unknown script.');
    await c.close(); process.exit(2);
  }
  if (linkedTitle.trim().toLowerCase() !== EXPECT_TARGET.trim().toLowerCase()) {
    console.error(`Refusing --commit: editor is linked to "${linkedTitle}" but --expect-target is "${EXPECT_TARGET}". Open the intended script first (pine_open with relink=true).`);
    await c.close(); process.exit(2);
  }
}

// Inject source into the buffer (buffer-only; never changes the save target).
// Review fix (Fable, 2026-07-15): ASCII-armor every char >127 to \uXXXX so no
// non-ASCII byte crosses the wire (defends the B1 mojibake vector on the WRITE
// path), and CHUNK large sources into a page-side accumulator (a single ~100KB
// evaluate times out + saturates the CDP target 20-30s — the G3 class). Then
// verify the buffer fingerprint; abort on mismatch (never compile/save corrupt).
function toAsciiJson(s) {
  return JSON.stringify(s).replace(/[-￿]/g, ch => '\\u' + ('0000' + ch.charCodeAt(0).toString(16)).slice(-4));
}
function checksum(v) { let s = 0, n = 0; for (let i = 0; i < v.length; i++) { const cc = v.charCodeAt(i); s = (s + cc * ((i % 97) + 1)) % 4294967291; if (cc > 127) n++; } return { sum32: s, non_ascii: n, chars: v.length }; }
const CHUNK = 30000;
// PAIRING PROOF for the write itself (review 2026-08-04, A3). The bind probe and
// the header read above happened in EARLIER evaluations; from here on every
// finder carries the title that was actually verified, so a host that stops
// linking it mid-run refuses instead of writing into the other editor's buffer.
const WRITE_MONACO = FIND_MONACO_FOR({ ...SEL, expect_title: linkedTitle });
let set;
if (src.length <= CHUNK) {
  set = await evaluate(`(function(){var m=${WRITE_MONACO};if(!m||m.error)return false;m.editor.setValue(${toAsciiJson(src)});return true})()`);
} else {
  await evaluate('window.__tvmcp_push_stage = []; true');
  for (let off = 0; off < src.length; off += CHUNK) {
    const ok = await evaluate(`(function(){window.__tvmcp_push_stage.push(${toAsciiJson(src.slice(off, off + CHUNK))});return window.__tvmcp_push_stage.length})()`);
    if (!ok) { console.error(`Chunked staging failed at offset ${off}`); await c.close(); process.exit(1); }
  }
  set = await evaluate(`(function(){var m=${WRITE_MONACO};var staged=(window.__tvmcp_push_stage||[]).join('');delete window.__tvmcp_push_stage;if(!m||m.error)return false;m.editor.setValue(staged);return true})()`);
}
if (!set) { console.error(`Could not inject into Pine editor — the buffer could not be bound to the editor linked to "${linkedTitle}" (it may have been closed, or now links a different script). Nothing was written.`); await c.close(); process.exit(1); }
// Fingerprint-verify the buffer landed byte-exact (LF-normalized, Monaco CRLF→LF).
const CHECKSUM_JS = `function __cs(v){var s=0,n=0;for(var i=0;i<v.length;i++){var cc=v.charCodeAt(i);s=(s+cc*((i%97)+1))%4294967291;if(cc>127)n++;}return{sum32:s,non_ascii:n,chars:v.length};}`;
const bufFp = await evaluate(`(function(){${CHECKSUM_JS}var m=${WRITE_MONACO};if(!m||m.error)return null;return __cs(m.editor.getValue());})()`);
const wantFp = checksum(src.replace(/\r\n/g, '\n'));
if (!bufFp || bufFp.chars !== wantFp.chars || bufFp.sum32 !== wantFp.sum32) {
  console.error(`Buffer fingerprint MISMATCH after injection (want chars:${wantFp.chars}/sum32:${wantFp.sum32}, got chars:${bufFp?.chars}/sum32:${bufFp?.sum32}). The buffer may be corrupt — refusing to compile/save. Nothing saved.`);
  await c.close(); process.exit(2);
}
console.log(`Pushed ${src.split('\n').length} lines → Pine editor buffer (fingerprint verified)`);

// Click per mode: save-free only, unless the guarded --commit path is active.
// Uses the CANONICAL compileClickJS from src/core/pine.js rather than a local
// copy. The private duplicate this replaces scanned document.querySelectorAll
// ('button') with no host scoping at all — with an overlay open, the only
// save-class button in the document belongs to the OVERLAY, so a docked-targeted
// push could have clicked the wrong editor's save control. A private copy is
// also exactly how the h2 selector drift went unnoticed in this file before.
const clicked = await evaluate(compileClickJS(COMMIT ? 'commit' : 'save_free_only',
  { ...SEL, expect_title: linkedTitle }));

if (clicked?.host_error) {
  console.error(clicked.host_error === 'controls_belong_to_other_host'
    ? `Refusing: the only compile/save controls found (${(clicked.foreign_controls || []).join(', ')}) belong to a DIFFERENT Pine editor than "${linkedTitle}". Nothing was clicked.`
    : `Refusing: could not resolve the editor controls to one host (${clicked.host_error}). Nothing was clicked.`);
  await c.close(); process.exit(2);
}

if (!clicked?.clicked) {
  const avail = clicked?.save_actions_available || [];
  if (avail.length > 0) {
    console.error(`Refusing to save: only save-class buttons are available (${avail.join(', ')}) and --commit was ${COMMIT ? 'blocked by the guard' : 'not passed'}. A save would commit the buffer to "${linkedTitle ?? 'an unknown script'}".`);
  } else {
    console.error('No compile/add controls found — possible dirty-buffer/stale-link state. Recover via pine_open (relink) or pine_neutralize_buffer before pushing.');
  }
  await c.close(); process.exit(2);
}
console.log(`Clicked: ${clicked.clicked}${clicked.committed_save ? ` (SAVE COMMITTED to "${linkedTitle}" — audit pine_list_scripts)` : ' (save-free)'}`);

// Wait then check errors
await new Promise(r => setTimeout(r, 3000));
const errors = await evaluate(`(function(){var m=${WRITE_MONACO};if(!m||m.error)return[];var model=m.editor.getModel();if(!model)return[];var markers=m.env.editor.getModelMarkers({resource:model.uri});return markers.map(function(mk){return{line:mk.startLineNumber,msg:mk.message}})})()`) || [];

if (errors.length === 0) {
  console.log('✅ Compiled clean — 0 errors');
} else {
  console.log(`❌ ${errors.length} errors:`);
  errors.forEach(e => console.log(`  Line ${e.line}: ${e.msg}`));
}

await c.close();
