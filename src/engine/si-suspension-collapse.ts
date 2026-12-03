/**
 * The SI suspension footbridge (si-suspension.ts) as a large-displacement model that can fail and fall.
 *
 * The linear model in si-suspension.ts is validated for small displacements: linear Euler-Bernoulli beams, a cable
 * network with exact geometry, hangers that fail. It cannot follow a structure once members yield, break and fall,
 * because its beams are linear about the drawn shape and it has no contact. This model takes the same layout, the
 * same sections and masses, the same form-found cable lengths and the same dead-load start, and solves the motion in
 * the large:
 *
 *  - every node is a point mass with three translations (the frame's lumped masses, the cables' half segment masses,
 *    the saddle masses); positions are exact, so rigid-body motion of any size is exact;
 *  - every frame element is an axial bar between its nodes (EA / L), elastic-perfectly plastic at f_y A in tension and
 *    in compression (single-element members, the plan bracing, the crossbeams and the knee braces, at the smaller of
 *    f_y A and their Euler load), and it ruptures when its plastic strain reaches the steel's elongation at fracture;
 *  - bending is carried by rotational springs (hinges) at the nodes of each member line (girders, columns, portal
 *    beam, portal corners): M = EI / l_mean times the change of the angle between the two element chords about an
 *    axis that moves with the structure, elastic-perfectly plastic at M_p = f_y W_pl with plastic rotation kept;
 *  - main cables, backstays and hangers are tension-only strands (EA / L0 on the form-found unstressed lengths) that
 *    rupture at their minimum breaking force times the area that is left (corrosion section loss is an input);
 *  - bearings hold the girder ends with stated anchor-bolt capacities; past them a girder end rests on its pier seat;
 *  - nodes touch the ground, the riverbed and the pier seats (penalty contact, Coulomb friction), and below the
 *    river surface feel buoyancy and drag.
 *
 * Explicit central-difference (symplectic Euler) steps with a stable step from the stiffest node, about 60 per Studio
 * tick of 1/120 s. Mass-proportional damping as in the linear model, and a small stiffness-proportional damping on
 * the bars and hinges that removes the highest, unresolved frequencies after a rupture.
 *
 * What it is not: no member-to-member contact (falling members pass through each other), no local buckling or
 * lateral-torsional buckling of the rolled sections (only the chain's own buckling and the Euler cap of single
 * members), no weak-axis bending of the girders (the plan bracing carries the deck in plan), no torsion, no strand
 * bending, no saddle or clamp slip, pedestrians are mass on the deck that falls with it. docs/SI_BRIDGE.md lists
 * what is validated against the linear model.
 */
import {type SiSuspensionStatics,type SiMemberSection} from './si-suspension.ts';
import {captureValue,checkpointError,restoreValue,type StateObject,type StateValue} from './checkpoint.ts';

/** EN 10025-2 S355: minimum tensile strength, Pa (thickness up to 100 mm). */
export const SI_COLLAPSE_STEEL_ULTIMATE=470e6;
/** Plastic strain at which a steel bar ruptures: the minimum elongation after fracture of S355 plate and sections, 20 %. */
export const SI_COLLAPSE_RUPTURE_STRAIN=.2;
/** Plastic section moduli, m^3 (EN 10365 tables): strong and weak axis. */
const PLASTIC:Record<string,{strong:number;weak:number}>={
  'HEA 340':{strong:1850e-6,weak:755.9e-6},'IPE 200':{strong:220.6e-6,weak:44.61e-6},'L 60x6':{strong:9.5e-6,weak:9.5e-6},
  'HEB 400':{strong:3232e-6,weak:1104e-6},'HEB 300':{strong:1869e-6,weak:870.1e-6},'HEB 200':{strong:642.5e-6,weak:305.8e-6},
};
/** Minor principal second moment of the L 60 x 6 angle, m^4 (EN 10056-1: I_v = 9.43 cm^4), for its Euler load. */
const ANGLE_MINOR_I=9.43e-8;
/** Bearings: four M24 grade 8.8 anchor bolts per girder end. EN 1993-1-8 Table 3.4 resistances without partial
 * factors: shear 0.6 f_ub A_s = 169 kN per bolt, tension 0.9 f_ub A_s = 254 kN per bolt. */
export const SI_COLLAPSE_BEARING=Object.freeze({shear:4*.6*800e6*353e-6,uplift:4*.9*800e6*353e-6,stiffness:2e9,seatLength:.6,pierHalfWidth:2.05,pierHalfDepth:3.6});
/** Water: density, drag coefficient, river surface height and current (Studio: RIVER_SURFACE_Y, RIVER_CURRENT). */
const WATER_DENSITY=1000,DRAG_COEFFICIENT=1.2;

export type SiCollapseEventKind='hanger'|'main'|'backstay'|'steel'|'bearing'|'hinge'|'water'|'cut';
export interface SiCollapseEvent {readonly time:number;readonly kind:SiCollapseEventKind;readonly index:number;readonly message:string}
export interface SiCollapseOptions {
  readonly hz?:number;
  /** Mass-proportional damping, 1/s (default 0.1, as the linear model). */
  readonly damping?:number;
  /** Fraction of critical damping that the stiffness-proportional part gives at the highest frequency (default 0.1). */
  readonly highFrequencyDamping?:number;
  /** Fraction of each strand's metallic area that is left at its weakest section, per segment (default 1 everywhere). */
  readonly strandArea?:ArrayLike<number>;
  /** A strand fails when its tension exceeds this fraction of its remaining breaking force (default 1). */
  readonly ruptureAt?:number;
  /** Ground height at (x, z), m: the terrain and riverbed. Default: no ground. */
  readonly ground?:(x:number,z:number)=>number;
  /** River surface height (m) and current along +z (m/s). Default: no water. */
  readonly water?:{readonly level:number;readonly current:number};
  /** Coulomb friction of nodes on the ground and the pier seats (default 0.5). */
  readonly friction?:number;
  /** Seconds of heavily damped settling at build, from the linear model's dead-load state (default 2). */
  readonly settle?:number;
}
export interface SiCollapseCrowd {readonly pressure:number;readonly from:number;readonly to:number}

/** Outputs, in the linear model's units and meanings where they share a name (SiSuspensionOutputs). */
export interface SiCollapseOutputs {
  time:number;tick:number;
  /** Mean vertical displacement of the two girders at each station from the drawn deck, m. */
  readonly deckDeflection:Float64Array;readonly deckLateral:Float64Array;
  readonly tension:Float64Array;
  /** Tension over the nominal minimum breaking force (not reduced for corrosion), as the linear model reports it. */
  readonly utilisation:Float64Array;
  midspanDeflection:number;
  maxMainTension:number;maxHangerTension:number;maxMainUtilisation:number;maxHangerUtilisation:number;
  /** |N| / (f_y A) + |M| / (f_y W_el) at the girder, crossbeam and column joints (largest of each). */
  girderUtilisation:number;crossbeamUtilisation:number;towerUtilisation:number;
  /** Girder utilisation at each station and side (2 per station). */
  readonly girderAt:Float64Array;
  readonly saddleShift:Float64Array;
  /** Displacements of the four saddles (tower 0 side 0, tower 0 side 1, tower 1 side 0, tower 1 side 1), m, 12 values. */
  readonly saddles:Float64Array;
  /** Hinges that have yielded, steel bars ruptured, strands ruptured (all kinds), bearings broken. */
  plasticHinges:number;steelRuptured:number;strandsRuptured:number;bearingsBroken:number;
  /** Lowest girder node, m, and how many girder nodes are below the river surface. */
  lowestDeck:number;deckInWater:number;
  /** Largest speed of any node, m/s, and kinetic energy, J. */
  maxSpeed:number;kineticEnergy:number;
}

