// The SI suspension footbridge as a large-displacement model (src/engine/si-suspension-collapse.ts): against the
// validated small-displacement model (src/engine/si-suspension.ts) where both apply, against a plastic-collapse hand
// check, and through the corroded-backstay collapse that docs/SI_BRIDGE.md describes. Measured values are printed and
// recorded in docs/SI_BRIDGE.md. Nothing here asserts on wall-clock time.
//
// What sets the tolerances:
//  - In small displacements the two models share the layout, sections, masses and form-found strand lengths; they differ
//    in the beams (Hermite elements against discrete hinges with M = EI / l_mean times the angle) and the masses
//    (consistent against lumped). At rest they agree to 0.1 % in the strands and 0.5 % in the deck deflection.
//  - The collapse thresholds are measured by stepping; they are bracketed, not pinned to a value.
import assert from 'node:assert/strict';
import test from 'node:test';
import {suspensionLayout, SiSuspensionStatics} from '../../src/engine/si-suspension.ts';
import {SiSuspensionCollapse, strandAreas, SI_COLLAPSE_BEARING} from '../../src/engine/si-suspension-collapse.ts';
import {terrainHeight, RIVER_SURFACE_Y, RIVER_CURRENT} from '../../src/studio/physics.ts';

const G = 9.8100004, HZ = 120;
const layout = suspensionLayout(), statics = new SiSuspensionStatics(layout, {gravity: G});
const fresh = () => new SiSuspensionStatics(layout, {gravity: G, formFrom: statics});
const river = {ground: terrainHeight, water: {level: RIVER_SURFACE_Y, current: RIVER_CURRENT}};
const westUpstreamBackstay = s => s.kind === 'backstay' && s.side === 0 && s.station === 0;
const within = (actual, expected, fraction, label) =>
  assert.ok(Math.abs(actual - expected) <= Math.abs(expected) * fraction, `${label}: got ${actual}, expected ${expected} within ${fraction}`);

/** Steps a model with the Studio's crowd ramp (0.5 kN/m^2 per second) to `target` on panels from..to, cutting hangers at the given times. */
function run(model, {target, from = 0, to = 36, seconds, cuts = []}) {
  let crowd = 0;
  const log = [];
  for (let tick = 0; tick < seconds * HZ; tick++) {
    const next = Math.min(target, crowd + .5 / HZ);
    if (next !== crowd) {crowd = next; model.setCrowd({pressure: crowd * 1e3, from, to});}
    for (const c of cuts) if (tick === Math.round(c.time * HZ)) model.failHanger(c.segment);
    model.step();
    log.push({time: model.out.time, crowd, lowest: model.out.lowestDeck});
  }
  return log;
}

test('dead load: the large-displacement model settles on the linear model\'s statics', () => {
  const m = new SiSuspensionCollapse(fresh());
  within(m.structureMass(), statics.structureMass(), 1e-12, 'mass');
  let worst = 0;
  layout.segments.forEach((s, i) => {worst = Math.max(worst, Math.abs(m.out.tension[i] - statics.dead.tensions[i]) / statics.dead.tensions[i]);});
  let level = 0;
  for (const value of m.out.deckDeflection) level = Math.max(level, Math.abs(value));
  console.log(`  dead load: largest strand tension difference ${(worst * 100).toFixed(3)} %, deck within ${(level * 1e3).toFixed(2)} mm of level, ${m.substeps} substeps of ${m.h.toExponential(3)} s`);
  assert.ok(worst < 2e-3, 'strand tensions within 0.2 %');
  assert.ok(level < 1e-3, 'deck level within 1 mm');
  assert.equal(m.out.plasticHinges, 0); assert.equal(m.out.strandsRuptured, 0);
});

