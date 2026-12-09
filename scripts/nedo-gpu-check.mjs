// Real NeDO WGSL execution, short CPU-reference parity, and device lifecycle.
// npm run check:nedo:gpu [-- --hardware]
// BOX3D_NEDO_DAWN_BACKEND selects the Dawn backend; null is never accepted.
// Reports go outside git, to BOX3D_QA_OUTPUT or the OS temporary folder.
import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {createDawnGpu, globals} from './dawn-gpu.mjs';
import {createNedoClothPilot, NEDO_PROVENANCE} from '../src/engine/nedo-cloth.ts';

// Declared before observing either rollout. This is a correctness check, not a
// throughput or rendered-FPS benchmark, including when --hardware is requested.
const absoluteComponentToleranceM = 1e-5;
const config = {segments: 3, solverIterations: 5, fixedDt: 1 / 300};
const args = process.argv.slice(2);
const hardwareRequested = args.includes('--hardware');
const defaultBackend = process.platform === 'darwin' ? 'metal' : process.platform === 'win32' ? 'd3d12' : 'vulkan';
const backend = (process.env.BOX3D_NEDO_DAWN_BACKEND ?? defaultBackend).trim().toLowerCase();
const output = path.resolve(process.env.BOX3D_QA_OUTPUT ?? path.join(os.tmpdir(), 'box3d-nedo-qa'));
await mkdir(output, {recursive: true});
const evidencePath = path.join(output, 'nedo-gpu-check.json');
const report = {schema: 'box3d-nedo-gpu-check-v1', startedAt: new Date().toISOString(),
  hardwareRequested, requestedBackend: backend, execution: 'unknown', software: null,
  timingScope: 'Correctness and lifecycle only. No throughput or rendered-frame benchmark.',
  absoluteComponentToleranceM, config, node: process.version, platform: process.platform,
  provenance: NEDO_PROVENANCE};
let device, cpuPilot, gpuPilot, lossPilot;
const uncapturedErrors = [];
const checked = (condition, message) => { assert.ok(condition, message); return true; };

function classifyAdapter(info) {
  const identity = [info.vendor, info.architecture, info.device, info.description].join(' ');
  if (info.isFallbackAdapter === true || /swiftshader|lavapipe|llvmpipe|softpipe|software|\bwarp\b|basic render driver|null[- ]backend/i.test(identity)) {
    return {execution: 'software', software: true, adapterClassificationReason: 'Fallback flag or known software-adapter identity.'};
  }
  // A missing/false fallback flag alone is insufficient to establish hardware.
  // Unknown or redacted metadata stays unknown and cannot satisfy --hardware.
  if (info.isFallbackAdapter === false && /\b(?:apple|nvidia|amd|ati|intel|qualcomm|adreno|arm|mali|imagination|powervr)\b/i.test(identity)) {
    return {execution: 'hardware', software: false, adapterClassificationReason: 'Non-fallback adapter with a recognized hardware identity.'};
  }
  return {execution: 'unknown', software: null, adapterClassificationReason: 'Adapter metadata does not establish physical hardware or a known software implementation.'};
}

const summarize = s => ({steps: s.steps, simulationSeconds: s.simulationSeconds,
  finite: s.finite, anchorMaxErrorM: s.anchorMaxErrorM, solverError: s.solverError,
  sampledSubsteps: s.diagnostics.sampledSubsteps, failedSamples: s.diagnostics.failedSamples,
  maxColliderPenetrationM: s.diagnostics.maxColliderPenetrationM,
  selfIntersections: s.diagnostics.selfIntersections,
  nativeBackend: s.diagnostics.nedo?.backend, nativePrecision: s.diagnostics.nedo?.precision,
  nativeStepCount: s.diagnostics.nedo?.stepCount,
  contactOverflowCount: s.diagnostics.nedo?.contactOverflowCount,
  nanDetected: s.diagnostics.nedo?.nanDetected});
