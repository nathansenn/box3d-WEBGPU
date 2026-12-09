import test from 'node:test';
import assert from 'node:assert/strict';
import {auditNedoCloth} from '../../src/engine/nedo-audit.ts';

function audit(positions, triangles = [0, 1, 2], extra = {}) {
  return auditNedoCloth({
    positions, restPositions: [...positions], triangles, pinnedIndices: [], planeY: -20,
    sphere: {center: [20, 20, 20], radius: 1}, ...extra,
  });
}

test('reports finite geometry and the raw displacement of a planted pin', () => {
  const rest = [0, 1, 0, 1, 1, 0, 0, 1, 1], moved = [...rest];
  moved[0] = 0.003; moved[1] += 0.004;
  const result = audit(moved, undefined, {restPositions: rest, pinnedIndices: [0]});
  assert.equal(result.finite, true);
  assert.ok(Math.abs(result.anchorMaxErrorM - 0.005) < 1e-12);
  assert.equal(result.maxColliderPenetrationM, 0);
});

test('a non-finite position reports unavailable metrics rather than false zero collisions', () => {
  const rest = [0, 1, 0, 1, 1, 0, 0, 1, 1];
  for (const [index, bad] of [[0, NaN], [4, Infinity], [8, -Infinity]]) {
    const positions = [...rest]; positions[index] = bad;
    const result = audit(positions, undefined, {restPositions: rest});
    assert.equal(result.finite, false);
    assert.ok(Number.isNaN(result.anchorMaxErrorM));
    assert.ok(Number.isNaN(result.maxColliderPenetrationM));
    assert.ok(Number.isNaN(result.selfIntersections));
    assert.equal(result.checkedTrianglePairs, 0);
  }
});

test('sphere checks the face interior even when every vertex is outside', () => {
  const positions = [-2, 0, -2, 2, 0, -2, 0, 0, 2];
  for (let i = 0; i < positions.length; i += 3) assert.ok(Math.hypot(...positions.slice(i, i + 3)) > 1);
  const result = audit(positions, undefined, {sphere: {center: [0, 0, 0], radius: 1}});
  assert.ok(Math.abs(result.maxColliderPenetrationM - 1) < 1e-12);
});

test('sphere closest-point check includes edges and avoids infinite-plane false positives', () => {
  const positions = [-2, 0, 0, 2, 0, 0, 0, 0, -2];
  const result = audit(positions, undefined, {sphere: {center: [0, 0, 0.5], radius: 1}});
  assert.ok(Math.abs(result.maxColliderPenetrationM - 0.5) < 1e-12);
  const outside = audit(positions, undefined, {sphere: {center: [0, 0, 2], radius: 1}});
  assert.equal(outside.maxColliderPenetrationM, 0);
});

test('plane penetration is reported in meters without hiding the tolerance', () => {
  const result = audit([0, -0.02, 0, 1, 0.2, 0, 0, 0.2, 1], undefined, {planeY: 0, toleranceM: 0.03});
  assert.equal(result.maxColliderPenetrationM, 0.02);
  assert.equal(result.toleranceM, 0.03);
});

test('detects two non-adjacent triangles crossing through their interiors', () => {
  const positions = [-1, 0, -1, 1, 0, -1, 0, 0, 1, 0, -1, -0.5, 0, 1, -0.5, 0, 0, 0.5];
  const result = audit(positions, [0, 1, 2, 3, 4, 5]);
  assert.equal(result.selfIntersections, 1);
  assert.equal(result.checkedTrianglePairs, 1);
});

test('separated triangles are not intersections, including overlapping AABBs', () => {
  const positions = [0, 0, 0, 2, 0, 0, 0, 0, 2, 2, 0, 2, 2, 0, 1.5, 1.5, 0, 2];
  const result = audit(positions, [0, 1, 2, 3, 4, 5]);
  assert.equal(result.selfIntersections, 0);
  assert.equal(result.checkedTrianglePairs, 1);
  const separated = audit([0, 0, 0, 1, 0, 0, 0, 0, 1, 3, 0, 0, 4, 0, 0, 3, 0, 1], [0, 1, 2, 3, 4, 5]);
  assert.equal(separated.checkedTrianglePairs, 0);
});

test('detects coplanar overlap and containment in either winding', () => {
  const positions = [0, 0, 0, 3, 0, 0, 0, 0, 3, 0.2, 0, 0.2, 0.8, 0, 0.2, 0.2, 0, 0.8];
  for (const triangles of [[0, 1, 2, 3, 4, 5], [2, 1, 0, 3, 5, 4]]) {
    assert.equal(audit(positions, triangles).selfIntersections, 1);
  }
});

test('excludes a pair sharing any vertex even when its geometry overlaps', () => {
  const positions = [0, 0, 0, 2, 0, 0, 0, 0, 2, 1, 0, 0, 0, 0, 1];
  const result = audit(positions, [0, 1, 2, 0, 3, 4]);
  assert.equal(result.selfIntersections, 0);
  assert.equal(result.checkedTrianglePairs, 0);
});

test('rejects invalid arrays, rest geometry, indices, and fixture settings', () => {
  const positions = [0, 1, 0, 1, 1, 0, 0, 1, 1];
  assert.throws(() => audit(positions.slice(1)), /triplets/);
  assert.throws(() => audit(positions, [0, 1]), /triplets/);
  assert.throws(() => audit(positions, [0, 1, 3]), /vertex index/);
  assert.throws(() => audit(positions, [0, 1.5, 2]), /vertex index/);
  assert.throws(() => audit(positions, [0, 0, 2]), /repeats/);
  assert.throws(() => audit(positions, [0, 1, 2, 2, 1, 0]), /duplicates/);
  assert.throws(() => audit(positions, undefined, {restPositions: [0, 0, 0, 1, 0, 0, 2, 0, 0]}), /degenerate/);
  assert.throws(() => audit(positions, undefined, {restPositions: [...positions.slice(0, 8), NaN]}), /restPositions/);
  assert.throws(() => audit(positions, undefined, {pinnedIndices: [3]}), /Pinned/);
  assert.throws(() => audit(positions, undefined, {sphere: {center: [0, 0, 0], radius: 0}}), /sphere/);
  assert.throws(() => audit(positions, undefined, {toleranceM: -1}), /tolerance/);
  assert.throws(() => audit(positions, undefined, {planeY: Infinity}), /planeY/);
});
