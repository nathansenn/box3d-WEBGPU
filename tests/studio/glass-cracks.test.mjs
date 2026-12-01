// The glass lab's crack network (src/studio/material-labs/glass-cracks.ts): a Voronoi tessellation of the pane whose facets
// are the crack paths, and the fracture rules on it. A crack runs perpendicular to the largest principal stress while the
// stress intensity at its tip reaches the toughness, at most at the crack speed; it stops where the stress cannot drive it.
// Then the radial impact preset as the film shows it: cracks off the grid, running out of the bob's footprint, shards of a
// kilogram and more, and the energy the pendulum gives the glass.
// Run: node --import ./scripts/register-typescript.mjs --test tests/studio/glass-cracks.test.mjs
import '../../scripts/register-typescript.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const {CrackTessellation,CrackNetwork,CRACK_CELLS}=await import('../../src/studio/material-labs/glass-cracks.ts');
const {GlassModel,CRACK_SPEED}=await import('../../src/studio/material-labs/glass-si.ts');
const {glassBobPosition}=await import('../../src/studio/material-labs/glass-rig.ts');
const {LABS,normalizeSettings}=await import('../../src/studio/material-labs/catalog.ts');
const {NativeWorldPool}=await import('../../src/engine/native-world.ts');
const DT=1/120,preset=id=>normalizeSettings('glass',{...LABS.glass.defaults,...LABS.glass.experiments.find(e=>e.id===id).settings});
const PANE={width:2.6,height:2,origin:[-1.3,1.45],impact:[0,2.45]};
const LAW={strength:41e6,prestress:0,toughness:.75e6,bendingFactor:1.23/3.23,speed:1466,branch:2,dicingSpeed:0};

test('the tessellation covers the pane with convex cells off the grid; every inner facet joins two cells',()=>{
  for(const seed of [42,7]){
    const t=new CrackTessellation({...PANE,seed});let area=0;
    for(let c=0;c<t.cellCount;c++){area+=t.area[c];const p=t.polygons[c],n=p.length/2;
      for(let k=0;k<n;k++){const a=k,b=(k+1)%n,d=(k+2)%n,cr=(p[2*b]-p[2*a])*(p[2*d+1]-p[2*b+1])-(p[2*b+1]-p[2*a+1])*(p[2*d]-p[2*b]);assert.ok(cr>-1e-12,'convex, counter-clockwise');}}
    assert.ok(Math.abs(area-5.2)<1e-10,`cells cover the pane: ${area}`);
    const refs=new Int32Array(t.facetCount);for(let c=0;c<t.cellCount;c++)for(const f of t.edgeFacet[c])if(f>=0)refs[f]++;
    assert.ok(refs.every(r=>r===2),'each facet is an edge of both its cells');
    // On the old 0.1 m grid every crack ran along x or y. Facets within 5 degrees of either axis: a small share, as for random directions (1/9).
    let aligned=0;for(let f=0;f<t.facetCount;f++){const a=Math.abs(Math.atan2(t.facetNormal[2*f+1],t.facetNormal[2*f]))%(Math.PI/2);if(Math.min(a,Math.PI/2-a)<5*Math.PI/180)aligned++;}
    console.log(`# seed ${seed}: ${t.cellCount} cells, ${t.facetCount} facets, ${(100*aligned/t.facetCount).toFixed(1)} % within 5 degrees of the grid's axes`);
    assert.ok(aligned/t.facetCount<.2);
    // Cells grow from the impact outward, between the bounds.
    const near=[],far=[];for(let c=0;c<t.cellCount;c++)(Math.hypot(t.cx[c],t.cy[c]-2.45)<.3?near:far).push(Math.sqrt(t.area[c]));
    assert.ok(Math.max(...near)<Math.min(...far.slice().sort((a,b)=>b-a).slice(0,10)),'larger cells far from the impact');
    assert.ok(Math.min(...near)>.5*CRACK_CELLS.minCell);
  }
});