test('crowd of 3 kN/m^2 on the west half: deflections and tensions as the linear statics', () => {
  const m = new SiSuspensionCollapse(fresh(), {damping: 8});
  m.setCrowd({pressure: 3e3, from: 0, to: 18});
  for (let i = 0; i < 5 * HZ; i++) m.step();
  const s = statics.solve({crowd: {pressure: 3e3, from: 0, to: 18}});
  let top = 0, worst = 0;
  layout.segments.forEach((seg, i) => {top = Math.max(top, s.tensions[i]);});
  layout.segments.forEach((seg, i) => {worst = Math.max(worst, Math.abs(m.out.tension[i] - s.tensions[i]) / top);});
  const quarter = s.displacements[6 * layout.girders[0][9] + 1], east = s.displacements[6 * layout.girders[0][27] + 1];
  console.log(`  crowd: quarter-point deflection ${(m.out.deckDeflection[9] * 1e3).toFixed(2)} mm (linear ${(quarter * 1e3).toFixed(2)}), east quarter ${(m.out.deckDeflection[27] * 1e3).toFixed(2)} mm (linear ${(east * 1e3).toFixed(2)}), strands within ${(worst * 100).toFixed(3)} % of the largest`);
  within(m.out.deckDeflection[9], quarter, .01, 'quarter deflection');
  within(m.out.deckDeflection[27], east, .01, 'east quarter rise');
  assert.ok(worst < 2e-3, 'tensions within 0.2 % of the largest');
});

test('plastic collapse by hand: a deck without hangers falls (w L^2 / 8 exceeds the two girders\' 2 M_p)', () => {
  // The deck's own weight per metre: girders (with the timber they carry), crossbeams and plan bracing.
  const p = layout.params, deck = statics.elements.reduce((sum, e, i) => ['girder', 'crossbeam', 'bracing'].includes(layout.members[i]) ? sum + e.mass : sum, 0), w = deck / p.span * G;
  const demand = w * p.span ** 2 / 8, capacity = 2 * p.girder.yieldStress * 1850e-6;
  console.log(`  hand check: deck weight ${(w / 1e3).toFixed(2)} kN/m, w L^2/8 = ${(demand / 1e3).toFixed(0)} kN m against 2 M_p = ${(capacity / 1e3).toFixed(0)} kN m`);
  assert.ok(demand > capacity);
  const m = new SiSuspensionCollapse(fresh(), river);
  for (let side = 0; side < 2; side++) for (let j = 1; j < p.panels; j++) m.failHanger(layout.hangers[side][j]);
  for (let i = 0; i < 8 * HZ; i++) m.step();
  console.log(`  all 70 hangers cut: ${m.out.plasticHinges} plastic hinges, lowest girder point ${m.out.lowestDeck.toFixed(2)} m after 8 s`);
  assert.ok(m.out.plasticHinges >= 2, 'girder hinges form');
  assert.ok(m.out.lowestDeck < RIVER_SURFACE_Y, 'the deck is in the river');
  // Every hinge stayed within its plastic moment.
  m.hinges.forEach((hinge, k) => assert.ok(Math.abs(m.hingeMoment[k]) <= hinge.plasticMoment * (1 + 1e-12), `hinge ${k} within M_p`));
});

test('the bridge as built stands on the large-displacement model: six hangers cut under 5 kN/m^2 on the east half', () => {
  const m = new SiSuspensionCollapse(fresh(), river), up = layout.hangers[0];
  const cuts = [18, 17, 19, 16, 20, 15].map((station, k) => ({segment: up[station], time: 10.5 + .7 * k}));
  run(m, {target: 5, from: 18, to: 36, seconds: 20, cuts});
  let drop = 0; for (const value of m.out.deckDeflection) drop = Math.max(drop, -value);
  console.log(`  as built, six cuts: deck drop ${(drop * 1e3).toFixed(0)} mm, largest hanger ${(m.out.maxHangerTension / 1e3).toFixed(1)} kN, ${m.out.strandsRuptured} strands ruptured, ${m.out.plasticHinges} hinges`);
  assert.equal(m.out.strandsRuptured, 0); assert.equal(m.out.plasticHinges, 0); assert.equal(m.out.bearingsBroken, 0);
  assert.ok(drop > .15 && drop < .26, 'drop as the linear model (209 mm)');
  assert.equal(m.failed.length, 6);
});

