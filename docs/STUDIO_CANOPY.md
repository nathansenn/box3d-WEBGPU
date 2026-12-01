# Canopy load study (SI)

`index.html?studio=canopy` runs the canopy on the calibrated cloth (`src/engine/cloth.ts`, [`CLOTH.md`](CLOTH.md)) in SI units, through `src/studio/canopy-si.ts` (numerical backend `studio-canopy-cloth-si-v1`, in the Studio's worker). The Studio keeps its scene, look and panels; the fabric's shape, its stresses and its tears come from the cloth.

## What is modelled

- **Fabric.** The Studio's 10 m x 8 m sheet (1 scene unit = 1 m, 33 x 27 nodes, 1,664 triangles, about 0.3 m cells) of PVC-coated polyester from the library (`pvc-polyester-fabric`, [`MATERIALS.md`](MATERIALS.md)): 1.35 kg/m², an orthotropic membrane of 1,225 kN/m along the warp (along the 10 m span) and 1,000 kN/m along the weft (biaxial tests at small strain), nu 0.35, in-plane shear 30 kN/m (unverified), no bending stiffness. Tensile strength 165.5 kN/m warp and 122 kN/m weft, times the Studio's strength factor.
- **Supports.** The four corners are held at the posts. A steel edge cable runs along each side: E A = 8.5 MN (a 12 mm wire rope, about 100 GPa on 85 mm²; a typical figure, not from the library), pretensioned 0.3%.
- **Pretension and form.** The fabric's stress-free shape is the drawn one shrunk 0.4% in plan; a static solve under its weight finds the starting shape (0.13 m below the drawn one at the centre).
- **Loads.** Its weight; a uniform load on the plan area (snow) of 10 kPa per unit of the Studio's target load, ramped at 5.5 kPa/s; and wind by EN 1991-1-4 for a canopy roof (below), from a basic wind velocity v_b of 15 m/s per unit of the crosswind control, along x, its pressure ramped at 1 kPa/s. The floor is a contact plane.
- **Wind (EN 1991-1-4:2005+A1:2010, read in a BS EN copy: <https://structuraldynamics.ulb.be/DOS/en.1991.1.4.2005.pdf>).** The peak velocity pressure at the roof's height z (5.27 m above the floor) in terrain category II (Table 4.1: z0 = 0.05 m, z_min = 2 m), with c_o = 1, k_I = 1 and rho = 1.25 kg/m³ (the recommended values): v_m = c_r v_b, c_r = 0.19 (z0/0.05)^0.07 ln(z/z0), I_v = 1/ln(z/z0), q_p = [1 + 7 I_v] (1/2) rho v_m², the factor 1 + 7 I_v (2.50 here) being the code's gust allowance (a peak factor of 3.5, 4.5 Note 3). The expressions are images in the copy; they were written from its symbols and text. The canopy is flat: Table 7.6 (monopitch canopies) at 0°, empty (phi = 0), the minimum row (uplift): overall force coefficient c_f = −0.5 and net pressure coefficients −0.6 (zone A), −1.3 (B), −1.4 (C) (rows for +5° to +30°, the maxima and phi = 1 are in `EN1991_TABLE_7_6`). c_s c_d = 1 is taken (a small structure; not read here). The applied field is statically equivalent to the force coefficient: a pressure on the plan varying linearly along the wind, c_f q_p (a + b xi), with a and b fitted on the nodes so that the resultant is c_f q_p A and its centre lies d/4 from the windward edge, where Figure 7.16 places the centre of force (for the continuous plan a = 2.5, b = −3). `windForm: 'local'` applies the zone coefficients instead: the envelope of local maxima for all directions that the code gives for the roofing and its fixings (7.3(5)); its resultant is 1.56 times c_f q_p A at phi = 0, so it is not the load on the whole canopy.
- **Snow has mass.** A snow load is the weight of the snow: q Pa on the plan is q / g kg/m² riding on the fabric's nodes (`Cloth.setExtraMass`), so gravity gives its weight and the fabric carries its inertia. At 21 kPa that is 2.1 t/m², 144 t on the sheet against 90 kg of fabric. Snow slides off a triangle steeper than 60° and does not come back: EN 1991-1-3 Table 5.2 gives the roof shape coefficient μ1 = 0.8 (60 − α) / 30 for 30° ≤ α < 60°, zero at 60° (<https://structuralbasics.substack.com/p/this-is-how-you-calculate-the-snow> quotes the expression). The reduction between 30° and 60° is not applied: the study prescribes a uniform load on the plan, and before the first tear the steepest triangle is 53° (median 34°) at 20.7 kPa.
- **Tearing.** The cloth tears along its mesh edges (CLOTH.md): after each converged step an edge opens where the yarns across it reach their strength (at a crack tip, from the force that holds the tip node), at most one edge at each node per step, a new tear only when none is growing; the nodes a cut separates are duplicated, so the two sides of a tear move apart and no fabric or snow is lost. Edge-cable and corner nodes do not split: a tear that reaches them stops, and the flaps stay hung on the cables. The drawn sheet splits where the cloth does: a link is drawn torn when its edge is cut, and the faces round a split node are drawn at its copies (spare drawn nodes, one per face corner, `splitSurfaceCorners` in `surface-topology.ts`).
- **Time.** Backward Euler at 60 Hz (two Studio ticks per cloth step), mass-proportional drag 1.5 /s.

Not modelled: snow as a material (it moves with the fabric until it slides off at 60°; it does not drift, pile in the sag or fall as a body), the fabric's nonlinear, creeping and cyclic response, seams and clamping plates, cable and post strength (the cables and posts never fail), the wind as a flow around the deforming sheet (the code's coefficients are for a rigid flat roof; no flutter, no gust time history, no change of the coefficients as the sheet lifts into a dome), wind along z or downward cases in the Studio (the code's maxima are in the table but the control gives uplift), ponding, the drawn rig as contact (only the floor), tear paths finer than the mesh, and resuming a saved SI run (export works). No CFD coupling of the cloth with the volumetric fluid was attempted.

## Readouts

| Readout | Meaning | Unit |
|---|---|---|
| Deflection | Largest drop below the form-found shape | mm |
| Target load / chart load | Uniform load on plan | kPa |
| Crosswind | Basic wind velocity v_b (EN 1991-1-4) | m/s |
| Torn edges | Edges cut by a tear (the sheet has 2,438 inside it) | of 2,438 |
| Response colours | Utilisation: largest yarn stress over its strength around each node, cyan 0 to red 1 | 1 |

The footer states what is modelled and links this document. The prepared load cases are SI cases: design snow 0.75 kPa, heavy snow 2 kPa, snow with a 24 m/s wind, a 30 m/s wind, overloads to 30 to 50 kPa at 0.4 to 2 times the library strength.

## Hand numbers

Weight: 1.35 kg/m² on about 67 m² of fabric, 0.88 kN. A uniform load q on a span L = 8 m with sag f takes a membrane tension of about q L² / (8 f): at 2 kPa and f = 0.9 m about 18 kN/m, 0.15 of the weft strength; measured largest utilisation 0.078 (the edge cables carry much of the load into the corners: 74 kN in the most loaded cable). At the library strength the fabric carries 50 kPa (utilisation 0.94): a real canopy fails long before, at its cables, clamps, seams or posts, which are not modelled. At half the library strength (an aged or damaged membrane) it tears at 21.2 kPa: the sag is then 1.96 m, and `q L² / (8 f)` = 21.2 kPa × 64 m² / 15.7 m = 87 kN/m on the 8 m span against 61 kN/m weft and 83 kN/m warp strength at half the library value, so the tear load is what the fabric's strength gives (the cables and the double curvature carry part of it). It is a test to failure, not a snow case: design snow loads on canopies are 0.5 to 3 kPa (the Studio's service cases), and 21 kPa is 2.1 t/m², several metres of wet snow.

### The tear (Studio default case, `canopy-tear`)

Before (triangles eroded, massless snow; `out/telemetry/canopy.jsonl` of the film and the same run headless): the first triangle tore at 20.7 kPa (3.77 s); within 0.3 s 1,024 of the 1,664 triangles had lost their stiffness, the sheet broke into one 386-triangle remnant and pieces of 1 to 69 triangles, and nodes reached 150 m/s (kinetic energy spikes of 123 kJ in 90 kg of fabric): with nothing but fabric under it, 21 kPa of weight without mass accelerates the released fabric at 21,000 / 1.35 = 15,500 m/s² (1,600 g). After (edge splitting, snow with mass, `tests/studio/canopy-si.test.mjs`): the first edge opens at 21.2 kPa (3.85 s); in the next 1.8 s 123 edges are cut, 38 m of tear, 94% of the cut edges along the warp or the weft, at most 4 edges in a step; the sheet stays one piece hung on the cables while the panel inside the tears drops (largest drop 5 m); the fastest node moves at 14 m/s; no triangle is removed and the fabric's mass is kept to 1e-9. The tears run one cell inside the edge cables, where the fabric bonded to the cable is stretched with it (the cable pocket, which lets a real cable slide in the fabric, is not modelled), and across the sheet along the weave.

## Validation

The membrane and its new options are validated in `tests/engine/cloth-fabric.test.mjs` (CLOTH.md, rows in [`VALIDATION.md`](VALIDATION.md)):

| Check | Closed form | Measured | Tolerance |
|---|---|---|---|
| Strip along warp / weft | `eps = T / E` | -0.18% / -0.19% | 0.2% |
| Strip at 45° | orthotropic compliance | -1.5% | 2% |
| Long strip under 2 kPa | circular arc, `T = p R` | -0.5% | 1% |
| Pretensioned square membrane under 50 Pa | Fourier series of `T laplacian(w) = -q` | -2.0% | 3% |
| Its reactions | the applied load | 1e-9 | 1e-6 |
| Onset of tearing of a strip | its strength | 1.057 | 0.99 to 1.12 |
| A slit strip | below the net section; one-element LEFM estimate | 0.22 of net; 1.27 x estimate | 0.7 to 1.5 x |

Wind (`tests/studio/canopy-si.test.mjs`): q_p reproduces the code's expressions to 1e-12 and its exposure factor at 10 m in terrain II is 2.352 (Figure 4.2 of the code reads about 2.35; read from memory, not from the opened copy); for each case of Table 7.6 the nodal forces sum to c_f q_p A and their centre lies d/4 from the windward edge, both to 1e-12; the key-plan zones cover 64%, 20% and 16% of the plan; the local zone envelope gives 3.74 (max), 1.56 (phi = 0) and 1.24 (phi = 1) times the overall force. Under v_b = 30 m/s, q_p = 1103 Pa and the uplift on the 80 m² plan is 36.8 kN. Under v_b = 15 m/s (q_p 276 Pa) the static equilibrium of the sheet has the posts carrying the weight less the uplift (−8.32 kN against 0.88 − 9.21 kN, within 0.2%); the sheet rises 2.2 m into a dome and does not tear.

`tests/studio/canopy-si.test.mjs` (in `npm run test:studio`) also runs the study itself: the form-found canopy's corner reactions equal its weight (to 6e-6), and under 2 kPa the snow's mass is q A / g and, at rest, the reactions equal weight plus snow (134.428 kN against 134.428 kN, 1e-4 allowed; 1 s after the 0.36 s ramp the snow-laden sheet still swings and they read 132.5 kN, 3% allowed), the sag is 0.88 m and nothing tears; at half strength under the 45 kPa ramp the first edge opens at 21.2 kPa, events and the drawn sheet follow; the tear runs along the weave into flaps (above); the worker runtime runs the backend and resumes its checkpoint bit for bit, a split mesh included.

## Real time

Measured on one core of this sandbox (Node 22, shared 4-core machine): the form finding takes 1 to 2 s at start; then, with the snow's mass in the solve, 0.7 to 3.8 seconds of model time per second of computation for the cases that do not tear (10 s of model time in 2.6 to 13.7 s), and 0.1 to 0.2 for the cases that tear, while the tear runs and the flaps swing and reach the floor (10 s of the default case in 92 s: 60 of 600 cloth steps stop at their 60 Newton iterations; they do not tear). Before, without the snow's mass: 10 s in 6.6 to 34 s, and 122 s for the default case with 369 unconverged steps. In headless Chromium on SwiftShader the renderer limits the frame rate, not the model: the cloth runs free in the Studio's worker toward wall time ([`ENGINEERING-STUDIO.md`](ENGINEERING-STUDIO.md#scheduling-the-solver-runs-free-of-the-renderer)). A saved run resumes exactly, torn fabric included: its checkpoint carries the cloth's state ([`ENGINEERING-STUDIO.md`](ENGINEERING-STUDIO.md#saved-runs-resume-exactly)).

## Limits

- Linear orthotropic membrane at small strain (first-loading biaxial stiffness): real coated fabric stiffens, takes a permanent set and creeps.
- The shear stiffness is unverified; deflections depend on it weakly, bias stresses more.
- Tearing is strength-based on the 0.3 m mesh: a tear follows its edges (a diagonal tear is a staircase), the load at which it starts at a defect depends on the mesh, and a tip moves at most one edge per step (18 m/s). The fabric is bonded to the edge cables (no pocket for the cable to slide in), so the strip next to a cable is stretched with it and tears first; a short fringe of single cells can tear along a cable.
- Snow moves with the fabric until it slides off at 60°; the mass-proportional drag of 1.5 /s acts on it too (a falling flap reaches at most g / 1.5 = 6.5 m/s from drag alone).
- Cables and posts never fail; the reaction at 50 kPa (3.3 MN) is far beyond any real fitting.
- One material per sheet; no seams or reinforcement patches.
- Wind: the coefficients of a rigid flat canopy applied to a membrane that lifts metres (a real dome sees other pressures); terrain II and v_b along x only; the uplift case only from the Studio's control; the code's c_s c_d taken as 1.