/** A rotational spring at node j between chords i->j and j->k, measured about an axis p->q that moves with the
 * structure (or a fixed axis when p < 0). Elastic-perfectly plastic. */
interface Hinge {i:number;j:number;k:number;p:number;q:number;fixedAxis:[number,number,number];stiffness:number;plasticMoment:number;elasticMoment:number;barA:number;barB:number;rest:number;role:number}

const BAR_STEEL=0,BAR_STRAND=1,BAR_BRACE=2;
/** Roles of hinges for the outputs. */
const ROLE_GIRDER=0,ROLE_COLUMN=1,ROLE_PORTAL=2;

export class SiSuspensionCollapse {
  readonly statics:SiSuspensionStatics;
  readonly dt:number;readonly substeps:number;readonly h:number;readonly gravity:number;
  /** Nodes: frame nodes, then cable points, then the four fixed ghost nodes under the column bases. */
  readonly nodeCount:number;readonly frameNodes:number;
  readonly x:Float64Array;readonly v:Float64Array;readonly rest:Float64Array;
  private readonly baseMass:Float64Array;readonly crowdMass:Float64Array;private readonly invMass:Float64Array;
  private readonly fixed:Uint8Array;private readonly slaved:Int32Array;
  private readonly force:Float64Array;private readonly windForce:Float64Array;
  // Bars
  readonly barCount:number;
  private readonly barA:Int32Array;private readonly barB:Int32Array;private readonly barL0:Float64Array;private readonly barEA:Float64Array;
  private readonly barType:Uint8Array;private readonly barYieldT:Float64Array;private readonly barYieldC:Float64Array;private readonly barCapacity:Float64Array;
  readonly barPlastic:Float64Array;readonly barBroken:Uint8Array;readonly barForce:Float64Array;private readonly barDamp:Float64Array;
  /** Bar of each layout element (-1: none) and of each layout segment. */
  readonly elementBar:Int32Array;readonly segmentBar:Int32Array;private readonly barSegment:Int32Array;private readonly barElement:Int32Array;
  // Hinges
  private readonly hinges:Hinge[]=[];
  readonly hingePlastic:Float64Array;readonly hingeMoment:Float64Array;private readonly hingePrevious:Float64Array;private readonly hingeYielded:Uint8Array;private readonly hingeDamp:Float64Array;
  // Bearings
  private readonly bearingNode:Int32Array;private readonly bearingMask:Uint8Array;readonly bearingBroken:Uint8Array;private readonly bearingAnchor:Float64Array;
  // Contact and water
  private readonly ground:((x:number,z:number)=>number)|null;private readonly water:{level:number;current:number}|null;private readonly friction:number;
  private readonly volume:Float64Array;private readonly dragArea:Float64Array;private readonly contactRate:number;
  private readonly alpha:number;private readonly beta:number;
  readonly ruptureAt:number;readonly strandArea:Float64Array;
  crowd:SiCollapseCrowd|null=null;wind=0;
  /** Hanger segments that have failed (cut or ruptured), in order, as the linear model's `failed`. */
  readonly failed:number[]=[];
  readonly events:SiCollapseEvent[]=[];
  readonly out:SiCollapseOutputs;
  private readonly girderHinge:Int32Array;
  private readonly columnNodes:number[]=[];

