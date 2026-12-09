// Optional NeDO adapter: genuine bundled-weight CPU inference on a tiny fixture,
// explicit backend selection, and lifecycle/input contracts. These are not GPU
// performance measurements or an independent collision-safety qualification.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createNedoClothPilot, NEDO_PROVENANCE} from '../../src/engine/nedo-cloth.ts';

const tiny = {segments: 3}; // 16 vertices: the CPU reference is for small tests.
const finiteArray = values => values.every(Number.isFinite);
const copyPositions = pilot => new Float32Array(pilot.positions);
const pinnedPositions = pilot => pilot.pinnedIndices.flatMap(index =>
  Array.from(pilot.positions.subarray(index * 3, index * 3 + 3)));

test('the default pilot uses Box3D and has a finite, indexed metre-scale fixture', async () => {
  const pilot = await createNedoClothPilot(tiny);
  try {
    assert.equal(pilot.backend, 'box3d');
    assert.ok(typeof pilot.computeLabel === 'string' && pilot.computeLabel.length > 0);
    assert.equal(pilot.positions.length, 16 * 3);
    assert.equal(pilot.triangles.length, 18 * 3);
    assert.ok(pilot.positions instanceof Float32Array);
    assert.ok(pilot.triangles instanceof Uint32Array);
    assert.ok(finiteArray(pilot.positions));
    assert.ok(pilot.triangles.every(index => index < 16));
    assert.ok(pilot.pinnedIndices.length > 0);
    assert.ok(pilot.pinnedIndices.every(index => Number.isInteger(index) && index >= 0 && index < 16));
    assert.equal(pilot.fixture.width, 0.9);
    assert.equal(pilot.fixture.height, 0.9);
    assert.equal(pilot.fixture.planeY, 0);
    assert.equal(pilot.fixture.sphere.radius, 0.22);
    assert.equal(pilot.fixture.sphere.collisionRadius, 0.22);
    assert.equal(pilot.fixture.sphere.proxyMarginM, 0);
    const initial = pilot.snapshot();
    assert.equal(initial.steps, 0);
    assert.equal(initial.simulationSeconds, 0);
    assert.equal(initial.finite, true);
    assert.equal(initial.solverError, null);
    const next = await pilot.step(2);
    assert.equal(next.steps, 2);
    assert.ok(Math.abs(next.simulationSeconds - 2 * pilot.fixedDt) < 1e-12);
    assert.equal(next.finite, true);
    assert.equal(next.solverError, null);
    assert.equal(next.diagnostics.sampledSubsteps, 2);
    assert.equal(next.diagnostics.provenance, null);
  } finally {
    pilot.dispose();
  }
});

test('invalid configuration is rejected instead of silently clamped or changing backend', async t => {
  const cases = [
    ['unknown backend', {backend: 'made-up-solver'}],
    ['zero segments', {segments: 0}],
    ['negative segments', {segments: -1}],
    ['fractional segments', {segments: 1.5}],
    ['oversized grid', {segments: 25}],
    ['non-finite segments', {segments: NaN}],
    ['zero timestep', {fixedDt: 0}],
    ['negative timestep', {fixedDt: -0.001}],
    ['non-finite timestep', {fixedDt: Infinity}],
    ['oversized timestep', {fixedDt: 1 / 30}],
    ['zero iterations', {solverIterations: 0}],
    ['fractional iterations', {solverIterations: 1.5}],
    ['oversized iteration budget', {solverIterations: 61}],
    ['non-finite iterations', {solverIterations: NaN}],
    ['negative sphere proxy margin', {sphereProxyMarginM: -0.001}],
    ['NaN sphere proxy margin', {sphereProxyMarginM: NaN}],
    ['infinite sphere proxy margin', {sphereProxyMarginM: Infinity}],
    ['negative infinite sphere proxy margin', {sphereProxyMarginM: -Infinity}],
    ['oversized sphere proxy margin', {sphereProxyMarginM: 0.020001}],
    ['CPU reference vertex budget', {backend: 'nedo-cpu-ref', segments: 14}],
    ['device on Box3D', {device: {}}],
    ['device on CPU reference', {backend: 'nedo-cpu-ref', device: {}}],
  ];
  for (const [label, options] of cases) {
    await t.test(label, async () => {
      await assert.rejects(createNedoClothPilot({...tiny, ...options}));
    });
  }
});

