# Rigid core

The rigid-body engine is Box3D v0.1.0 compiled to WebAssembly behind a small C bridge (`wasm/box3d_web.c`). This
document covers what the bridge exposes beyond bodies, shapes and the six basic joints: scene queries, the capsule
character, continuous collision, vehicles, motor and breakable joints, world controls, the step profile, debug
drawing, five example scenes, and what was measured at scale and on several threads (section 9). Bodies, shapes, joints and events are in
[`packages/box3d-kit/README.md`](../packages/box3d-kit/README.md); exact checkpoints are in
[`CHECKPOINTS.md`](CHECKPOINTS.md); the scene format is in [`SCENE_FORMAT.md`](SCENE_FORMAT.md).

Every feature runs end to end: bridge export → `NativeWorldBackend` (`src/engine/native-world.ts`) →
`PhysicsWorld` (`packages/box3d-kit/src/world.ts`) → `RemoteWorld` (worker) → recording and replay where the call
changes the world → checkpoints. The world API version is still 1: every export below is optional, and an
artifact built before it reports `UNSUPPORTED_BACKEND` for the calls that need it
(`NativeWorldBackend.supportsRigidCore`).

Units are SI. Numbers under "Measured" are from `npm run validation:report`
([`VALIDATION.md`](VALIDATION.md), domain *Rigid core*), on one machine, with the tolerance each row is held to.

## 1. Scene queries

| Call (`PhysicsWorld`) | What it returns |
|---|---|
| `raycast(origin, translation, options?)` | Closest hit: body, point, unit normal, fraction of the translation, triangle index for meshes and height fields. |
| `raycastAll(origin, translation, options?)` | Every hit, nearest first, up to `limit` (default 32, at most 256). |
| `raycastBatch(rays, filter?)` | Closest hit of each of up to 65,536 rays in **one call into the engine**. `rays` is a flat list, 6 numbers per ray (origin, translation). Results are flat arrays indexed by ray: `fractions` (−1 for a miss), `points`, `normals`, `triangles`, `bodies`. |
| `sphereCast`, `boxCast`, `capsuleCast` | Closest hit of a swept sphere, axis-aligned box or upright capsule. |
| `overlapSphere`, `overlapBox`, `overlapCapsule` | Bodies whose shapes overlap the query shape. |
| `world.native.queryBatch(queries)` | Up to 128 mixed queries per call, each with up to 256 hits, including `'aabb-candidates'` (broad-phase bounds only). |

Filters (`options.filter`, or the second argument of `raycastBatch`): `bodies: 'all' | 'static' | 'dynamic' | 'none'`
(`'dynamic'` includes kinematic bodies), `categoryBits` and `maskBits` (64-bit, as bigints), and `ignoreBody`.
Queries read the world only: a world that was queried steps bit-identically to one that was not (tested).

```js
// A 64 x 64 depth scan from a sensor, one engine call.
const rays = new Float32Array(64 * 64 * 6);
for (let j = 0, k = 0; j < 64; j++) for (let i = 0; i < 64; i++) {
  rays.set(sensorPosition, k); rays.set(direction(i, j).map(c => c * 50), k + 3); k += 6;   // 50 m range
}
const scan = world.raycastBatch(rays, {ignoreBody: sensorBody});
for (let n = 0; n < scan.count; n++) depth[n] = scan.fractions[n] < 0 ? Infinity : scan.fractions[n] * 50;
```

**Translations are whole displacements**, not directions: a ray from `o` along `d` ends at `o + d`, and a hit at
fraction `f` is at `o + f d`.

### What a sweep's fraction means

Box3D does not report the instant of first touch. A swept shape **without a radius** (a box) is stopped one
*linear slop* (5 mm) **before** the surface; a shape **with a radius** (sphere, capsule) is allowed to go up to one
slop **inside** it (exactly 5 mm onto a flat face, 3.8 mm to 5 mm onto a curved one). The reported hit point and
normal are those of that position. If you need the touching time, correct the fraction by
`0.005 / (|translation| cos(angle between translation and normal))`. A sweep that starts overlapping reports
fraction 0 and a zero normal.

### Measured

| Quantity | Measured | Held to |
|---|---|---|
| Ray against a sphere: hit point, 2,000 rays from every side | 3.2e-6 m | ≤ 5e-5 m |
| Ray against an oriented box: hit point | 1.7e-5 m | ≤ 5e-5 m |
| Ray against an oriented capsule: hit point | 2.8e-5 m | ≤ 5e-5 m |
| Unit normal, all three | ≤ 8.8e-6 | ≤ 1e-4 |
| Rays on which the engine and the closed form disagree about hitting (rays within 2 mm of grazing left out) | 0 of 5,978 | 0 |
| Box sweep onto a face: gap at the reported impact | +4.95 mm … +5.00 mm | 5 mm ± 0.2 mm |
| Sphere and capsule sweeps onto a face | −5.00 mm | −5 mm ± 0.2 mm |
| Sphere and capsule sweeps onto a sphere, off centre | −5.00 mm … −3.77 mm | within [−5.2 mm, 0] |
| Overlap counts on a 7 × 7 × 7 lattice: sphere, box, capsule, category mask, broad-phase bounds | 67, 40, 30, 33, 40: all exact | exact |
| `raycastBatch` against 4,096 single `raycast` calls (boxes, spheres, capsules, hulls, a mesh, a height field) | 0 rays differ in any bit | 0 |

One `raycastBatch` call for 4,096 rays took 18 ms against 134 ms for 4,096 `raycast` calls (Node 22, a loaded
4-core machine; a timing, not a validated number).

### Limits