  constructor(statics:SiSuspensionStatics,options:SiCollapseOptions={}) {
    const L=statics.layout,p=L.params,hz=options.hz??120;
    if(!(Number.isFinite(hz)&&hz>=30&&hz<=1000))throw new RangeError('hz must be between 30 and 1000.');
    this.statics=statics;this.gravity=statics.gravity;this.dt=1/hz;
    this.alpha=options.damping??.1;this.ruptureAt=options.ruptureAt??1;
    if(!(this.alpha>=0&&this.alpha<=1000))throw new RangeError('damping must be between 0 and 1000 per second.');
    if(!(this.ruptureAt>0))throw new RangeError('ruptureAt must be positive.');
    const F=statics.frameNodes,P=statics.pointCount,N=F+P+4;
    this.frameNodes=F;this.nodeCount=N;
    this.x=new Float64Array(3*N);this.v=new Float64Array(3*N);this.rest=new Float64Array(3*N);this.force=new Float64Array(3*N);this.windForce=new Float64Array(3*N);
    this.baseMass=new Float64Array(N);this.crowdMass=new Float64Array(N);this.invMass=new Float64Array(N);this.fixed=new Uint8Array(N);this.slaved=new Int32Array(2*N).fill(-1);
    this.volume=new Float64Array(N);this.dragArea=new Float64Array(N);
    this.ground=options.ground??null;this.water=options.water?{level:options.water.level,current:options.water.current}:null;this.friction=options.friction??.5;
    const dead=statics.dead.displacements;
    for(let i=0;i<F;i++)for(let k=0;k<3;k++){this.rest[3*i+k]=L.positions[3*i+k];this.x[3*i+k]=L.positions[3*i+k]+dead[6*i+k];}
    for(let i=0;i<P;i++)for(let k=0;k<3;k++){this.rest[3*(F+i)+k]=L.points[3*i+k];this.x[3*(F+i)+k]=L.points[3*i+k]+dead[6*F+3*i+k];}
    for(let i=0;i<F;i++)if(L.fixed[6*i]&&L.fixed[6*i+1]&&L.fixed[6*i+2]&&L.fixed[6*i+3])this.fixed[i]=1;
    for(let i=0;i<P;i++)if(L.anchored[i])this.fixed[F+i]=1;
    // Crossbeam centre nodes carry nothing here (the deck surface is carried by the girders, as in the linear model):
    // they follow the midpoint of their two girder nodes and their crossbeam is one pinned bar between the girders.
    for(let j=0;j<L.centres.length;j++){const c=L.centres[j];this.slaved[2*c]=L.girders[0][j];this.slaved[2*c+1]=L.girders[1][j];}
    // Masses: each element's mass half to each end (a centre node's share to the girders), segments half to each end, saddles.
    const target=(i:number)=>this.slaved[2*i]>=0?[this.slaved[2*i],this.slaved[2*i+1]]:[i];
    const lump=(i:number,m:number)=>{const t=target(i);for(const n of t)this.baseMass[n]+=m/t.length;};
    const steelVolume=(m:number)=>m/7850;
    statics.elements.forEach((e,index)=>{
      const kind=L.members[index],surface=kind==='girder'?(p.girder.massPerMetre-p.girder.area*7850)*e.length:0,steel=e.mass-surface;
      for(const end of [e.definition.a,e.definition.b]){
        lump(end,e.mass/2);
        // Volume for buoyancy: steel, and the timber deck the girders carry (boards and fascias: 0.68 m^3 per metre of deck, half per girder).
        for(const n of target(end))this.volume[n]+=(steelVolume(steel/2)+(kind==='girder'?.5*(3.8*.16+2*.26*.14)/2*e.length:0))/target(end).length;
      }
    });
    L.segments.forEach((s,i)=>{const m=statics.segmentMass(i);for(const end of [s.a,s.b]){const n=end>=0?end:F+(-end-1);lump(n,m/2);this.volume[n]+=steelVolume(m/2);}});
    for(let i=0;i<F;i++)if(statics.pointMasses[i]){lump(i,statics.pointMasses[i]);this.volume[i]+=steelVolume(statics.pointMasses[i]);}
    for(let i=0;i<N;i++)this.dragArea[i]=Math.cbrt(this.volume[i])**2;
    // A girder node is broadside a strip of deck: half the width times its share of the panels.
    for(let side=0;side<2;side++)for(let j=0;j<=p.panels;j++){
      const n=L.girders[side][j],dx=(j>0?L.stationX[j]-L.stationX[j-1]:0)/2+(j<p.panels?L.stationX[j+1]-L.stationX[j]:0)/2;this.dragArea[n]=p.halfWidth*dx;
    }
    // Ghost nodes under the column bases (fixed), for the base hinges of the clamped columns.
    let ghost=F+P;
    const ghosts:number[][]=[[],[]];
    for(const t of [0,1])for(const side of [0,1]){
      const base=L.towers[t].columns[side][0],next=L.towers[t].columns[side][1];
      for(let k=0;k<3;k++){const d=L.positions[3*base+k]-(L.positions[3*next+k]-L.positions[3*base+k]);this.rest[3*ghost+k]=d;this.x[3*ghost+k]=d;}
      this.fixed[ghost]=1;ghosts[t].push(ghost++);
    }
    // ---- Bars
    const bars:{a:number;b:number;L0:number;EA:number;type:number;yieldT:number;yieldC:number;capacity:number;element:number;segment:number}[]=[];
    this.elementBar=new Int32Array(L.elements.length).fill(-1);this.segmentBar=new Int32Array(L.segments.length).fill(-1);
    const fy=p.girder.yieldStress;
    const sectionOf=(kind:string):SiMemberSection=>kind==='girder'?p.girder:kind==='crossbeam'?p.crossbeam:kind==='bracing'?p.bracing:kind==='column'?p.column:kind==='portal'?p.portal:p.knee;
    const euler=(EI:number,l:number)=>Math.PI**2*EI/(l*l);
    L.elements.forEach((e,index)=>{
      const kind=L.members[index],s=sectionOf(kind);
      if(kind==='crossbeam'){
        // One bar girder to girder per station, built from the element that starts at the upstream girder.
        if(this.slaved[2*e.b]<0)return;
        const c=e.b,a=this.slaved[2*c],b=this.slaved[2*c+1],l=this.restDistance(a,b);
        this.elementBar[index]=bars.length;
        bars.push({a,b,L0:l,EA:s.youngModulus*s.area,type:BAR_BRACE,yieldT:fy*s.area,yieldC:Math.min(fy*s.area,euler(s.youngModulus*Math.min(s.iy,s.iz),l)),capacity:Infinity,element:index,segment:-1});
        return;
      }
      const l=this.restDistance(e.a,e.b),single=kind==='bracing'||kind==='knee';
      const minorI=kind==='bracing'?ANGLE_MINOR_I:Math.min(s.iy,s.iz);
      this.elementBar[index]=bars.length;
      bars.push({a:e.a,b:e.b,L0:l,EA:s.youngModulus*s.area,type:single?BAR_BRACE:BAR_STEEL,yieldT:fy*s.area,yieldC:single?Math.min(fy*s.area,euler(s.youngModulus*minorI,l)):fy*s.area,capacity:Infinity,element:index,segment:-1});
    });
    // The second crossbeam element of each station maps to the same bar.
    L.elements.forEach((e,index)=>{if(L.members[index]==='crossbeam'&&this.elementBar[index]<0){const c=e.a;for(let j=0;j<L.elements.length;j++)if(L.members[j]==='crossbeam'&&L.elements[j].b===c&&this.elementBar[j]>=0){this.elementBar[index]=this.elementBar[j];break;}}});
    const area=this.strandArea=new Float64Array(L.segments.length).fill(1);
    if(options.strandArea){if(options.strandArea.length!==L.segments.length)throw new RangeError('strandArea needs one value per segment.');for(let i=0;i<area.length;i++){const a=options.strandArea[i];if(!(a>0&&a<=1))throw new RangeError('A remaining area must be in (0, 1].');area[i]=a;}}
    L.segments.forEach((s,i)=>{
      const a=s.a>=0?s.a:F+(-s.a-1),b=s.b>=0?s.b:F+(-s.b-1);
      this.segmentBar[i]=bars.length;
      // Corrosion is local (at a socket or a clamp): it lowers the breaking force; the stiffness of the whole strand stays.
      bars.push({a,b,L0:statics.restLengths[i],EA:statics.axial[i],type:BAR_STRAND,yieldT:Infinity,yieldC:0,capacity:statics.breakingLoad(i)*area[i],element:-1,segment:i});
    });
    const B=this.barCount=bars.length;
    this.barA=Int32Array.from(bars,b=>b.a);this.barB=Int32Array.from(bars,b=>b.b);this.barL0=Float64Array.from(bars,b=>b.L0);this.barEA=Float64Array.from(bars,b=>b.EA);
    this.barType=Uint8Array.from(bars,b=>b.type);this.barYieldT=Float64Array.from(bars,b=>b.yieldT);this.barYieldC=Float64Array.from(bars,b=>b.yieldC);this.barCapacity=Float64Array.from(bars,b=>b.capacity);
    this.barSegment=Int32Array.from(bars,b=>b.segment);this.barElement=Int32Array.from(bars,b=>b.element);
    this.barPlastic=new Float64Array(B);this.barBroken=new Uint8Array(B);this.barForce=new Float64Array(B);this.barDamp=new Float64Array(B);
    // ---- Hinges
    const barBetween=(a:number,b:number)=>{for(let i=0;i<B;i++)if(this.barType[i]!==BAR_STRAND&&((this.barA[i]===a&&this.barB[i]===b)||(this.barA[i]===b&&this.barB[i]===a)))return i;return -1;};
    const addHinge=(i:number,j:number,k:number,axisP:number,axisQ:number,EI:number,W:number,Wel:number,role:number,end=false)=>{
      const la=this.restDistance(i,j),lb=this.restDistance(j,k),mean=end?lb/2:(la+lb)/2;
      const hinge:Hinge={i,j,k,p:axisP,q:axisQ,fixedAxis:[0,0,0],stiffness:EI/mean,plasticMoment:fy*W,elasticMoment:fy*Wel,barA:barBetween(i,j),barB:barBetween(j,k),rest:0,role};
      hinge.rest=this.signedAngle(hinge,this.rest);this.hinges.push(hinge);return this.hinges.length-1;
    };
    // Girders: vertical bending about the crossbeam direction at that station (upstream girder to downstream girder).
    this.girderHinge=new Int32Array(2*(p.panels+1)).fill(-1);
    for(let side=0;side<2;side++)for(let j=1;j<p.panels;j++){
      const g=L.girders[side];
      this.girderHinge[2*j+side]=addHinge(g[j-1],g[j],g[j+1],L.girders[0][j],L.girders[1][j],p.girder.youngModulus*p.girder.iz,PLASTIC[p.girder.name].strong,p.girder.modulusZ,ROLE_GIRDER);
    }
    // Columns: along the bridge (strong axis) about the direction to the other column of the portal, across the bridge
    // (weak axis) about the direction to the same column of the other tower. Bases clamped (ghost nodes).
    const c=p.column;
    for(const t of [0,1])for(const side of [0,1]){
      const col=L.towers[t].columns[side],other=L.towers[t].columns[1-side],far=L.towers[1-t].columns[side];
      this.columnNodes.push(...col);
      for(let k=0;k<col.length-1;k++){
        const i=k===0?ghosts[t][side]:col[k-1],end=k===0;
        // Axes run upstream to downstream and west to east, whichever side or tower this is.
        const [ap,aq]=side===0?[col[k],other[k]]:[other[k],col[k]],[bp,bq]=t===0?[col[k],far[k]]:[far[k],col[k]];
        addHinge(i,col[k],col[k+1],ap,aq,c.youngModulus*c.iz,PLASTIC[c.name].strong,c.modulusZ,ROLE_COLUMN,end);
        addHinge(i,col[k],col[k+1],bp,bq,c.youngModulus*c.iy,PLASTIC[c.name].weak,c.modulusY,ROLE_COLUMN,end);
      }
    }
    // Portal beams and corners: the portal elements of tower t are the 3 'portal' members in layout order.
    const portalElements=L.elements.map((e,i)=>L.members[i]==='portal'?i:-1).filter(i=>i>=0);
    const pr=p.portal;
    for(const t of [0,1]){
      const [e0,e1]=[portalElements[3*t],portalElements[3*t+1]],colTop0=L.elements[e0].a,left=L.elements[e0].b,right=L.elements[e1].b,colTop1=L.elements[portalElements[3*t+2]].b;
      const farLeft=L.elements[portalElements[3*(1-t)]].b,farRight=L.elements[portalElements[3*(1-t)+1]].b;
      const [lp,lq]=t===0?[left,farLeft]:[farLeft,left],[rp,rq]=t===0?[right,farRight]:[farRight,right];
      // In the portal plane, about the along-bridge axis; out of it, about the column's own axis (base to portal level).
      addHinge(colTop0,left,right,lp,lq,pr.youngModulus*pr.iz,PLASTIC[pr.name].strong,pr.modulusZ,ROLE_PORTAL);
      addHinge(left,right,colTop1,rp,rq,pr.youngModulus*pr.iz,PLASTIC[pr.name].strong,pr.modulusZ,ROLE_PORTAL);
      const col0=L.towers[t].columns[0],col1=L.towers[t].columns[1];
      addHinge(colTop0,left,right,col0[0],col0[4],pr.youngModulus*pr.iy,PLASTIC[pr.name].weak,pr.modulusY,ROLE_PORTAL);
      addHinge(left,right,colTop1,col1[0],col1[4],pr.youngModulus*pr.iy,PLASTIC[pr.name].weak,pr.modulusY,ROLE_PORTAL);
      // Rigid portal corners: column below to portal beam, in the portal plane; the weaker of the column (weak axis) and the beam.
      for(const [col,beamEnd,ap,aq] of [[col0,left,lp,lq],[col1,right,rp,rq]] as const){
        const EI=Math.min(c.youngModulus*c.iy,pr.youngModulus*pr.iz),W=Math.min(PLASTIC[c.name].weak,PLASTIC[pr.name].strong),Wel=Math.min(c.modulusY,pr.modulusZ);
        addHinge(col[3],col[4],beamEnd,ap,aq,EI,W,Wel,ROLE_PORTAL);
      }
    }
    const H=this.hinges.length;
    this.hingePlastic=new Float64Array(H);this.hingeMoment=new Float64Array(H);this.hingePrevious=new Float64Array(H);this.hingeYielded=new Uint8Array(H);this.hingeDamp=new Float64Array(H);
    // ---- Bearings: west girder ends pinned (x, y, z), east ends guided (y, z; free along the bridge).
    const ends=[L.girders[0][0],L.girders[1][0],L.girders[0][p.panels],L.girders[1][p.panels]];
    this.bearingNode=Int32Array.from(ends);this.bearingMask=Uint8Array.from([7,7,6,6]);this.bearingBroken=new Uint8Array(4);this.bearingAnchor=new Float64Array(12);
    ends.forEach((n,b)=>{for(let k=0;k<3;k++)this.bearingAnchor[3*b+k]=this.rest[3*n+k];});
    // ---- Masses and the stable step (Gershgorin bound of the stiffness over the mass, node by node).
    for(let i=0;i<N;i++)this.invMass[i]=this.fixed[i]||this.slaved[2*i]>=0||!(this.baseMass[i]>0)?0:1/this.baseMass[i];
    const diag=new Float64Array(N);
    for(let b=0;b<B;b++){const k=this.barEA[b]/this.barL0[b];diag[this.barA[b]]+=k;diag[this.barB[b]]+=k;}
    for(const hg of this.hinges){
      const la=this.restDistance(hg.i,hg.j),lb=this.restDistance(hg.j,hg.k);
      diag[hg.i]+=hg.stiffness/(la*la);diag[hg.k]+=hg.stiffness/(lb*lb);diag[hg.j]+=hg.stiffness*(1/la+1/lb)**2;
    }
    for(let b=0;b<4;b++)diag[ends[b]]+=SI_COLLAPSE_BEARING.stiffness;
    this.contactRate=300;
    let omega=this.contactRate;
    for(let i=0;i<N;i++)if(this.invMass[i]>0)omega=Math.max(omega,Math.sqrt(2*diag[i]*this.invMass[i]));
    const zeta=options.highFrequencyDamping??.1;
    if(!(zeta>=0&&zeta<1))throw new RangeError('highFrequencyDamping must be in [0, 1).');
    this.beta=2*zeta/omega;
    const stable=2/omega*(Math.sqrt(1+zeta*zeta)-zeta);
    this.substeps=Math.max(1,Math.ceil(this.dt/(.9*stable)));this.h=this.dt/this.substeps;
    for(let b=0;b<B;b++)this.barDamp[b]=this.beta*this.barEA[b]/this.barL0[b];
    for(let k=0;k<H;k++)this.hingeDamp[k]=this.beta*this.hinges[k].stiffness;
    for(let k=0;k<H;k++)this.hingePrevious[k]=this.signedAngle(this.hinges[k],this.x);
    this.updateSlaved();
    const S=L.stationX.length;
    this.out={time:0,tick:0,deckDeflection:new Float64Array(S),deckLateral:new Float64Array(S),tension:new Float64Array(L.segments.length),utilisation:new Float64Array(L.segments.length),midspanDeflection:0,
      maxMainTension:0,maxHangerTension:0,maxMainUtilisation:0,maxHangerUtilisation:0,girderUtilisation:0,crossbeamUtilisation:0,towerUtilisation:0,girderAt:new Float64Array(2*S),
      saddleShift:new Float64Array(4),saddles:new Float64Array(12),plasticHinges:0,steelRuptured:0,strandsRuptured:0,bearingsBroken:0,lowestDeck:0,deckInWater:0,maxSpeed:0,kineticEnergy:0};
    // Settle from the linear model's dead-load state: the discrete hinges and lumped masses put the equilibrium a little off.
    const settle=options.settle??2;
    if(settle>0){
      const keep=this.alpha;(this as unknown as {alpha:number}).alpha=15;const quiet=this.ruptureAt;(this as unknown as {ruptureAt:number}).ruptureAt=Infinity;
      for(let t=0;t<Math.round(settle/this.dt);t++)this.integrate();
      (this as unknown as {alpha:number}).alpha=keep;(this as unknown as {ruptureAt:number}).ruptureAt=quiet;this.v.fill(0);
      for(let k=0;k<H;k++)this.hingePrevious[k]=this.signedAngle(this.hinges[k],this.x);
    }
    this.measure();
  }