/** A network under a uniform surface stress: sigma_1 along `dir`, normal stress on a facet sigma (n . dir)^2. */
function uniform(net,sigma,dir){
  const m=net.mesh;return (f,tip)=>{const nx=m.facetNormal[2*f],ny=m.facetNormal[2*f+1],c=nx*dir[0]+ny*dir[1];if(tip){net.principal[f]=sigma;net.direction[2*f]=dir[0];net.direction[2*f+1]=dir[1];}else net.stress[f]=sigma*c*c;};
}
/** The facet nearest the impact whose normal is closest to `dir`. */
function seedFacet(mesh,dir){let best=-1,score=-1;for(let f=0;f<mesh.facetCount;f++){const d=Math.hypot(mesh.facetMid[2*f],mesh.facetMid[2*f+1]-2.45);if(d>.12)continue;const s=Math.abs(mesh.facetNormal[2*f]*dir[0]+mesh.facetNormal[2*f+1]*dir[1]);if(s>score){score=s;best=f;}}return best;}

test('a crack runs perpendicular to the largest principal stress, to the pane\'s edges, no faster than the crack speed',()=>{
  const mesh=new CrackTessellation({...PANE,seed:42});
  for(const dir of [[0,1],[1,0],[Math.SQRT1_2,Math.SQRT1_2]]){
    const net=new CrackNetwork(mesh,{...LAW,branch:Infinity}),f0=seedFacet(mesh,dir),out=[];
    net.breakFacet(f0,0,mesh.facetLength[f0],1,out);
    const evaluate=uniform(net,10e6,dir);
    // After 0.2 ms the tips have gone at most 0.29 m plus one facet each way.
    net.update(2e-4,evaluate,false);
    let reach=0;for(let f=0;f<mesh.facetCount;f++)if(net.broken[f])reach=Math.max(reach,Math.hypot(mesh.facetMid[2*f]-mesh.facetMid[2*f0],mesh.facetMid[2*f+1]-mesh.facetMid[2*f0+1]));
    assert.ok(reach<=CRACK_SPEED*2e-4+.3,`went ${reach} m in 0.2 ms`);
    for(let t=4e-4;t<.01;t+=2e-4)net.update(t,evaluate,false);
    // Both ends reach the edge; the path's span across sigma_1 is small beside its length along the crack.
    let along=0,across=0,edges=0;
    for(let f=0;f<mesh.facetCount;f++){
      if(!net.broken[f])continue;const dx=mesh.facetMid[2*f]-mesh.facetMid[2*f0],dy=mesh.facetMid[2*f+1]-mesh.facetMid[2*f0+1];
      along=Math.max(along,Math.abs(dx*-dir[1]+dy*dir[0]));across=Math.max(across,Math.abs(dx*dir[0]+dy*dir[1]));
      for(const v of [mesh.facetEnds[2*f],mesh.facetEnds[2*f+1]])if(mesh.vertexEdge[v])edges++;
    }
    console.log(`# sigma_1 along [${dir.map(x=>x.toFixed(2))}]: ${net.count} facets, ${along.toFixed(2)} m along the crack, ${across.toFixed(2)} m across`);
    assert.equal(edges,2,'the crack ends at the pane\'s edge, at both ends');
    assert.ok(across<.3*along,'it keeps perpendicular to sigma_1');
  }
});

test('a crack whose stress intensity stays below the toughness does not grow; above twice it, it branches',()=>{
  const mesh=new CrackTessellation({...PANE,seed:42}),dir=[0,1];
  // K = F sigma sqrt(pi a): with a = one facet (about 0.08 m) and F = 0.38, sigma = 1 MPa gives 0.19 MPa m^0.5 < 0.75.
  const weak=new CrackNetwork(mesh,LAW),f0=seedFacet(mesh,dir);weak.breakFacet(f0,0,mesh.facetLength[f0],1,[]);
  for(let t=2e-4;t<.01;t+=2e-4)weak.update(t,uniform(weak,1e6,dir),false);
  assert.equal(weak.count,1,'no growth below K_Ic');
  const strong=new CrackNetwork(mesh,LAW);strong.breakFacet(f0,0,mesh.facetLength[f0],1,[]);
  for(let t=2e-4;t<.01;t+=2e-4)strong.update(t,uniform(strong,40e6,dir),false);
  const branches=strong.cause.filter(c=>c===3).length;
  console.log(`# 40 MPa: ${strong.count} facets, ${branches} branches`);
  assert.ok(branches>0,'it branches');
  // Initiation: a facet breaks on its own only where the stress normal to it reaches the strength.
  const flaw=new CrackNetwork(mesh,LAW);flaw.update(0,uniform(flaw,40.9e6,dir));assert.equal(flaw.count,0);
  flaw.update(1e-6,uniform(flaw,41e6/.9,dir));assert.ok(flaw.count>0&&flaw.peakStress>=41e6);
});