- Query boxes are axis aligned and query capsules upright. Rotated query shapes are not exposed.
- `raycastBatch` returns the closest hit only; use `raycastAll` or `queryBatch` for all hits.
- When two hits are at exactly the same fraction, the one with the smaller body handle is reported, then the
  smaller triangle and compound child, in every ray call (`raycast`, `castRays`, `raycastBatch`), so the answer does
  not depend on tree order. `castRays` and `raycastBatch` use the bridge's closest-hit call
  (`b3w_world_cast_rays`): each ray is clipped just beyond its best hit so far, so shapes behind it are not tested,
  and a hit at the same fraction is still seen and compared. On the engine comparison's 100,000 rays against
  10,000 bodies this took `castRays` from 1,662 ms to 336 ms (best of three; load 4 before, 8.5 after, 4 CPUs) with
  the same 97,457 hits; `test/v22-rigid-queries.test.mjs` checks 72 rays built to tie (two bodies in one place, rays
  that start on a face, a mesh's shared edge, 50 km from the origin) against `raycast()`, bit for bit.
- Queries against meshes, height fields, hulls and compounds have no closed-form row; they are covered by the
  bit-for-bit agreement of the batched and single calls.

## 2. Character controller

`CapsuleCharacterController` (`box3d-webgpu-kit/gameplay`; source `src/engine/character-controller.ts`) is a capsule
moved by Box3D's character mover, the way the upstream character sample does it: gather the collision planes around
the capsule (`b3World_CollideMover`), solve for the closest allowed translation (`b3SolvePlanes`), and cast the
capsule along it (`b3World_CastMover`). The bridge runs up to 16 such rounds in one call
(`PhysicsWorld.moveCapsule`, which is also usable on its own).

```js
import {CapsuleCharacterController} from 'box3d-webgpu-kit/gameplay';

const character = new CapsuleCharacterController(world, {
  position: [0, 0.9, 0], radius: 0.3, height: 1.8,
  maxSlopeDegrees: 50, stepHeight: 0.35, maxPushForce: 800,
});
world.onStep(() => {
  const state = character.move({velocity: [input.x * 4, 0, input.z * 4], jump: input.jump ? 5 : 0}, world.loop.step);
  playerMesh.position.set(...state.position);
});
```

What it does, and where each rule comes from:

- **Walking.** On walkable ground the wanted velocity is turned into the ground plane and kept at the wanted speed,
  so the character moves at that speed *along* a slope. After each move it looks `snapDistance` below its feet and
  stays on the ground down slopes and stairs.
- **Slope limit.** A surface steeper than `maxSlopeDegrees` is a wall while the character stands on walkable ground
  (the bridge turns such planes vertical before the plane solver sees them), and a slide when it is in the air
  (pushing into it does not climb it).
- **Steps.** When a wall stops it, the character rises by `stepHeight`, moves one radius forwards and looks down. If
  walkable ground is there, higher than where it stood, it takes its move at that height; until the capsule itself
  stands on the ledge, the ledge under its leading foot carries it. While raised, anything that is not level is a
  wall, which is what makes the limit sharp: a ledge 5 mm higher than `stepHeight` is refused.
- **Jumping and falling.** In the air the vertical move of a step uses the mean of the speeds at its two ends, which
  is exact for constant gravity.
- **Moving platforms.** The character takes the velocity of the body under its feet at the point it stands on
  (`v + ω × r`), kinematic or dynamic, and keeps the horizontal part when it leaves.
- **Pushing.** A dynamic body in the way gets the impulse that brings its contact point up to the character's speed,
  limited to `maxPushForce × dt`, through `applyImpulseAt`. A box needs `μ m g` to slide, so boxes lighter than
  `maxPushForce / (μ g)` are pushed at walking speed and heavier ones stop the character.
- **Thin geometry.** Every translation is cast, so no speed gets the capsule through a wall.

The character is not a body: other bodies do not collide with it (give it a kinematic body to push things that
fall on it, and pass that body as `ignoreBody`), and a dynamic body it stands on does not feel its weight. Its own
state (`saveState()` / `restoreState()`) is ten fields; with the world's checkpoint it resumes a walk bit for bit.
A recording of the world holds the character's pushes, so a replay reproduces the world without the character.

### Measured

| Quantity | Measured | Held to |
|---|---|---|
| Speed on flat ground, commanded 3 m/s | 2.99998 m/s | 0.1% |
| Steepest ramp climbed / shallowest refused, limit 45° (0.5° scan) | 44.5° / 45° | limit ± 0.75° |
| The same at a 30° limit | 29.5° / 30° | limit ± 0.75° |
| Speed along a 42° ramp, commanded 2 m/s | 2.0000 m/s | 0.2% |
| Tallest ledge stepped onto / lowest refused, `stepHeight` 0.35 m (5 mm scan) | 0.350 m / 0.355 m | 0.35 m ± 6 mm / ± 11 mm |
| The same at 0.2 m | 0.200 m / 0.205 m | |
| Five stairs of 0.2 m up and down | top at 1.000 m, 0 of 385 steps of the way down in the air | 2 mm, 0 |
| Apex of a 5 m/s jump: v²/(2g) = 1.27421 m | 1.27420 m | 1 mm |
| Air time: 2v/g = 1.0194 s | 1.0167 s | one step (1/240 s) |
| A 1 cm wall at 10, 50, 100 and 300 m/s (5 m per move at the top speed) | 5.00 mm past the near face at every speed | ≤ Box3D's 5 mm slop |
| Carried by a platform moving at (1.5, 0.5) m/s | (1.49999, 0.50000) m/s, slip 0 | 0.1% |
| On a platform rising at 1 m/s for 2 s | 1.99999 m with the platform's 1.99999 m | 0.1% |
| Pushing, limit 400 N and μ = 0.5 (limit mass 81.5 kg): a 40.8 kg box | 1.487 m/s at a 1.5 m/s walk | 2% |
| The same push on a 163 kg box | 0.0013 m/s | ≤ 0.015 m/s |
| Resume from a checkpoint (a step, a platform ride, a jump, 68 pushes) | 0 of 1,150 later steps differ in any bit | 0 |

### Limits

- The capsule is upright and does not crouch. Its round bottom rides over bumps lower than
  `radius × (1 − cos(maxSlope))` (10.7 cm with the defaults) whatever `stepHeight` is.
- A step needs one radius of standing room on the ledge.
- A ramp exactly at the limit is on the edge of float32: it is refused, and the capsule may creep a few centimetres
  up its foot.
- A platform that moves away sideways faster than the character can follow in one step is left behind; a rising
  platform is followed with one step of lag (4 mm at 1 m/s and 240 Hz).
- Checked on boxes and ramps. Triangle-mesh and height-field ground work through the same queries but have no
  validation row.
- The older `CharacterController` (a box on box casts, no platforms, impulse pushing without a force limit) is
  unchanged and still exported.

## 3. Continuous collision

A discrete step moves a body by `v dt` and then looks for overlaps, so a small fast body can be on one side of a
thin wall before a step and on the other side after it. Box3D prevents this in two ways:

- **`continuous`** (world setting, on by default): a dynamic body that moves far in a step is swept against
  **static** shapes and stopped at the time of impact. `world.configure({continuous: false})` switches it off.
- **`bullet`** (body flag, `createBody({bullet: true})` or `world.setBullet(body, true)`): the body is also swept
  against **moving** bodies. Without it, two dynamic bodies are never swept against each other. Bullets cost
  more; use them for projectiles.

Both are part of a checkpoint. A `reset()` world has `continuous` on again.

### Measured

5 cm steel balls fired at a 2 cm static wall at 60 Hz, 24 start positions spread over one step of travel, so that
every alignment of the steps with the wall occurs:

| Speed | Travel per step | Through the wall, `continuous` off | Predicted | `continuous` on |
|---|---|---|---|---|
| 15 m/s | 0.25 m | 19 of 24 | 19 | 0 |
| 30 m/s | 0.5 m | 21 | 21 | 0 |
| 60 m/s | 1 m | 23 | 23 | 0 |
| 120 m/s | 2 m | 23 | 23 | 0 |
| 240 m/s | 4 m | 24 | 24 | 0 |

The prediction is a window model: without the sweep the ball is stopped only if some step ends with its centre
between `r + 2 cm` before the near face (Box3D makes contacts 2 cm ahead of touching: `B3_SPECULATIVE_DISTANCE`,
4 linear slops, read in `third_party/box3d/include/box3d/constants.h`) and the wall's mid-plane (deeper overlap is
pushed out of the far side). That window is `r + 2 cm + thickness / 2` = 5.5 cm out of every `v dt` of travel.

A 0.88 kg ball at 150 m/s (2.5 m per step) against a free 160 kg plate 2 cm thick: without the bullet flag the
ball passes and the plate does not move; with it both end at 0.82249 m/s, which is `m u / (m + M)` to 5 digits,
and the momentum is conserved to 9e-8 of its value.

### Limits

- Only translation is swept. A thin bar spinning fast can still pass through something.
- Kinematic bodies are not swept against static ones.
- Checked for spheres against boxes.

## 4. Vehicles

Box3D's wheel joint (`b3WheelJoint`, 36 functions) holds a wheel on a chassis with exactly what a car corner needs:
travel along one axis of the chassis with a spring, a damper and limits; free spin about the axle with a motor; and
steering about the travel axis with a spring, a torque limit and limits. So the vehicle is built from wheel joints
rather than from ray casts: the wheels are real bodies with mass and inertia that collide with everything.