  private restDistance(a:number,b:number):number {return Math.hypot(this.rest[3*b]-this.rest[3*a],this.rest[3*b+1]-this.rest[3*a+1],this.rest[3*b+2]-this.rest[3*a+2]);}
  /** Angle from chord i->j to chord j->k about the hinge's axis, rad. */
  private signedAngle(hg:Hinge,x:Float64Array):number {
    const i=3*hg.i,j=3*hg.j,k=3*hg.k;
    const a0=x[j]-x[i],a1=x[j+1]-x[i+1],a2=x[j+2]-x[i+2],b0=x[k]-x[j],b1=x[k+1]-x[j+1],b2=x[k+2]-x[j+2];
    let n0=x[3*hg.q]-x[3*hg.p],n1=x[3*hg.q+1]-x[3*hg.p+1],n2=x[3*hg.q+2]-x[3*hg.p+2];const nl=Math.hypot(n0,n1,n2);n0/=nl;n1/=nl;n2/=nl;
    const s=(a1*b2-a2*b1)*n0+(a2*b0-a0*b2)*n1+(a0*b1-a1*b0)*n2,cc=a0*b0+a1*b1+a2*b2-(a0*n0+a1*n1+a2*n2)*(b0*n0+b1*n1+b2*n2);
    return Math.atan2(s,cc);
  }