test('an explicit proxy changes both real collider descriptors while retaining the physical audit radius', async t => {
  const {Cloth} = await import('../../src/engine/cloth.ts');
  const {NedoWorld} = await import('nedo-web-sim');
  const baselineRadii = [], neuralRadii = [];
  const addBody = Cloth.prototype.addBody;
  const addCollider = NedoWorld.prototype.addCollider;
  // Observe actual initialization calls, then delegate to the original methods.
  // This does not replace either solver or claim a long-run contact result.
  t.mock.method(Cloth.prototype, 'addBody', function (descriptor) {
    if (descriptor.shape.kind === 'sphere') baselineRadii.push(descriptor.shape.radius);
    return addBody.call(this, descriptor);
  });
  t.mock.method(NedoWorld.prototype, 'addCollider', function (descriptor) {
    if (descriptor.type === 'sphere') neuralRadii.push(descriptor.radius);
    return addCollider.call(this, descriptor);
  });

  let commonInitialPositions;
  for (const backend of ['box3d', 'nedo-cpu-ref']) {
    const pilot = await createNedoClothPilot({...tiny, backend, sphereProxyMarginM: 0.004});
    try {
      assert.equal(pilot.fixture.sphere.radius, 0.22);
      assert.equal(pilot.fixture.sphere.collisionRadius, 0.224);
      assert.equal(pilot.fixture.sphere.proxyMarginM, 0.004);
      const snapshot = pilot.snapshot();
      assert.equal(snapshot.diagnostics.sphereRadiusM, 0.22);
      assert.equal(snapshot.diagnostics.sphereCollisionRadiusM, 0.224);
      assert.equal(snapshot.diagnostics.sphereProxyMarginM, 0.004);
      assert.equal(snapshot.diagnostics.contactOffsetM, 0.002);
      assert.equal(snapshot.diagnostics.toleranceM, 1e-5);
      assert.equal(snapshot.finite, true);
      assert.equal(snapshot.solverError, null);
      if (commonInitialPositions) assert.deepEqual(pilot.positions, commonInitialPositions);
      else commonInitialPositions = copyPositions(pilot);
    } finally {
      pilot.dispose();
    }
  }
  assert.deepEqual(baselineRadii, [0.224], 'Box3D must receive the enlarged collision sphere');
  assert.deepEqual(neuralRadii, [0.224], 'NeDO must receive the same enlarged collision sphere');
});

test('invalid step counts leave positions and the simulation clock unchanged', async () => {
  const pilot = await createNedoClothPilot(tiny);
  try {
    const positions = copyPositions(pilot);
    for (const count of [0, -1, 1.5, 31, NaN, Infinity]) {
      await assert.rejects(async () => pilot.step(count));
      assert.deepEqual(pilot.positions, positions, `rejected count ${count} changed positions`);
      assert.equal(pilot.snapshot().steps, 0);
      assert.equal(pilot.snapshot().simulationSeconds, 0);
      assert.equal(pilot.snapshot().solverError, null);
    }
  } finally {
    pilot.dispose();
  }
});

test('the published FP32 checkpoint matches the reviewed artifact', async () => {
  const url = import.meta.resolve('nedo-web-sim/assets/weights/nedo-2026-12-05.fp32.nedw');
  const bytes = await readFile(new URL(url));
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(bytes.byteLength, 454328);
  assert.equal(digest, '3e6d141a712e698187c412a0b49b60dcc3007f7c4baed737f2a97cc9f780df56');
  assert.equal(NEDO_PROVENANCE.fp32WeightsSha256, digest);
  assert.equal(NEDO_PROVENANCE.version, '0.3.0');
  assert.equal(NEDO_PROVENANCE.parameters, 113574);
});