`Vehicle` (`box3d-webgpu-kit/gameplay`; source `src/engine/vehicle.ts`) builds a chassis box, one sphere per wheel
and one wheel joint per wheel, and turns pedals and a steering wheel into joint settings:

```js
import {Vehicle} from 'box3d-webgpu-kit/gameplay';

const car = new Vehicle(world, {
  position: [0, 0.6, 0], chassisHalfExtents: [1.6, 0.25, 0.75], chassisMass: 1200,
  wheels: [{position: [1.3, -0.25, -0.8]}, {position: [1.3, -0.25, 0.8]}, {position: [-1.3, -0.25, -0.8]}, {position: [-1.3, -0.25, 0.8]}],
  wheelRadius: 0.35, wheelMass: 20,
  suspension: {stiffness: 60000, damping: 4000, travel: 0.2},     // N/m and N s/m per wheel
  maxDriveTorque: 400, maxBrakeTorque: 1500, maxSteerAngle: 0.6, dragArea: 0.7,
});
world.onStep(() => car.update({throttle: keys.up - keys.down, steer: keys.left - keys.right, brake: keys.space}));
```

Chassis axes: +x forward, +y up, +z right. `steer` > 0 turns left.

- **Suspension in physical units.** Box3D states a joint spring as a frequency of *the joint's own effective mass*
  (`1 / (1/M + 1/m + (r × a) · I⁻¹ (r × a))` for a wheel of mass `m` at `r` from the chassis' centre of mass, travel
  axis `a`), not of the chassis. With a 20 kg wheel under a 1,200 kg chassis that mass is about 19 kg, so a "2 Hz"
  wheel joint is a spring of 3 kN/m, not the 12 kN/m a 300 kg corner needs. `Vehicle` takes the stiffness (N/m) and
  damping (N s/m) you mean and computes the joint's frequency and damping ratio for each wheel; or it takes the
  bounce `frequency` and `dampingRatio` of the chassis on its springs.
- **Steering** follows Ackermann geometry: for a bicycle angle δ the wheels steer so that every axle line passes
  through one point on the rear axle line, at `R = L / tan δ` from the centre line.
- **Drive and brake.** The throttle sets each driven wheel's motor to `maxWheelSpeed` with a torque limit of
  `throttle × maxDriveTorque`; the brake sets the motor to zero speed with `brake × maxBrakeTorque`.
- **Drag** is `ρ CdA v² / 2` against the chassis' velocity, applied each step.
- `update()` talks to the joints only when a setting changes, so a recording of a drive stays small. The vehicle's
  own state (the last controls) saves with `saveState()`; its bodies and joints are in the world's checkpoint.

`world.getJointDetails(joint)` reports a wheel joint's spin speed and torque, steering angle and torque, and
suspension travel; `setJointSteeringLimits` limits the steering angle.

### Measured

| Quantity | Closed form | Measured | Held to |
|---|---|---|---|
| Static sag, 1,200 kg on 4 × 60 kN/m | M g / (4 k) = 49.050 mm | 49.050 mm | 0.1% |
| Front / rear sag with the centre of mass 0.4 m forward | M g (½ ± x/L) / (2 k) = 64.14 / 33.96 mm | 64.22 / 33.86 mm | 0.5% |
| Heave frequency, 1,200 kg on 4 × 60 kN/m | √(4k/M)/(2π) = 2.2508 Hz | 2.2332 Hz (−0.8%) | 1.5% |
| Heave frequency, 800 kg on 4 × 20 kN/m | 1.5915 Hz | 1.5890 Hz (−0.2%) | 1.5% |
| Damping ratio with 4 × 2 kN s/m | 4c / (2√(4kM)) = 0.2357 | 0.2472 | ± 0.02 |
| Top speed, 4 × 40 N m against CdA = 1.2 m² | √(8τ/(R ρ CdA)) = 24.939 m/s | 24.988 from below, 25.013 from above | 1% |
| The same at 4 × 80 N m, 0.8 m² / 4 × 20 N m, 2 m² | 43.196 / 13.660 m/s | 43.33…43.36 / 13.67…13.69 m/s | 1% |
| Turning radius at 3 m/s, δ = 0.25 rad, L = 2.6 m | L / tan δ = 10.1824 m | 10.1849 m (speed over yaw rate), 10.1847 m (circle fit) | 1% |
| Turning radius at 2 m/s, δ = 0.4 rad | 6.1496 m | 6.1506 m | 1% |
| Inner front wheel angle, track 1.6 m | atan(L / (R − T/2)) = 0.27033 rad | 0.27029 rad | ± 0.002 rad |
| Braking from 20 m/s with locked wheels, μ = 0.8 | v² / (2 μ g) = 25.474 m | 25.421 m in 2.546 s (exact 2.548 s) | 1% |
| Drive over a height field, restored from a checkpoint half way | identical | 0 of 1,500 steps differ in any bit | 0 |

Why the small misses: the tyre contact is itself a stiff spring in series with the suspension (lower frequency);
the integrator of the joint spring is implicit and adds a damping ratio of 0.010 to 0.018 at 240 Hz with 4 sub-steps
(measured with the dampers at zero); and a wheel rolls on a radius a little smaller than `R` because its contact
sinks by millimetres, so the thrust `τ / R` is a little higher (top speed +0.2% to +0.4%; wheel slip 0.4% to 1%).

### Limits

- Wheels are rigid spheres with Coulomb friction. There is no tyre model (slip curves, camber, load sensitivity,
  relaxation), no drivetrain (gears, differential, engine curve), no anti-roll bars, no aerodynamic lift.
- Validated at low lateral acceleration (0.88 m/s²). Cornering at the limit, roll-over and jumps behave as rigid
  bodies with friction do and are not checked against vehicle data.
- A sphere wheel is as wide as it is tall; give the chassis and other bodies room for it.
- 2 to 16 wheels. Tracked vehicles and trailers are joints you add yourself.

## 5. Joints: motor, parallel, filter, events and breaking

`createJoint` takes nine types. The first six (`weld`, `revolute`, `spherical`, `prismatic`, `distance`, `wheel`)
are in the kit README. The others:

| Type | What it does | Options |
|---|---|---|
| `motor` | Drives the relative motion of two bodies in all six degrees of freedom: hold a relative linear and angular velocity with a bounded force and torque, and/or pull frame B onto frame A with a linear and an angular spring, each with its own force limit. | `drive: {linearVelocity, angularVelocity, maxForce, maxTorque, linearSpring: {hertz, dampingRatio, maxForce}, angularSpring: {hertz, dampingRatio, maxTorque}}`; `setJointDrive` |
| `parallel` | Keeps the z axis of frame B along the z axis of frame A with a spring; leaves position and spin about that axis free. For keeping something upright. | `spring: {hertz, dampingRatio}`, `maxTorque`; `setJointParallelSpring` |
| `filter` | Stops the two bodies colliding with each other. Nothing else. Removing it restores the collision at once. | none |

**A 6-DOF joint** is a combination: a `motor` joint with springs is a soft 6-DOF drive to a pose (stiffness per
group, not per axis); a `prismatic` or `revolute` joint with limits, motor and spring gives one controlled axis and
locks the other five; a `spherical` joint has a cone limit, twist limits, a spring to a target rotation
(`setJointTargetRotation`) and an angular motor (`setJointAngularMotor`). Per-axis linear limits with free rotation
(a full generic 6-DOF constraint) are not in Box3D v0.1.0; chain a massless-enough intermediate body with one
joint per axis if you need that, or use the robot importer, which does it for URDF and MJCF.

