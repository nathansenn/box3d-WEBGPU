# Optional NeDO cloth pilot

The pilot in `src/engine/nedo-cloth.ts` compares a small cloth fixture using an
explicitly selected backend. The existing Box3D cloth solver is the default.
NeDO is an optional experiment; selecting it does not change the solver used by
other scenes, the material catalogue, or the engineering qualification of those
scenes.

The standalone `nedo-pilot.html` page exposes backend selection, fixed-step
controls, reset, and an evidence JSON download. It uses a WebGL2 display with
optional WebGPU compute; the adapter remains independent of that display.

The fixture is a 0.9 m square sheet, a floor at `y = 0`, and a sphere centred at
`[0, 0.25, 0]` with radius 0.22 m. Each backend receives the same fixture geometry.
Its constitutive model and numerical method differ: matching geometry does not
make the existing Box3D StVK material and the NeDO cotton preset an identical
physical problem. Side-by-side motion and timing are exploratory comparisons.

The page explicitly uses **24 segments and a 4 mm sphere collision proxy** for
both comparators. The displayed and independently audited sphere retains its
0.220 m radius; the solver's sphere radius is 0.224 m. The adapter API retains
its defaults of 8 segments and zero proxy margin so the coarse configuration
and its known clipping remain reproducible. The measured scope of the page's
profile is the 155-substep NeDO contact experiment below.

## Backend selection

| Backend | Execution | Intended use |
| --- | --- | --- |
| `box3d` | Existing Box3D numerical cloth implementation | Default fixture and baseline |
| `nedo` | `nedo-web-sim` WebGPU compute | Browser experiment on an available WebGPU device |
| `nedo-cpu-ref` | Published package's CPU reference, including bundled neural weights | Small reproducible integration tests; limited to 196 vertices |

NeDO loads only when a NeDO backend is selected. A missing WebGPU implementation
or failed NeDO initialization is an explicit error. The caller can offer a return
to Box3D; it must retain the selected and actual backend in its report instead of
silently substituting a solver. A WebGL renderer does not provide WebGPU compute.

## Adapter API

```ts
import {createNedoClothPilot} from './engine/nedo-cloth.ts';

const pilot = await createNedoClothPilot({
  backend: 'nedo-cpu-ref', // Explicit diagnostic mode; this is not a GPU run.
  segments: 3,           // 16 vertices, 18 triangles.
  solverIterations: 5,
  fixedDt: 1 / 300,
});

try {
  const report = await pilot.step(4);
  console.log(pilot.backend, pilot.computeLabel, report);
  // pilot.positions and pilot.triangles describe the current rendered mesh.
  await pilot.reset();
} finally {
  pilot.dispose();
}
```

`createNedoClothPilot()` accepts:

- `backend`: `box3d`, `nedo`, or `nedo-cpu-ref`; defaults to `box3d`.
- `segments`: integer 1–24; defaults to 8. The CPU reference rejects grids above
  its separate 196-vertex budget.
- `solverIterations`: integer 1–60; defaults to 5. This controls NeDO iterations;
  it does not alter the Box3D convergence tolerance.
- `fixedDt`: finite positive seconds, at most 1/60; defaults to 1/300.
- `sphereProxyMarginM`: finite metres in `[0, 0.02]`; defaults to zero. The UI
  explicitly supplies `0.004`; the direct Dawn parity check keeps zero.
- `device`: optional caller-owned WebGPU device for the NeDO GPU backend.

The returned pilot exposes `positions` (`Float32Array`), `triangles`
(`Uint32Array`), `pinnedIndices`, `backend`, `computeLabel`, `fixture`, and
`fixedDt`. `step(count = 1)` accepts an integer from 1 through 30 and returns a
snapshot after its work completes. Invalid values fail instead of being clamped.
`reset()` restores the initial fixture and clears solver history and the pilot's
simulation clock and audit record. Await one operation before beginning another;
overlapping step/reset calls fail explicitly. `dispose()` is idempotent; stepping
or resetting a disposed pilot fails. Treat the exposed mesh buffers as read-only.