const artifact=resolve('public/box3d'),{default:factory}=await import(pathToFileURL(resolve(artifact,'box3d.js')));
const pool=new NativeWorldPool(await factory({wasmBinary:await readFile(resolve(artifact,'box3d.wasm'))}));

test('radial impact (the film\'s shot): cracks off the grid run out of the bob\'s footprint, shards of a kilogram and more fall, the pendulum gives the glass energy',()=>{
  const m=new GlassModel(preset('radial-impact'),{fragments:pool});
  try{
    const low=Math.min(...Array.from({length:2001},(_,i)=>glassBobPosition(-1+i/1000,m.impactX)[1])),energy=()=>m.pendulumEnergy+m.pendulumMass*9.81*(m.bob[1]-low);
    const before=energy();for(let i=0;i<Math.round(1.6/DT);i++)m.step(DT);const after=energy();
    const net=m.cracks,mesh=m.mesh;let reach=0,aligned=0;
    for(let f=0;f<mesh.facetCount;f++){
      if(!net.broken[f])continue;reach=Math.max(reach,Math.hypot(mesh.facetMid[2*f]-m.impactX,mesh.facetMid[2*f+1]-2.45));
      const a=Math.abs(Math.atan2(mesh.facetNormal[2*f+1],mesh.facetNormal[2*f]))%(Math.PI/2);if(Math.min(a,Math.PI/2-a)<5*Math.PI/180)aligned++;
    }
    const masses=m.fragments.map(f=>f.mass).sort((a,b)=>b-a),glass=masses.reduce((a,b)=>a+b,0);
    const causes=[0,0,0,0,0,0];for(let f=0;f<mesh.facetCount;f++)if(net.broken[f])causes[net.cause[f]]++;
    console.log(`# radial impact: first crack at ${net.breakTime.toFixed(4)} s, peak contact force ${(m.peakForce/1e3).toFixed(1)} kN, peak stress ${(m.peakStress/1e6).toFixed(1)} MPa; ${net.count} facets broken (initiated ${causes[1]}, run ${causes[2]}, branched ${causes[3]}, cut free ${causes[5]}), ${aligned} within 5 degrees of the old grid's axes; farthest crack ${reach.toFixed(2)} m from the impact; ${m.fragments.length} shards, ${glass.toFixed(1)} kg, largest ${masses.slice(0,4).map(x=>x.toFixed(2)).join(', ')} kg; ${(m.retained*100).toFixed(0)} % of the pane held; pendulum energy ${before.toFixed(0)} J before, ${after.toFixed(0)} J after (${(before-after).toFixed(0)} J to the glass)`);
    assert.ok(m.peakStress>=41e6&&net.breakTime>0,'it cracks where the stress reaches the strength');
    assert.ok(causes[2]>causes[1],'most of the crack length is run, not initiated: the cracks propagate');
    assert.ok(reach>.8,'cracks run far beyond the bob\'s footprint (radius 0.235 m)');
    assert.ok(aligned/net.count<.25,'the cracks are not grid lines');
    assert.ok(masses[0]>1&&glass>10,'shards of more than a kilogram; more than 10 kg of glass falls');
    assert.ok(m.retained<.9&&m.retained>.5,'the pads keep the rest');
    assert.ok(before-after>40&&after>0,'the pendulum loses tens of joules to the glass and swings on');
  }finally{m.dispose();}
});
