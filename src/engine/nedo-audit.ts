/**
 * Independent, discrete geometry checks for the optional NeDO cloth pilot.
 * This module neither reads NeDO contact pairs nor changes simulation state.
 *
 * Numerical background: closest point on a triangle/segment, separating axes,
 * and segment/triangle tests (Christer Ericson, Real-Time Collision Detection,
 * sections 5.1.2, 5.1.5, 5.1.9, 5.2.1, 5.2.10 and 5.3.6):
 * https://realtimecollisiondetection.net/books/rtcd/toc/
 *
 * These are floating-point snapshot diagnostics, not exact predicates or CCD.
 * Contacts within tolerance count conservatively as intersections. Pairs that
 * share any vertex are excluded; passing does not certify adjacent-face folds,
 * finite cloth thickness, or motion between captured substeps.
 */

type Vec3 = readonly [number, number, number];

export interface NedoClothAuditInput {
  positions: ArrayLike<number>;
  restPositions: ArrayLike<number>;
  triangles: ArrayLike<number>;
  pinnedIndices: readonly number[];
  planeY: number;
  sphere: {center: Vec3; radius: number};
  toleranceM?: number;
}

export interface NedoClothAudit {
  finite: boolean;
  anchorMaxErrorM: number;
  /** Raw geometric penetration; compare with toleranceM, which is not subtracted. */
  maxColliderPenetrationM: number;
  /** NaN when the positions contain a non-finite component and cannot be audited. */
  selfIntersections: number;
  /** Non-adjacent AABB candidates actually passed to the triangle test. */
  checkedTrianglePairs: number;
  toleranceM: number;
}