`fixture.sphere.radius` is the physical/rendered/audited radius, while
`fixture.sphere.collisionRadius` is that radius plus `proxyMarginM`. Both solvers
receive `collisionRadius`. The audit continues to use `radius`. Snapshots repeat
these values as `sphereRadiusM`, `sphereCollisionRadiusM`, and
`sphereProxyMarginM` in `diagnostics`.

`snapshot()` reports:

- `steps` and `simulationSeconds`;
- whether all reported positions are `finite`;
- `anchorMaxErrorM` for the fixed pins;
- `lastStepWallMs`, elapsed wall time for the entire last adapter step call,
  including physics, readback, solver diagnostics, and geometry checks;
- `solverError`, or `null`;
- backend-specific `diagnostics`.

`diagnostics.material` records the material actually used. The NeDO backend also
reports package diagnostics, FP32 precision, iteration count, and
`NEDO_PROVENANCE`. A frame's active contact-pair count is a solver statistic, not
a count of geometric penetrations.

### Independent geometry checks

`src/engine/nedo-audit.ts` checks the complete cloth triangles after **every
completed physics substep**. It uses geometry independently of the solver's
contact pairs. The adapter records:

- `sampledSubsteps` and `failedSamples` over the rollout;
- the latest `maxColliderPenetrationM`, `selfIntersections`, and
  `checkedTrianglePairs`;
- `worstPenetrationM`, `worstAnchorErrorM`, and `maxSelfIntersections` over the
  completed samples;
- `sampleChecksPassed` for the latest sample, using a 10 micrometre tolerance.

Sphere checks include face interiors and edges, so vertices outside the sphere
do not hide a triangle cutting through it. Penetration distances are raw metres;
the tolerance is reported separately. Shared-vertex triangle pairs are excluded
from the self-intersection check. Contacts within the geometric tolerance count
conservatively as intersections.

Non-finite state, pin drift above tolerance, and contact-capacity overflow stop
further stepping and set `solverError`; device loss is also an error. Surface
clipping and self-intersection increment `failedSamples` and remain visible
while the rollout continues. The adapter does not project the displayed mesh to
conceal those failures. A reset clears the accumulated report.

These floating-point checks are discrete diagnostics. They do not certify
motion between substeps, adjacent-face folding, finite cloth thickness, solver
convergence, or correct contact forces. A passing final sample does not erase an
earlier failed sample.

### Why the sphere proxy is explicit