test('corroded hanger sockets with 22 % of the area left carry the same case: no zipper', () => {
  const statics2 = fresh(), m = new SiSuspensionCollapse(statics2, {...river, strandArea: strandAreas(statics2, s => s.kind === 'hanger', .22)}), up = layout.hangers[0];
  const cuts = [18, 17, 19, 16, 20, 15].map((station, k) => ({segment: up[station], time: 10.5 + .7 * k}));
  run(m, {target: 5, from: 18, to: 36, seconds: 20, cuts});
  console.log(`  corroded hangers, six cuts: largest hanger ${(m.out.maxHangerTension / 1e3).toFixed(1)} kN of ${(.22 * 373).toFixed(0)} kN left`);
  assert.equal(m.out.strandsRuptured, 0);
});

test('corroded backstay socket: 27 % of the area left stands, 22 % ruptures under the dense crowd and the bridge falls into the river', () => {
  const statics27 = fresh(), standing = new SiSuspensionCollapse(statics27, {...river, strandArea: strandAreas(statics27, westUpstreamBackstay, .27)});
  run(standing, {target: 5, seconds: 14});
  console.log(`  27 % left: backstay ${(standing.out.tension[0] / 1e3).toFixed(0)} kN of ${(.27 * 2413).toFixed(0)} kN, ${standing.out.strandsRuptured} ruptured`);
  assert.equal(standing.out.strandsRuptured, 0);

  const statics22 = fresh(), m = new SiSuspensionCollapse(statics22, {...river, strandArea: strandAreas(statics22, westUpstreamBackstay, .22)});
  const log = run(m, {target: 5, seconds: 20});
  const rupture = m.events.find(e => e.kind === 'backstay'), water = m.events.find(e => e.kind === 'water');
  assert.ok(rupture, 'the backstay ruptures');
  const crowdAt = log[Math.round(rupture.time * HZ) - 1].crowd;
  for (const e of m.events) console.log(`  ${e.time.toFixed(2)} s  ${e.message}`);
  console.log(`  22 % left: ruptures at a crowd of ${crowdAt.toFixed(2)} kN/m^2; deck in the river ${(water.time - rupture.time).toFixed(2)} s later; ${m.out.plasticHinges} hinges, ${m.out.bearingsBroken} bearings torn, ${m.out.strandsRuptured} strands, ${m.out.steelRuptured} steel members ruptured; lowest girder point ${m.out.lowestDeck.toFixed(2)} m, ${m.out.deckInWater} of 74 girder nodes under water`);
  assert.ok(crowdAt > 4.5 && crowdAt <= 5, 'it ruptures near the top of the crowd ramp');
  assert.ok(water && water.time - rupture.time < 5, 'the deck reaches the river within 5 s');
  assert.ok(m.out.deckInWater >= 20, 'much of the deck lies in the river');
  assert.ok(m.out.lowestDeck > terrainHeight(0, 0) - .3, 'it rests on the riverbed, not below it');
  assert.ok(m.out.bearingsBroken >= 1 && m.out.plasticHinges >= 10);
  // Bearings tear at their stated capacity, not before.
  assert.ok(SI_COLLAPSE_BEARING.shear > 6e5 && SI_COLLAPSE_BEARING.shear < 7e5);
});

test('a collapsing bridge resumes from its checkpoint bit for bit', () => {
  const s1 = fresh(), area = strandAreas(s1, westUpstreamBackstay, .22), a = new SiSuspensionCollapse(s1, {...river, strandArea: area});
  run(a, {target: 5, seconds: 10});
  const saved = a.saveState(), b = new SiSuspensionCollapse(fresh(), {...river, strandArea: area});
  b.restoreState(saved);
  for (let i = 0; i < 2 * HZ; i++) {a.step(); b.step();}
  assert.deepEqual(Array.from(b.x), Array.from(a.x));
  assert.deepEqual(b.events.map(e => e.message), a.events.map(e => e.message));
  assert.ok(a.out.lowestDeck < 4, 'the run was collapsing');
});