  /** Pedestrian crowd from the next step on: a pressure (N/m^2) over panels `from` to `to`, as mass on the girders. */
  setCrowd(crowd:SiCollapseCrowd|null):void {
    const L=this.statics.layout,p=L.params;
    if(crowd&&!(Number.isInteger(crowd.from)&&Number.isInteger(crowd.to)&&crowd.from>=0&&crowd.to<=p.panels&&crowd.from<crowd.to&&Number.isFinite(crowd.pressure)&&crowd.pressure>=0))throw new RangeError('A crowd is a pressure >= 0 on whole panels.');
    this.crowd=crowd?{pressure:crowd.pressure,from:crowd.from,to:crowd.to}:null;
    this.crowdMass.fill(0);
    if(crowd)for(let side=0;side<2;side++)for(let j=crowd.from;j<crowd.to;j++){
      const m=crowd.pressure*p.halfWidth*(L.stationX[j+1]-L.stationX[j])/this.gravity/2;
      this.crowdMass[L.girders[side][j]]+=m;this.crowdMass[L.girders[side][j+1]]+=m;
    }
    for(let i=0;i<this.nodeCount;i++)this.invMass[i]=this.fixed[i]||this.slaved[2*i]>=0||!(this.baseMass[i]>0)?0:1/(this.baseMass[i]+this.crowdMass[i]);
  }
  /** Lateral load on the deck, N/m along +z, from the next step on (half on each girder). */
  setWind(q:number):void {
    if(!Number.isFinite(q))throw new RangeError('The wind load must be finite.');
    const L=this.statics.layout,p=L.params;this.wind=q;this.windForce.fill(0);
    for(let side=0;side<2;side++)for(let j=0;j<p.panels;j++){const f=q/2*(L.stationX[j+1]-L.stationX[j])/2;this.windForce[3*L.girders[side][j]+2]+=f;this.windForce[3*L.girders[side][j+1]+2]+=f;}
  }
  /** Cut a hanger (or any strand): from the next step on it carries nothing. Returns false if it had already failed. */
  failHanger(segment:number):boolean {
    if(this.statics.layout.segments[segment]?.kind!=='hanger')throw new RangeError('Not a hanger segment.');
    const b=this.segmentBar[segment];if(this.barBroken[b])return false;
    this.barBroken[b]=1;this.failed.push(segment);
    this.events.push({time:this.out.time,kind:'cut',index:segment,message:`Hanger ${this.label(segment)} cut`});
    return true;
  }
  isFailed(segment:number):boolean {return this.barBroken[this.segmentBar[segment]]===1;}
  /** Has strand segment i ruptured or been cut? */
  segmentBroken(segment:number):boolean {return this.barBroken[this.segmentBar[segment]]===1;}
  /** Has the steel bar of layout element i ruptured? */
  elementBroken(element:number):boolean {const b=this.elementBar[element];return b>=0&&this.barBroken[b]===1;}
  label(segment:number):string {const s=this.statics.layout.segments[segment];return `${s.side===0?'U':'D'}${s.station}`;}
  /** Current position of a frame node. */
  nodePosition(index:number,out:[number,number,number]=[0,0,0]):[number,number,number] {out[0]=this.x[3*index];out[1]=this.x[3*index+1];out[2]=this.x[3*index+2];return out;}
  /** Current position of one end of a segment (0: a, 1: b). */
  endPosition(segment:number,which:0|1,out:[number,number,number]=[0,0,0]):[number,number,number] {const b=this.segmentBar[segment];return this.nodePosition(which?this.barB[b]:this.barA[b],out);}