interface Triangle {
  ids: readonly [number, number, number];
  points: readonly [Vec3, Vec3, Vec3];
  normal: Vec3 | null;
  min: Vec3;
  max: Vec3;
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = (v: Vec3) => Math.hypot(v[0], v[1], v[2]);
const clamp = (t: number) => Math.max(0, Math.min(1, t));
const along = (a: Vec3, d: Vec3, t: number): Vec3 => [a[0] + d[0] * t, a[1] + d[1] * t, a[2] + d[2] * t];
const vertex = (data: ArrayLike<number>, id: number): Vec3 => [data[3 * id], data[3 * id + 1], data[3 * id + 2]];

function requireArray(data: ArrayLike<number>, name: string, minimum: number): void {
  if (!data || !Number.isSafeInteger(data.length) || data.length < minimum || data.length % 3 !== 0) {
    throw new TypeError(`${name} must contain complete numeric triplets (at least ${minimum} entries).`);
  }
  for (let i = 0; i < data.length; i++) {
    if (typeof data[i] !== 'number') throw new TypeError(`${name}[${i}] must be a number.`);
  }
}

function makeTriangle(data: ArrayLike<number>, ids: Triangle['ids']): Triangle {
  const points = ids.map(id => vertex(data, id)) as unknown as Triangle['points'];
  const ab = sub(points[1], points[0]), ac = sub(points[2], points[0]);
  const n = cross(ab, ac), magnitude = length(n);
  const scale = Math.max(length(ab), length(ac), length(sub(points[2], points[1])));
  if (!Number.isFinite(magnitude) || !Number.isFinite(scale)) throw new RangeError('Triangle coordinates exceed the numeric range of this audit.');
  const normal: Vec3 | null = magnitude > 32 * Number.EPSILON * scale * scale
    ? [n[0] / magnitude, n[1] / magnitude, n[2] / magnitude] : null;
  return {
    ids, points, normal,
    min: [Math.min(...points.map(p => p[0])), Math.min(...points.map(p => p[1])), Math.min(...points.map(p => p[2]))],
    max: [Math.max(...points.map(p => p[0])), Math.max(...points.map(p => p[1])), Math.max(...points.map(p => p[2]))],
  };
}

function segmentDistance(point: Vec3, a: Vec3, b: Vec3): number {
  const edge = sub(b, a), square = dot(edge, edge);
  const t = square > 0 ? clamp(dot(sub(point, a), edge) / square) : 0;
  return length(sub(point, along(a, edge, t)));
}

/** The normal fixes winding; each oriented edge defines an inward half-plane. */
function insideTriangle(point: Vec3, triangle: Triangle, tolerance: number): boolean {
  if (!triangle.normal) return false;
  for (let i = 0; i < 3; i++) {
    const a = triangle.points[i], edge = sub(triangle.points[(i + 1) % 3], a);
    if (dot(cross(edge, sub(point, a)), triangle.normal) < -tolerance * length(edge)) return false;
  }
  return true;
}

function triangleDistance(point: Vec3, triangle: Triangle): number {
  const [a, b, c] = triangle.points;
  if (triangle.normal) {
    const signed = dot(sub(point, a), triangle.normal);
    const projected = along(point, triangle.normal, -signed);
    if (insideTriangle(projected, triangle, 0)) return Math.abs(signed);
  }
  // Outside the projected face (or a collapsed current face): an edge is closest.
  return Math.min(segmentDistance(point, a, b), segmentDistance(point, b, c), segmentDistance(point, c, a));
}

/** Coplanar convex overlap, including containment, projected along the strongest normal axis. */
function coplanarOverlap(a: readonly Vec3[], b: readonly Vec3[], normal: Vec3, tolerance: number): boolean {
  const abs = normal.map(Math.abs);
  const drop = abs[0] >= abs[1] && abs[0] >= abs[2] ? 0 : abs[1] >= abs[2] ? 1 : 2;
  const u = (drop + 1) % 3, v = (drop + 2) % 3;
  for (const polygon of [a, b]) {
    for (let i = 0; i < polygon.length; i++) {
      const p = polygon[i], q = polygon[(i + 1) % polygon.length];
      const nx = -(q[v] - p[v]), ny = q[u] - p[u], size = Math.hypot(nx, ny);
      if (size === 0) continue;
      let loA = Infinity, hiA = -Infinity, loB = Infinity, hiB = -Infinity;
      for (const point of a) {
        const projection = (point[u] * nx + point[v] * ny) / size;
        loA = Math.min(loA, projection); hiA = Math.max(hiA, projection);
      }
      for (const point of b) {
        const projection = (point[u] * nx + point[v] * ny) / size;
        loB = Math.min(loB, projection); hiB = Math.max(hiB, projection);
      }
      if (hiA < loB - tolerance || hiB < loA - tolerance) return false;
    }
  }
  return true;
}

function segmentIntersectsTriangle(p: Vec3, q: Vec3, triangle: Triangle, tolerance: number): boolean {
  if (!triangle.normal) return false;
  const dp = dot(sub(p, triangle.points[0]), triangle.normal);
  const dq = dot(sub(q, triangle.points[0]), triangle.normal);
  if ((dp > tolerance && dq > tolerance) || (dp < -tolerance && dq < -tolerance)) return false;
  if (Math.abs(dp) <= tolerance && Math.abs(dq) <= tolerance) {
    return coplanarOverlap([p, q], triangle.points, triangle.normal, tolerance);
  }
  const denominator = dp - dq;
  if (denominator === 0) return false;
  const direction = sub(q, p), segmentLength = length(direction);
  const t = dp / denominator, slack = segmentLength > 0 ? tolerance / segmentLength : 0;
  if (t < -slack || t > 1 + slack) return false;
  return insideTriangle(along(p, direction, clamp(t)), triangle, tolerance);
}

/** Closest distance between closed segments, also valid for collapsed endpoints. */
function segmentPairDistance(p: Vec3, q: Vec3, r: Vec3, s: Vec3): number {
  const d1 = sub(q, p), d2 = sub(s, r), delta = sub(p, r);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, delta);
  if (a === 0) return segmentDistance(p, r, s);
  if (e === 0) return segmentDistance(r, p, q);
  const b = dot(d1, d2), c = dot(d1, delta), denominator = a * e - b * b;
  let t = denominator > Number.EPSILON * a * e ? clamp((b * f - c * e) / denominator) : 0;
  let u = (b * t + f) / e;
  if (u < 0) { u = 0; t = clamp(-c / a); }
  else if (u > 1) { u = 1; t = clamp((b - c) / a); }
  return length(sub(along(p, d1, t), along(r, d2, u)));
}

function trianglesIntersect(a: Triangle, b: Triangle, tolerance: number): boolean {
  if (a.normal && b.normal) {
    const distancesA = b.points.map(p => dot(sub(p, a.points[0]), a.normal!));
    const distancesB = a.points.map(p => dot(sub(p, b.points[0]), b.normal!));
    if (distancesA.every(d => d > tolerance) || distancesA.every(d => d < -tolerance)
      || distancesB.every(d => d > tolerance) || distancesB.every(d => d < -tolerance)) return false;
    if (distancesA.every(d => Math.abs(d) <= tolerance) && distancesB.every(d => Math.abs(d) <= tolerance)) {
      return coplanarOverlap(a.points, b.points, a.normal, tolerance);
    }
  }
  for (let i = 0; i < 3; i++) {
    if (segmentIntersectsTriangle(a.points[i], a.points[(i + 1) % 3], b, tolerance)
      || segmentIntersectsTriangle(b.points[i], b.points[(i + 1) % 3], a, tolerance)) return true;
  }
  if (!a.normal && !b.normal) {
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      if (segmentPairDistance(a.points[i], a.points[(i + 1) % 3], b.points[j], b.points[(j + 1) % 3]) <= tolerance) return true;
    }
  }
  return false;
}

