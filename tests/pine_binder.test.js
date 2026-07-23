/**
 * Unit tests for the F-B8/F-B1 phantom-buffer fixes (2026-07-22):
 *  1. Monaco editor-instance selection (__tvmcpPickEditor) — the pure decision
 *     function embedded in FIND_MONACO that binds the editor whose DOM node is
 *     the visible container, instead of blindly taking getEditors()[0].
 *  2. Server-side save verification (computeSaveCandidates +
 *     decideSaveVerification) — the pure verdict logic behind server_verified.
 *
 * Run: node --test tests/pine_binder.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PICK_EDITOR_JS,
  computeSaveCandidates,
  decideSaveVerification,
  sourceChecksum,
} from '../src/core/pine.js';

// Materialize the in-page function string exactly as the page would see it.
const pickEditor = new Function(`${PICK_EDITOR_JS}; return __tvmcpPickEditor;`)();

function fact({ matches = false, attached = false, visible = false, modelId = null } = {}) {
  return { matches, attached, visible, modelId };
}

describe('__tvmcpPickEditor (Monaco instance selection)', () => {
  it('regression 2026-07-22: prefers the container-matched visible editor over a detached editors[0]', () => {
    // Live defect state: getEditors()[0] was an off-DOM phantom holding stale
    // writes; index 1 was the visible split-panel editor the DOM finder found.
    const facts = [
      fact({ matches: false, attached: false, visible: false, modelId: 'phantom' }),
      fact({ matches: true, attached: true, visible: true, modelId: 'real' }),
    ];
    const pick = pickEditor(facts);
    assert.equal(pick.error, undefined);
    assert.equal(pick.index, 1);
    assert.equal(pick.mode, 'container_match');
  });

  it('binds the single docked editor (normal state)', () => {
    const pick = pickEditor([fact({ matches: true, attached: true, visible: true, modelId: 'm1' })]);
    assert.deepEqual({ index: pick.index, mode: pick.mode }, { index: 0, mode: 'container_match' });
  });

  it('binds a hidden container-matched editor (legacy collapsed-panel behavior)', () => {
    const pick = pickEditor([fact({ matches: true, attached: true, visible: false, modelId: 'm1' })]);
    assert.equal(pick.index, 0);
    assert.equal(pick.mode, 'container_match');
  });

  it('refuses when ALL editors are detached (the phantom state must never be silently bound)', () => {
    const pick = pickEditor([
      fact({ modelId: 'a' }),
      fact({ modelId: 'b' }),
    ]);
    assert.equal(pick.error, 'no_attached_editor');
  });

  it('refuses when no editor list is available', () => {
    assert.equal(pickEditor([]).error, 'no_editors');
  });

  it('falls back to the sole visible editor when container match fails', () => {
    const facts = [
      fact({ attached: false, modelId: 'ghost' }),
      fact({ attached: true, visible: true, modelId: 'real' }),
    ];
    const pick = pickEditor(facts);
    assert.equal(pick.index, 1);
    assert.equal(pick.mode, 'visible_fallback');
  });

  it('refuses when multiple visible editors hold DIFFERENT models and none matches the container', () => {
    const facts = [
      fact({ attached: true, visible: true, modelId: 'm1' }),
      fact({ attached: true, visible: true, modelId: 'm2' }),
    ];
    assert.equal(pickEditor(facts).error, 'ambiguous_visible_editors');
  });

  it('accepts multiple visible editors that SHARE one model (split view of one document)', () => {
    const facts = [
      fact({ attached: true, visible: true, modelId: 'shared' }),
      fact({ attached: true, visible: true, modelId: 'shared' }),
    ];
    const pick = pickEditor(facts);
    assert.equal(pick.index, 0);
    assert.equal(pick.mode, 'visible_shared_model');
  });

  it('treats a null modelId as unprovable agreement (refuses)', () => {
    const facts = [
      fact({ attached: true, visible: true, modelId: null }),
      fact({ attached: true, visible: true, modelId: null }),
    ];
    assert.equal(pickEditor(facts).error, 'ambiguous_visible_editors');
  });

  it('multiple container matches with differing models refuse', () => {
    const facts = [
      fact({ matches: true, attached: true, visible: true, modelId: 'm1' }),
      fact({ matches: true, attached: true, visible: true, modelId: 'm2' }),
    ];
    assert.equal(pickEditor(facts).error, 'ambiguous_container_match');
  });

  it('binds the sole attached (hidden) editor when nothing is visible and nothing matches', () => {
    const facts = [
      fact({ attached: false, modelId: 'ghost' }),
      fact({ attached: true, visible: false, modelId: 'real' }),
    ];
    const pick = pickEditor(facts);
    assert.equal(pick.index, 1);
    assert.equal(pick.mode, 'attached_fallback');
  });

  it('accepts multiple container matches that SHARE one model (prefers a visible one)', () => {
    const facts = [
      fact({ matches: true, attached: true, visible: false, modelId: 'shared' }),
      fact({ matches: true, attached: true, visible: true, modelId: 'shared' }),
    ];
    const pick = pickEditor(facts);
    assert.equal(pick.error, undefined);
    assert.equal(pick.index, 1);
    assert.equal(pick.mode, 'container_match_shared_model');
  });

  it('accepts multiple attached (hidden) editors that SHARE one model', () => {
    const facts = [
      fact({ attached: true, visible: false, modelId: 'shared' }),
      fact({ attached: true, visible: false, modelId: 'shared' }),
    ];
    const pick = pickEditor(facts);
    assert.equal(pick.index, 0);
    assert.equal(pick.mode, 'attached_shared_model');
  });

  it('refuses multiple attached (hidden) editors holding DIFFERENT models', () => {
    const facts = [
      fact({ attached: true, visible: false, modelId: 'm1' }),
      fact({ attached: true, visible: false, modelId: 'm2' }),
    ];
    assert.equal(pickEditor(facts).error, 'ambiguous_attached_editors');
  });
});

describe('computeSaveCandidates (which server scripts to content-check after a save)', () => {
  const pre = [
    { id: 'USER;aaa', version: 12, modified: 1000 },
    { id: 'USER;bbb', version: 3, modified: 900 },
  ];

  it('flags a version-bumped script', () => {
    const post = [
      { id: 'USER;aaa', version: 13, modified: 2000 },
      { id: 'USER;bbb', version: 3, modified: 900 },
    ];
    const cands = computeSaveCandidates({ pre, post, titleMatchIds: [] });
    assert.deepEqual(cands.map(c => c.id), ['USER;aaa']);
    assert.equal(cands[0].version_pre, 12);
    assert.equal(cands[0].version_post, 13);
    assert.equal(cands[0].version_bumped, true);
    assert.equal(cands[0].is_new, false);
  });

  it('flags a brand-new script (first save through the name dialog)', () => {
    const post = [...pre, { id: 'USER;ccc', version: 1, modified: 2000 }];
    const cands = computeSaveCandidates({ pre, post, titleMatchIds: [] });
    assert.deepEqual(cands.map(c => c.id), ['USER;ccc']);
    assert.equal(cands[0].is_new, true);
  });

  it('flags a modified-timestamp change even without a version bump', () => {
    const post = [
      { id: 'USER;aaa', version: 12, modified: 3000 },
      { id: 'USER;bbb', version: 3, modified: 900 },
    ];
    const cands = computeSaveCandidates({ pre, post, titleMatchIds: [] });
    assert.deepEqual(cands.map(c => c.id), ['USER;aaa']);
    assert.equal(cands[0].version_bumped, false);
  });

  it('includes linked-title matches (no-op save: nothing changed server-side) and dedupes', () => {
    const post = pre.map(s => ({ ...s }));
    const cands = computeSaveCandidates({ pre, post, titleMatchIds: ['USER;aaa', 'USER;aaa'] });
    assert.deepEqual(cands.map(c => c.id), ['USER;aaa']);
    assert.equal(cands[0].version_bumped, false);
  });

  it('changed scripts rank before mere title matches', () => {
    const post = [
      { id: 'USER;aaa', version: 12, modified: 1000 },
      { id: 'USER;bbb', version: 4, modified: 2000 },
    ];
    const cands = computeSaveCandidates({ pre, post, titleMatchIds: ['USER;aaa'] });
    assert.deepEqual(cands.map(c => c.id), ['USER;bbb', 'USER;aaa']);
  });

  it('M4: the linked-title match survives the candidate cap even when many scripts changed', () => {
    const preMany = [];
    const postMany = [];
    for (let i = 0; i < 8; i++) {
      preMany.push({ id: 'USER;chg' + i, version: 1, modified: 100 });
      postMany.push({ id: 'USER;chg' + i, version: 2, modified: 200 }); // all version-bumped
    }
    // The intended target is a no-op save (unchanged) and only reachable via title.
    preMany.push({ id: 'USER;target', version: 5, modified: 300 });
    postMany.push({ id: 'USER;target', version: 5, modified: 300 });
    const cands = computeSaveCandidates({ pre: preMany, post: postMany, titleMatchIds: ['USER;target'] });
    assert.ok(cands.some(c => c.id === 'USER;target'), 'linked-title target must not be sliced off by the cap');
  });

  it('handles a missing pre snapshot (verification still possible via title matches)', () => {
    const post = [{ id: 'USER;aaa', version: 12, modified: 1000 }];
    const cands = computeSaveCandidates({ pre: null, post, titleMatchIds: ['USER;aaa'] });
    assert.deepEqual(cands.map(c => c.id), ['USER;aaa']);
    assert.equal(cands[0].version_pre, null);
  });

  it('compares pine-facade STRING versions correctly (live probe 2026-07-22: version is "13.0", not 13)', () => {
    const preS = [{ id: 'USER;rt', version: '12.0', modified: 1000 }];
    const postS = [{ id: 'USER;rt', version: '13.0', modified: 2000 }];
    const cands = computeSaveCandidates({ pre: preS, post: postS, titleMatchIds: [] });
    assert.equal(cands[0].version_bumped, true);
  });

  it('orders dotted versions numerically per segment ("13.10" > "13.9")', () => {
    const preS = [{ id: 'USER;rt', version: '13.9', modified: 1000 }];
    const postS = [{ id: 'USER;rt', version: '13.10', modified: 2000 }];
    const cands = computeSaveCandidates({ pre: preS, post: postS, titleMatchIds: [] });
    assert.equal(cands[0].version_bumped, true);
  });
});

describe('decideSaveVerification (server_verified verdict)', () => {
  const buffer = 'indicator("RT")\nplot(close)\n';
  const bufferFp = sourceChecksum(buffer);
  const otherFp = sourceChecksum(buffer + '// stale rev\n');

  it('verifies when a bumped script now holds exactly the buffer content', () => {
    const candidates = [{ id: 'USER;aaa', version_pre: 12, version_post: 13, version_bumped: true, is_new: false }];
    const verdict = decideSaveVerification({
      bufferFp,
      candidates,
      contents: [{ id: 'USER;aaa', fp: { chars: bufferFp.chars, sum32: bufferFp.sum32 } }],
    });
    assert.equal(verdict.server_verified, true);
    assert.equal(verdict.matched.id, 'USER;aaa');
    assert.equal(verdict.matched.version_bumped, true);
  });

  it('REFUSES the 2026-07-22 phantom save: server still holds the old rev', () => {
    const candidates = [{ id: 'USER;aaa', version_pre: 12, version_post: 12, version_bumped: false, is_new: false }];
    const verdict = decideSaveVerification({
      bufferFp,
      candidates,
      contents: [{ id: 'USER;aaa', fp: { chars: otherFp.chars, sum32: otherFp.sum32 } }],
    });
    assert.equal(verdict.server_verified, false);
    assert.equal(verdict.matched, null);
  });

  it('accepts a no-op save (no version bump, but server content equals the buffer)', () => {
    // A real no-op save's candidate reaches decideSaveVerification via the
    // editor-linked title arm (nothing changed server-side), so it is a title
    // match — pass titleMatchIds to model that (target-anchored path).
    const candidates = [{ id: 'USER;aaa', version_pre: 12, version_post: 12, version_bumped: false, is_new: false }];
    const verdict = decideSaveVerification({
      bufferFp,
      candidates,
      contents: [{ id: 'USER;aaa', fp: { chars: bufferFp.chars, sum32: bufferFp.sum32 } }],
      titleMatchIds: ['USER;aaa'],
    });
    assert.equal(verdict.server_verified, true);
    assert.equal(verdict.matched.version_bumped, false);
  });

  it('C1 fix: does NOT verify when the linked target is stale and only an UNRELATED script matches', () => {
    // Phantom save: the editor-linked USER;aaa still holds the OLD rev; an
    // unrelated USER;zzz (mere modified-timestamp shift) coincidentally holds
    // the buffer content. Must NOT report the save as verified.
    const candidates = [
      { id: 'USER;zzz', version_pre: 4, version_post: 4, version_bumped: false, is_new: false },
      { id: 'USER;aaa', version_pre: 12, version_post: 12, version_bumped: false, is_new: false },
    ];
    const verdict = decideSaveVerification({
      bufferFp,
      candidates,
      contents: [
        { id: 'USER;zzz', fp: { chars: bufferFp.chars, sum32: bufferFp.sum32 } },
        { id: 'USER;aaa', fp: { chars: otherFp.chars, sum32: otherFp.sum32 } },
      ],
      titleMatchIds: ['USER;aaa'],
    });
    assert.equal(verdict.server_verified, false);
    assert.equal(verdict.matched, null);
    assert.equal(verdict.target_anchored, true);
  });

  it('C1 fix: an unrelated timestamp-only match does NOT verify when the target is unknown', () => {
    // No linked title (titleMatchIds empty): a bare modified-timestamp shift with
    // a coincidental content collision is too weak to trust — require a real write.
    const candidates = [{ id: 'USER;zzz', version_pre: 4, version_post: 4, version_bumped: false, is_new: false }];
    const verdict = decideSaveVerification({
      bufferFp,
      candidates,
      contents: [{ id: 'USER;zzz', fp: { chars: bufferFp.chars, sum32: bufferFp.sum32 } }],
      titleMatchIds: [],
    });
    assert.equal(verdict.server_verified, false);
  });

  it('verifies via the linked target when it holds the buffer even if an unrelated script also matches', () => {
    const candidates = [
      { id: 'USER;zzz', version_pre: 4, version_post: 4, version_bumped: false, is_new: false },
      { id: 'USER;aaa', version_pre: 12, version_post: 13, version_bumped: true, is_new: false },
    ];
    const verdict = decideSaveVerification({
      bufferFp,
      candidates,
      contents: [
        { id: 'USER;zzz', fp: { chars: bufferFp.chars, sum32: bufferFp.sum32 } },
        { id: 'USER;aaa', fp: { chars: bufferFp.chars, sum32: bufferFp.sum32 } },
      ],
      titleMatchIds: ['USER;aaa'],
    });
    assert.equal(verdict.server_verified, true);
    assert.equal(verdict.matched.id, 'USER;aaa');
  });

  it('is not verified when no contents could be fetched', () => {
    const verdict = decideSaveVerification({ bufferFp, candidates: [], contents: [] });
    assert.equal(verdict.server_verified, false);
  });

  it('ignores candidates whose content fetch failed (fp null)', () => {
    const candidates = [{ id: 'USER;aaa', version_pre: 12, version_post: 13, version_bumped: true, is_new: false }];
    const verdict = decideSaveVerification({
      bufferFp,
      candidates,
      contents: [{ id: 'USER;aaa', fp: null }],
    });
    assert.equal(verdict.server_verified, false);
  });
});