  step():void {this.integrate();this.out.tick++;this.out.time=this.out.tick*this.dt;this.measure();}
  private updateSlaved():void {
    const x=this.x,v=this.v;
    for(let i=0;i<this.frameNodes;i++){const a=this.slaved[2*i];if(a<0)continue;const b=this.slaved[2*i+1];for(let k=0;k<3;k++){x[3*i+k]=(x[3*a+k]+x[3*b+k])/2;v[3*i+k]=(v[3*a+k]+v[3*b+k])/2;}}
  }
  private integrate():void {
    const h=this.h;
    for(let s=0;s<this.substeps;s++){
      this.forces();
      const x=this.x,v=this.v,f=this.force,inv=this.invMass,decay=Math.max(0,1-this.alpha*h);
      for(let i=0;i<this.nodeCount;i++){
        const w=inv[i];if(w===0){v[3*i]=v[3*i+1]=v[3*i+2]=0;continue;}
        for(let k=0;k<3;k++){const j=3*i+k;v[j]=(v[j]+h*f[j]*w)*decay;x[j]+=h*v[j];}
      }
    }
    this.updateSlaved();
  }

  /** Every force on every node at the current positions and velocities; bars and hinges update their plastic state and rupture. */
  private forces():void {
    const x=this.x,v=this.v,f=this.force,g=this.gravity,h=this.h,N=this.nodeCount;
    for(let i=0;i<N;i++){const m=this.baseMass[i]+this.crowdMass[i];f[3*i]=this.windForce[3*i];f[3*i+1]=-m*g+this.windForce[3*i+1];f[3*i+2]=this.windForce[3*i+2];}
    // Bars and strands.
    const A=this.barA,Bn=this.barB;
    for(let b=0;b<this.barCount;b++){
      if(this.barBroken[b]){this.barForce[b]=0;continue;}
      const a=3*A[b],c=3*Bn[b];
      let d0=x[c]-x[a],d1=x[c+1]-x[a+1],d2=x[c+2]-x[a+2];const l=Math.hypot(d0,d1,d2);d0/=l;d1/=l;d2/=l;
      const L0=this.barL0[b],strain=(l-L0)/L0;let N0:number;
      if(this.barType[b]===BAR_STRAND){
        N0=strain>0?this.barEA[b]*strain:0;
        if(N0>this.barCapacity[b]*this.ruptureAt){this.rupture(b,N0);continue;}
      }else{
        N0=this.barEA[b]*(strain-this.barPlastic[b]);
        if(N0>this.barYieldT[b]){this.barPlastic[b]=strain-this.barYieldT[b]/this.barEA[b];N0=this.barYieldT[b];}
        else if(N0<-this.barYieldC[b]){this.barPlastic[b]=strain+this.barYieldC[b]/this.barEA[b];N0=-this.barYieldC[b];}
        if(this.barPlastic[b]>SI_COLLAPSE_RUPTURE_STRAIN){this.rupture(b,N0);continue;}
      }
      const rate=(v[c]-v[a])*d0+(v[c+1]-v[a+1])*d1+(v[c+2]-v[a+2])*d2;
      // Stiffness-proportional damping; a slack strand takes none.
      const T=N0+(this.barType[b]===BAR_STRAND&&N0===0?0:this.barDamp[b]*rate);
      this.barForce[b]=N0;
      f[a]+=T*d0;f[a+1]+=T*d1;f[a+2]+=T*d2;f[c]-=T*d0;f[c+1]-=T*d1;f[c+2]-=T*d2;
    }
    // Hinges.
    for(let k=0;k<this.hinges.length;k++){
      const hg=this.hinges[k];
      if((hg.barA>=0&&this.barBroken[hg.barA])||(hg.barB>=0&&this.barBroken[hg.barB])){this.hingeMoment[k]=0;continue;}
      const i=3*hg.i,j=3*hg.j,kk=3*hg.k,p=3*hg.p,q=3*hg.q;
      const a0=x[j]-x[i],a1=x[j+1]-x[i+1],a2=x[j+2]-x[i+2],b0=x[kk]-x[j],b1=x[kk+1]-x[j+1],b2=x[kk+2]-x[j+2];
      let n0=x[q]-x[p],n1=x[q+1]-x[p+1],n2=x[q+2]-x[p+2];const nl=Math.hypot(n0,n1,n2);n0/=nl;n1/=nl;n2/=nl;
      // The angle between the two chords projected on the plane normal to the axis: s = (a x b).n, c = a.b - (a.n)(b.n),
      // s^2 + c^2 = |a_p|^2 |b_p|^2. It is undefined when a chord turns along the axis; there the hinge fades out
      // (between 30 % and 15 % of a chord left in the plane), as the member it stands for now bends about another axis.
      const an=a0*n0+a1*n1+a2*n2,bn=b0*n0+b1*n1+b2*n2,aa=a0*a0+a1*a1+a2*a2,bb=b0*b0+b1*b1+b2*b2;
      const w0=a1*b2-a2*b1,w1=a2*b0-a0*b2,w2=a0*b1-a1*b0,s=w0*n0+w1*n1+w2*n2,c=a0*b0+a1*b1+a2*b2-an*bn,r2=s*s+c*c;
      const share=Math.min(1-an*an/aa,1-bn*bn/bb),weight=share>=.09?1:share<=.0225?0:(share-.0225)/(.09-.0225);
      // The angle is followed continuously from step to step, so that a hinge folding past half a turn does not jump.
      const raw=Math.atan2(s,c),previous=this.hingePrevious[k];let turn=raw-previous;
      turn-=2*Math.PI*Math.round(turn/(2*Math.PI));
      const phi=previous+turn-hg.rest;this.hingePrevious[k]=phi+hg.rest;
      // Elastic-perfectly plastic return mapping.
      let M=hg.stiffness*(phi-this.hingePlastic[k]);
      if(M>hg.plasticMoment){this.hingePlastic[k]=phi-hg.plasticMoment/hg.stiffness;M=hg.plasticMoment;this.yieldHinge(k);}
      else if(M<-hg.plasticMoment){this.hingePlastic[k]=phi+hg.plasticMoment/hg.stiffness;M=-hg.plasticMoment;this.yieldHinge(k);}
      this.hingeMoment[k]=M*weight;
      if(weight===0)continue;
      const T=(M+this.hingeDamp[k]*turn/h)*weight;
      // dphi = (c ds - s dc) / r2 with ds/da = b x n, ds/db = n x a, ds/dn = a x b, dc/da = b - (b.n) n, dc/db = a - (a.n) n, dc/dn = -(a.n) b - (b.n) a.
      const ga0=(c*(b1*n2-b2*n1)-s*(b0-bn*n0))/r2,ga1=(c*(b2*n0-b0*n2)-s*(b1-bn*n1))/r2,ga2=(c*(b0*n1-b1*n0)-s*(b2-bn*n2))/r2;
      const gb0=(c*(n1*a2-n2*a1)-s*(a0-an*n0))/r2,gb1=(c*(n2*a0-n0*a2)-s*(a1-an*n1))/r2,gb2=(c*(n0*a1-n1*a0)-s*(a2-an*n2))/r2;
      let gn0=(c*w0+s*(an*b0+bn*a0))/r2,gn1=(c*w1+s*(an*b1+bn*a1))/r2,gn2=(c*w2+s*(an*b2+bn*a2))/r2;
      const dot=gn0*n0+gn1*n1+gn2*n2;gn0=(gn0-dot*n0)/nl;gn1=(gn1-dot*n1)/nl;gn2=(gn2-dot*n2)/nl;
      // F = -T dphi/dx: x_i enters a with -1, x_j with a +1 and b -1, x_k with b +1; the axis through q (+) and p (-).
      f[i]+=T*ga0;f[i+1]+=T*ga1;f[i+2]+=T*ga2;
      f[j]-=T*(ga0-gb0);f[j+1]-=T*(ga1-gb1);f[j+2]-=T*(ga2-gb2);
      f[kk]-=T*gb0;f[kk+1]-=T*gb1;f[kk+2]-=T*gb2;
      f[q]-=T*gn0;f[q+1]-=T*gn1;f[q+2]-=T*gn2;f[p]+=T*gn0;f[p+1]+=T*gn1;f[p+2]+=T*gn2;
    }
    // Bearings.
    for(let b=0;b<4;b++){
      if(this.bearingBroken[b])continue;
      const n=3*this.bearingNode[b],mask=this.bearingMask[b],K=SI_COLLAPSE_BEARING.stiffness;
      const fx=mask&1?-K*(x[n]-this.bearingAnchor[3*b])-K*this.beta*v[n]:0,fy=-K*(x[n+1]-this.bearingAnchor[3*b+1])-K*this.beta*v[n+1],fz=-K*(x[n+2]-this.bearingAnchor[3*b+2])-K*this.beta*v[n+2];
      // The bearing pushes up freely (the pier); it holds down and sideways up to its anchor bolts.
      if(Math.hypot(fx,fz)>SI_COLLAPSE_BEARING.shear||-fy>SI_COLLAPSE_BEARING.uplift){
        this.bearingBroken[b]=1;
        this.events.push({time:this.out.time,kind:'bearing',index:b,message:`${b<2?'West':'East'} bearing of the ${b%2?'downstream':'upstream'} girder torn from its pier (${(Math.hypot(fx,fz)/1e3).toFixed(0)} kN sideways, ${(Math.max(0,-fy)/1e3).toFixed(0)} kN uplift)`});
        continue;
      }
      f[n]+=fx;f[n+1]+=fy;f[n+2]+=fz;
    }
    // Contact with the ground, the riverbed and the pier seats; buoyancy and drag in the river.
    const L=this.statics.layout,half=L.params.span/2,seat=SI_COLLAPSE_BEARING,mu=this.friction,omega=this.contactRate;
    for(let i=0;i<N;i++){
      if(this.invMass[i]===0)continue;
      const n=3*i,px=x[n],py=x[n+1],pz=x[n+2],m=this.baseMass[i]+this.crowdMass[i];
      let surface=this.ground?this.ground(px,pz):-Infinity;
      if(Math.abs(pz)<=seat.pierHalfDepth)for(const side of [-1,1]){
        const rel=(px-side*half)*side;
        if(rel>=-seat.seatLength&&rel<=seat.pierHalfWidth&&py>L.params.deckY-.5)surface=Math.max(surface,L.params.deckY);
      }
      const depth=surface-py;
      if(depth>0){
        const vn=v[n+1],normal=Math.max(0,m*omega*omega*depth-2*.7*m*omega*vn);
        f[n+1]+=normal;
        const vt0=v[n],vt2=v[n+2],vt=Math.hypot(vt0,vt2);
        if(vt>0){const ft=Math.min(mu*normal,m*vt/h*.5)/vt;f[n]-=ft*vt0;f[n+2]-=ft*vt2;}
      }
      const water=this.water;
      if(water&&py<water.level+.2){
        const wet=Math.min(1,(water.level+.2-py)/.4),V=this.volume[i];
        f[n+1]+=WATER_DENSITY*g*V*wet;
        const r0=v[n],r1=v[n+1],r2=v[n+2]-water.current,speed=Math.hypot(r0,r1,r2);
        if(speed>0){
          // Quadratic drag, limited so that it cannot reverse the relative velocity within a step.
          const k=Math.min(.5*WATER_DENSITY*DRAG_COEFFICIENT*this.dragArea[i]*wet*speed,.5*m/h);
          f[n]-=k*r0;f[n+1]-=k*r1;f[n+2]-=k*r2;
        }
      }
    }
  }
  private rupture(b:number,force:number):void {
    this.barBroken[b]=1;this.barForce[b]=0;
    const segment=this.barSegment[b],L=this.statics.layout;
    if(segment>=0){
      const s=L.segments[segment],kind=s.kind;
      if(kind==='hanger')this.failed.push(segment);
      const name=kind==='hanger'?`Hanger ${this.label(segment)}`:kind==='backstay'?`${s.station===0?'West':'East'} backstay of the ${s.side?'downstream':'upstream'} cable`:`Main cable ${s.side?'D':'U'}${s.station}`;
      const left=this.strandArea[segment]<1?` (${(this.strandArea[segment]*100).toFixed(0)} % of its area left)`:'';
      this.events.push({time:this.out.time,kind,index:segment,message:`${name} ruptured at ${(force/1e3).toFixed(0)} kN${left}`});
    }else{
      const e=this.barElement[b];
      this.events.push({time:this.out.time,kind:'steel',index:e,message:`${L.members[e][0].toUpperCase()}${L.members[e].slice(1)} torn apart (plastic strain ${(SI_COLLAPSE_RUPTURE_STRAIN*100).toFixed(0)} %)`});
    }
  }
  private yieldHinge(k:number):void {
    if(this.hingeYielded[k])return;this.hingeYielded[k]=1;
    const hg=this.hinges[k];
    if(hg.role===ROLE_GIRDER){
      const j=this.girderHinge.indexOf(k),station=j>>1,side=j&1;
      if(!this.events.some(e=>e.kind==='hinge'&&e.index<0))this.events.push({time:this.out.time,kind:'hinge',index:-1,message:`First plastic hinge in a girder (${side?'downstream':'upstream'}, station ${station})`});
    }else if(!this.events.some(e=>e.kind==='hinge'&&e.index===-2-hg.role))this.events.push({time:this.out.time,kind:'hinge',index:-2-hg.role,message:hg.role===ROLE_COLUMN?'A tower column yields (plastic hinge)':'A portal joint yields (plastic hinge)'});
  }

