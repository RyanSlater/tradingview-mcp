#!/usr/bin/env node
// Pull current Pine Script source from TradingView editor → scripts/current.pine
// F-B8/F-B1 port (2026-07-22): uses the canonical FIND_MONACO from src/core —
// binds the VISIBLE editor's own Monaco instance and refuses on instance
// ambiguity, instead of the old blind getEditors()[0] (which read a detached
// phantom model in the split-panel presentation).
import CDP from 'chrome-remote-interface';
import { writeFileSync } from 'fs';
import { FIND_MONACO } from '../src/core/pine.js';

const targets = await (await fetch('http://localhost:9222/json/list')).json();
const t = targets.find(t => t.url?.includes('tradingview.com'));
if (!t) { console.error('No TradingView target'); process.exit(1); }
const c = await CDP({ host: 'localhost', port: 9222, target: t.id });
await c.Runtime.enable();

const res = (await c.Runtime.evaluate({
  expression: `(function(){ var m = ${FIND_MONACO}; if (!m) return { state: 'not_found' }; if (m.error) return { state: 'refused', error: m.error }; return { state: 'ok', bind_mode: m.bind.mode, src: m.editor.getValue() }; })()`,
  returnByValue: true,
})).result?.value;

if (!res || res.state === 'not_found') { console.error('Could not read Pine editor (no Monaco container — is the editor open?)'); await c.close(); process.exit(1); }
if (res.state === 'refused') { console.error(`Monaco instance binding refused (${res.error}) — multiple editor instances hold different models (split-panel/phantom state). Not reading an arbitrary one.`); await c.close(); process.exit(2); }

const outPath = new URL('../scripts/current.pine', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
writeFileSync(outPath, res.src);
console.log(`Pulled ${res.src.split('\n').length} lines (bind: ${res.bind_mode}) → scripts/current.pine`);
await c.close();
