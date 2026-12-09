// Fault injection covers ownership/cleanup only. These controlled WebGPU objects
// never execute a shader and provide no physics or GPU-performance evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createNedoClothPilot} from '../../src/engine/nedo-cloth.ts';

function replaceGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, {configurable: true, writable: true, value});
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

function failingDevice(stage) {
  const failure = new Error(`Injected NeDO ${stage} initialization failure`);
  const calls = {compile: 0, allocate: 0, destroy: 0};
  const device = {
    features: new Set(),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createShaderModule: () => ({}),
    async createComputePipelineAsync() {
      calls.compile++;
      if (stage === 'compile') throw failure;
      return {};
    },
    createBuffer() {
      calls.allocate++;
      // For the allocation case, all core pipelines have already resolved.
      throw failure;
    },
    destroy() { calls.destroy++; },
  };
  return {device, calls, failure};
}

function installControlledGpu(t, device) {
  const calls = {adapter: 0, device: 0};
  replaceGlobal(t, 'GPUShaderStage', {COMPUTE: 4});
  replaceGlobal(t, 'GPUBufferUsage', {MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8});
  replaceGlobal(t, 'navigator', {
    gpu: {
      async requestAdapter() {
        calls.adapter++;
        return {
          info: {vendor: 'fault injection', architecture: '', device: '', description: ''},
          async requestDevice() {
            calls.device++;
            return device;
          },
        };
      },
    },
  });
  return calls;
}

test('NeDO initialization failures release only pilot-owned WebGPU devices', async t => {
  // These run sequentially because their temporary browser globals are shared.
  for (const ownership of ['pilot', 'caller']) {
    for (const stage of ['compile', 'allocation']) {
      await t.test(`${ownership}-owned device after ${stage} failure`, async t => {
        const {device, calls, failure} = failingDevice(stage);
        const acquisition = installControlledGpu(t, device);
        const options = {backend: 'nedo', segments: 1};
        if (ownership === 'caller') options.device = device;

        await assert.rejects(createNedoClothPilot(options), error => error === failure,
          'the failure must come from the selected fault, not an incomplete fixture');

        assert.ok(calls.compile > 0, 'the real package must reach pipeline creation');
        assert.equal(calls.allocate, stage === 'allocation' ? 1 : 0);
        assert.equal(acquisition.adapter, ownership === 'pilot' ? 1 : 0);
        assert.equal(acquisition.device, ownership === 'pilot' ? 1 : 0);
        assert.equal(calls.destroy, ownership === 'pilot' ? 1 : 0,
          'failed initialization must release its own device and preserve the caller’s');
      });
    }
  }
});

test('disposing during a real CPU-reference readback cancels the pending operation', async () => {
  const pilot = await createNedoClothPilot({backend: 'nedo-cpu-ref', segments: 1});
  try {
    // step() reaches its first readback await before returning this promise.
    // The published CPU-reference solver and weights are used without a mock.
    const pending = pilot.step(2);
    pilot.dispose();
    await assert.rejects(pending, /disposed/i);
    assert.doesNotThrow(() => pilot.dispose());
    await assert.rejects(pilot.step(), /disposed/i);
    await assert.rejects(pilot.reset(), /disposed/i);
    const snapshot = pilot.snapshot();
    assert.equal(snapshot.steps, 0,
      'an interrupted readback must not be counted as a completed audited substep');
    assert.equal(snapshot.diagnostics.disposed, true);
    assert.equal(snapshot.diagnostics.operationPending, false);
    assert.equal(snapshot.diagnostics.sampleChecksPassed, false,
      'a cancelled/disposed operation must not be presented as qualified');
  } finally {
    pilot.dispose();
  }
});
