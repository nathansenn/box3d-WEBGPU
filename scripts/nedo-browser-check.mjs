// Browser acceptance of the BUILT NeDO pilot. Default uses SwiftShader, whose
// shader execution is real but whose timings are not physical-GPU evidence.
// npm run build && npm run check:nedo:browser
// BOX3D_CHROMIUM=/path/to/chrome npm run check:nedo:browser -- --hardware
// Add --contact for a longer sphere-contact smoke run (records clipping, not a guarantee).
// Results/captures go outside git, to BOX3D_QA_OUTPUT or the OS temporary folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';

const root = path.resolve('dist');
assert.ok(fs.existsSync(path.join(root, 'nedo-pilot.html')), 'Run npm run build first.');
const output = path.resolve(process.env.BOX3D_QA_OUTPUT ?? path.join(os.tmpdir(), 'box3d-nedo-qa'));
fs.mkdirSync(output, {recursive: true});
const hardware = process.argv.includes('--hardware');
const contact = process.argv.includes('--contact');
const report = {schema: 'box3d-nedo-browser-check-v1', startedAt: new Date().toISOString(),
  execution: hardware ? 'requested physical GPU' : 'software SwiftShader',
  timingScope: 'No benchmark. Shader execution and UI/lifecycle acceptance only.', checks: [], errors: []};
