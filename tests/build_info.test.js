/**
 * Build-info tests — no TradingView connection needed.
 *
 * Covers the server-build stamp added after the 2026-07-22 fixed-build
 * verification incident: a long-lived MCP server process keeps the code it
 * loaded at spawn, so tv_health_check must report WHICH build this process
 * is actually running (server_build) and when it started (server_started).
 *
 * Run: node --test tests/build_info.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { captureBuildInfo } from '../src/build-info.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('build-info', () => {
  const info = captureBuildInfo();

  it('build is a short git hash (with optional dirty marker) or the literal "unknown"', () => {
    assert.equal(typeof info.build, 'string');
    assert.ok(info.build.length > 0, 'must be non-empty');
    assert.match(info.build, /^(unknown|[0-9a-f]{7,40}(-dirty|-dirty-unknown)?)$/);
  });

  it('build resolves to a real hash when running from a git checkout', () => {
    // The test suite always runs from the repo, so the fallback must NOT
    // have been taken here — 'unknown' in this environment means the git
    // call itself broke (regression in gitBuild()).
    assert.notEqual(info.build, 'unknown');
  });

  it('capture is memoized — repeat calls return the same object', () => {
    assert.equal(captureBuildInfo(), info);
  });

  it('started is a valid ISO timestamp matching THIS process start', () => {
    assert.equal(typeof info.started, 'string');
    const started = Date.parse(info.started);
    assert.ok(!Number.isNaN(started), 'must parse as a date');
    // started derives from process.uptime(): it can't be in the future and
    // can't predate this test process by more than the suite's own runtime.
    assert.ok(started <= Date.now() + 1000, 'must not be in the future');
    assert.ok(Date.now() - started < 5 * 60 * 1000, 'must be from this process, not a stale constant');
  });

  it('wiring: healthCheck and the tool error path carry the stamp; the server captures at spawn (static check, no CDP)', () => {
    // healthCheck() itself needs a live CDP target; assert the wiring
    // textually so a refactor that drops the fields fails loudly offline.
    const coreSrc = readFileSync(join(ROOT, 'src', 'core', 'health.js'), 'utf8');
    assert.ok(coreSrc.includes('captureBuildInfo'), 'core health.js must use captureBuildInfo');
    assert.ok(coreSrc.includes('server_build'), 'core healthCheck must report server_build');
    assert.ok(coreSrc.includes('server_started'), 'core healthCheck must report server_started');
    const toolSrc = readFileSync(join(ROOT, 'src', 'tools', 'health.js'), 'utf8');
    assert.ok(toolSrc.includes('serverBuildFields'), 'tv_health_check error path must still report the stamp');
    const serverSrc = readFileSync(join(ROOT, 'src', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('captureBuildInfo()'), 'server.js must capture eagerly at spawn');
  });
});