const difference = (a, b) => {
  assert.equal(a.length, b.length, 'Parity buffers must have equal lengths');
  let maxComponentErrorM = 0, componentsOverTolerance = 0, maxIndex = -1;
  for (let i = 0; i < a.length; i++) {
    const error = Math.abs(a[i] - b[i]);
    if (error > maxComponentErrorM) { maxComponentErrorM = error; maxIndex = i; }
    if (error > absoluteComponentToleranceM) componentsOverTolerance++;
  }
  return {maxComponentErrorM, componentsOverTolerance, maxIndex,
    pass: componentsOverTolerance === 0 && a.every(Number.isFinite) && b.every(Number.isFinite)};
};
const pins = pilot => pilot.pinnedIndices.flatMap(i => Array.from(pilot.positions.subarray(i * 3, i * 3 + 3)));

console.log(JSON.stringify({phase: 'start', backend, hardwareRequested, absoluteComponentToleranceM, config}));
try {
  assert.ok(args.every(arg => arg === '--hardware'), 'Supported option: --hardware');
  assert.notEqual(backend, 'null', 'The null backend does not execute physics shaders and cannot satisfy this check.');
  assert.ok(['webgpu', 'd3d11', 'd3d12', 'metal', 'vulkan', 'opengl', 'opengles'].includes(backend),
    `Unsupported Dawn backend: ${backend}`);
  report.adapterSourceSha256 = createHash('sha256').update(await readFile(new URL('../src/engine/nedo-cloth.ts', import.meta.url))).digest('hex');
  Object.assign(globalThis, globals);
  const gpu = createDawnGpu([`backend=${backend}`]);
  const adapter = await gpu.requestAdapter();
  assert.ok(adapter, `No Dawn ${backend} adapter is available. This check requires actual shader execution.`);
  report.adapter = {vendor: adapter.info.vendor, architecture: adapter.info.architecture,
    device: adapter.info.device, description: adapter.info.description,
    isFallbackAdapter: adapter.info.isFallbackAdapter ?? adapter.isFallbackAdapter ?? null,
    maxStorageBuffersPerShaderStage: adapter.limits.maxStorageBuffersPerShaderStage};
  Object.assign(report, classifyAdapter(report.adapter));
  console.log(JSON.stringify({phase: 'adapter', ...report.adapter, execution: report.execution}));
  assert.ok(!/null[- ]backend/i.test(JSON.stringify(report.adapter)), 'A null adapter cannot satisfy an execution check.');
  if (hardwareRequested) assert.equal(report.execution, 'hardware',
    `--hardware requires identified physical hardware; observed ${report.execution}. ${report.adapterClassificationReason}`);
  device = await adapter.requestDevice();
  device.addEventListener('uncapturederror', e => uncapturedErrors.push(e.error.message));
  cpuPilot = await createNedoClothPilot({...config, backend: 'nedo-cpu-ref'});
  gpuPilot = await createNedoClothPilot({...config, backend: 'nedo', device});
  const initial = gpuPilot.positions.slice(), initialPins = pins(gpuPilot);
  assert.deepEqual(initial, cpuPilot.positions, 'CPU and GPU must start with identical fixture data');
  console.log(JSON.stringify({phase: 'initialized', vertices: initial.length / 3, triangles: gpuPilot.triangles.length / 3}));
  const gpuSnapshot = await gpuPilot.step(4);
  const gpuRollout = gpuPilot.positions.slice();
  const cpuSnapshot = await cpuPilot.step(4);
  report.gpu = summarize(gpuSnapshot);
  report.cpu = summarize(cpuSnapshot);
  report.parity = difference(gpuRollout, cpuPilot.positions);
  const pinSet = new Set(gpuPilot.pinnedIndices);
  report.actualGpuMotion = checked(gpuRollout.some((v, i) => !pinSet.has(Math.floor(i / 3)) && v !== initial[i]), 'GPU shader must actually move unpinned vertices');
  report.gpuFinite = checked(gpuRollout.every(Number.isFinite), 'GPU positions must remain finite');
  assert.deepEqual(pins(gpuPilot), initialPins, 'GPU pins must remain fixed');
  report.pinsUnchanged = true;
  assert.equal(gpuSnapshot.diagnostics.sampledSubsteps, 4);
  assert.equal(gpuSnapshot.steps, 4);
  assert.equal(gpuSnapshot.solverError, null);
  assert.equal(gpuSnapshot.diagnostics.nedo.backend, 'webgpu');
  assert.equal(gpuSnapshot.diagnostics.nedo.precision, 'fp32');
  console.log(JSON.stringify({phase: 'rollout', parity: report.parity, gpu: report.gpu, cpu: report.cpu}));

  await gpuPilot.reset();
  assert.deepEqual(gpuPilot.positions, initial, 'reset must restore GPU fixture');
  assert.equal(gpuPilot.snapshot().steps, 0);
  assert.equal(gpuPilot.snapshot().diagnostics.sampledSubsteps, 0);
  await gpuPilot.step(4);
  report.reset = {initialRestored: true, clockCleared: true, auditCleared: true,
    replay: difference(gpuPilot.positions, gpuRollout)};
  gpuPilot.dispose();
  gpuPilot.dispose();
  await assert.rejects(gpuPilot.step(), /dispos/i);
  report.disposeIdempotent = true;
  cpuPilot.dispose();

  // A fresh GPU copy/readback proves pilot disposal left the caller's device usable.
  device.pushErrorScope('validation');
  const source = device.createBuffer({size: 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const destination = device.createBuffer({size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  device.queue.writeBuffer(source, 0, new Uint32Array([0xdecafbad]));
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(source, 0, destination, 0, 4);
  device.queue.submit([encoder.finish()]);
  await destination.mapAsync(GPUMapMode.READ);
  const sentinel = new Uint32Array(destination.getMappedRange())[0];
  destination.unmap();
  source.destroy(); destination.destroy();
  assert.equal(await device.popErrorScope(), null);
  assert.equal(sentinel, 0xdecafbad);
  report.callerDeviceUsableAfterDispose = true;
  console.log(JSON.stringify({phase: 'lifecycle', reset: report.reset,
    callerDeviceUsableAfterDispose: report.callerDeviceUsableAfterDispose}));

  lossPilot = await createNedoClothPilot({...config, backend: 'nedo', device});
  device.destroy();
  const lost = await device.lost;
  await new Promise(resolve => setTimeout(resolve, 5));
  const lossMessage = lossPilot.snapshot().solverError;
  await assert.rejects(lossPilot.step(), /device lost/i);
  assert.match(lossMessage ?? '', /device lost/i);
  report.deviceLoss = {reason: lost.reason, message: lost.message, solverError: lossMessage, stepRejected: true};
  lossPilot.dispose();
  report.uncapturedErrors = uncapturedErrors;
  assert.deepEqual(uncapturedErrors, []);
  report.pass = report.parity.pass && report.reset.replay.pass;
  if (!report.pass) process.exitCode = 1;
} catch (error) {
  report.error = {name: error.name, message: error.message, stack: error.stack?.slice(0, 4000)};
  report.uncapturedErrors = uncapturedErrors;
  report.pass = false;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  lossPilot?.dispose(); gpuPilot?.dispose(); cpuPilot?.dispose(); device?.destroy();
  report.finishedAt = new Date().toISOString();
  await writeFile(evidencePath, JSON.stringify(report, null, 2) + '\n');
}
console.log(JSON.stringify({phase: report.pass ? 'complete' : 'failed', pass: report.pass,
  execution: report.execution, adapter: report.adapter, parity: report.parity,
  reset: report.reset, callerDeviceUsableAfterDispose: report.callerDeviceUsableAfterDispose,
  deviceLoss: report.deviceLoss, error: report.error?.message, evidencePath}, null, 2));
