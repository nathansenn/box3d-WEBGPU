import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createNedoClothPilot, NEDO_PROVENANCE, type NedoPilotBackend } from './engine/nedo-cloth.ts';
import './nedo-pilot.css';

type Pilot = Awaited<ReturnType<typeof createNedoClothPilot>>;
type PilotSnapshot = ReturnType<Pilot['snapshot']>;
type VisibleBackend = Exclude<NedoPilotBackend, 'nedo-cpu-ref'>;
type RunState = 'loading' | 'ready' | 'running' | 'paused' | 'error';

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing pilot element: ${id}`);
  return found as T;
}

const viewport = element<HTMLDivElement>('viewport');
const viewportMessage = element<HTMLDivElement>('viewport-message');
const status = element<HTMLParagraphElement>('status');
const stateTag = element<HTMLSpanElement>('run-state');
const startButton = element<HTMLButtonElement>('start');
const pauseButton = element<HTMLButtonElement>('pause');
const stepButton = element<HTMLButtonElement>('step');
const resetButton = element<HTMLButtonElement>('reset');
const resetViewButton = element<HTMLButtonElement>('reset-view');
const wireframe = element<HTMLInputElement>('wireframe');
const backendInputs = [...document.querySelectorAll<HTMLInputElement>('input[name="backend"]')];
const errorPanel = element<HTMLDivElement>('error-panel');
const errorMessage = element<HTMLParagraphElement>('error-message');
const baselineButton = element<HTMLButtonElement>('use-baseline');
const samplesLimit = 600;
const runsLimit = 12;
const sessionStartedAt = new Date().toISOString();

interface EvidenceRun {
  id: number;
  backend: VisibleBackend;
  startedAt: string;
  completedAt?: string;
  endReason?: string;
  computeLabel: string;
  fixture: Pilot['fixture'];
  fixedDt: number;
  vertexCount: number;
  triangleCount: number;
  pinnedIndices: number[];
  sampleLimit: number;
  samples: PilotSnapshot[];
  observations: number;
  latest: PilotSnapshot;
  failedAttempts: {at: string; error: string; auditCompleted: false; snapshot: PilotSnapshot}[];
}

const events: {at: string; kind: string; message: string}[] = [];
const runs: EvidenceRun[] = [];
let currentRun: EvidenceRun | null = null;
let nextRunId = 1;
let pilot: Pilot | null = null;
let snapshot: PilotSnapshot | null = null;
let positionSample: {snapshot: PilotSnapshot; positions: Float32Array} | null = null;
let latestAttemptAudited = false;
let selectedBackend: VisibleBackend = 'box3d';
let runState: RunState = 'loading';
let running = false;
let loading = false;
let disposed = false;
let inFlight: Promise<PilotSnapshot> | null = null;
let animationId = 0;
let lastUiAt = 0;
let operationGeneration = 0;
let solverFailure: string | null = null;
let displayFailure: string | null = null;
let renderer: THREE.WebGLRenderer | null = null;
let controls: OrbitControls | null = null;
let displayAvailable = false;

const scene = new THREE.Scene();
scene.background = new THREE.Color('#0b141f');
scene.fog = new THREE.Fog('#0b141f', 5, 11);
const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 30);
const clothMaterial = new THREE.MeshStandardMaterial({
  color: '#60bfae', roughness: 0.79, metalness: 0.08, side: THREE.DoubleSide,
});
const clothMesh = new THREE.Mesh(new THREE.BufferGeometry(), clothMaterial);
clothMesh.frustumCulled = false;
clothMesh.visible = false;
scene.add(clothMesh);
const anchors = new THREE.Group();
scene.add(anchors);
const anchorGeometry = new THREE.SphereGeometry(0.013, 12, 10);
const anchorMaterial = new THREE.MeshStandardMaterial({color: '#edbd70', roughness: 0.3, metalness: 0.6});
const supportMaterial = new THREE.LineBasicMaterial({color: '#556d7b'});
const sphereGeometry = new THREE.SphereGeometry(1, 48, 32);
const sphereMaterial = new THREE.MeshStandardMaterial({color: '#536d84', roughness: 0.3, metalness: 0.6});
const sphere = new THREE.Mesh(sphereGeometry, sphereMaterial);
sphere.visible = false;
scene.add(sphere);
const floorGeometry = new THREE.PlaneGeometry(6, 6);
const floorMaterial = new THREE.MeshStandardMaterial({color: '#101f2c', roughness: 0.96});
const floor = new THREE.Mesh(floorGeometry, floorMaterial);
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const grid = new THREE.GridHelper(4, 20, '#3b5263', '#243746');
scene.add(grid);
scene.add(new THREE.HemisphereLight('#d8edff', '#314333', 2.2));
const keyLight = new THREE.DirectionalLight('#e9f4ff', 3.2);
keyLight.position.set(1.2, 3, 2);
scene.add(keyLight);
const rimLight = new THREE.DirectionalLight('#8bdac9', 1.4);
rimLight.position.set(-2, 1, -2);
scene.add(rimLight);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function recordEvent(kind: string, message: string): void {
  events.push({at: new Date().toISOString(), kind, message});
  if (events.length > 100) events.shift();
}

function setState(state: RunState, message?: string): void {
  if (disposed) return;
  runState = state;
  stateTag.textContent = state === 'ready' ? 'Ready' : state.charAt(0).toUpperCase() + state.slice(1);
  stateTag.dataset.state = state;
  if (message) status.textContent = message;
  updateControls();
}

function updateControls(): void {
  if (disposed) return;
  const unavailable = !pilot || loading || disposed;
  const failed = solverFailure !== null;
  startButton.disabled = unavailable || failed || running;
  pauseButton.disabled = !running;
  stepButton.disabled = unavailable || failed || running || inFlight !== null;
  resetButton.disabled = unavailable;
  backendInputs.forEach(input => { input.disabled = loading || running || inFlight !== null || disposed; });
  wireframe.disabled = !displayAvailable;
  resetViewButton.disabled = !displayAvailable;
  baselineButton.disabled = loading || disposed;
}

function showFailure(message: string, kind: 'solver' | 'display' = 'solver'): void {
  if (disposed) return;
  running = false;
  if (kind === 'solver') solverFailure = message;
  else displayFailure = message;
  recordEvent(`${kind}-error`, message);
  errorPanel.hidden = false;
  errorMessage.textContent = message;
  baselineButton.hidden = selectedBackend === 'box3d';
  setState('error', kind === 'solver'
    ? 'Simulation stopped. The last valid mesh is retained; reset or choose the baseline to continue.'
    : 'The 3D display is unavailable. Simulation measurements and JSON export remain available.');
}

function clearSolverFailure(): void {
  solverFailure = null;
  if (displayFailure) {
    errorMessage.textContent = displayFailure;
    errorPanel.hidden = false;
    baselineButton.hidden = true;
  } else errorPanel.hidden = true;
}

function distanceText(value: number): string {
  if (!Number.isFinite(value)) return 'Non-finite';
  if (value === 0) return '0 m';
  return value < 0.001 ? `${value.toExponential(2)} m` : `${(value * 1000).toFixed(3)} mm`;
}

function renderMetrics(force = false): void {
  if (!snapshot || !pilot || disposed) return;
  const now = performance.now();
  if (!force && now - lastUiAt < 100) return;
  lastUiAt = now;
  element('compute-value').textContent = pilot.computeLabel;
  element('time-value').textContent = `${snapshot.simulationSeconds.toFixed(3)} s`;
  element('steps-value').textContent = String(snapshot.steps);
  const finite = element('finite-value');
  finite.textContent = snapshot.finite ? 'Yes' : 'No';
  finite.dataset.result = snapshot.finite ? 'pass' : 'fail';
  element('anchor-value').textContent = distanceText(snapshot.anchorMaxErrorM);
  element('step-time-value').textContent = snapshot.steps > 0
    ? `${snapshot.lastStepWallMs.toFixed(3)} ms` : 'Not stepped';
  const penetration = snapshot.diagnostics.maxColliderPenetrationM;
  const penetrationValue = element('penetration-value');
  penetrationValue.textContent = typeof penetration === 'number' ? distanceText(penetration) : 'Not checked';
  const intersections = snapshot.diagnostics.selfIntersections;
  const intersectionValue = element('intersections-value');
  intersectionValue.textContent = typeof intersections === 'number' && Number.isFinite(intersections) ? String(intersections) : 'Not checked';
  const tolerance = snapshot.diagnostics.toleranceM;
  const sampled = snapshot.diagnostics.sampledSubsteps;
  const failed = snapshot.diagnostics.failedSamples;
  const summary = element('audit-summary');
  const sampleChecks = element('sample-checks-value');
  if (typeof sampled === 'number' && sampled > 0 && typeof failed === 'number') {
    summary.textContent = `${failed} of ${sampled} substep samples flagged`;
    summary.dataset.result = failed > 0 ? 'fail' : 'pass';
    sampleChecks.textContent = snapshot.diagnostics.sampleChecksPassed === true ? 'Passed' : 'Flagged';
    sampleChecks.dataset.result = snapshot.diagnostics.sampleChecksPassed === true ? 'pass' : 'fail';
  } else {
    summary.textContent = 'Initial state only · no simulated samples';
    delete summary.dataset.result;
    sampleChecks.textContent = 'Initial geometry only';
    delete sampleChecks.dataset.result;
  }
  if (typeof tolerance === 'number' && typeof penetration === 'number') {
    penetrationValue.dataset.result = penetration <= tolerance ? 'pass' : 'fail';
    element('anchor-value').dataset.result = snapshot.anchorMaxErrorM <= tolerance ? 'pass' : 'fail';
  }
  if (typeof intersections === 'number') intersectionValue.dataset.result = intersections === 0 ? 'pass' : 'fail';
  if (!latestAttemptAudited) {
    finite.textContent = 'Unknown after error';
    finite.dataset.result = 'fail';
    sampleChecks.textContent = 'Audit incomplete';
    sampleChecks.dataset.result = 'fail';
    summary.textContent = 'Latest attempt rejected · last completed sample retained';
    summary.dataset.result = 'fail';
    for (const id of ['anchor-value', 'penetration-value', 'intersections-value']) {
      element(id).textContent = 'Not verified';
      delete element(id).dataset.result;
    }
  }
}

function clearMetrics(): void {
  for (const id of ['time-value', 'steps-value', 'anchor-value', 'step-time-value', 'penetration-value']) {
    element(id).textContent = '—';
    delete element(id).dataset.result;
  }
  for (const id of ['finite-value', 'intersections-value', 'sample-checks-value']) {
    element(id).textContent = 'Not checked';
    delete element(id).dataset.result;
  }
  element('audit-summary').textContent = 'No active simulation';
  delete element('audit-summary').dataset.result;
}

function sampleState(value: PilotSnapshot, source: Pilot): void {
  snapshot = value;
  positionSample = {snapshot: structuredClone(value), positions: source.positions.slice()};
  latestAttemptAudited = true;
  if (currentRun) {
    const retained = structuredClone(value);
    currentRun.latest = retained;
    currentRun.samples.push(retained);
    currentRun.observations++;
    if (currentRun.samples.length > samplesLimit) currentRun.samples.shift();
  }
  renderMetrics();
}

function recordFailedAttempt(source: Pilot, error: unknown): void {
  snapshot = source.snapshot();
  latestAttemptAudited = false;
  currentRun?.failedAttempts.push({
    at: new Date().toISOString(), error: messageOf(error), auditCompleted: false,
    snapshot: structuredClone(snapshot),
  });
  // A rejected batch can have read back positions before a later diagnostic
  // failed. Retain the previous completed snapshot/position pair separately.
  renderMetrics(true);
}

function finishRun(reason: string): void {
  if (!currentRun || currentRun.completedAt) return;
  currentRun.completedAt = new Date().toISOString();
  currentRun.endReason = reason;
}

function beginRun(value: Pilot): void {
  const first = structuredClone(value.snapshot());
  currentRun = {
    id: nextRunId++, backend: selectedBackend, startedAt: new Date().toISOString(),
    computeLabel: value.computeLabel, fixture: structuredClone(value.fixture), fixedDt: value.fixedDt,
    vertexCount: value.positions.length / 3, triangleCount: value.triangles.length / 3,
    pinnedIndices: [...value.pinnedIndices], sampleLimit: samplesLimit,
    samples: [first], observations: 1, latest: first, failedAttempts: [],
  };
  runs.push(currentRun);
  if (runs.length > runsLimit) runs.shift();
  snapshot = first;
  positionSample = {snapshot: structuredClone(first), positions: value.positions.slice()};
  latestAttemptAudited = true;
}

function removeAnchors(): void {
  for (const child of [...anchors.children]) {
    if (child instanceof THREE.Line) child.geometry.dispose();
    anchors.remove(child);
  }
}

function populateScene(value: Pilot): void {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(value.positions), 3).setUsage(THREE.DynamicDrawUsage));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(value.triangles), 1));
  geometry.computeVertexNormals();
  clothMesh.geometry.dispose();
  clothMesh.geometry = geometry;
  clothMesh.visible = true;
  sphere.position.fromArray(value.fixture.sphere.center);
  sphere.scale.setScalar(value.fixture.sphere.radius);
  sphere.visible = true;
  floor.position.y = value.fixture.planeY - 0.001;
  grid.position.y = value.fixture.planeY + 0.0003;
  removeAnchors();
  const bar: THREE.Vector3[] = [];
  for (const index of value.pinnedIndices) {
    const position = new THREE.Vector3().fromArray(value.positions, index * 3);
    const marker = new THREE.Mesh(anchorGeometry, anchorMaterial);
    marker.position.copy(position);
    anchors.add(marker);
    bar.push(position);
    anchors.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(position.x, value.fixture.planeY, position.z), position,
    ]), supportMaterial));
  }
  if (bar.length > 1) anchors.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(bar), supportMaterial));
  element('mesh-description').textContent = `${value.positions.length / 3} vertices · ${value.triangles.length / 3} triangles · ${value.fixture.width.toFixed(2)} × ${value.fixture.height.toFixed(2)} m`;
  const collider = value.fixture.sphere;
  const millimetres = (metres: number) => Number((metres * 1000).toFixed(2)).toString();
  element('collision-description').textContent = `Sphere radius ${millimetres(collider.radius)} mm · collision proxy ${millimetres(collider.collisionRadius)} mm (${millimetres(collider.proxyMarginM)} mm clearance)`;
}

function updateMesh(value: Pilot): void {
  if (!snapshot?.finite) return;
  const attribute = clothMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  if (attribute.array.length !== value.positions.length) throw new Error('The solver changed the pilot mesh size unexpectedly.');
  attribute.array.set(value.positions);
  attribute.needsUpdate = true;
  clothMesh.geometry.computeVertexNormals();
}

function fitView(): void {
  if (disposed) return;
  camera.position.set(1.35, 1.15, 1.55);
  camera.lookAt(0, 0.35, 0);
  if (controls) {
    controls.target.set(0, 0.35, 0);
    controls.update();
  }
}

function resize(): void {
  if (!renderer || disposed) return;
  const width = Math.max(1, viewport.clientWidth);
  const height = Math.max(1, viewport.clientHeight);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height, false);
}

function prepareDisplay(): void {
  try {
    renderer = new THREE.WebGLRenderer({antialias: true, alpha: false});
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    renderer.domElement.setAttribute('aria-label', 'Pinned cloth above a sphere and floor. Drag to orbit; scroll or pinch to zoom.');
    viewport.prepend(renderer.domElement);
    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.minDistance = 0.35;
    controls.maxDistance = 6;
    controls.maxPolarAngle = Math.PI * 0.49;
    fitView();
    resize();
    displayAvailable = true;
    viewportMessage.hidden = true;
    element('renderer-value').textContent = 'WebGL2';
    renderer.domElement.addEventListener('webglcontextlost', event => {
      if (disposed) return;
      event.preventDefault();
      displayAvailable = false;
      element('renderer-value').textContent = 'WebGL2 context lost';
      viewportMessage.textContent = 'The 3D display context was lost. Measurements can still be downloaded.';
      viewportMessage.hidden = false;
      showFailure('The WebGL2 display context was lost.', 'display');
    });
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      if (disposed) return;
      displayFailure = null;
      displayAvailable = true;
      element('renderer-value').textContent = 'WebGL2';
      viewportMessage.hidden = true;
      if (!solverFailure) {
        errorPanel.hidden = true;
        setState('paused', 'Display restored. Press Start to resume.');
      }
      recordEvent('display-restored', 'WebGL2 context restored; playback remains paused.');
    });
  } catch (error) {
    const message = `The WebGL2 display could not start: ${messageOf(error)}`;
    displayAvailable = false;
    element('renderer-value').textContent = 'Unavailable';
    viewportMessage.textContent = message;
    viewportMessage.hidden = false;
    showFailure(message, 'display');
  }
}

async function advance(count = 1): Promise<PilotSnapshot> {
  if (!Number.isInteger(count) || count < 1 || count > 30) throw new Error('Choose between 1 and 30 physics steps.');
  if (!pilot || loading || disposed) throw new Error('The selected backend is not ready.');
  if (solverFailure) throw new Error('Reset the failed run before advancing.');
  if (inFlight) throw new Error('A physics advance is already in progress.');
  const active = pilot;
  const generation = operationGeneration;
  inFlight = (async () => {
    try {
      const result = await active.step(count);
      if (generation !== operationGeneration || disposed) return result;
      if (!result.finite || result.solverError) {
        throw new Error(result.solverError || 'The solver returned non-finite coordinates.');
      }
      sampleState(result, active);
      updateMesh(active);
      return result;
    } catch (error) {
      if (generation === operationGeneration && !disposed) {
        recordFailedAttempt(active, error);
        showFailure(messageOf(error));
        finishRun('error');
      }
      throw error;
    } finally {
      inFlight = null;
      if (!disposed) updateControls();
    }
  })();
  updateControls();
  return inFlight;
}

function pause(reason = 'Paused. The current mesh and measurements are retained.'): void {
  if (disposed) return;
  running = false;
  if (pilot && !loading && !solverFailure) setState('paused', reason);
  else updateControls();
  renderMetrics(true);
}

function start(): void {
  if (!pilot || loading || solverFailure || disposed) return;
  running = true;
  setState('running', 'Advancing five fixed physics steps at a time. Playback follows solver completion.');
}

async function selectBackend(backend: VisibleBackend): Promise<void> {
  if (backend !== 'box3d' && backend !== 'nedo') throw new Error('Choose Box3D or NeDO for this pilot.');
  if (loading || disposed) return;
  running = false;
  loading = true;
  const requestGeneration = operationGeneration;
  setState('loading', backend === 'nedo' ? 'Preparing NeDO weights and WebGPU compute…' : 'Preparing the Box3D baseline…');
  await inFlight?.catch(() => undefined);
  if (disposed || requestGeneration !== operationGeneration) { loading = false; return; }
  const generation = ++operationGeneration;
  finishRun('backend-switch');
  currentRun = null;
  pilot?.dispose();
  pilot = null;
  snapshot = null;
  positionSample = null;
  latestAttemptAudited = false;
  selectedBackend = backend;
  backendInputs.forEach(input => { input.checked = input.value === backend; });
  clearSolverFailure();
  clearMetrics();
  element('compute-value').textContent = 'Preparing…';
  try {
    const created = await createNedoClothPilot({backend, segments: 24, sphereProxyMarginM: .004});
    if (disposed || generation !== operationGeneration) { created.dispose(); return; }
    pilot = created;
    beginRun(created);
    populateScene(created);
    renderMetrics(true);
    recordEvent('backend-ready', `${backend}: ${created.computeLabel}`);
    setState('ready', backend === 'nedo'
      ? 'NeDO is ready. Compute runs on WebGPU; the WebGL2 display receives audited positions by readback.'
      : 'Box3D is ready. Press Start or advance one physics step.');
  } catch (error) {
    if (disposed || generation !== operationGeneration) return;
    element('compute-value').textContent = 'Unavailable';
    element('mesh-description').textContent = 'No active simulation · previous mesh retained';
    showFailure(`Could not start ${backend === 'nedo' ? 'NeDO' : 'Box3D'}: ${messageOf(error)}`);
    status.textContent = backend === 'nedo'
      ? 'NeDO is unavailable. Choose Box3D baseline to continue; no backend was substituted.'
      : 'The baseline could not start. Download the evidence for the error details.';
  } finally {
    loading = false;
    if (!disposed) updateControls();
  }
}

async function reset(): Promise<void> {
  if (!pilot || loading || disposed) return;
  const active = pilot;
  let generation = operationGeneration;
  running = false;
  loading = true;
  setState('loading', 'Resetting the selected fixture…');
  try {
    await inFlight?.catch(() => undefined);
    if (disposed || active !== pilot || generation !== operationGeneration) return;
    generation = ++operationGeneration;
    finishRun('reset');
    clearSolverFailure();
    await active.reset();
    if (disposed || active !== pilot || generation !== operationGeneration) return;
    beginRun(active);
    populateScene(active);
    renderMetrics(true);
    recordEvent('reset', `Reset ${selectedBackend} to the initial fixture.`);
    setState('ready', 'Reset to the initial fixture. Press Start or Step.');
  } catch (error) {
    if (disposed || active !== pilot || generation !== operationGeneration) return;
    recordFailedAttempt(active, error);
    showFailure(`Reset failed: ${messageOf(error)}`);
  } finally {
    loading = false;
    if (!disposed) updateControls();
  }
}

function evidence(): Record<string, unknown> {
  return {
    schema: 'box3d-nedo-pilot-evidence-v1', exportedAt: new Date().toISOString(), sessionStartedAt,
    page: location.pathname, userAgent: navigator.userAgent,
    selectedBackend, state: runState, simulationRunning: running, advancePending: inFlight !== null, disposed,
    display: {renderer: 'Three.js WebGL2', available: displayAvailable, error: displayFailure},
    upstream: NEDO_PROVENANCE,
    measurementScope: {
      timing: 'Whole requested batch wall time, including physics, GPU wait, position readback and geometry audits, excluding rendering.',
      playback: 'Five fixed substeps per completed playback advance; no real-time frame-rate claim.',
      snapshots: 'One retained snapshot per completed UI advance. currentSnapshot, currentPositions and positionSampleStep identify the same completed sample. Rejected attempts are recorded separately; any readback from them is not assumed audited.',
      retainedRuns: runsLimit, retainedSnapshotsPerRun: samplesLimit,
      comparison: 'Same fixture geometry, anchors, mass and gravity; different material laws and numerical methods.',
      limits: ['Pilot fixture only; not a garment collision certification.', 'A software GPU, if used, is not physical GPU performance evidence.'],
    },
    runs, currentSnapshot: positionSample ? structuredClone(positionSample.snapshot) : null,
    currentPositions: positionSample ? Array.from(positionSample.positions) : null,
    positionSampleStep: positionSample?.snapshot.steps ?? null,
    latestAttemptSnapshot: snapshot ? structuredClone(snapshot) : null,
    latestAttemptAuditStatus: latestAttemptAudited ? 'completed' : snapshot ? 'incomplete-after-error' : 'unavailable',
    solverError: solverFailure, events,
  };
}

async function downloadEvidence(): Promise<void> {
  if (running) pause('Paused to export a completed simulation snapshot.');
  await inFlight?.catch(() => undefined);
  if (disposed) return;
  const json = JSON.stringify(evidence(), (_key, value: unknown) => {
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
    if (typeof value === 'bigint') return value.toString();
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) return Array.from(value as unknown as ArrayLike<number>);
    return value;
  }, 2);
  const url = URL.createObjectURL(new Blob([json], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = `box3d-nedo-pilot-${selectedBackend}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function animate(): void {
  if (disposed) return;
  animationId = requestAnimationFrame(animate);
  if (renderer && displayAvailable) {
    try {
      controls?.update();
      renderer.render(scene, camera);
    } catch (error) {
      displayAvailable = false;
      viewportMessage.textContent = 'The 3D display stopped. Measurements remain available for download.';
      viewportMessage.hidden = false;
      element('renderer-value').textContent = 'Unavailable';
      showFailure(`Display error: ${messageOf(error)}`, 'display');
    }
  }
  if (running && !loading && !inFlight && pilot) void advance(5).catch(() => undefined);
}

