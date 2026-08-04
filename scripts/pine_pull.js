#!/usr/bin/env node
// Pull current Pine Script source from TradingView editor → scripts/current.pine
// F-B8/F-B1 port (2026-07-22): uses the canonical FIND_MONACO from src/core —
// binds the VISIBLE editor's own Monaco instance and refuses on instance
// ambiguity, instead of the old blind getEditors()[0] (which read a detached
// phantom model in the split-panel presentation).
import CDP from 'chrome-remote-interface';
import { writeFileSync } from 'fs';
import { FIND_MONACO_FOR } from '../src/core/pine.js';

// HOST SELECTOR (2026-08-04): TV Desktop 3.3.0 can show a DOCKED and an OVERLAY
// Pine editor at once, each holding a DIFFERENT script. Pulling "the" editor is
// ambiguous in that state, so with no selector the finder REFUSES rather than
// silently writing one of the two scripts into current.pine — which would then
// be pushed back over the other one.
//   node scripts/pine_pull.js --editor-host overlay
//   node scripts/pine_pull.js --expect-target "[R.S.] Regime Tile - Universal"
const args = process.argv.slice(2);
const hostIdx = args.indexOf('--editor-host');
const EDITOR_HOST = hostIdx !== -1 ? args[hostIdx + 1] : null;
const targetIdx = args.indexOf('--expect-target');
const TARGET = targetIdx !== -1 ? args[targetIdx + 1] : null;
if (EDITOR_HOST && !['docked', 'overlay'].includes(EDITOR_HOST)) {
  console.error(`--editor-host must be "docked" or "overlay" (got "${EDITOR_HOST}").`);
  process.exit(2);
}
const FIND_MONACO = FIND_MONACO_FOR({ target: TARGET, kind: EDITOR_HOST });

const targets = await (await fetch('http://localhost:9222/json/list')).json();
const t = targets.find(t => t.url?.includes('tradingview.com'));
if (!t) { console.error('No TradingView target'); process.exit(1); }
const c = await CDP({ host: 'localhost', port: 9222, target: t.id });
await c.Runtime.enable();

const res = (await c.Runtime.evaluate({
  expression: `(function(){ var m = ${FIND_MONACO}; if (!m) return { state: 'not_found' }; if (m.error) return { state: 'refused', error: m.error }; return { state: 'ok', bind_mode: m.bind.mode, host: m.bind.host, linked_title: m.bind.host_title, src: m.editor.getValue() }; })()`,
  returnByValue: true,
})).result?.value;

if (!res || res.state === 'not_found') { console.error('Could not read Pine editor (no Monaco container — is the editor open?)'); await c.close(); process.exit(1); }
if (res.state === 'refused') {
  console.error(`Monaco instance binding refused (${res.error}) — the buffer could not be pinned to exactly one Pine editor (two editors open, or the split-panel/phantom state). Not reading an arbitrary one. Name it with --editor-host docked|overlay or --expect-target "<title>".`);
  await c.close(); process.exit(2);
}

const outPath = new URL('../scripts/current.pine', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
writeFileSync(outPath, res.src);
// The linked title travels with the bytes: a pull that does not say WHICH
// script it read is how the wrong source gets pushed back over another later.
console.log(`Pulled ${res.src.split('\n').length} lines of "${res.linked_title ?? '(title unreadable)'}" [host: ${res.host}, bind: ${res.bind_mode}] → scripts/current.pine`);
await c.close();