### Joint events and breakable joints

Every joint can have a force threshold (N) and a torque threshold (N m), `thresholds: {force, torque, breakable}`
at creation or `setJointThresholds` later. In every step in which the joint's constraint force or torque is at or
above a threshold, the world reports a `'joint-overload'` event with the joint, its bodies, and the force and
torque it carried. With `breakable: true` the joint is destroyed at the end of that step and the event is
`'joint-break'`. Breaking happens in the engine, with or without a listener, so it is the same in a replay and
after a checkpoint (the flags travel in the checkpoint).

`getJointState(joint)` gives the reaction force and torque; `getJointDetails(joint)` adds the separation errors
(how far the joint is from holding), the thresholds, and per type: angle, limits, motor torque, travel and speed,
cone angle, wheel spin, steering angle and suspension travel.

### What a joint reports

The force (N) and torque (N m) of `getJointState` and of the joint events are what the joint puts on body B, in world
axes, in the last sub-step; body A gets the opposite. A block at rest under a load therefore reads minus the load,
whichever motor, stop, spring or locked direction holds it.

Box3D v0.1.0 gets four of these readings wrong, and the bridge puts them right from the solver's own impulses
(`b3w_joint_reaction` in `wasm/box3d_snapshot.c`), as Box3D's main branch now does. Kit 0.9.0 and earlier report them as
v0.1.0 does:

| Joint | Reading of v0.1.0 |
|---|---|
| Hinge | torque about its axis counted twice |
| Slider | force on the wrong axes, the upper stop with its sign reversed; torque turned by frame A a second time |
| Ball joint | the cone's torque with its sign reversed, the twist stops' torque on the wrong axis |
| Wheel joint | force on the wrong axes, with a suspension limit in metres added to it; torque without the steering and the parts across the axle |

These corrections change readings only. The two that change when joints break and how a wheel is driven are ND-8 and ND-9
(section 10).

### Measured

| Quantity | Closed form | Measured | Held to |
|---|---|---|---|
| Breakable weld, threshold 500 N, load growing by 0.25 N per step | breaks at 500 N | whole at 500.10 N, broke at 500.35 N | ± 0.75 N |
| Breakable weld holding a block 0.5 m to the side, threshold 100 N m | breaks at 100 N m | whole at 99.925 N m, broke at 100.05 N m | ± 0.375 N m |
| Reaction force a weld reports | weight + applied force | within 0.2% | 0.2% |
| Force and torque of hinges, sliders, ball joints and wheels under a steady load, 12 ways to hold it on 40 axes each | minus the load | within 0.001% | 0.1% |
| Torque threshold of 100 N m, seven joints, every axis along which they carry torque | trips at 100 N m | 100.0 to 100.2 N m | ± 0.5 N m |
| Wheel motor limited to 10 N m, without and with steering: torque it delivers | 10 N m | 10.000 and 10.000 N m | 0.1% |
| `joint-overload` events while over the threshold for 120 steps / while under | 120 / 0 | 120 / 0 | exact |
| Motor joint, 200 N velocity drive to 3 m/s on 65.4 kg | m v / F = 0.9817 s | 0.9833 s, then holds 3.0000 m/s | 2 steps; 0.01% |
| Motor joint, 3 N m spin drive to 4 rad/s | I ω / τ = 2.1817 s | 2.1833 s | 2 steps |
| Motor joint, undamped 1.5 Hz spring | T = 0.66667 s | 0.66670 s | 0.2% |
| Motor joint, critically damped return after one period, from 0.4 m | x₀(1 + ωt)e^(−ωt) = 5.44 mm | 5.86 mm | ± 2 mm |
| Motor joint spring under gravity, 2 Hz, 64 kg and 512 kg | g / (2πf)² = 62.123 mm | 62.119 mm, both | 0.2% |
| Parallel joint, undamped 1 Hz | T = 1 s | 0.99901 s | 0.3% |
| Filter joint: two overlapping boxes after 1 s | 0.4 m (unchanged) | 0.4 m | 1e-6 m |
| After removing it, against boxes that never had one | 1.2914 m | 1.2914 m | 1 mm |
| Checkpoint before a weld breaks; restored world | same tick | tick 1216 in both; 0 of 1,440 later steps differ | exact |

### Limits

- A joint's force is evaluated at every sub-step. A short impact can break a joint whose mean load over the step
  is below its threshold; choose thresholds with the sub-step in mind.
- Box3D's springs are integrated implicitly: frequencies hold to 0.2%, but an undamped spring loses amplitude
  (a numerical damping ratio of about 0.008 at 240 Hz with 4 sub-steps).
- When a joint other than a filter joint is removed or breaks, two bodies that were overlapping start to collide
  only once one of them has moved out of its bounds margin (a few centimetres): Box3D pairs shapes when they move.
  Pieces of a breaking structure are moving, so this is rarely visible.
- A joint spring's `hertz` is a frequency of the joint's own effective mass (see Vehicles), which equals the
  body's mass only when the other body is the world or much heavier.

## 6. World controls and introspection

| Call | What |
|---|---|
| `world.settings()` / `world.configure({...})` | `sleeping`, `continuous`, `speculative`, `warmStarting` (booleans); `restitutionThreshold` and `hitEventThreshold` (m/s); `contactHertz`, `contactDampingRatio`, `contactPushSpeed` (m/s); `maximumLinearSpeed` (m/s); `contactRecycleDistance` (m). Box3D's defaults: on, on, on, on, 1, 1, 30, 10, 3, 400, 0.05. `configure` wakes every dynamic body. Settings last until the next `reset()` and are part of a checkpoint. |
| `world.setSleep(body, {enabled, threshold})`, `setBullet`, `setMotionLocks(body, {linearX…angularZ})`, `getBodyFlags(body)` | Per-body sleeping, bullet flag and motion locks (a 2D body: lock `linearZ`, `angularX`, `angularY`). |
| `world.awakeCount()` | Bodies being simulated. |
| `world.explodeArea({center, radius, falloff, impulsePerArea, maskBits})` | Box3D's explosion: every sphere, capsule and hull within `radius + falloff` takes an impulse along the line from the centre to its closest point, of `impulsePerArea` × the area it shows × a factor that falls linearly from 1 at `radius` to 0 at `radius + falloff`. Applied at the closest point, so bodies hit off-centre spin. (`world.explode(center, strength, radius)` is the older call: a centre impulse with an upward bias.) |
| `world.profile()` | Box3D's own timing of the most recent step, in milliseconds by stage (`step`, `pairs`, `collide`, `solve`, `solverSetup`, `constraints`, `prepareConstraints`, `integrateVelocities`, `warmStart`, `solveImpulses`, `integratePositions`, `relaxImpulses`, `applyRestitution`, `storeImpulses`, `splitIslands`, `transforms`, `sensorHits`, `jointEvents`, `hitEvents`, `refit`, `bullets`, `sleepIslands`, `sensors`), and counters (`bodies`, `shapes`, `contacts`, `joints`, `islands`, tree heights, `awakeBodies`, `awakeContacts`, …). Wall-clock numbers; not part of a checkpoint. |
| `world.contactStats()` | From the solver's manifolds: touching `pairs`, contact `points`, `deepestPenetration` and `meanPenetration` (m), `totalNormalForce` and `largestNormalForce` (N). The health check for stacks and piles. |

