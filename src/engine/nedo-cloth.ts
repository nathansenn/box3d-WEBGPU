/**
 * Optional NeDO cloth pilot. The default remains the calibrated Box3D cloth.
 * NeDO is imported only when explicitly selected; its released neural weights
 * execute in WGSL (or, explicitly for tiny tests, the upstream CPU reference).
 *
 * This diagnostic adapter reads back and audits EVERY completed substep. Its
 * wall time includes those checks and is not a GPU kernel or production FPS
 * measurement. See docs/NEDO_CLOTH.md for material and collision limitations.
 */
import {Cloth, clothGrid, CLOTH_SOLVER_ID} from './cloth.ts';
import {auditNedoCloth} from './nedo-audit.ts';
import type {ClothBody, World, WorldDiagnostics} from 'nedo-web-sim';

export type NedoPilotBackend = 'box3d' | 'nedo' | 'nedo-cpu-ref';

export const NEDO_PROVENANCE = Object.freeze({
  package: 'nedo-web-sim',
  version: '0.3.0',
  npmIntegrity: 'sha512-9cRnK0nRZTPD01HEDz+E00pCbMObi91EmoCJZUohXnKcC+zEIR/7bYPMFKFAVfR5sryOWwqHz3P+WGa6Y3Aryw==',
  project: 'https://zhoujingyu.com/nedo/',
  implementation: 'https://github.com/scottstts/NeDO-Web-Sim',
  upstreamCommit: 'df8f8945dabcc45cb35e5b664cddb71f00b40c61',
  checkpoint: '2026-12-05',
  checkpointSha256: '2be06733c735120e89ad008b1a79e216290a3026db9b83d5cb6389e06b3c498f',
  fp32WeightsSha256: '3e6d141a712e698187c412a0b49b60dcc3007f7c4baed737f2a97cc9f780df56',
  parameters: 113574,
  precision: 'fp32',
  license: 'Apache-2.0',
});

export interface NedoPilotOptions {
  readonly backend?: NedoPilotBackend;
  /** Cells along each edge; 1..24. CPU reference is limited to 196 vertices. */
  readonly segments?: number;
  /** Seconds, in (0, 1/60]; default 1/300. */
  readonly fixedDt?: number;
  /** NeDO iterations, 1..60; does not change the Box3D convergence tolerance. */
  readonly solverIterations?: number;
  /** Explicit conservative sphere collision proxy, 0..0.02 m. The audit uses the visible radius. */
  readonly sphereProxyMarginM?: number;
  /** Optional caller-owned device. Disposal never destroys a caller's device. */
  readonly device?: GPUDevice;
}

export interface NedoPilotFixture {
  readonly width: number;
  readonly height: number;
  readonly segments: number;
  readonly planeY: number;
  readonly sphere: {
    readonly center: readonly [number, number, number];
    /** Physical, rendered and independently audited radius, m. */
    readonly radius: number;
    /** Solver radius, including the explicitly reported conservative proxy. */
    readonly collisionRadius: number;
    readonly proxyMarginM: number;
  };
}

export interface NedoPilotSnapshot {
  readonly steps: number;
  readonly simulationSeconds: number;
  readonly finite: boolean;
  readonly anchorMaxErrorM: number;
  /** Completed physics + readback + diagnostics + independent geometric audits. */
  readonly lastStepWallMs: number;
  readonly solverError: string | null;
  readonly diagnostics: Readonly<Record<string, unknown>>;
}

export interface NedoClothPilot {
  readonly backend: NedoPilotBackend;
  readonly computeLabel: string;
  readonly fixture: NedoPilotFixture;
  readonly fixedDt: number;
  /** Latest completed sample. Consumers must not modify these buffers. */
  readonly positions: Float32Array;
  readonly triangles: Uint32Array;
  readonly pinnedIndices: readonly number[];
  /** Executes 1..30 fixed substeps, auditing every one. No dropped wall time. */
  step(count?: number): Promise<NedoPilotSnapshot>;
  /** Resets the complete solver, optimizer history, counters and audit record. */
  reset(): Promise<void>;
  snapshot(): NedoPilotSnapshot;
  /** Idempotent; defers resource destruction until an in-flight read completes. */
  dispose(): void;
}

