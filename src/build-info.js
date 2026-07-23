/**
 * Build identity for THIS process — which code it actually loaded.
 *
 * Motivation (2026-07-22 fixed-build verification incident): a long-lived MCP
 * server process keeps whatever code it loaded at spawn — the repo on disk can
 * be newer than the code actually running, and a stale server passes every
 * functional check while silently missing new behavior. tv_health_check
 * reports these fields so any session can prove WHICH build its server
 * process loaded instead of inferring it from result-shape differences.
 *
 * Capture semantics: captureBuildInfo() is memoized. src/server.js calls it
 * eagerly at startup so the long-lived server stamps the disk state at spawn
 * (capturing later could read a hash the process never loaded — the exact lie
 * this feature exists to prevent). Short-lived CLI processes capture lazily on
 * their first health call, so `tv` subcommands unrelated to health never pay
 * the git-subprocess cost; their spawn-to-capture window is milliseconds.
 */
import { execSync } from 'child_process';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const GIT_OPTS = { cwd: repoRoot, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true };

function gitBuild() {
  // Refuse to stamp unless THIS package root is a git checkout (.git may be a
  // dir or, in worktrees/submodules, a file). Without this, git walks UP from
  // repoRoot and a vendored/no-.git deploy would confidently report the hash
  // of some unrelated parent repo — worse than 'unknown'.
  if (!existsSync(join(repoRoot, '.git'))) return 'unknown';
  let hash;
  try {
    hash = execSync('git rev-parse --short HEAD', GIT_OPTS).toString().trim();
  } catch {
    return 'unknown'; // git unavailable or the checkout is unreadable
  }
  if (!hash) return 'unknown';
  try {
    // -uno: only tracked-file modifications count — untracked scratch files
    // (screenshots/, scripts/current.pine leftovers) don't change loaded code.
    const dirty = execSync('git status --porcelain -uno', GIT_OPTS).toString().trim();
    return dirty ? `${hash}-dirty` : hash;
  } catch {
    // Dirty-state unknowable — say so rather than passing as verified-clean.
    return `${hash}-dirty-unknown`;
  }
}

let captured = null;

/** Memoized: {build, started}. started is derived from process.uptime(), so
 * it reports actual process start no matter when the capture runs. */
export function captureBuildInfo() {
  if (!captured) {
    captured = {
      build: gitBuild(),
      started: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    };
  }
  return captured;
}