What the less obvious settings do, as measured: a ball that lands faster than `restitutionThreshold` bounces
(to 0.0485 m from a 0.2 m drop with restitution 0.5, where e²h is 0.05 m) and one that lands slower does not at all;
`hitEventThreshold` is the approach speed above which a `'hit'` event is reported (1.962 m/s reported for
√(2gh) = 1.981 m/s; the speed is taken one step before the plane); `maximumLinearSpeed` clips every body (20.000 m/s
after an impulse worth 10⁵ m/s); `contactPushSpeed` is the speed at which overlap is resolved (a ball started 0.3 m
inside the ground leaves it at 2.998 m/s with the default 3 and at 0.498 m/s with 0.5).

The explosion matches its formula to float32: a sphere of radius 0.2 m takes `P π r² / m` = 0.18750 m/s (measured
0.18750), half of that half way across the falloff, nothing beyond it, and a box showing a 0.6 × 0.8 m face takes
`P A / m`. The contact statistics of 16 stacks of three boxes report 48 pairs, 192 points and a total normal force
of 117,720 N, which is 16 × (3 + 2 + 1) box weights to 6 digits, with the deepest overlap at 1.1 mm.

### Stiffness that follows the sub-steps

Box3D caps a joint's stiffness at a quarter of the sub-step rate and contact stiffness at an eighth of it, and its
defaults (joints 60 Hz, contacts 30 Hz) are those caps at 1/60 s and 4 sub-steps. With more sub-steps the defaults,
not the caps, are what holds a chain or a stack together, so more sub-steps alone change little. Two world options
raise them, opt in:

```js
createWorld({subSteps: 8, jointStiffness: 'match-substeps', contactStiffness: 'match-substeps'});
// or numbers: jointStiffness: {hertz, dampingRatio}, contactStiffness: {hertz, dampingRatio, pushSpeed}
```

`jointStiffness` is given to every joint created without its own `stiffness` (a joint's own wins); the joint is
created with it, so recordings, checkpoints and saved scenes hold it. `contactStiffness` is applied at every reset
and written into a recording as a `configure()` call, so a replay in a world created without the option matches.
At 1/60 s and 4 sub-steps `'match-substeps'` is the default, hash for hash.

| Case (60 Hz step) | Default | match-substeps | 1 / f² predicts |
|---|---|---|---|
| Stretch of a 60-link chain under a 100× end mass, 8 sub-steps | 3.690 % | 0.941 % | 0.922 % (row, 5 %) |
| The same, 16 sub-steps | 4.082 % | 0.326 % | 0.255 % (28 % off: no row) |
| Overlap of 4 light boxes under a 100× heavier one, 8 sub-steps | 59.1 mm | 14.5 mm | 14.8 mm (row, 5 %) |
| The same, 16 sub-steps | 59.1 mm | 3.60 mm | 3.69 mm (row, 5 %) |

A soft constraint holds a static load with an error proportional to 1 / f²; at 240 Hz the chain's remaining
stretch is above that, so another error than the joint spring dominates there.

### Building large scenes

- **Hull cache.** The bridge keeps the last 32 hulls it computed, keyed by the exact bits of their points, per world
  context (`b3w_world_create_hull_body` and the hull children of compounds). A scene that makes many bodies of one
  shape computes that hull once: 1,000 hull bodies of four shapes are created in 6.1 to 6.8 ms instead of 10.4 to
  10.9 ms (best of 41, load 8.5 on 4 CPUs); with 1,000 different shapes nothing changes (13.9 to 15.9 ms). A cached
  hull is the hull `b3CreateHull` computes, so nothing simulated changes (`v22-rigid-controls`: the same pile, hash for
  hash, with its hulls computed or cached).
- **Capacity.** `capacity` (`createWorld({capacity})`, `reserveBodyCapacity`) is also handed to Box3D as the world's
  capacity when the world is (re)set: that many dynamic bodies and shapes and four contacts per body, so its arrays
  do not grow while a large scene is built. It changes no result (same test, at 20,000 and 65,536). On the engine
  comparison's piles it made no measurable difference to construction at this machine's load (boxes-10k 257.6 ms
  before, 263.5 after; spheres-5k 108.5 and 100.6 before, 101.4 and 93.0 after; one or two passes each), and it
  moves the module's memory both ways (boxes-10k 85.1 to 91.0 MB, spheres-5k 45.5 to 37.0 MB, because arrays sized
  once are not doubled past what they need).