const integer = (value: number, name: string, max: number) => {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${name} must be an integer in [1, ${max}].`);
  }
};

/** A reproducible same-geometry comparison, not a claim of equivalent constitutive laws. */
export async function createNedoClothPilot(options: NedoPilotOptions = {}): Promise<NedoClothPilot> {
  const backend = options.backend ?? 'box3d';
  const callerDevice = options.device;
  if (!['box3d', 'nedo', 'nedo-cpu-ref'].includes(backend)) throw new RangeError(`Unknown cloth backend: ${backend}.`);
  const segments = options.segments ?? 8;
  const fixedDt = options.fixedDt ?? 1 / 300;
  const solverIterations = options.solverIterations ?? 5;
  const sphereProxyMarginM = options.sphereProxyMarginM ?? 0;
  integer(segments, 'segments', 24);
  integer(solverIterations, 'solverIterations', 60);
  if (!Number.isFinite(fixedDt) || fixedDt <= 0 || fixedDt > 1 / 60) throw new RangeError('fixedDt must be finite and in (0, 1/60] seconds.');
  if (!Number.isFinite(sphereProxyMarginM) || sphereProxyMarginM < 0 || sphereProxyMarginM > .02) throw new RangeError('sphereProxyMarginM must be finite and in [0, 0.02] metres.');
  if (backend === 'nedo-cpu-ref' && (segments + 1) ** 2 > 196) throw new RangeError('The CPU reference is test-only and limited to 196 vertices.');
  if (callerDevice && backend !== 'nedo') throw new RangeError('A WebGPU device is only valid with the nedo backend.');

  const fixture: NedoPilotFixture = Object.freeze({
    width: .9, height: .9, segments, planeY: 0,
    sphere: Object.freeze({center: Object.freeze([0, .25, 0] as const), radius: .22,
      collisionRadius: .22 + sphereProxyMarginM, proxyMarginM: sphereProxyMarginM}),
  });
  const grid = clothGrid({nx: segments, ny: segments, u: [.9, 0, 0], v: [0, 0, .9], origin: [-.45, .7, -.45]});
  // Round once for identical rest geometry on both backends.
  const restPositions = Float32Array.from(grid.positions);
  const positions = restPositions.slice();
  const triangles = grid.triangles.slice();
  const pinnedIndices = Object.freeze([0, segments]);
  const toleranceM = 1e-5;
  let cloth: Cloth | undefined;
  let world: World | undefined;
  let body: ClothBody | undefined;
  let ownedDevice: GPUDevice | undefined;
  let adapterInfo: Record<string, string> | null = null;
  let listeners: Array<() => void> = [];
  let disposed = false;
  let busy = false;
  let steps = 0;
  let wallMs = 0;
  let solverError: string | null = null;
  let sampledSubsteps = 0;
  let failedSamples = 0;
  let worstPenetrationM = 0;
  let worstAnchorErrorM = 0;
  let maxSelfIntersections = 0;
  let lastDiagnostics: WorldDiagnostics | undefined;
  let material: Record<string, unknown> = {};
  let audit = auditNedoCloth({positions, restPositions, triangles, pinnedIndices, ...fixture, toleranceM});

  const markError = (message: string) => { solverError ??= message; };
  const assertAlive = () => { if (disposed) throw new Error('This cloth pilot is disposed. Create a new pilot.'); };
  const assertIdle = () => { assertAlive(); if (busy) throw new Error('A cloth pilot operation is already in progress. Await it before stepping or resetting.'); };
  const cleanup = () => {
    for (const unsubscribe of listeners) unsubscribe();
    listeners = [];
    const retiringWorld = world;
    const retiringDevice = ownedDevice;
    ownedDevice = undefined;
    world = undefined;
    body = undefined;
    cloth = undefined;
    try { retiringWorld?.dispose(); } finally { retiringDevice?.destroy(); }
  };

  const initialize = async () => {
    if (backend === 'box3d') {
      // SI material chosen for this demo, NOT a conversion of NeDO's membrane law.
      const baselineMaterial = {arealDensity: .2, youngModulus: 8e4, thickness: 5e-4,
        poissonRatio: .3, bendingStiffness: 4e-6};
      material = {...baselineMaterial, law: 'St. Venant-Kirchhoff membrane / Koiter bending'};
      cloth = new Cloth({positions: restPositions, triangles, pinned: pinnedIndices,
        material: baselineMaterial, config: {dt: fixedDt, gravity: [0, -9.81, 0], drag: .2},
        contact: {offset: .002}, selfCollision: {thickness: .002}});
      cloth.addBody({type: 'static', shape: {kind: 'sphere', radius: fixture.sphere.collisionRadius},
        position: fixture.sphere.center, rotation: [0, 0, 0, 1], friction: .6});
      cloth.addBody({type: 'static', shape: {kind: 'plane', normal: [0, 1, 0]},
        position: [0, fixture.planeY, 0], rotation: [0, 0, 0, 1], friction: .6});
      return;
    }
    // Type imports above erase at build time; this is the only runtime dependency edge.
    const nedo = await import('nedo-web-sim');
    assertAlive();
    // Acquire here so failures while the upstream factory loads/compiles cannot
    // leak a device that it created before returning a World. A supplied device
    // stays entirely caller-owned, including failed initialization and reset.
    if (backend === 'nedo' && !callerDevice) {
      const gpu = globalThis.navigator?.gpu;
      if (!gpu) throw new Error('WebGPU is unavailable. Select the Box3D baseline explicitly.');
      const adapter = await gpu.requestAdapter({powerPreference: 'high-performance'});
      if (!adapter) throw new Error('No WebGPU adapter is available. Select the Box3D baseline explicitly.');
      const {vendor, architecture, device, description} = adapter.info;
      adapterInfo = {vendor, architecture, device, description};
      ownedDevice = await adapter.requestDevice({label: 'Box3D NeDO cloth pilot'});
      assertAlive();
    }
    world = await nedo.createWorld({backend: backend === 'nedo' ? 'webgpu' : 'cpu-ref',
      device: callerDevice ?? ownedDevice, precision: 'fp32', fixedDt, solverIterations,
      contact: {dat: true, selfContact: true, refreshMode: 'dat-exact',
        bodyContactRadius: .002, clothContactRadius: .002}});
    assertAlive();
    listeners = [
      world.on('deviceLost', event => markError(`WebGPU device lost: ${event.reason}: ${event.message}`)),
      world.on('contactOverflow', event => markError(`Contact capacity overflow: ${event.vtOverflow} VT and ${event.eeOverflow} EE pairs were dropped. Reset before continuing.`)),
      world.on('nanDetected', event => markError(`Non-finite NeDO state at substep ${event.stepCount}. Reset before continuing.`)),
    ];
    await world.warmPipelines(['cloth', 'selfContact']);
    assertAlive();
    body = world.addCloth({positions: restPositions, triangles, pinnedVertices: [...pinnedIndices],
      material: {...nedo.ClothPresets.cotton}, selfContact: true, label: 'Box3D NeDO cloth pilot'});
    world.addCollider({type: 'sphere', center: fixture.sphere.center, radius: fixture.sphere.collisionRadius});
    world.addCollider({type: 'plane', normal: [0, 1, 0], offset: fixture.planeY});
    material = {...body.material, law: 'NeDO membrane / edge-length weighted dihedral bending'};
  };

  const computeLabel = backend === 'box3d' ? 'Box3D calibrated cloth · CPU float64'
    : backend === 'nedo' ? 'NeDO learned optimizer · WebGPU FP32'
    : 'NeDO learned optimizer · CPU reference (tests only)';

  const snapshot = (): NedoPilotSnapshot => ({
    steps, simulationSeconds: steps * fixedDt, finite: audit.finite,
    anchorMaxErrorM: audit.anchorMaxErrorM, lastStepWallMs: wallMs, solverError,
    diagnostics: {
      backend, solver: backend === 'box3d' ? CLOTH_SOLVER_ID : 'nedo-web-sim@0.3.0',
      disposed, operationPending: busy,
      precision: backend === 'box3d' ? 'float64 solve / float32 presentation' : 'fp32',
      deviceOwnership: backend !== 'nedo' ? null : callerDevice ? 'caller' : 'pilot',
      adapterInfo: adapterInfo ? {...adapterInfo} : null,
      fixedDt, solverIterations: backend === 'box3d' ? null : solverIterations,
      vertexCount: positions.length / 3, triangleCount: triangles.length / 3,
      material: {...material}, gravityMps2: [0, -9.81, 0], contactOffsetM: .002,
      sphereRadiusM: fixture.sphere.radius, sphereCollisionRadiusM: fixture.sphere.collisionRadius, sphereProxyMarginM,
      sampledSubsteps, failedSamples, worstPenetrationM, worstAnchorErrorM, maxSelfIntersections,
      peakScope: 'Peaks retain finite observed values; failed/non-finite samples remain in the counters and solver error.',
      ...audit,
      sampleChecksPassed: !disposed && solverError === null && audit.finite && audit.anchorMaxErrorM <= toleranceM
        && audit.maxColliderPenetrationM <= toleranceM && audit.selfIntersections === 0,
      sampling: 'Independent geometric audit after every completed physics substep; no continuous collision proof. Shared-vertex triangle pairs excluded.',
      timing: 'Wall time includes physics, readback, solver diagnostics and geometry audits. No GPU-only or render timing.',
      box3d: cloth ? {...cloth.stats} : null,
      nedo: lastDiagnostics ? {...lastDiagnostics, groupGradRms: [...lastDiagnostics.groupGradRms],
        groupLogScale: lastDiagnostics.groupLogScale.map(row => [...row])} : null,
      provenance: backend === 'box3d' ? null : {...NEDO_PROVENANCE},
    },
  });

  try { await initialize(); } catch (error) { cleanup(); throw error; }
  return {
    backend, computeLabel, fixture, fixedDt, positions, triangles, pinnedIndices,
    snapshot,
    async step(count = 1) {
      assertIdle();
      integer(count, 'step count', 30);
      if (solverError) throw new Error(solverError);
      busy = true;
      const started = performance.now();
      try {
        for (let i = 0; i < count; i++) {
          assertAlive();
          if (solverError) throw new Error(solverError);
          if (cloth) {
            cloth.step(1);
            positions.set(cloth.positions);
            if (cloth.stats.droppedPairs > 0) markError('Box3D self-contact capacity overflow. Reset before continuing.');
          } else {
            world!.step(1);
            await body!.readPositions(positions);
            assertAlive();
            lastDiagnostics = await world!.readDiagnostics();
            if (lastDiagnostics.nanDetected) markError('Non-finite NeDO solver state. Reset before continuing.');
            if (lastDiagnostics.contactOverflowCount > 0 || lastDiagnostics.vtOverflow > 0 || lastDiagnostics.eeOverflow > 0) {
              markError('NeDO contact capacity overflow; collision qualification failed. Reset before continuing.');
            }
          }
          assertAlive();
          steps++;
          sampledSubsteps++;
          audit = auditNedoCloth({positions, restPositions, triangles, pinnedIndices, ...fixture, toleranceM});
          if (Number.isFinite(audit.maxColliderPenetrationM)) worstPenetrationM = Math.max(worstPenetrationM, audit.maxColliderPenetrationM);
          if (Number.isFinite(audit.anchorMaxErrorM)) worstAnchorErrorM = Math.max(worstAnchorErrorM, audit.anchorMaxErrorM);
          if (Number.isFinite(audit.selfIntersections)) maxSelfIntersections = Math.max(maxSelfIntersections, audit.selfIntersections);
          if (solverError !== null || !audit.finite || audit.anchorMaxErrorM > toleranceM || audit.maxColliderPenetrationM > toleranceM || audit.selfIntersections > 0) failedSamples++;
          if (!audit.finite) markError('Non-finite cloth positions. Reset before continuing.');
          if (audit.anchorMaxErrorM > toleranceM) markError('Cloth pin drift exceeds the 10 micrometre diagnostic tolerance. Reset before continuing.');
          // Surface clipping is recorded, not hidden by projecting the rendered mesh.
          // Node-based collider contact does not prove every triangle avoids a curved body.
          if (solverError) throw new Error(solverError);
        }
        wallMs = performance.now() - started;
        busy = false;
        return snapshot();
      } catch (error) {
        wallMs = performance.now() - started;
        if (!disposed) markError(error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        busy = false;
        if (disposed) cleanup();
      }
    },
    async reset() {
      assertIdle();
      busy = true;
      try {
        cleanup();
        solverError = null;
        await initialize();
        assertAlive();
        positions.set(restPositions);
        steps = sampledSubsteps = failedSamples = 0;
        wallMs = worstPenetrationM = worstAnchorErrorM = maxSelfIntersections = 0;
        lastDiagnostics = undefined;
        audit = auditNedoCloth({positions, restPositions, triangles, pinnedIndices, ...fixture, toleranceM});
      } catch (error) {
        cleanup();
        if (!disposed) markError(error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        busy = false;
        if (disposed) cleanup();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (!busy) cleanup();
    },
  };
}