  private measure():void {
    const out=this.out,L=this.statics.layout,x=this.x,s=this.statics;
    let lowest=Infinity,inWater=0;
    for(let j=0;j<L.stationX.length;j++){
      const a=L.girders[0][j],b=L.girders[1][j];
      out.deckDeflection[j]=(x[3*a+1]-this.rest[3*a+1]+x[3*b+1]-this.rest[3*b+1])/2;
      out.deckLateral[j]=(x[3*a+2]-this.rest[3*a+2]+x[3*b+2]-this.rest[3*b+2])/2;
      for(const n of [a,b]){lowest=Math.min(lowest,x[3*n+1]);if(this.water&&x[3*n+1]<this.water.level)inWater++;}
    }
    out.lowestDeck=lowest;
    if(inWater>0&&out.deckInWater===0)this.events.push({time:out.time,kind:'water',index:0,message:'The deck reaches the river'});
    out.deckInWater=inWater;
    out.midspanDeflection=out.deckDeflection[L.midStation];
    out.maxMainTension=out.maxHangerTension=out.maxMainUtilisation=out.maxHangerUtilisation=0;let strands=0;
    L.segments.forEach((seg,i)=>{
      const b=this.segmentBar[i],T=this.barBroken[b]?0:this.barForce[b],ratio=T/s.breakingLoad(i);
      if(this.barBroken[b]&&!(seg.kind==='hanger'&&this.events.some(e=>e.kind==='cut'&&e.index===i)))strands++;
      out.tension[i]=T;out.utilisation[i]=ratio;
      if(seg.kind==='hanger'){if(T>out.maxHangerTension)out.maxHangerTension=T;if(ratio>out.maxHangerUtilisation)out.maxHangerUtilisation=ratio;}
      else{if(T>out.maxMainTension)out.maxMainTension=T;if(ratio>out.maxMainUtilisation)out.maxMainUtilisation=ratio;}
    });
    out.strandsRuptured=strands;
    const p=L.params,fy=p.girder.yieldStress;
    out.girderAt.fill(0);let girder=0,tower=0,crossbeam=0,hinges=0,steel=0;
    for(let k=0;k<this.hinges.length;k++){
      const hg=this.hinges[k];if(this.hingeYielded[k])hinges++;
      const N0=Math.max(hg.barA>=0?Math.abs(this.barForce[hg.barA]):0,hg.barB>=0?Math.abs(this.barForce[hg.barB]):0);
      const section=hg.role===ROLE_GIRDER?p.girder:hg.role===ROLE_COLUMN?p.column:p.portal;
      const ratio=N0/(fy*section.area)+Math.abs(this.hingeMoment[k])/hg.elasticMoment;
      if(hg.role===ROLE_GIRDER){girder=Math.max(girder,ratio);const at=this.girderHinge.indexOf(k);out.girderAt[at]=ratio;}else tower=Math.max(tower,ratio);
    }
    for(let b=0;b<this.barCount;b++){
      if(this.barBroken[b]&&this.barType[b]!==BAR_STRAND)steel++;
      const e=this.barElement[b];if(e>=0&&L.members[e]==='crossbeam')crossbeam=Math.max(crossbeam,Math.abs(this.barForce[b])/this.barYieldC[b]);
    }
    out.girderUtilisation=girder;out.towerUtilisation=tower;out.crossbeamUtilisation=crossbeam;out.plasticHinges=hinges;out.steelRuptured=steel;
    let bearings=0;for(const b of this.bearingBroken)bearings+=b;out.bearingsBroken=bearings;
    L.towers.forEach((t,ti)=>{for(let side=0;side<2;side++){const n=t.saddles[side];out.saddleShift[2*ti+side]=x[3*n]-this.rest[3*n];for(let k=0;k<3;k++)out.saddles[3*(2*ti+side)+k]=x[3*n+k]-this.rest[3*n+k];}});
    let speed=0,energy=0;
    for(let i=0;i<this.nodeCount;i++){if(this.invMass[i]===0)continue;const v2=this.v[3*i]**2+this.v[3*i+1]**2+this.v[3*i+2]**2;speed=Math.max(speed,v2);energy+=.5*(this.baseMass[i]+this.crowdMass[i])*v2;}
    out.maxSpeed=Math.sqrt(speed);out.kineticEnergy=energy;
  }
  /** Total mass of the structure (without the crowd), kg. */
  structureMass():number {let m=0;for(let i=0;i<this.nodeCount;i++)m+=this.baseMass[i];return m;}
  /** Tension in the bar of layout element i (N; compression negative). */
  elementForce(element:number):number {const b=this.elementBar[element];return b>=0?this.barForce[b]:0;}