const mime = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.txt': 'text/plain'};
const server = http.createServer((req, res) => {
  let relative;
  try { relative = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).slice(1) || 'index.html'; }
  catch { res.writeHead(400); res.end(); return; }
  const file = path.resolve(root, relative);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {'Content-Type': mime[path.extname(file)] ?? 'application/octet-stream',
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp'});
  fs.createReadStream(file).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/nedo-pilot.html`;
let browser;
let failure;
try {
  browser = await chromium.launch({
    ...(process.env.BOX3D_CHROMIUM ? {executablePath: process.env.BOX3D_CHROMIUM} : {}),
    headless: true,
    args: ['--no-sandbox', '--enable-unsafe-webgpu', '--enable-features=Vulkan',
      ...(hardware ? ['--ignore-gpu-blocklist'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-vulkan=swiftshader'])],
  });
  report.browser = browser.version();
  const page = await browser.newPage({viewport: {width: 1280, height: 1024}});
  page.setDefaultTimeout(120000);
  page.on('pageerror', error => report.errors.push(error.message));
  // Console warnings are kept separately; shader/validation errors fail the run.
  const consoleErrors = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto(url);
  await page.waitForFunction(() => Boolean(window.box3dNedoPilot));
  await page.evaluate(() => window.box3dNedoPilot.ready);
  const initial = await page.evaluate(() => window.box3dNedoPilot.evidence());
  assert.equal(initial.selectedBackend, 'box3d');
  assert.equal(initial.currentSnapshot.steps, 0);
  assert.equal(initial.runs[0].fixture.segments, 24);
  assert.equal(initial.runs[0].fixture.sphere.radius, .22);
  assert.equal(initial.runs[0].fixture.sphere.collisionRadius, .224);
  assert.equal(initial.display.available, true, 'WebGL2 display must initialize');
  const baseline = await page.evaluate(() => window.box3dNedoPilot.step(4));
  assert.equal(baseline.steps, 4);
  assert.equal(baseline.finite, true);
  assert.equal(baseline.solverError, null);
  assert.equal(baseline.diagnostics.sampledSubsteps, 4);
  report.checks.push('Default Box3D, displayed mesh, and four audited substeps');

  report.adapter = await page.evaluate(async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) return null;
    return {vendor: adapter.info.vendor, architecture: adapter.info.architecture,
      device: adapter.info.device, description: adapter.info.description,
      isFallbackAdapter: adapter.info.isFallbackAdapter ?? adapter.isFallbackAdapter ?? null};
  });
  assert.ok(report.adapter, 'No WebGPU adapter is available');
  if (hardware) assert.ok(report.adapter.isFallbackAdapter === false
    && !/swiftshader|lavapipe|llvmpipe|softpipe|software|\bwarp\b|null.backend/i.test(JSON.stringify(report.adapter))
    && /\b(?:apple|nvidia|amd|ati|intel|qualcomm|adreno|arm|mali|imagination|powervr)\b/i.test(JSON.stringify(report.adapter)),
    '--hardware requires identified physical hardware; software or unknown metadata cannot satisfy it');

  await page.evaluate(() => window.box3dNedoPilot.selectBackend('nedo'));
  const neuralInitial = await page.evaluate(() => window.box3dNedoPilot.evidence());
  assert.equal(neuralInitial.selectedBackend, 'nedo');
  assert.equal(neuralInitial.solverError, null, neuralInitial.solverError ?? 'NeDO initialization failed');
  assert.equal(neuralInitial.currentSnapshot.diagnostics.backend, 'nedo');
  assert.equal(neuralInitial.currentSnapshot.steps, 0);
  const neural = await page.evaluate(() => window.box3dNedoPilot.step(4));
  assert.equal(neural.steps, 4);
  assert.equal(neural.finite, true);
  assert.equal(neural.solverError, null);
  assert.equal(neural.diagnostics.nedo.backend, 'webgpu');
  assert.equal(neural.diagnostics.nedo.nanDetected, false);
  assert.equal(neural.diagnostics.nedo.contactOverflowCount, 0);
  assert.equal(neural.diagnostics.sampledSubsteps, 4);
  assert.ok(neural.anchorMaxErrorM <= 1e-5);
  const neuralResult = await page.evaluate(() => window.box3dNedoPilot.evidence());
  assert.ok(neuralResult.currentPositions.some((value, index) => Math.abs(value - neuralInitial.currentPositions[index]) > 1e-7),
    'Actual WGSL execution must move the free vertices');
  report.checks.push('Real NeDO WebGPU inference, moved vertices, held pins, finite diagnostics, four substep audits');
  report.neural = neuralResult;

  const coherence = await page.evaluate(async () => {
    const api = window.box3dNedoPilot;
    const before = api.evidence();
    const pending = api.step(1);
    const during = api.evidence();
    await pending;
    const after = api.evidence();
    return {before, during, after};
  });
  assert.equal(coherence.during.advancePending, true);
  assert.deepEqual(coherence.during.currentPositions, coherence.before.currentPositions);
  assert.equal(coherence.during.positionSampleStep, coherence.before.currentSnapshot.steps);
  assert.equal(coherence.during.currentSnapshot.steps, coherence.before.currentSnapshot.steps);
  assert.equal(coherence.after.positionSampleStep, coherence.after.currentSnapshot.steps);
  report.checks.push('Evidence positions and snapshot remain coherent during an in-flight batch');

  if (contact) {
    // This reaches the sphere; the four-step inference smoke above is free fall.
    // Surface clipping is retained in the result, never projected away to pass.
    for (let batch = 0; batch < 10; batch++) await page.evaluate(() => window.box3dNedoPilot.step(15));
    const result = await page.evaluate(() => window.box3dNedoPilot.evidence());
    const x = result.currentPositions;
    let closest = Infinity;
    for (let i = 0; i < x.length; i += 3) closest = Math.min(closest, Math.hypot(x[i], x[i + 1] - .25, x[i + 2]));
    report.contactRun = {snapshot: result.currentSnapshot, closestVertexToSphereM: closest, sphereRadiusM: .22};
    assert.ok(closest <= .23, 'Longer smoke must reach sphere contact, not just remain in free fall');
    assert.equal(result.currentSnapshot.finite, true);
    assert.equal(result.currentSnapshot.solverError, null);
    assert.equal(result.currentSnapshot.diagnostics.nedo.contactOverflowCount, 0);
    assert.equal(result.currentSnapshot.diagnostics.failedSamples, 0,
      'The default 24-cell / 4 mm proxy fixture must pass every sampled contact check');
    assert.equal(result.currentSnapshot.diagnostics.sampleChecksPassed, true);
    report.checks.push('155-substep sphere-contact rollout passes every geometric audit with the explicit 4 mm proxy');
  }
  await page.screenshot({path: path.join(output, 'nedo-pilot-desktop.png'), fullPage: true});

  await page.getByRole('button', {name: 'Reset', exact: true}).click();
  await page.waitForFunction(() => window.box3dNedoPilot.snapshot()?.steps === 0);
  const reset = await page.evaluate(() => window.box3dNedoPilot.evidence());
  assert.deepEqual(reset.currentPositions, neuralInitial.currentPositions);
  assert.equal(reset.currentSnapshot.solverError, null);
  await page.evaluate(() => window.box3dNedoPilot.step(1));
  report.checks.push('NeDO reset recreates solver and can step again');

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', {name: /Download evidence JSON/}).click();
  const download = await downloadPromise;
  const downloaded = path.join(output, 'downloaded-evidence.json');
  await download.saveAs(downloaded);
  const exported = JSON.parse(fs.readFileSync(downloaded, 'utf8'));
  assert.equal(exported.schema, 'box3d-nedo-pilot-evidence-v1');
  assert.equal(exported.selectedBackend, 'nedo');
  assert.ok(exported.upstream.fp32WeightsSha256);
  report.checks.push('Evidence download contains selected backend and checkpoint identity');

  await page.setViewportSize({width: 390, height: 844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, 'Mobile page overflows horizontally');
  await page.screenshot({path: path.join(output, 'nedo-pilot-mobile.png'), fullPage: true});
  await page.evaluate(() => window.box3dNedoPilot.selectBackend('box3d'));
  assert.equal((await page.evaluate(() => window.box3dNedoPilot.evidence())).selectedBackend, 'box3d');
  report.checks.push('Mobile layout and explicit return to Box3D');

  const fallback = await browser.newPage();
  fallback.on('pageerror', error => report.errors.push(error.message));
  await fallback.addInitScript(() => Object.defineProperty(navigator, 'gpu', {value: undefined, configurable: true}));
  await fallback.goto(url);
  await fallback.waitForFunction(() => Boolean(window.box3dNedoPilot));
  await fallback.evaluate(() => window.box3dNedoPilot.ready);
  await fallback.evaluate(() => window.box3dNedoPilot.selectBackend('nedo'));
  const unavailable = await fallback.evaluate(() => window.box3dNedoPilot.evidence());
  assert.equal(unavailable.selectedBackend, 'nedo');
  assert.ok(unavailable.solverError, 'Unsupported NeDO must fail explicitly');
  assert.equal(unavailable.currentSnapshot, null);
  await fallback.getByRole('button', {name: 'Use Box3D baseline'}).click();
  await fallback.waitForFunction(() => window.box3dNedoPilot.evidence().selectedBackend === 'box3d'
    && window.box3dNedoPilot.evidence().state === 'ready');
  assert.equal((await fallback.evaluate(() => window.box3dNedoPilot.step(1))).finite, true);
  report.checks.push('Unsupported WebGPU is explicit; user-selected baseline remains functional');
  assert.deepEqual(consoleErrors, [], 'Browser console errors');
  assert.deepEqual(report.errors, [], 'Uncaught browser errors');
  report.passed = true;
} catch (error) {
  failure = error;
  report.passed = false;
  report.errors.push(error.stack ?? String(error));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(output, 'nedo-browser-check.json'), JSON.stringify(report, null, 2) + '\n');
}
console.log(JSON.stringify({passed: report.passed, execution: report.execution, adapter: report.adapter,
  checks: report.checks, report: path.join(output, 'nedo-browser-check.json')}, null, 2));
if (failure) throw failure;