- A string formatted in every step (the profile's `__vfprintf_internal`) is Box3D's own: `solver.c` names each
  solver task with `snprintf("solve[%d]")`, also with one worker. It is 1 sample in 2,221 of the 1,000-hull pile
  and is in the pinned upstream, which this repository does not patch.

## 7. Debug draw

`world.debugLines(options)` runs Box3D's own debug drawing (`b3World_Draw`) and returns line segments: `positions`
(x, y, z per vertex, two vertices per line) and `colors` (r, g, b in 0..1 per vertex). Layers: `joints`,
`jointExtras` (frames and limits), `bounds` (the bounding box of every shape), `mass` (centres of mass with body
axes), `contacts`, `contactNormals`, `contactForces`, `frictionForces`, `islands`, and `graphColors` (colour contacts
by solver colour). `region: {min, max}` draws only what lies in a box; `jointScale` and `forceScale` size the
drawings. At most 1,048,576 vertices; `truncated` says when the rest was dropped. It reads the world only.

```js
const lines = world.debugLines({contacts: true, contactNormals: true, joints: true});
geometry.setAttribute('position', new THREE.BufferAttribute(lines.positions, 3));
geometry.setAttribute('color', new THREE.BufferAttribute(lines.colors, 3));     // THREE.LineSegments, vertexColors
```

In the Physics Lab: **`lab.html?debug=1`** (contacts, normals, joints, mass centres), `?debug=all`, or a list such
as `?debug=joints,bounds`; and the **Debug draw** switch with its six layers in the Scenes panel. The lines go
through the overlay-line path that both renderers share, so they are drawn the same on WebGPU and on WebGL2
(`?renderer=webgl2`). The Lab draws at most 60,000 lines a frame and asks the engine again only when bodies have
moved or the layers changed. It applies to scenes that run in a general world (scene files, examples, the SI
demos); the 800 recipes use the compatibility world, which has no debug draw.

Counts are exact for a known scene: 50 shapes give 50 × 12 edges = 1,200 bound vertices, and 192 contact points
give 192 × 3 lines = 1,152 vertices (registry rows). Shapes themselves are not drawn by this call (the renderers
draw them); text labels (body names, contact features) are dropped.

## 8. Examples and scene roles

Five scene files show the rigid core. `RIGID_CORE_EXAMPLE_SCENES` (`box3d-webgpu-kit/scene`) has them by name and
the Lab opens them with `lab.html?example=<name>` or from the Scenes panel. They are plain scenes of bodies and
joints; two use scene version 3 ([`SCENE_FORMAT.md`](SCENE_FORMAT.md#joints-version-3)).

| Name | What it shows | Played by |
|---|---|---|
| `obstacle-course` | The capsule character: four stairs of 0.2 m, a 25° ramp, a 26 kg crate to push, a ledge, a platform that moves sideways under it, a 60° slope and a 0.8 m wall it cannot climb. | role `character`, `platform` |
| `vehicle-terrain` | A 1,200 kg car on four wheel joints, 60 kN/m and 5 kN·s/m per wheel, Ackermann steering, on 128 m × 128 m of rolling terrain. | role `vehicle`, `wheel` |
| `laser-scanner` | 96 rays in one `castRayBatch` call per step, turning at 0.35 rad/s, drawn to their hit points among static bodies, a pendulum and a rolling ball. | role `laser` |
| `bullet-plates` | Continuous collision in three lanes at 60 Hz: a 150 m/s ball (2.5 m per step) passes five free 2 cm plates; with `bullet: true` it hits the first; without it, a thin static wall still stops it. | nothing: it is physics only |
| `breakable-bridge` | Eight planks on nine breakable welds; a 300 kg block dropped 2 m breaks the span. | nothing: joint thresholds |

### Scene roles

What makes the first three playable is `userData.role` on a body or a joint, read by `SceneRoles`
(`src/engine/scene-roles.ts`, exported by `box3d-webgpu-kit/gameplay`). The scene format carries `userData` and
never reads it, so a file with roles is an ordinary scene to any other reader. The roles and their settings are
listed in [`SCENE_FORMAT.md`](SCENE_FORMAT.md#scene-roles).

```js
import {createWorld} from 'box3d-webgpu-kit';
import {loadScene, sceneWorldOptions, RIGID_CORE_EXAMPLE_SCENES} from 'box3d-webgpu-kit/scene';
import {attachSceneRoles} from 'box3d-webgpu-kit/gameplay';

const scene = RIGID_CORE_EXAMPLE_SCENES['obstacle-course']();
const world = await createWorld(sceneWorldOptions(scene));
const loaded = loadScene(world, scene);
let input = null;                                   // null: the scene plays itself (route, autopilot)
const roles = attachSceneRoles(loaded, {input: () => input});
// each fixed step:
input = {move: [1, 0], jump: false};                // or {throttle, steer, brake} for a car
loaded.simulation.step();                           // the roles act, then the world steps
roles.state.character.position;                     // roles.character is the CapsuleCharacterController
```

The roles are a subsystem of the scene's Simulation (stage `pre-couple`): they act before every rigid step, and
`loaded.simulation.checkpoint()` holds their state (the controller, the route progress, the clock that moves
platforms and turns scanners) beside the world's. A checkpoint taken while a scene is played resumes bit for bit
(tested mid-push on the course, mid-circle in the car, with the bullet in its plate, and across the break of the
bridge). A simulation without the roles refuses such a checkpoint (`CHECKPOINT_MISMATCH`).

### In the Lab

`src/lab/rigid-play.ts` gives a played scene the keyboard:

| Scene | Keys |
|---|---|
| A character | W A S D or the arrow keys walk, relative to the camera; Space jumps. |
| A car | W and S (or up and down) are throttle and reverse, A and D (or left and right) steer, Space brakes. |

Left alone the scene plays itself; after a key, the player keeps control until nothing has been pressed for 4 s.
While such a scene is open these keys do not trigger the Lab's own shortcuts (Space, D, the arrows); the others
still do. The camera follows the character or the car. A scanner's beams are overlay lines on both renderers.
The Lab steps a scene with roles through its Simulation, so **Save checkpoint** and **Load checkpoint** resume a
played scene exactly, and the Lab and the kit give equal `exactHash` and `replayHash` for all five scenes at 0, 1,
240 and 1,200 steps (kit test).

### The breakable bridge, at rest

The bridge is a beam built in at both ends, made of n = 8 rigid links of length l on n + 1 soft welds, under its
own weight w per metre (135 kg per plank: w = 1,324.35 N/m). By symmetry each support carries half the weight,
V = w L / 2 = 5,297.4 N. The moments follow from compatibility: the rotations of the welds must add up to zero.
A weld turns by M / k under a moment M, and a Box3D joint spring is stated as a frequency of the joint's own
effective inertia, so its stiffness is proportional to (1/I_A + 1/I_B)⁻¹: a weld between two planks has half the
stiffness of a weld between a plank and a fixed abutment. With M(x) = −M₀ + V x − w x² / 2 at the welds x = 0, l,
…, n l and the two end welds counted at half weight,

  M₀ = w l² (n² − 1) / 12 = 6,952.8 N·m for n = 8,

which tends to the continuous beam's w L² / 12 (7,063.2 N·m) as n grows; the mid-span moment is
V L / 2 − w L² / 8 − M₀ = 3,642.0 N·m. The welds break at 6 V (31,784 N) or 3 M₀ (20,859 N·m).

This closed form is derived here, not taken from a table; the limit n → ∞ is the textbook value. It depends on
Box3D's convention for joint springs, which section 4 measured independently on wheel joints.

### Measured

| Case | Reference | Measured | Tolerance |
|---|---|---|---|
| Course: feet on the deck after four stairs | 0.8 m | 0.80002 m | 1 mm |
| Course: jump on the route | v² / 2g = 1.27421 m | 1.27420 m | 0.1% |
| Course: one lap of the route | (no closed form) | 24.98 s; crate pushed 1.84 m; 1.61 s on the platform; stopped 0.23 m before the foot of the 60° slope | asserted as ranges |
| Vehicle: static sag of the scene-file car | m g / 4k = 0.04905 m | 0.04901 m | 0.5% |
| Vehicle: autopilot circle on the terrain | L / tan δ = 10.18 m | 10.21 m (mean speed 6.16 m/s over mean yaw rate) | 5% |
| Scanner: length of pitched rays to the ground | h / sin p = 10.4417 m | worst error 8 × 10⁻⁷ m | 10⁻⁵ m |
| Scanner: hit points on the two static spheres | on the surface | worst 1.9 × 10⁻⁷ m off | 10⁻⁴ m |
| Bullets: free plates that noticed an ordinary 150 m/s ball | 0 of 5 | 0 | exact |
| Bullets: momentum through the bullet impact | 1,058.6 N·s | 1,048.5 N·s (−0.95%) | 2% |
| Bridge at rest: support shear | w L / 2 = 5,297.4 N | 5,297.5 N | 0.01% |
| Bridge at rest: support moment | w l² (n² − 1) / 12 = 6,952.8 N·m | 6,952.6 N·m | 0.1% |
| Bridge at rest: mid-span moment | 3,642.0 N·m | 3,641.8 N·m | 0.1% |
| Bridge: first weld breaks | √(2h / g) = 0.6386 s | 0.6417 s (the step after) | 2 steps |
| Bridge: weakest weld that broke | ≥ 1 × its threshold | 1.40 | lower bound |

Seven of the nine welds break in the step the block lands; the two end welds stay, each holding one plank as a
cantilever. A scene saved after the break holds those two welds and no others.

### Limits

- Roles are for examples and small games: one character and one vehicle per scene, a platform moves on a sine,
  and the route walker steers straight at its next point (it does not plan around obstacles; the example's route
  is laid out so that it does not need to).
- The player's keys are input, not state: a checkpoint restores the scene, not which keys were held.
- The bullet's momentum row loses about 1% to ground friction in the step of the impact; it is not a statement
  about the solver's conservation in free flight (section 3 has that).
- The bridge's welds all see the impact in one step, because the planks are rigid: which welds break depends on
  the step size as well as on the block. The example is deterministic, not mesh-converged.
- The vehicle circle is measured on bumpy ground and so only to 5%; the flat-ground rows are in section 4.

## 10. Native defects found by fuzzing

The fuzzers (`tests/fuzz`, docs/ROBUSTNESS.md) found defects in the native side. What the bridge does about each:

- **ND-1, a step that never returns.** Box3D's convex contact code (`b3FindIncidentFace`, a walk around a half-edge
  ring) loops for ever when a dynamic box of half extent about 1.5 km or more lands on something; a dynamic hull cube
  does it at 100 km. Static and kinematic boxes do not (a 100 km static or kinematic slab with bodies landing on it
  steps normally). Box3D is pinned upstream, so the bridge refuses the size for dynamic bodies only: a box half
  extent above 1 km, a hull point more than 1 km from its body's origin, and a compound box or hull child beyond
  1 km (`B3W_MAX_CONVEX_EXTENT`; the projectile and recipe paths too), and making a box, hull or compound body whose
  bounds exceed 1 km dynamic. The body is not created (or keeps its type) and the kit reports `INVALID_PAYLOAD`. A
  1 km cube landing at 200 m/s deep in the ground steps normally. Spheres and capsules have no polytope contact and
  are not limited. Test: `packages/box3d-kit/test/v22-rigid-native.test.mjs`.

- **ND-2, joints that contradict each other.** A body held by two joints to the fixed world that cannot both be
  satisfied, one of them a hard limit (the fuzzer's case: a hinge to an anchor 4 m away and a limited wheel joint),
  makes Box3D's solve grow by orders of magnitude a step (3 × 10¹⁶ m/s by the fifth) until it is NaN, which then
  spreads through contacts and joints; Box3D only logs "unstable". Box3D is pinned, so the bridge contains it: after
  every step, a dynamic body whose state is not finite, or whose linear or angular speed is above ten times the
  world's maximum linear speed (at least 10⁴; Box3D clamps what it integrates at that speed, 400 m/s by default) is
  put back at its pose of the step before, at rest, and the next step runs once without warm starting, which zeroes
  the joint and contact impulses the diverged solve had accumulated. Each containment is a `'body-contained'` event
  (`bodyA` the body, `speed` what it had reached, NaN if not finite) and is counted by
  `NativeWorldBackend.containedTotal()`; the Lab says so in the Scenes panel and the log, and
  `box3dLab.sceneState().contained` has the count. The kit's `PhysicsWorld` counts them since its last reset or
  restore in `stats().contained`, `diagnose()` reports them as the rule `body-contained` (error, with the count and
  the first step), and a world created with `strict: true` throws `NUMERICAL_FAILURE` at the step that contains. The world stays finite and bodies that are not part of the
  mechanism are unaffected; the contradictory mechanism itself still cannot do anything sensible and is contained
  again whenever it diverges. Containment never fires in any example scene (all 26, up to 600 steps each) or in
  90 steps of each of the 800 catalog recipes (test), so no existing result or hash changes.

- **ND-3, handles after a restore.** The bridge kept the restoring world's own handle table whenever that world had
  no more bodies than the checkpoint, assuming its rows were still the checkpoint's first rows; after a destroy they
  are not, and handles named the wrong bodies. `NativeWorldBackend` now remembers (by a 64-bit digest and the length)
  the checkpoints it wrote since its last reset (the 256 written or restored most recently), and restores those with the new optional export
  `b3w_world_restore_ex(…, takeHandles = 1)`: every handle means what it meant when the checkpoint was written, a
  body destroyed since is alive again under its handle, and a body created since is gone, its handle dead also once
  its slot is used again (slots made after the checkpoint stay in the table, free, with a newer generation). A
  checkpoint from elsewhere (another page, a world rebuilt the same way) keeps the row-by-row rule, as before.

- **ND-4, overlaps counted shapes.** Overlap queries (sphere, box, capsule, AABB candidates) reported one hit per
  overlapping shape, so a compound body counted once per child in `totalHits` and `overflow`, and could use up a
  limit alone. The bridge now collects the bodies, keeps each once (smallest handles first, the order the query sort
  gives overlaps) and counts bodies. Casts still report each shape they reach, since those hits differ in point and
  fraction.

- **ND-5, random jointed programs that diverged.** Replaying the fuzzer's seeds, the runaway began each time with
  one large impulse through a joint anchored off a body's centre of mass: a wheel joint between a child moving at
  357 m/s and a parent at 67 m/s (the parent's spin went from 7 to 143 rad/s in one step), or a distance joint to the
  world made in mid-fall with a 5 cm rest length 0.96 m from the body (2.7 × 10⁴ N; spin from 1 to 516 rad/s in one
  step). Box3D integrates no more than a quarter turn per step (0.25 π / dt; the bridge never sets
  `allowFastRotation`), so velocities far above that are the solver fighting itself, and from there it ran away to
  10⁴ rad/s and NaN. The containment of ND-2 therefore also bounds angular speed, at ten times that clamp (471 rad/s
  at 60 Hz, 1,885 rad/s at 240 Hz). With it the four seeds on record (1,500 operations each) stay finite with their
  fastest spin at 55 to 286 rad/s instead of 567 to 9,968, and containment still never fires in the example scenes
  or the catalog. The anchor rule of `diagnose()` (`joint-lever`) remains the way to keep a mechanism from needing it.

- **ND-6, a checkpoint that changed on its first restore.** Checkpoint, restore it, checkpoint again: 4 bytes of the
  native payload differed (36 with the kit header's digest) in a world where a body had been destroyed and a box was
  created later. The box took the destroyed sphere's shape slot, and Box3D sets only the hull pointer of the shape's
  geometry union, so the sphere's radius stayed in the union's remaining bytes. Box3D's snapshot writes each live
  shape struct as it is, and its restore clears the union before reading the geometry from its own record, so the
  checkpoint after a restore had zeros there. Nothing simulated read those bytes. `wasm/box3d_snapshot.c` already
  zeroed the hull pointer in the image; it now also zeroes the bytes of the union that the shape's kind does not use
  (past a sphere or a mesh, or past the pointer of a hull, height field or compound). A world without a reused shape
  slot writes the same bytes as before.

- **ND-7, steps that slow down on subnormal numbers (open, in Box3D).** Found by a benchmark, not by the fuzzers: a
  crane of five bodies that moves in one plane (two hinges, two prismatic joints) stepped two to three times more
  slowly when its sheave block was a compound with a capsule child along z than with a sphere, and the same crane with
  a box slowed from 20 to 300 microseconds per step after about 9,000 steps. The time is in the joint solver
  (`b3SolveJoint`: 37 of 55 microseconds per step for the capsule, 6 of 19 for the sphere, profiled on a build with
  function names). Nothing is computed differently; the numbers are slow. Out of the plane everything should be zero.
  With a capsule that is not along y, Box3D's capsule inertia (`b3ComputeCapsuleMass` rotates the tensor by a
  quaternion-built matrix) has an off-diagonal term of 1e-7 of the diagonal, so out-of-plane velocities and rotations
  are rounding noise of 1e-15 to 1e-18, and their products fall below 1.2e-38, the smallest normal float32. With the
  box the out-of-plane state is exactly zero until a joint limit is reached and then decays through 1e-25 to 1e-39
  and stays there. Arithmetic on such subnormal numbers is much slower on x86 processors (here the joint solve takes 6 times as
  long), WebAssembly has no flush-to-zero mode, and Box3D does not clamp small values. Evidence that this is the cause: with gravity tilted
  by 0.1 % out of the plane, which makes those quantities ordinary numbers, the capsule crane steps in 17
  microseconds like the sphere crane, and the box crane stays at 20 to 27
  (`node packages/box3d-kit/scripts/bench-subnormal.mjs`; measured 2026-11-23). The same crane on a thinner bridge
  build of the same Box3D commit, which creates its joints from world-space anchors and so leaves out-of-plane noise
  of 1e-11, did not slow down (22 to 26 microseconds per step for the capsule): the more exactly a mechanism is planar,
  the more exposed it is. The bridge and the kit build the capsule as a native Box3D capsule (not a hull), with the
  same contact pair and bounding box as the box and sphere variants, and zeroing small body velocities after each step
  from outside did not help, because the solver's own state and the products inside a step are what is subnormal. A
  fix belongs in the solver (treating magnitudes below a threshold as zero); it would change results in the last bits
  and is not attempted here. Until then: a mechanism that is exactly planar or exactly symmetric can step several
  times more slowly than the same mechanism slightly off, on x86.

- **ND-8, torque thresholds that count the wrong torque.** The solver holds each joint's torque against its threshold
  every sub-step (`b3GetJointReaction`). Box3D v0.1.0 adds up the impulses across a hinge's axis, and those of a parallel
  joint, as if their axes had length one; they have length one half, so a threshold of 100 N m tripped at 50. Across a
  wheel's axle, and for its steering, it counted nothing: that threshold never tripped. It also left out the springs of
  hinges and sliders, and took a ball joint's cone torque with the wrong sign. A breakable hinge could therefore break at
  half its stated torque, and a wheel never came off by bending. The bridge now gives the solver the size of the torque
  the joint reports. Welds, motor joints and distance joints were right, and force thresholds change only for a slider with a spring.

- **ND-9, the motor of a wheel joint without steering.** Box3D v0.1.0 applies the impulse this motor kept from the
  sub-step before twice (`b3WarmStartWheelJoint`), so it drove the wheel with up to twice its `maxForce` (19.9 N m
  measured for a limit of 10), and while it held a load its impulse swung between nothing and the whole load from one
  sub-step to the next, which made its reported torque meaningless. The bridge applies it once. A wheel joint with `steering`, as every
  `Vehicle` has, was right.

  Both replace one function of Box3D: `wasm/CMakeLists.txt` renames v0.1.0's own version while it compiles the source
  that defines it, and `wasm/box3d_snapshot.c` has the new one. Box3D's sources stay unmodified, and its main branch has
  both fixes.
## Custom filter and pre-solve callbacks: not exposed

Box3D can call the application for every candidate pair (`b3World_SetCustomFilterCallback`) and for every touching
contact before it is solved (`b3World_SetPreSolveCallback`). The bridge does not expose them, for three reasons:

1. **Cost.** Each call would cross from WebAssembly into JavaScript and back. A 5,000-body pile has about
   20,000 contacts per step, at 4 sub-steps a frame; a boundary crossing costs on the order of 100 ns, which is
   several milliseconds a frame before the callback does anything.
2. **Threads.** In the pthread artifact the callbacks run on worker threads, which have no access to the page's
   JavaScript. Routing them to the main thread would block the solver's barriers.
3. **Determinism and checkpoints.** A callback is code outside the engine: a replay or a restored checkpoint is
   exact only if the same callback is installed and answers the same way, which the engine cannot check.

What is exposed instead is declarative and travels in checkpoints: category and mask bits and group indices per
body (`filter`, `setCollisionFilter`), `collideConnected` per joint, and the **filter joint** (`type: 'filter'`),
which switches off collision between two chosen bodies and does nothing else.

## 9. Scale and threads

`packages/box3d-kit/test/v22-rigid-scale.test.mjs`, at 1/60 s and 4 sub-steps (one thread unless stated). Measured
under load 9 to 21 on 4 CPUs; step times are reported, never asserted.

| Scene | What is required | Measured |
|---|---|---|
| Pyramid of 0.5 m boxes, 20 rows (210 boxes) | top within 20 linear slops of (n − ½) a; no box drifts 2 cm or tilts 0.02 rad; asleep within 10 s; every layer carries the weight above it; 590 contact pairs | top 9.7228 m of 9.75 m; drift 7.4 mm; tilt 0.0038 rad; asleep at 1.07 s; contact forces 1.011 × m g n (n+1)(n+2)/6 (lateral side forces of a statically indeterminate pyramid add the rest); 590 pairs |
| 5,000 spheres, boxes and capsules dropped into a pit, 10 s | finite, inside the pit, never faster than free fall from the top, kinetic energy left < 10⁻⁴ of what the fall released, overlap at the end < 2 cm, during impacts < 25 cm | 0.42 J of 7.28 MJ; overlap 7.7 mm at the end, 14.6 cm during the first impacts; 4,986 bodies still awake (jitter of a few cm/s keeps one big island awake); median step 54–59 ms |
| 1,000 convex hulls (8 to 16 random points), 10 s | the same, and asleep | 0 J left; overlap 6.0 mm, 15.9 cm during impacts; all asleep; median step 13–16 ms while awake |
| 60 ragdolls (600 bodies, 540 spherical joints with cone and twist limits), 10 s | the same with overlap at the end < 8 cm; joints never open 5 cm, within 2 cm at the end | 2.5 J of 289 kJ left; joints 3.2 cm at worst, 1.3 cm at the end; overlap 6.3 cm at the end; still jittering (a limb wedged between a wall, the floor and its neighbours moves at up to 0.54 m/s without going anywhere) |
| The same at 8 sub-steps with `jointStiffness` and `contactStiffness` `'match-substeps'` | overlap < 2 cm, joints within 5 mm | overlap 1.0 cm, joints 3.0 mm, 15 J left |

The overlaps during the first impacts come from bodies arriving at up to 7 m/s (12 cm per step) against soft
contacts that push out at 3 m/s; they are gone within a second.

### Threads

`loadBox3D({threads: n})` and `createWorld({threads: n})` (n = 2 to 32) load the pthread artifact
(`box3d-mt.js`, `box3d-mt.wasm`, shipped in the package) with n − 1 workers; a world uses them from
`threadThreshold` awake bodies on (default 384). `world.threading` reports `threads`, `threshold` and
`lastStepThreads()`. It needs `SharedArrayBuffer`: Node, or a cross-origin isolated page; elsewhere loading fails
with `UNSUPPORTED_BACKEND` rather than falling back to one thread without saying so. `BUILD_INFO.threadedWasmSha256`
identifies the artifact.

**Deterministic across thread counts:** a 1,500-body pile gives the same `exactHash` and `replayHash` on 1, 2 and
4 threads at steps 1, 60, 120 and 240, and on the pthread artifact held below its threshold (test, in child
processes, because the artifact's workers can keep a Node process alive). [`THREADED_ENGINE.md`](THREADED_ENGINE.md)
has the wider evidence (the 800-scene catalog at 1, 2, 4 and 8 workers).

**Speed** (`node scripts/rigid-scale-benchmark.mjs --threads=1,2,4 --seconds=3 --repeat=2`, 180 steps, load 17 to
21 on 4 CPUs): 5,000 bodies 57.5 ms per step on one thread, 91.4 ms on two, 157.5 ms on four; 1,500 bodies 16.4,
25.3 and 31.5 ms; 1,000 hulls 20.3, 22.7 and 19.6 ms. On this oversubscribed machine extra threads are slower,
because the solver's spin barriers wait on threads the operating system has not scheduled; THREADED_ENGINE.md
measured 1.4 to 2.8 times faster with 4 to 8 workers on 4,096 to 16,384 awake bodies on 32 CPUs. Use threads where
there are idle cores, and measure.

### Limits

- The package grows by the pthread artifact: about 295 KB gzipped (`box3d-mt.wasm` 728,864 bytes, 284,461 gzipped;
  `box3d-mt.js` 39,130 bytes). The single-threaded path does not load it.
- Large piles do not fall asleep within 10 s at the default settings; their kinetic energy does vanish.
- Ragdoll piles at 4 sub-steps hold limbs a few centimetres into each other under load; 8 sub-steps with
  `'match-substeps'` bring that to about a centimetre.
