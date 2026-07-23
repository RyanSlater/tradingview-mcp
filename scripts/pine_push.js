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

const args = process.argv.slice(2);
const COMMIT = args.includes('--commit');
const expectIdx = args.indexOf('--expect-target');
const EXPECT_TARGET = expectIdx !== -1 ? args[expectIdx + 1] : null;

if (COMMIT && !EXPECT_TARGET) {
  console.error('Refusing: --commit requires --expect-target "<editor-linked script title>" (the guard that keeps a save from landing on the wrong script).');
  process.exit(2);
}

// F-B8 phantom-save gate (2026-07-22): this script's FIND_MONACO below still
// blindly binds getEditors()[0] and has NO pine-facade server-side save
// verification. In the split-panel presentation that finder can bind a detached
// off-DOM model, so a "save" no-ops server-side while the in-page fingerprint
// round-trips self-consistently (two live scripts were destroyed by silent
// saves). Until R1+R2 from src/core/pine.js are ported here, refuse to commit.
if (COMMIT) {
  console.error('Refusing --commit: pine_push.js is NOT phantom-save-safe (blind getEditors()[0] finder, no server-side verification — F-B8/F-B1, live incident 2026-07-22). Use the MCP tools instead: pine_smart_compile(commit=true) or pine_save, which bind the VISIBLE editor instance and verify the save against pine-facade. Save-free push (omit --commit) still works.');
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

const FIND_MONACO = `(function(){var cont=null;var tagged=document.querySelectorAll(".monaco-editor.pine-editor-monaco");for(var t2=0;t2<tagged.length;t2++){if(tagged[t2].offsetParent!==null){cont=tagged[t2];break}}if(!cont){var all=document.querySelectorAll(".monaco-editor");for(var a=0;a<all.length;a++){if(all[a].offsetParent===null)continue;if(all[a].closest('[role="dialog"],[class*="dialog"],[data-dialog-name]')){cont=all[a];break}}}if(!cont&&tagged.length>0)cont=tagged[0];if(!cont)return null;var el=cont;var fk;for(var i=0;i<20;i++){if(!el)break;fk=Object.keys(el).find(function(k){return k.startsWith("__reactFiber$")});if(fk)break;el=el.parentElement}if(!fk)return null;var cur=el[fk];for(var d=0;d<15;d++){if(!cur)break;if(cur.memoizedProps&&cur.memoizedProps.value&&cur.memoizedProps.value.monacoEnv){var env=cur.memoizedProps.value.monacoEnv;if(env.editor&&typeof env.editor.getEditors==="function"){var eds=env.editor.getEditors();if(eds.length>0)return{editor:eds[0],env:env}}}cur=cur.return}return null})()`;

const READ_HEADER = `(function(){function fh(scope){if(!scope)return null;var cands=scope.querySelectorAll('h2[class*="label"],[class*="headerTitles"] h2,[data-name="pine-editor-title"]');for(var i=0;i<cands.length;i++){if(cands[i].offsetParent!==null&&cands[i].textContent.trim())return cands[i]}return null}var el=document.querySelector("h2.label-k49p41Es");if(el&&el.offsetParent===null)el=null;if(!el)el=fh(document.querySelector('[class*="pine-editor"]'));if(!el)el=fh(document);return el?el.textContent.trim():null})()`;

// Guard 1: the editor-linked title must be readable, and must match the
// expected target when a commit is requested.
const linkedTitle = await evaluate(READ_HEADER);
console.log(`Editor-linked script: ${linkedTitle ?? '(unreadable)'}`);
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
let set;
if (src.length <= CHUNK) {
  set = await evaluate(`(function(){var m=${FIND_MONACO};if(!m)return false;m.editor.setValue(${toAsciiJson(src)});return true})()`);
} else {
  await evaluate('window.__tvmcp_push_stage = []; true');
  for (let off = 0; off < src.length; off += CHUNK) {
    const ok = await evaluate(`(function(){window.__tvmcp_push_stage.push(${toAsciiJson(src.slice(off, off + CHUNK))});return window.__tvmcp_push_stage.length})()`);
    if (!ok) { console.error(`Chunked staging failed at offset ${off}`); await c.close(); process.exit(1); }
  }
  set = await evaluate(`(function(){var m=${FIND_MONACO};var staged=(window.__tvmcp_push_stage||[]).join('');delete window.__tvmcp_push_stage;if(!m)return false;m.editor.setValue(staged);return true})()`);
}
if (!set) { console.error('Could not inject into Pine editor'); await c.close(); process.exit(1); }
// Fingerprint-verify the buffer landed byte-exact (LF-normalized, Monaco CRLF→LF).
const CHECKSUM_JS = `function __cs(v){var s=0,n=0;for(var i=0;i<v.length;i++){var cc=v.charCodeAt(i);s=(s+cc*((i%97)+1))%4294967291;if(cc>127)n++;}return{sum32:s,non_ascii:n,chars:v.length};}`;
const bufFp = await evaluate(`(function(){${CHECKSUM_JS}var m=${FIND_MONACO};if(!m)return null;return __cs(m.editor.getValue());})()`);
const wantFp = checksum(src.replace(/\r\n/g, '\n'));
if (!bufFp || bufFp.chars !== wantFp.chars || bufFp.sum32 !== wantFp.sum32) {
  console.error(`Buffer fingerprint MISMATCH after injection (want chars:${wantFp.chars}/sum32:${wantFp.sum32}, got chars:${bufFp?.chars}/sum32:${bufFp?.sum32}). The buffer may be corrupt — refusing to compile/save. Nothing saved.`);
  await c.close(); process.exit(2);
}
console.log(`Pushed ${src.split('\n').length} lines → Pine editor buffer (fingerprint verified)`);

// Click per mode: save-free only, unless the guarded --commit path is active.
const clicked = await evaluate(`(function(){
  function norm(s){return (s||'').replace(/\\s+/g,' ').trim()}
  function dedupe(s){if(s.length>0&&s.length%2===0){var h=s.substring(0,s.length/2);if(h+h===s)return h}return s}
  var saveFree=null,saveFreeLabel=null,saveAndAdd=null,pineSave=null;
  var btns=document.querySelectorAll('button');
  for(var i=0;i<btns.length;i++){var b=btns[i];if(b.offsetParent===null)continue;var text=dedupe(norm(b.textContent));
    if(!saveAndAdd&&/^save and add to chart$/i.test(text)){saveAndAdd=b;continue}
    if(!saveFree&&/^(add to chart|update on chart)$/i.test(text)){saveFree=b;saveFreeLabel=text;continue}
    if(!pineSave&&b.className.indexOf('saveButton')!==-1){pineSave=b}}
  if(saveFree){saveFree.click();return{clicked:saveFreeLabel,committed_save:false}}
  if(${JSON.stringify(COMMIT)}){
    if(saveAndAdd){saveAndAdd.click();return{clicked:'Save and add to chart',committed_save:true}}
    if(pineSave){pineSave.click();return{clicked:'Pine Save',committed_save:true}}}
  var avail=[];if(saveAndAdd)avail.push('Save and add to chart');if(pineSave)avail.push('Pine Save');
  return{clicked:null,committed_save:false,save_actions_available:avail}
})()`);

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
const errors = await evaluate(`(function(){var m=${FIND_MONACO};if(!m)return[];var model=m.editor.getModel();if(!model)return[];var markers=m.env.editor.getModelMarkers({resource:model.uri});return markers.map(function(mk){return{line:mk.startLineNumber,msg:mk.message}})})()`) || [];

if (errors.length === 0) {
  console.log('✅ Compiled clean — 0 errors');
} else {
  console.log(`❌ ${errors.length} errors:`);
  errors.forEach(e => console.log(`  Line ${e.line}: ${e.msg}`));
}

await c.close();