  saveState():StateObject {
    return {x:this.x.slice(),v:this.v.slice(),crowdMass:this.crowdMass.slice(),invMass:this.invMass.slice(),windForce:this.windForce.slice(),wind:this.wind,
      crowd:this.crowd?{pressure:this.crowd.pressure,from:this.crowd.from,to:this.crowd.to}:null,
      barPlastic:this.barPlastic.slice(),barBroken:this.barBroken.slice(),barForce:this.barForce.slice(),hingePlastic:this.hingePlastic.slice(),hingeMoment:this.hingeMoment.slice(),
      hingePrevious:this.hingePrevious.slice(),hingeYielded:this.hingeYielded.slice(),bearingBroken:this.bearingBroken.slice(),failed:Int32Array.from(this.failed),
      events:this.events.map(e=>({time:e.time,kind:e.kind,index:e.index,message:e.message})),out:captureValue(this.out,'SiSuspensionCollapse.out')!};
  }
  restoreState(state:StateValue):void {
    const s=state as Record<string,StateValue>;
    const typed:[string,{length:number;constructor:unknown}][]=[['x',this.x],['v',this.v],['crowdMass',this.crowdMass],['invMass',this.invMass],['windForce',this.windForce],['barPlastic',this.barPlastic],['barBroken',this.barBroken],
      ['barForce',this.barForce],['hingePlastic',this.hingePlastic],['hingeMoment',this.hingeMoment],['hingePrevious',this.hingePrevious],['hingeYielded',this.hingeYielded],['bearingBroken',this.bearingBroken]];
    if(!s||typeof s!=='object'||!typed.every(([key,live])=>{const v=s[key] as {length?:number;constructor?:unknown}|undefined;return !!v&&v.constructor===live.constructor&&v.length===live.length;})||!(s.failed instanceof Int32Array)||!Array.isArray(s.events)||typeof s.wind!=='number')
      throw checkpointError('SiSuspensionCollapse: the checkpoint is not the state of this bridge.');
    for(const [key,live] of typed)(live as unknown as Float64Array).set(s[key] as Float64Array);
    this.wind=s.wind as number;const crowd=s.crowd as {pressure:number;from:number;to:number}|null;this.crowd=crowd?{...crowd}:null;
    this.failed.length=0;this.failed.push(...(s.failed as Int32Array));
    this.events.length=0;for(const e of s.events as unknown as SiCollapseEvent[])this.events.push({time:e.time,kind:e.kind,index:e.index,message:e.message});
    restoreValue(this.out,s.out,'SiSuspensionCollapse.out');
  }
}

/** Remaining strand areas for a corrosion case: `remaining` on the segments `select` picks, 1 elsewhere. */
export function strandAreas(statics:SiSuspensionStatics,select:(segment:{kind:string;side:0|1;station:number},index:number)=>boolean,remaining:number):Float64Array {
  return Float64Array.from(statics.layout.segments,(s,i)=>select(s,i)?remaining:1);
}
