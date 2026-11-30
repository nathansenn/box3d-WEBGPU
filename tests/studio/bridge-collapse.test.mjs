// The Studio's bridge study on the large-displacement collapse model (src/engine/si-suspension-collapse.ts): the bridge
// conditions, the corroded-backstay load case that falls into the river, its readings, its checkpoints and its controls.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {registerHooks} from 'node:module';
import {existsSync} from 'node:fs';
registerHooks({resolve(s,c,next){if(s.startsWith('.')&&!/\.[a-z]+$/i.test(s)&&c.parentURL?.endsWith('.ts')){const p=new URL(s+'.ts',c.parentURL);if(existsSync(p))return next(p.href,c);}return next(s,c);}});
const {STUDIO_SI_BRIDGE_BACKEND,FIXED_DT}=await import('../../src/studio/physics.ts');
const {SiBridgeStudy,SI_BRIDGE_CONDITIONS,SI_BRIDGE_CORRODED_AREA,siBridgeCondition}=await import('../../src/studio/si-bridge-study.ts');
const {createStudioRuntime,cloneStudioSnapshot,validateStudioControls}=await import('../../src/engine/studio-runtime.ts');
const {validateStudioSnapshot}=await import('../../src/engine/studio-protocol.ts');
const {loadFor,LOAD_PRESETS}=await import('../../src/studio/presets.ts');

test('the bridge conditions: as built on the linear model by default, the corroded ones on the large-displacement model', () => {
  assert.equal(new SiBridgeStudy().condition, 'as-built');
  assert.equal(siBridgeCondition('as-built').model, 'linear');
  for (const c of SI_BRIDGE_CONDITIONS.filter(c => c.id !== 'as-built')) assert.equal(c.model, 'large', c.id);
  assert.equal(SI_BRIDGE_CORRODED_AREA, .22);
  assert.equal(siBridgeCondition('corroded-backstay').crowd, 'full');
  assert.throws(() => siBridgeCondition('nonsense'), /Unknown bridge condition/);
  assert.deepEqual(validateStudioControls({condition: 'corroded-backstay'}), {condition: 'corroded-backstay'});
  assert.throws(() => validateStudioControls({condition: 'nonsense'}), /Unknown bridge condition/);
  // Each condition preset names a known condition; the default load case stays the as-built hanger-loss case.
  for (const p of LOAD_PRESETS.filter(p => p.condition)) siBridgeCondition(p.condition);
  assert.equal(loadFor('bridge').condition, undefined);
  const s = new SiBridgeStudy({condition: 'as-built-large'});
  s.step();
  assert.throws(() => { s.condition = 'corroded-backstay'; }, /fixed once the model is built/);
  assert.equal(s.snapshot().si.model, 'large');
});

test('Corroded backstay · dense crowd: the backstay ruptures, the tower yields, the bearings tear and the deck falls into the river', () => {
  const recipe = loadFor('bridge', 'bridge-corroded-backstay');
  assert.equal(recipe.condition, 'corroded-backstay');
  const sim = new SiBridgeStudy({targetLoad: recipe.target, wind: recipe.wind, cuts: recipe.strength, condition: recipe.condition});
  const before = sim.snapshot();
  assert.equal(before.si.model, 'large');assert.equal(before.si.condition, 'corroded-backstay');
  let snapshot;
  for (let i = 0; i < 15 / FIXED_DT; i++) sim.step();
  snapshot = sim.snapshot();
  const si = snapshot.si;
  console.log(`  15 s: ${sim.events.map(e => `${e.time.toFixed(2)} ${e.type} ${e.message}`).join('\n        ')}`);
  console.log(`  deck drop ${si.drop.toFixed(0)} mm, lowest girder ${si.lowestDeck.toFixed(2)} m, ${si.deckInWater} girder nodes in the river, ${si.plasticHinges} hinges, ${si.bearingsBroken} bearings torn, phase "${snapshot.response.phase}"`);
  assert.equal(si.backstaysBroken & 1, 1, 'the west upstream backstay');
  assert.ok(si.deckInWater > 10 && si.drop > 5000);
  assert.equal(snapshot.response.phase, 'Collapsed into the river');
  assert.ok(sim.events.some(e => e.type === 'collapse'));
  assert.ok(sim.events.some(e => e.type === 'break' && /backstay/.test(e.message)));
  assert.ok(Math.hypot(si.saddles[0], si.saddles[1], si.saddles[2]) > 1, 'the west upstream tower head has moved by metres');
  // The readings pass the worker protocol and survive the snapshot copy.
  validateStudioSnapshot(snapshot);
  const copy = cloneStudioSnapshot(snapshot);
  assert.notEqual(copy.si.saddles, snapshot.si.saddles);assert.deepEqual(copy.si.saddles, snapshot.si.saddles);
  assert.ok(snapshot.positions.every(Number.isFinite));
});

test('the as-built bridge and the corroded hangers stand on the large-displacement model under the six-cut case', () => {
  for (const condition of ['as-built-large', 'corroded-hangers']) {
    const sim = new SiBridgeStudy({targetLoad: 5, cuts: 6, condition});
    for (let i = 0; i < 16 / FIXED_DT; i++) sim.step();
    const si = sim.snapshot().si;
    console.log(`  ${condition}: drop ${si.drop.toFixed(0)} mm, largest hanger ${si.maxHanger.toFixed(1)} kN, ${si.strandsRuptured} ruptured`);
    assert.equal(si.strandsRuptured, 0);assert.equal(si.hangersFailed, 6);assert.equal(si.deckInWater, 0);assert.ok(si.drop < 300);
  }
});

test('a collapsing SI bridge resumes from its Studio checkpoint bit for bit', async () => {
  const {assertExactResume} = await import('./fixtures/studio-resume.mjs');
  const runtime = createStudioRuntime({study: 'bridge', backend: STUDIO_SI_BRIDGE_BACKEND, controls: {targetLoad: 5, wind: 0, cuts: 0, condition: 'corroded-backstay'}});
  try {
    let backstays = 0;
    for (let k = 0; k < Math.round(10.2 / FIXED_DT / 120); k++) {const r = runtime.step({ticks: 120});backstays = r.liveSnapshot.si.backstaysBroken;r.release();}
    assert.equal(backstays & 1, 1, 'checkpoint taken mid-collapse');
    await assertExactResume(runtime, {study: 'bridge'}, 60);
  } finally {runtime.destroy();}
});