test('explicit NeDO CPU reference runs bundled neural inference with finite motion and held pins', async () => {
  const pilot = await createNedoClothPilot({...tiny, backend: 'nedo-cpu-ref'});
  try {
    assert.equal(pilot.backend, 'nedo-cpu-ref');
    const initial = copyPositions(pilot);
    const pins = pinnedPositions(pilot);
    const snapshot = await pilot.step(4);
    assert.equal(snapshot.steps, 4);
    assert.ok(Math.abs(snapshot.simulationSeconds - 4 * pilot.fixedDt) < 1e-12);
    assert.equal(snapshot.finite, true);
    assert.equal(snapshot.solverError, null);
    assert.ok(finiteArray(pilot.positions));
    const pinned = new Set(pilot.pinnedIndices);
    assert.ok(pilot.positions.some((value, index) =>
      !pinned.has(Math.floor(index / 3)) && value !== initial[index]),
    'unconstrained vertices must actually move; a static placeholder cannot pass');
    assert.deepEqual(pinnedPositions(pilot), pins);
    assert.ok(snapshot.anchorMaxErrorM <= 1e-6, `anchor error ${snapshot.anchorMaxErrorM} m`);
    assert.ok(Number.isFinite(snapshot.lastStepWallMs) && snapshot.lastStepWallMs >= 0);
    assert.equal(snapshot.diagnostics.sampledSubsteps, 4,
      'every completed substep needs its own geometry audit');
    assert.equal(snapshot.diagnostics.failedSamples, 0);
    assert.equal(snapshot.diagnostics.sampleChecksPassed, true);
    assert.equal(snapshot.diagnostics.nedo.backend, 'cpu-ref');
    assert.equal(snapshot.diagnostics.nedo.precision, 'fp32');
    assert.equal(snapshot.diagnostics.nedo.stepCount, 4);
    assert.equal(snapshot.diagnostics.nedo.nanDetected, false);
    assert.equal(snapshot.diagnostics.nedo.contactOverflowCount, 0);
    assert.ok(snapshot.diagnostics.nedo.groupGradRms.length > 0);
    assert.ok(snapshot.diagnostics.nedo.groupGradRms.every(Number.isFinite));
    assert.deepEqual(snapshot.diagnostics.provenance, NEDO_PROVENANCE);
  } finally {
    pilot.dispose();
  }
});

test('reset clears the CPU reference history and clock and reproduces a short rollout', async () => {
  const pilot = await createNedoClothPilot({...tiny, backend: 'nedo-cpu-ref'});
  try {
    const initial = copyPositions(pilot);
    await pilot.step(4);
    const firstRollout = copyPositions(pilot);
    await pilot.reset();
    assert.deepEqual(pilot.positions, initial);
    assert.equal(pilot.snapshot().steps, 0);
    assert.equal(pilot.snapshot().simulationSeconds, 0);
    assert.equal(pilot.snapshot().solverError, null);
    assert.equal(pilot.snapshot().diagnostics.sampledSubsteps, 0);
    assert.equal(pilot.snapshot().diagnostics.failedSamples, 0);
    assert.equal(pilot.snapshot().diagnostics.nedo, null);
    await pilot.step(4);
    assert.deepEqual(pilot.positions, firstRollout,
      'same inputs after reset must reproduce the short CPU rollout, including optimizer history');
  } finally {
    pilot.dispose();
  }
});

test('overlapping step and reset calls fail without corrupting the active CPU operation', async () => {
  const pilot = await createNedoClothPilot({...tiny, backend: 'nedo-cpu-ref'});
  try {
    const pending = pilot.step(1);
    const overlappingStep = pilot.step();
    const overlappingReset = pilot.reset();
    await Promise.all([
      assert.rejects(overlappingStep, /progress/i),
      assert.rejects(overlappingReset, /progress/i),
    ]);
    const completed = await pending;
    assert.equal(completed.steps, 1);
    assert.equal(completed.finite, true);
    assert.equal(completed.solverError, null);
  } finally {
    pilot.dispose();
  }
});

test('dispose is idempotent and subsequent stepping fails explicitly', async () => {
  for (const backend of ['box3d', 'nedo-cpu-ref']) {
    const pilot = await createNedoClothPilot({...tiny, backend});
    pilot.dispose();
    assert.doesNotThrow(() => pilot.dispose());
    await assert.rejects(async () => pilot.step(), /dispos/i);
    await assert.rejects(async () => pilot.reset(), /dispos/i);
  }
});

test('requesting NeDO without WebGPU fails visibly instead of returning another solver',
  {skip: Boolean(globalThis.navigator?.gpu)}, async () => {
    await assert.rejects(createNedoClothPilot({...tiny, backend: 'nedo'}), /webgpu|gpu|adapter|device/i);
  });
