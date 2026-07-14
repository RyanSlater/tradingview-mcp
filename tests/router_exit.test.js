/**
 * CLI router exit-code tests — no TradingView connection needed.
 *
 * Covers the fix that makes `execute()` exit NONZERO when a handler RETURNS a
 * refusal object ({ success: false }) instead of throwing. The save-free Pine
 * tools (pine_add_to_chart, pine_smart_compile without commit) return such
 * refusals, and scripts must be able to detect them via the process exit code.
 *
 * Each case spawns a tiny module that registers a synthetic command returning a
 * fixed object, so no CDP/network is involved.
 *
 * Run: node --test tests/router_exit.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROUTER_URL = pathToFileURL(join(__dirname, '..', 'src', 'cli', 'router.js')).href;

function runReturning(obj) {
  const tmp = join(__dirname, `_router_exit_${process.pid}_${Math.random().toString(36).slice(2)}.mjs`);
  const script =
    `import { register, run } from ${JSON.stringify(ROUTER_URL)};\n` +
    `register('faketest', { description: 'synthetic', handler: () => (${JSON.stringify(obj)}) });\n` +
    `await run(['node', 'tv', 'faketest']);\n`;
  writeFileSync(tmp, script);
  try {
    execFileSync('node', [tmp], { encoding: 'utf-8', timeout: 15000 });
    return 0;
  } catch (err) {
    return err.status;
  } finally {
    unlinkSync(tmp);
  }
}

describe('CLI router — exit code reflects result.success', () => {
  it('exits 0 when the handler result has success:true', () => {
    assert.equal(runReturning({ success: true, data: 1 }), 0);
  });

  it('exits 1 when the handler result has success:false (a refusal)', () => {
    assert.equal(runReturning({ success: false, error: 'refused' }), 1);
  });

  it('exits 0 when the result object has no success field', () => {
    assert.equal(runReturning({ value: 42 }), 0);
  });
});
