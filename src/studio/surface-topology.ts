type Face = { nodes: readonly number[]; links: readonly number[] };

/** Connectivity is rebuilt on fracture/replay changes, never on intact motion. */
export class SurfaceTopology {
  readonly indices: Uint32Array;
  exposed: Uint32Array = new Uint32Array();
  count = 0;
  revision = 0;
  private identity: string | undefined;
  private readonly faces: readonly Face[];
  /** A surface that tears by splitting (splitSurfaceCorners): every face is drawn, at the drawn node of each corner. */
  readonly corners?: Uint32Array;
  private readonly split?: { nodeCount: number; anchored: (node: number) => boolean };

  constructor(faces: readonly Face[], split?: { nodeCount: number; anchored: (node: number) => boolean }) {
    this.faces = faces;
    this.indices = new Uint32Array(faces.length * 3);
    if (split) { this.split = split; this.corners = new Uint32Array(faces.length * 3); }
  }

  update(broken: Uint8Array, identity: string): boolean {
    if (this.identity === identity) return false;
    const edges = new Map<string, { a: number; b: number; uses: number }>();
    let count = 0;
    if (this.split) splitSurfaceCorners(this.faces, broken, this.split.nodeCount, this.split.anchored, this.corners!);
    for (let f = 0; f < this.faces.length; f++) {
      const face = this.faces[f];
      if (!this.split && face.links.some(i => i >= 0 && broken[i] !== 0)) continue;
      for (let i = 0; i < 3; i++) {
        const a = this.split ? this.corners![3 * f + i] : face.nodes[i], b = this.split ? this.corners![3 * f + (i + 1) % 3] : face.nodes[(i + 1) % 3];
        this.indices[count++] = a;
        const key = a < b ? `${a}:${b}` : `${b}:${a}`;
        const edge = edges.get(key);
        if (edge) edge.uses++;
        else edges.set(key, { a, b, uses: 1 });
      }
    }
    const boundary: number[] = [];
    for (const { a, b, uses } of edges.values()) if (uses === 1) boundary.push(a, b);
    this.exposed = Uint32Array.from(boundary);
    this.count = count;
    this.identity = identity;
    this.revision++;
    return true;
  }
}

/**
 * A surface torn by splitting along its links (the SI canopy, src/engine/cloth.ts): the drawn node of every face corner.
 * Faces stay; the corners round a node that still join across unbroken links share one drawn node, and each further group
 * gets a spare node numbered from `nodeCount` up, in corner order, so the worker that steps the cloth and the page that
 * draws it agree from the broken mask alone. `anchored` nodes never split (the cloth keeps fabric fastened at its edge
 * cables and corner plates). Writes `out` (3 per face) and returns the number of drawn nodes in use.
 */
export function splitSurfaceCorners(faces: readonly Face[], broken: ArrayLike<number>, nodeCount: number, anchored: (node: number) => boolean, out: Uint32Array): number {
  const F = faces.length, parent = new Int32Array(3 * F), first = new Int32Array(nodeCount).fill(-1), across = new Map<number, number>();
  for (let c = 0; c < 3 * F; c++) parent[c] = c;
  const find = (c: number): number => { while (parent[c] !== c) { parent[c] = parent[parent[c]]; c = parent[c]; } return c; };
  const join = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb); };
  const cornerOf = (f: number, node: number) => { const n = faces[f].nodes; return 3 * f + (n[0] === node ? 0 : n[1] === node ? 1 : 2); };
  for (let f = 0; f < F; f++) for (let s = 0; s < 3; s++) {
    const v = faces[f].nodes[s];
    if (anchored(v)) { if (first[v] < 0) first[v] = 3 * f + s; else join(first[v], 3 * f + s); }
    const l = faces[f].links[s];
    if (l < 0 || broken[l] !== 0) continue;
    const other = across.get(l);
    if (other === undefined) { across.set(l, 3 * f + s); continue; }
    const g = (other / 3) | 0, a = faces[f].nodes[s], b = faces[f].nodes[(s + 1) % 3];
    join(3 * f + s, cornerOf(g, a)); join(3 * f + (s + 1) % 3, cornerOf(g, b));
  }
  const slot = new Int32Array(3 * F).fill(-1), used = new Uint8Array(nodeCount);
  let next = nodeCount;
  for (let c = 0; c < 3 * F; c++) {
    const r = find(c);
    if (slot[r] < 0) { const v = faces[(c / 3) | 0].nodes[c % 3]; if (!used[v]) { used[v] = 1; slot[r] = v; } else slot[r] = next++; }
    out[c] = slot[r];
  }
  return next;
}

/** The rim of a cols x rows grid: the canopy's edge-cable nodes, which a tear never splits. */
export function gridRim(cols: number, rows: number): (node: number) => boolean {
  return node => { const i = node % cols, j = Math.floor(node / cols); return i === 0 || i === cols - 1 || j === 0 || j === rows - 1; };
}

export function gridBorderPairs(cols: number, rows: number): Uint32Array {
  const pairs: number[] = [];
  for (let x = 0; x < cols - 1; x++) pairs.push(x, x + 1, (rows - 1) * cols + x, (rows - 1) * cols + x + 1);
  for (let y = 0; y < rows - 1; y++) pairs.push(y * cols, (y + 1) * cols, y * cols + cols - 1, (y + 1) * cols + cols - 1);
  return Uint32Array.from(pairs);
}

/** Respect the live draw count: unused index capacity must not contribute normals. */
export function updateSurfaceNormals(positions: Float32Array, indices: ArrayLike<number>, count: number, normals: Float32Array): void {
  normals.fill(0);
  for (let i = 0; i < count; i += 3) {
    const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
    const cbx = positions[c] - positions[b], cby = positions[c + 1] - positions[b + 1], cbz = positions[c + 2] - positions[b + 2];
    const abx = positions[a] - positions[b], aby = positions[a + 1] - positions[b + 1], abz = positions[a + 2] - positions[b + 2];
    const x = cby * abz - cbz * aby, y = cbz * abx - cbx * abz, z = cbx * aby - cby * abx;
    normals[a] += x; normals[a + 1] += y; normals[a + 2] += z;
    normals[b] += x; normals[b + 1] += y; normals[b + 2] += z;
    normals[c] += x; normals[c + 1] += y; normals[c + 2] += z;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const length = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (length > 0) { normals[i] /= length; normals[i + 1] /= length; normals[i + 2] /= length; }
  }
}