The port's analytic collider energy evaluates signed distance at each vertex.
Its 2 mm `bodyContactRadius` activates a soft contact penalty; it is not a
guaranteed 2 mm clearance for every point on a triangle. DAT initialization also
limits vertex displacements against analytic colliders. Vertices can therefore
remain outside a curved sphere while the flat face between them cuts through
it. The published implementation is visible in
[`energyVertex.wgsl`](https://github.com/scottstts/NeDO-Web-Sim/blob/444eb5381fad94e91637a2be6efe8b451920290c/src/core/gpu/shaders/energyVertex.wgsl)
and the fused
[`nnProposeDatInit.wgsl`](https://github.com/scottstts/NeDO-Web-Sim/blob/444eb5381fad94e91637a2be6efe8b451920290c/src/core/gpu/shaders/nnProposeDatInit.wgsl),
at a revision whose package version is 0.3.0.

The 4 mm proxy changes the collision geometry used by the solver. It is separate
from the unchanged 2 mm soft contact barrier and the unchanged 10 micrometre
audit tolerance. No cloth positions are projected after simulation, and the
rendered sphere is not enlarged to hide a failed sample. This conservative
numerical choice introduces an intentional clearance around the physical sphere;
it is not a calibrated cloth-thickness model or a general contact guarantee.

## Dependency and model provenance

The pilot uses the published [`nedo-web-sim@0.3.0`](https://github.com/scottstts/NeDO-Web-Sim)
package. Its package metadata declares Apache-2.0, and its bundled NOTICE credits
NeDO and Newton's DAT/separating-plane collision utilities.

The packaged model manifest records:

| Field | Recorded value |
| --- | --- |
| Upstream repository | [`zhojyu/nedo`](https://github.com/zhojyu/nedo) |
| Upstream revision | `df8f8945dabcc45cb35e5b664cddb71f00b40c61` |
| Checkpoint | `checkpoints/2026-12-05.pt` |
| Upstream checkpoint SHA-256, as declared by the package | `2be06733c735120e89ad008b1a79e216290a3026db9b83d5cb6389e06b3c498f` |
| Parameter count | 113,574 |
| FP32 NEDW artifact size | 454,328 bytes |
| FP32 NEDW SHA-256 checked by the integration test | `3e6d141a712e698187c412a0b49b60dcc3007f7c4baed737f2a97cc9f780df56` |

The integration test hashes the installed FP32 artifact and compares it with
the reviewed digest and the adapter's exported `NEDO_PROVENANCE`. It does not independently
retrain the model or establish the provenance of third-party garment datasets.
The pilot fixture is generated geometry and does not require downloading the
paper's example garments or human models. Preserve dependency licence and NOTICE
information when distributing the package or a compiled application.

Research references:

- [NeDO project and interactive demonstrations](https://zhoujingyu.com/nedo/)
- [NeDO paper](https://zhoujingyu.com/nedo.pdf)
- [Reference implementation](https://github.com/zhojyu/nedo)
- [WebGPU port](https://github.com/scottstts/NeDO-Web-Sim)

The paper's results describe the authors' implementation and experimental
conditions. They are not measurements of this pilot. The port's documented
triangle-mesh collider limitations, collision refresh modes, precision choices,
and resource capacities must be evaluated for each future imported asset.

## Automated checks

Run the focused integration suite:

```sh
npm run test:nedo
```

It is also included by the existing `npm run test:engine` file glob. The focused
suite checks backend selection, malformed options and step counts, the installed
checkpoint hash, real CPU-reference inference and diagnostics, held pins, finite
moving state, one geometry sample per substep, reset and repeatability, rejected
overlapping operations, disposal, and explicit failure without WebGPU. Proxy
tests reject invalid margins and observe the actual Box3D and NeDO collider
initialization calls while delegating to their real implementations. They verify
the shared 0.224 m collision radius and retained 0.220 m audit metadata. The CPU
fixture has 16 vertices and runs short sequences of at most four substeps. No
mocked neural network or substituted cloth motion is used for that inference
test. The audit tests plant pin drift, non-finite positions, face-interior sphere
penetration, and crossing or coplanar triangles. They also test non-intersecting
controls and the declared shared-vertex exclusion.

The unsupported-WebGPU check is skipped when the Node process already exposes a
WebGPU implementation. Its skip must remain visible in the test report.

### Execute the WGSL path

Run the direct Dawn check with an available native graphics backend:

```sh
npm run check:nedo:gpu
```

`scripts/nedo-gpu-check.mjs` runs the same 16-vertex fixture on WebGPU and the
published CPU reference for four substeps, with zero sphere proxy margin. Its absolute per-component tolerance
is fixed at **1e-5 m before execution**. It also checks actual motion, finite
state, pins, audit counts, reset/replay, disposal, caller-owned device usability,
and propagation of device loss.

The default Dawn backend is Metal on macOS, D3D12 on Windows, and Vulkan on other
platforms. `BOX3D_NEDO_DAWN_BACKEND` overrides that selection. For a software
SwiftShader Vulkan installation, for example:

```sh
VK_ICD_FILENAMES=/path/to/vk_swiftshader_icd.json \
BOX3D_NEDO_DAWN_BACKEND=vulkan npm run check:nedo:gpu
```

The script reports `software`, `hardware`, or `unknown` from the adapter metadata.
The `null` backend is rejected because it cannot execute the physics shaders.
To require an identified physical adapter:

```sh
npm run check:nedo:gpu -- --hardware
```

This flag rejects both known software adapters and unknown or redacted adapter
identities. It changes the acceptance requirement; the script still performs a
correctness check and does not measure throughput or rendered frame times.
It uses `scripts/dawn-gpu.mjs`, which retains Dawn instances for process lifetime
to avoid an upstream native-instance lifetime fault.

### Check the built browser page

```sh
npm run build
npm run check:nedo:browser
```

Exercise sphere contact on the page's 24-segment/4 mm profile after building:

```sh
npm run check:nedo:browser -- --contact
```

This mode runs 155 NeDO substeps and requires **zero failed audit samples** across
the rollout, alongside finite state, held pins, and no contact overflow. A clean
last frame does not satisfy it if an earlier sample failed. The contact check is
separate from the short CPU/WebGPU parity check.

`scripts/nedo-browser-check.mjs` serves the built page only on `127.0.0.1`, then
uses Playwright to check real shader execution and the displayed controls. Set
`BOX3D_CHROMIUM=/path/to/chromium` when using a browser outside Playwright's default
installation. The default browser run requests SwiftShader; `--hardware` requests
a physical adapter and rejects software execution.

Both scripts write JSON evidence outside the repository, under `BOX3D_QA_OUTPUT`
or the operating system's temporary directory in `box3d-nedo-qa`. The files are
`nedo-gpu-check.json` and `nedo-browser-check.json`. The browser run also saves
desktop/mobile captures and the downloaded pilot evidence. Failures return a
nonzero exit status and remain recorded in the corresponding JSON report.

### Observed software execution on 2026-12-09

Both execution paths passed using **SwiftShader software adapters**. These runs
executed WGSL; they did not use Dawn's null backend.

| Check | Observed result |
| --- | --- |
| Direct Dawn Vulkan run | Node 24.22.3; vendor `google`, architecture `swiftshader`, device `swiftshader-device-subzero-`, description `SwiftShader driver 5.0.0`, fallback adapter `true` |
| CPU/WebGPU comparison | 16 vertices, 18 triangles, 5 iterations, `dt = 1/300`, 4 substeps; maximum absolute component error **2.384185791015625e-7 m**, below the predeclared **1e-5 m** tolerance; no components exceeded it |
| Short-rollout diagnostics | Both paths moved unconstrained vertices, stayed finite, held pins exactly, and recorded 4 audit samples with no failed samples, overflow, or reported NaNs |
| Reset and ownership | GPU reset restored initial geometry and counters; replay was byte-for-byte identical. A fresh GPU copy/readback after pilot disposal verified that the caller's device remained usable |
| Device loss | Destroying the caller's device set an explicit device-lost error and caused the next step to reject; no uncaptured GPU errors were recorded |
| Built browser page | Chromium 158 with SwiftShader; default Box3D and selected NeDO each completed four audited substeps; NeDO moved vertices with finite state, held pins, and no reported overflow |
| Browser lifecycle and controls | Reset followed by another step, evidence JSON download with checkpoint identity, 390-pixel layout without horizontal overflow, and explicit unsupported-WebGPU error followed by a working user-selected Box3D return all passed; no browser errors were recorded |

The short comparisons cover only 0.01333 seconds of simulation and do not exercise
sustained sphere contact or difficult self-contact. Their zero failed samples
are not a general collision guarantee. No physical GPU, M3 Ultra, iPad, or RTX
performance result is established here; original-CUDA parity and realistic
garment qualification also remain unmeasured.

### Sphere-contact experiments on 2026-12-09

All three runs below executed the real NeDO WebGPU backend on SwiftShader for
**155 substeps**, or **0.5166667 s** of simulated motion, with 5 iterations per
substep, `dt = 1/300`, the cotton preset, a 2 mm soft contact barrier, and the
same 10 micrometre independent audit tolerance. The 8-segment case ran through
the built browser page; the 24-segment experiments used Dawn Vulkan. The physical
and audited sphere radius stayed 0.220 m throughout.

| Segments | Vertices / triangles | Sphere proxy margin | Solver sphere radius | Failed substep samples | Worst measured triangle penetration |
| --- | --- | --- | --- | --- | --- |
| 8 | 81 / 128 | 0 m | 0.220 m | **91 / 155** | **0.017050679985 m** |
| 24 | 625 / 1,152 | 0 m | 0.220 m | **84 / 155** | **0.00051347769585805 m** |
| 24 | 625 / 1,152 | 0.004 m | 0.224 m | **0 / 155** | **0 m** |

All runs remained finite with fixed pins, no reported contact overflow, and no
detected non-adjacent self-intersections. The zero-margin 24-segment run ended
with no current penetration despite its 84 earlier failed samples. Increasing
resolution reduced the worst clipping but did not pass the rollout criterion.

The 24-segment/4 mm profile passed every recorded substep. Its final closest
vertex was 0.22576379898318122 m from the sphere centre. The largest current edge
among its 15-substep batch snapshots was 0.13220823636881346 m, compared with a
maximum rest edge of 0.05303304230646988 m. These are global mesh measurements;
they do not establish a universal local edge-length bound at contact. Acceptance
came from the independent full-triangle audit after every completed substep.

This evidence supports the selected UI profile for this fixture and observed
trajectory. It does not establish continuous collision freedom, longer rollouts,
arbitrary meshes or colliders, realistic fabric calibration, or physical-GPU
performance. The long contact experiment tested NeDO; both comparators receive
the same declared proxy, but this table does not claim a matching 155-step
Box3D contact qualification. The zero-margin API remains available for
reproducing the documented failures.

## Hardware qualification path

1. Pin the repository revision, dependency lockfile, checkpoint hash, fixture,
   material settings, timestep, precision, contact settings, and iteration budget.
   Record the actual adapter and whether it is software or physical hardware.
2. Execute the same short fixture on the WebGPU backend and the published CPU
   reference. Define numerical comparison tolerances before examining the result.
   Include pins, a gravity-driven free vertex, and a collider-contact sequence.
3. Retain the independent audit on saved or streamed substeps and its planted
   defect tests. Record every failed sample, adjacency exclusions, and tolerances.
   Extend the checker or compare against a robust reference when qualifying new
   colliders and imported meshes. The current sampled checks cannot rule out
   crossings between captured substeps.
4. Reproduce a selected official CUDA example before transferring its accuracy
   claims. Capture solver residuals, stretch and anchor error, contact overflow,
   and any collision-limited departure from prescribed object motion.
5. Measure the complete rendered scene on physical target hardware. Report
   cold initialization separately from steady-state p50/p95 frame times, CPU
   encoding, GPU work, readback, rendering, memory, substeps, and iterations.
   A wall-time value from this diagnostic adapter is not a GPU timestamp.
6. Exercise device loss, unsupported WebGPU, pause/reset/dispose, repeated scene
   entry, and explicit return to Box3D. Check that caller-owned GPU resources
   remain usable after the pilot is disposed.
7. Keep any real-time target conditional on the measured fixture and accepted
   contact quality. Package a replayable configuration, machine-readable report,
   and matched video with every performance claim.

The existing `scripts/gpu-compute-browser-check.mjs` demonstrates this
repository's loopback-only Playwright serving, adapter identification, software
labelling, and hardware-run reporting conventions. It currently validates other
engine backends; invoking it alone does not validate NeDO.

## Source manifest

`SOURCE_MANIFEST.sha256` covers these source, test, and documentation files. Once
the complete change is ready, regenerate it using `npm run manifest:generate`
and check it with `npm run verify:source`. The manifest records file integrity;
it does not replace the numerical or hardware checks above.