function dispose(): void {
  if (disposed) return;
  running = false;
  finishRun('disposed');
  disposed = true;
  displayAvailable = false;
  operationGeneration++;
  cancelAnimationFrame(animationId);
  resizeObserver.disconnect();
  const retiring = pilot;
  pilot = null;
  void (inFlight ?? Promise.resolve()).catch(() => undefined).finally(() => retiring?.dispose());
  controls?.dispose();
  clothMesh.geometry.dispose();
  clothMaterial.dispose();
  removeAnchors();
  anchorGeometry.dispose();
  anchorMaterial.dispose();
  supportMaterial.dispose();
  sphereGeometry.dispose();
  sphereMaterial.dispose();
  floorGeometry.dispose();
  floorMaterial.dispose();
  grid.geometry.dispose();
  if (Array.isArray(grid.material)) grid.material.forEach(material => material.dispose());
  else grid.material.dispose();
  renderer?.dispose();
}

startButton.addEventListener('click', start);
pauseButton.addEventListener('click', () => pause());
stepButton.addEventListener('click', () => { void advance().then(() => {
  renderMetrics(true);
  setState('paused', 'Advanced one fixed physics step.');
}).catch(() => undefined); });
resetButton.addEventListener('click', () => { void reset(); });
baselineButton.addEventListener('click', () => { void selectBackend('box3d'); });
backendInputs.forEach(input => input.addEventListener('change', () => {
  if (input.checked) void selectBackend(input.value as VisibleBackend);
}));
wireframe.addEventListener('change', () => { clothMaterial.wireframe = wireframe.checked; });
resetViewButton.addEventListener('click', fitView);
element('download-evidence').addEventListener('click', () => { void downloadEvidence(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden && running) pause('Paused while this page is hidden. Press Start to resume.');
});
window.addEventListener('pagehide', event => {
  pause();
  if (!event.persisted) dispose();
});

const resizeObserver = new ResizeObserver(resize);
resizeObserver.observe(viewport);
prepareDisplay();
const ready = selectBackend('box3d');
animate();

declare global {
  interface Window {
    box3dNedoPilot: {
      ready: Promise<void>;
      snapshot: () => PilotSnapshot | null;
      evidence: () => Record<string, unknown>;
      selectBackend: (backend: VisibleBackend) => Promise<void>;
      step: (count?: number) => Promise<PilotSnapshot>;
      reset: () => Promise<void>;
      start: () => void;
      pause: () => void;
    };
  }
}

window.box3dNedoPilot = {ready, snapshot: () => snapshot, evidence, selectBackend, step: advance, reset, start, pause};