export function auditNedoCloth(input: NedoClothAuditInput): NedoClothAudit {
  if (!input) throw new TypeError('A cloth audit input is required.');
  const {positions, restPositions, triangles, pinnedIndices, planeY, sphere} = input;
  const toleranceM = input.toleranceM ?? 1e-5;
  requireArray(positions, 'positions', 9);
  requireArray(restPositions, 'restPositions', 9);
  requireArray(triangles, 'triangles', 3);
  if (positions.length !== restPositions.length) throw new RangeError('positions and restPositions must have the same length.');
  if (!Number.isFinite(toleranceM) || toleranceM < 0) throw new RangeError('toleranceM must be finite and non-negative.');
  if (!Number.isFinite(planeY)) throw new RangeError('planeY must be finite.');
  if (!sphere || !sphere.center || sphere.center.length !== 3 || !sphere.center.every(Number.isFinite)
    || !Number.isFinite(sphere.radius) || sphere.radius <= 0) throw new RangeError('sphere needs a finite XYZ center and positive finite radius.');
  const vertexCount = positions.length / 3;
  let finite = true;
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(restPositions[i])) throw new RangeError(`restPositions[${i}] must be finite.`);
    if (!Number.isFinite(positions[i])) finite = false;
  }
  if (!Array.isArray(pinnedIndices)) throw new TypeError('pinnedIndices must be an array.');
  for (const id of pinnedIndices) {
    if (!Number.isSafeInteger(id) || id < 0 || id >= vertexCount) throw new RangeError('Pinned vertex index is out of bounds.');
  }
  const faces: Triangle[] = [], faceKeys = new Set<string>();
  for (let offset = 0; offset < triangles.length; offset += 3) {
    const ids = [triangles[offset], triangles[offset + 1], triangles[offset + 2]] as const;
    if (ids.some(id => !Number.isSafeInteger(id) || id < 0 || id >= vertexCount)) throw new RangeError(`Triangle ${offset / 3} has an invalid vertex index.`);
    if (ids[0] === ids[1] || ids[1] === ids[2] || ids[2] === ids[0]) throw new RangeError(`Triangle ${offset / 3} repeats a vertex.`);
    const key = [...ids].sort((a, b) => a - b).join(':');
    if (faceKeys.has(key)) throw new RangeError(`Triangle ${offset / 3} duplicates another face.`);
    faceKeys.add(key);
    if (!makeTriangle(restPositions, ids).normal) throw new RangeError(`Rest triangle ${offset / 3} is degenerate.`);
    if (finite) faces.push(makeTriangle(positions, ids));
  }
  if (!finite) {
    // Zero would falsely claim no penetration/intersection. NaN serializes as null.
    return {finite: false, anchorMaxErrorM: NaN, maxColliderPenetrationM: NaN, selfIntersections: NaN, checkedTrianglePairs: 0, toleranceM};
  }
  let anchorMaxErrorM = 0, maxColliderPenetrationM = 0;
  for (const id of pinnedIndices) anchorMaxErrorM = Math.max(anchorMaxErrorM, length(sub(vertex(positions, id), vertex(restPositions, id))));
  // A triangle's minimum height is attained at a vertex; sphere contact needs the whole face.
  for (let i = 1; i < positions.length; i += 3) maxColliderPenetrationM = Math.max(maxColliderPenetrationM, planeY - positions[i]);
  for (const face of faces) maxColliderPenetrationM = Math.max(maxColliderPenetrationM, sphere.radius - triangleDistance(sphere.center, face));
  if (!Number.isFinite(anchorMaxErrorM) || !Number.isFinite(maxColliderPenetrationM)) throw new RangeError('Geometry distances exceed the numeric range of this audit.');
  let selfIntersections = 0, checkedTrianglePairs = 0;
  // Sweep on X, then reject Y/Z boxes. This avoids testing every pair on the pilot grid.
  faces.sort((a, b) => a.min[0] - b.min[0]);
  for (let i = 0; i < faces.length; i++) {
    const a = faces[i];
    for (let j = i + 1; j < faces.length; j++) {
      const b = faces[j];
      if (b.min[0] > a.max[0] + toleranceM) break;
      if (a.min[1] > b.max[1] + toleranceM || b.min[1] > a.max[1] + toleranceM
        || a.min[2] > b.max[2] + toleranceM || b.min[2] > a.max[2] + toleranceM) continue;
      if (a.ids.some(id => b.ids.includes(id))) continue;
      checkedTrianglePairs++;
      if (trianglesIntersect(a, b, toleranceM)) selfIntersections++;
    }
  }
  return {finite: true, anchorMaxErrorM, maxColliderPenetrationM, selfIntersections, checkedTrianglePairs, toleranceM};
}
