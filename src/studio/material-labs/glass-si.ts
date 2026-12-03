// Glass impact lab in SI units: a Kirchhoff plate (src/engine/plate.ts) on six elastic clamp pads, struck by a rigid
// pendulum. The pane cracks along the facets of a crack network (glass-cracks.ts, a Voronoi tessellation graded round the
// impact): a facet opens where the surface stress normal to it reaches the glass's strength, and a crack runs on, at up to
// the terminal crack speed, while the stress intensity at its tip reaches the fracture toughness. Pieces no clamp holds
// become Box3D rigid bodies. See docs/GLASS_CONTACT.md and docs/STUDIO_MATERIAL_LABS.md.
import {PlateBody} from '../../engine/plate';
import {materialProperty,contactPair} from '../../engine/materials';
import {GLASS_RIG,glassBobPosition,glassBobTangent} from './glass-rig';
import {LabModel,DT,type V3} from './lab-model';
import {GlassFragmentWorld,eulerQuaternion,tilePrism,boxPrism,prismOverlap,nearestOnTile,widenOutline,padColliders,HELD_MARGIN,FRAGMENT_MARGIN,type FragmentRelease} from './glass-fragments';
import {CrackTessellation,CrackNetwork,CRACK_CELLS} from './glass-cracks';
import type {NativeWorldPool} from '../../engine/native-world';
import type {LabSettings} from './catalog';

const G=9.81;
/** Grid of the plate: 0.1 m cells over the 2.6 m x 2.0 m pane. It carries the mechanics; the cracks run on the crack network. */
export const GLASS_CELLS:[number,number]=[26,20];
/** Refinement around the impact: the 0.1 m cells within `half` of the point the bob strikes (the pane's mid-height, at the
 * impact x) are split `factor` times in each direction, through the whole pane along both grid lines (a graded tensor grid,
 * PlateBody `lines`). */
export interface GlassRefinement {factor:number;half:number}
/** The Studio's finer crack grid (`?studio=glass&cracks=fine`): 0.05 m cells within 0.3 m of the impact. */
export const GLASS_REFINEMENT:GlassRefinement={factor:2,half:.3};
/** Node lines of the lab's grid: 0.1 m, split `factor` times within `half` of (x, y) (pane coordinates from its corner). */
export function glassLines(refine:GlassRefinement,x:number,y:number):{x:number[];y:number[]} {
  const line=(cells:number,size:number,at:number)=>{
    const h=size/cells,out=[0];
    for(let i=0;i<cells;i++){const a=i*h,b=(i+1)*h,split=b>at-refine.half+1e-9&&a<at+refine.half-1e-9?refine.factor:1;for(let k=1;k<=split;k++)out.push(k===split?b:a+(b-a)*k/split);}
    out[out.length-1]=size;return out;
  };
  return {x:line(GLASS_CELLS[0],GLASS_RIG.panelWidth,x),y:line(GLASS_CELLS[1],GLASS_RIG.panelHeight,y)};
}
/** On the refined grid the bending terms of cells narrower than this are implicit (PlateBody `implicitCells`): the 0.05 m cells
 * no longer set the time step, which stays that of the 0.1 m cells. */
export const IMPLICIT_CELLS=.075;
/** Nominal PVB interlayer of a laminate, m (Stratobel xx.2, AGC sheet). */
export const PVB_THICKNESS=.76e-3;
/** Wired glass: a square steel wire mesh of 1/2 inch (12.7 mm), as AGC's wired patterned glass sheet states ("The
 * dimensions of each wire mesh element is 1/2" x 1/2"", AGC InfoSheet 2023 Wired); EN 572-6 is summarised as 12.5 or 25 mm
 * meshes (not opened). Wire diameter 0.46 mm: no opened source gives it (unverified). */
export const WIRE={diameter:.46e-3,pitch:12.7e-3};
/** Speed of the fragmentation front in thermally toughened soda-lime glass, m/s: 1466 m/s within 1 %, measured with
 * high-speed cameras by Nielsen, Olesen and Stang, "The fracture process of tempered soda-lime-silica glass", Exp. Mech.
 * 49 (2009) 855-870, as stated on DTU's tempered-glass research page (the paper itself was not opened). */
export const DICING_SPEED=1466;
/** Fragments in a 50 mm x 50 mm square per MPa of surface compression, thin toughened glass: 0.8 to 1.2 (Efferz et al. 2024, Glass Struct. Eng.). */
export const FRAGMENTS_PER_MPA=1;
/** Largest speed of a crack tip, m/s. The terminal crack velocity of soda-lime-silicate window glass is about 1500 m/s
 * (a fractography review, J. Fail. Anal. Prev. 2011, doi 10.1007/s11668-011-9432-5, as quoted by a search; the paper was not
 * opened); the lab takes the measured speed of toughened glass's fragmentation front (DICING_SPEED), which is crack growth at
 * that terminal speed. */
export const CRACK_SPEED=DICING_SPEED;
/** A running crack branches when its stress intensity reaches this many times the toughness: dynamic fracture of soda-lime
 * glass bifurcated "when the effective stress intensity factor reached twice its value at initiation" (an Auburn University
 * dissertation, etd.auburn.edu handle 10415/8444, as quoted by a search; not opened: unverified). */
export const CRACK_BRANCHING=2;
/** A crack of one cell's length (CRACK_CELLS.minCell, l) starting at the edge of a hole in a bent plate: its stress
 * intensity is that of an edge crack, 1.12, in the hole's concentrated stress, k_t sigma, so K = F 1.12 k_t sigma sqrt(pi l),
 * the K of a crack of length (1.12 k_t)^2 l in the plain stress, m. k_t = (5 + 3 nu) / (3 + nu) = 1.77 is the stress
 * concentration at a circular hole in a plate under bending (classical plate theory; quoted from memory, not from an opened
 * source: unverified). The short-crack form (not the hole's radius) keeps it from growing with the hole. */
export const NOTCH=(1.12*(5+3*.23)/(3+.23))**2*CRACK_CELLS.minCell;
/** How long after the latest break the plate keeps the short steps of running cracks, s. */
const RUNNING=1e-3;
/** Rubber of the clamp pads (natural rubber, library) and their geometry from the rig: 24 mm thick, 210 mm tall, 55 mm over the pane edge. */
const PAD={thickness:.024,height:.21,overlap:.055};
/** Heights of the pads' centres, m (on both edges, x = +-1.32 m). */
const PAD_Y=[1.6,2.45,3.3];
/** A fragment whose collision hulls overlap a clamp's (pad or held glass) by more than this at release starts inside it, m (a
 * rounding tolerance): it collides with the clamps only once clear of them. A shard released along a crack does, through the
 * outline margins. */
export const CLAMP_TOUCH=1e-6;
/** Mass damping of the plate, 1/s: about 0.6% of critical at the first mode of the 8 mm pane. Assumed, not measured (unverified). */
export const PLATE_DAMPING=.6;

export interface GlassSpec {
  name:string;library:string;youngModulus:number;poissonRatio:number;density:number;
  /** Surface tensile strength in bending, Pa, and residual surface compression, Pa. */
  strength:number;prestress:number;
  /** Fracture toughness K_Ic, Pa m^0.5: a crack runs where the stress intensity at its tip reaches it. */
  toughness:number;
  /** Membrane E t of a layer that bridges cracks, N/m, and its extra mass per area. */
  tie:number;addedArealMass:number;dicing:boolean;notes:string;
}
/** SI properties of each Studio glass profile, from src/engine/materials.ts. */
export function glassSpec(material:string):GlassSpec {
  const p=(id:string,k:Parameters<typeof materialProperty>[1])=>materialProperty(id,k);
  // The library gives K_Ic for soda-lime glass only; borosilicate and PMMA take it too (unverified for them).
  const toughness=p('soda-lime-glass','fractureToughness');
  const soda=(name:string,notes:string,extra:Partial<GlassSpec>={}):GlassSpec=>({name,library:'soda-lime-glass',youngModulus:p('soda-lime-glass','youngModulus'),poissonRatio:p('soda-lime-glass','poissonRatio'),density:p('soda-lime-glass','density'),strength:p('soda-lime-glass','flexuralStrength'),prestress:0,toughness,tie:0,addedArealMass:0,dicing:false,notes,...extra});
  switch(material){
    case 'tempered':return soda('Thermally toughened soda-lime','Surface compression = toughened minus annealed flexural strength of the same sheet; dicing front after the first crack.',{library:'soda-lime-glass-toughened',prestress:p('soda-lime-glass-toughened','flexuralStrength')-p('soda-lime-glass','flexuralStrength'),dicing:true});
    case 'laminated':return soda('Laminated annealed soda-lime with 0.76 mm PVB','Plies bend as one section before breaking; after it the PVB membrane bridges every crack.',{tie:p('pvb-interlayer','youngModulus')*PVB_THICKNESS,addedArealMass:p('pvb-interlayer','density')*PVB_THICKNESS});
    case 'wired':return soda('Annealed soda-lime with a steel wire mesh','The wire mesh bridges cracks as a membrane; mesh geometry unverified.',{tie:p('structural-steel-s235','youngModulus')*Math.PI*WIRE.diameter**2/4/WIRE.pitch});
    case 'borosilicate':return {name:'Borosilicate (BOROFLOAT 33)',library:'borosilicate-glass',youngModulus:p('borosilicate-glass','youngModulus'),poissonRatio:p('borosilicate-glass','poissonRatio'),density:p('borosilicate-glass','density'),strength:p('borosilicate-glass','flexuralStrength'),prestress:0,toughness,tie:0,addedArealMass:0,dicing:false,notes:'Datasheet bending strength 25 MPa.'};
    case 'acrylic':return {name:'Cast acrylic (PMMA)',library:'pmma',youngModulus:p('pmma','youngModulus'),poissonRatio:p('pmma','poissonRatio'),density:p('pmma','density'),strength:p('pmma','flexuralStrength'),prestress:0,toughness,tie:0,addedArealMass:0,dicing:false,notes:'Short-term modulus at 23 °C; treated as brittle at its flexural strength.'};
    case 'frosted':return soda('Annealed soda-lime, frosted','The surface finish is drawn only: its effect on strength is not modelled.');
    case 'tinted':return soda('Annealed soda-lime, bronze tint','Tint does not change the mechanics.');
    default:return soda('Annealed soda-lime','Flexural strength of annealed sheet, 41 MPa.');
  }
}


/** A piece of glass cut loose: the cells of the crack network it holds, the plate nodes that lay in them, and its rigid state. */
interface RigidFragment {reach:number;cells:Uint32Array;nodes:Uint32Array;mass:number;x:V3;v:V3;q:[number,number,number,number];w:V3;
  /** Principal-axis approximation (the diagonal) for the fallback stepping, and the full tensor [Ixx, Iyy, Izz, Ixy, Ixz, Iyz]. */
  inertia:V3;tensor:[number,number,number,number,number,number];
  /** Plate's angular momentum about the centre at release (N m s). */
  momentum:V3;
  /** Per cell: its centroid relative to the centre (3 numbers); its outline relative to the centre (3 per corner); every corner. */
  offsets:Float64Array;outlines:Float64Array[];corners:Float64Array;resting:number;
  /** Index of its body in the Box3D fragment world, or -1 (the fragment is stepped here, without contacts between pieces). */
  body:number;}
const rotate=(q:number[],x:number,y:number,z:number,out:number[]|Float64Array,o=0)=>{
  const [qx,qy,qz,qw]=q,tx=2*(qy*z-qz*y),ty=2*(qz*x-qx*z),tz=2*(qx*y-qy*x);
  out[o]=x+qw*tx+qy*tz-qz*ty;out[o+1]=y+qw*ty+qz*tx-qx*tz;out[o+2]=z+qw*tz+qx*ty-qy*tx;
};
const euler=(q:number[],out:Float32Array,o:number)=>{
  // XYZ Euler angles of a unit quaternion (three.js order).
  const [x,y,z,w]=q,m11=1-2*(y*y+z*z),m12=2*(x*y-z*w),m13=2*(x*z+y*w),m22=1-2*(x*x+z*z),m23=2*(y*z-x*w),m33=1-2*(x*x+y*y),m32=2*(y*z+x*w);
  const b=Math.asin(Math.max(-1,Math.min(1,m13)));out[o+1]=b;
  if(Math.abs(m13)<.9999999){out[o]=Math.atan2(-m23,m33);out[o+2]=Math.atan2(-m12,m11);}else{out[o]=Math.atan2(m32,m22);out[o+2]=0;}
};

/** World inverse inertia of a fragment applied to a vector (the fallback stepping takes the plate axes as principal axes). */
function inverseInertia(f:RigidFragment,x:number,y:number,z:number,out:number[]):void {
  const [qx,qy,qz,qw]=f.q,b=[0,0,0];rotate([-qx,-qy,-qz,qw],x,y,z,b);rotate(f.q,b[0]/f.inertia[0],b[1]/f.inertia[1],b[2]/f.inertia[2],out);
}
const scratch=[0,0,0];
/** 1 / m + n . ((I^-1 (r x n)) x r): the inverse effective mass at arm r along unit n. */
function effectiveMass(f:RigidFragment,r:number[],nx:number,ny:number,nz:number):number {
  inverseInertia(f,r[1]*nz-r[2]*ny,r[2]*nx-r[0]*nz,r[0]*ny-r[1]*nx,scratch);const [a,b,c]=scratch;
  return 1/f.mass+nx*(b*r[2]-c*r[1])+ny*(c*r[0]-a*r[2])+nz*(a*r[1]-b*r[0]);
}
function impulse(f:RigidFragment,r:number[],jx:number,jy:number,jz:number):void {
  f.v[0]+=jx/f.mass;f.v[1]+=jy/f.mass;f.v[2]+=jz/f.mass;
  inverseInertia(f,r[1]*jz-r[2]*jy,r[2]*jx-r[0]*jz,r[0]*jy-r[1]*jx,scratch);f.w[0]+=scratch[0];f.w[1]+=scratch[1];f.w[2]+=scratch[2];
}

/** x = A^-1 b for a symmetric 3 x 3 matrix [a00, a11, a22, a01, a02, a12] (Cramer's rule). */
function solve3(a:number[],b:number[]):[number,number,number] {
  const [m00,m11,m22,m01,m02,m12]=a,c00=m11*m22-m12*m12,c01=m02*m12-m01*m22,c02=m01*m12-m02*m11,det=m00*c00+m01*c01+m02*c02;
  const c11=m00*m22-m02*m02,c12=m01*m02-m00*m12,c22=m00*m11-m01*m01;
  return [(c00*b[0]+c01*b[1]+c02*b[2])/det,(c01*b[0]+c11*b[1]+c12*b[2])/det,(c02*b[0]+c12*b[1]+c22*b[2])/det];
}
/** True when segments ab and cd cross or touch (not when they are collinear). */
function segmentsCross(ax:number,ay:number,bx:number,by:number,cx:number,cy:number,dx:number,dy:number):boolean {
  const o=(px:number,py:number,qx:number,qy:number,rx:number,ry:number)=>(qx-px)*(ry-py)-(qy-py)*(rx-px);
  const d1=o(cx,cy,dx,dy,ax,ay),d2=o(cx,cy,dx,dy,bx,by),d3=o(ax,ay,bx,by,cx,cy),d4=o(ax,ay,bx,by,dx,dy);
  if(d1===0&&d2===0)return false;return d1*d2<=0&&d3*d4<=0;
}
/** Area of a convex polygon (x, y pairs) clipped to the rectangle [x0, x1] x [y0, y1], m^2. */
function clippedArea(poly:Float64Array,x0:number,x1:number,y0:number,y1:number):number {
  let xs:number[]=[],ys:number[]=[];for(let k=0;k<poly.length;k+=2){xs.push(poly[k]);ys.push(poly[k+1]);}
  for(const [ax,ay,s] of [[1,0,-x0],[-1,0,x1],[0,1,-y0],[0,-1,y1]] as const){
    const ox:number[]=[],oy:number[]=[],f=(k:number)=>ax*xs[k]+ay*ys[k]+s;
    for(let k=0;k<xs.length;k++){const q=(k+1)%xs.length,a=f(k),b=f(q);if(a>=0){ox.push(xs[k]);oy.push(ys[k]);}if((a>=0)!==(b>=0)){const t=a/(a-b);ox.push(xs[k]+t*(xs[q]-xs[k]));oy.push(ys[k]+t*(ys[q]-ys[k]));}}
    xs=ox;ys=oy;if(xs.length<3)return 0;
  }
  let A=0;for(let k=0;k<xs.length;k++){const q=(k+1)%xs.length;A+=xs[k]*ys[q]-xs[q]*ys[k];}return A/2;
}
/** Interleaves the bits of two 16-bit numbers (a Morton code), to sort cells along a space-filling curve. */
function morton(x:number,y:number):number {let m=0;for(let b=0;b<16;b++){m+=((x>>b)&1)*2**(2*b)+((y>>b)&1)*2**(2*b+1);}return m;}

/** The pendulum is one rotation about the pivot (inertia m (L^2 + offset^2 + 2/5 R^2), a solid bob). It touches the
 * plate's nodes through penalty springs on the sphere surface; the springs enter the plate's stability limit. The pane is
 * drawn, cracked and released as the cells of a crack network (glass-cracks.ts); the plate's grid only carries the mechanics. */
export class GlassModel extends LabModel {
  readonly spec:GlassSpec;readonly plate:PlateBody;readonly thickness:number;
  readonly impactX:number;readonly panelWidth=GLASS_RIG.panelWidth;readonly panelHeight=GLASS_RIG.panelHeight;readonly panelCenterY=GLASS_RIG.panelCenterY;
  readonly pendulumMass:number;readonly pendulumInertia:number;readonly impactEnergy:number;
  readonly contactStiffness:Float64Array;readonly supportNodes:Uint32Array;
  /** The crack network: its cells are the drawn pieces (`pieces[c]` is cell c), its facets the possible cracks. */
  readonly mesh:CrackTessellation;readonly cracks:CrackNetwork;
  /** The cell each plate node lies in; 1 for cells that have left the plate; 1 for cells a clamp pad presses. */
  readonly cellOfNode:Int32Array;readonly gone:Uint8Array;readonly clamped:Uint8Array;
  /** Deflection (m), velocity (m/s) and slopes of each cell still in the plate, from the plate's nodes around its centroid. */
  readonly cellW:Float64Array;readonly cellV:Float64Array;readonly cellGx:Float64Array;readonly cellGy:Float64Array;
  angle:number;speed=0;
  peakForce=0;peakStress=0;force=0;throwDistance=0;retained=1;fragments:RigidFragment[]=[];fragmentCount=1;substeps=0;
  /** Cells let go because the plate holds none of their nodes in bending (a ligament narrower than its grid). */
  ligaments=0;
  /** Plate nodes taken out of the plate because nothing in it held them while their cell stays pressed by a pad. */
  strays=0;
  /** The Box3D world of the released fragments (`options.fragments`), or null: fragments fall on their own (no contact
   * between them or with the frame). */
  readonly rigid:GlassFragmentWorld|null;
  /** Largest relative difference at release, over every fragment so far, between the plate's linear (angular) momentum and
   * that of the Box3D body as Box3D holds it (float32). */
  releaseError={linear:0,angular:0};
  /** True until the bob first touches the pane. */
  private still=true;
  /** With the Box3D world: the generalized impulse the fragments gave the pendulum (N m s), summed with its sign and in absolute
   * value, and the largest angular momentum of the pendulum about its pivot (I |speed|, N m s), to judge its size. */
  bobImpulse={net:0,total:0,largest:0};
  /** Fragments handed off in this tick, waiting for their Box3D bodies (made once every piece of the tick has left the plate). */
  private pending:RigidFragment[]=[];
  /** Held cells that followed the plate in the last tick (cells near a fragment). */
  private near=new Uint8Array(0);private nearNext=new Uint8Array(0);
  /** Fragments moved out of the bob at release (their flat tiles cut the sphere where the bob pressed the glass) and the
   * largest such move, m; fragments released inside a clamp. */
  releaseShift={count:0,largest:0};startedInClamp=0;
  private friction:number;private touching:number[]=[];private cracked=false;
  /** Per cell: the 4 grid nodes around its centroid and their bilinear weights, and per node the facets the line from the
   * centroid to it crosses (a broken one cuts the node off). Per facet: the 4 nodes around its midpoint and weights; the plate
   * bonds it crosses. */
  private cellNodes:Int32Array;private cellWeights:Float64Array;private cellBlock:Int32Array[];
  private facetNodes:Int32Array;private facetWeights:Float64Array;private facetBonds:Int32Array[];
  /** Plate step while cracks run: the smallest cell spacing over the crack speed, s. */
  private readonly crackStep:number;
  /** 1 for plate nodes on a crack's flank (a bond of theirs is broken). */
  private flank:Uint8Array;
  private moments:Float64Array;private membrane:Float64Array;private largestCell=0;
  /** `refine`: a finer grid around the impact (GlassRefinement); default none. */
  readonly refine:GlassRefinement|null;
  /** `cells`: the plate's grid (default GLASS_CELLS, 0.1 m). `membrane: false`: the linear Kirchhoff plate of the first version.
   * `fragments`: a loaded Box3D pool; released fragments then become rigid bodies of a Box3D world that collide with each
   * other, the frame, the tray and the floor (glass-fragments.ts). Without it they fall on their own, as before. */
  constructor(p:Partial<LabSettings>={},options:{cells?:[number,number];membrane?:boolean;refine?:GlassRefinement;fragments?:NativeWorldPool}={}){
    super('glass',p);const s=this.settings;this.spec=glassSpec(this.material.id);this.thickness=s.size/1000;this.impactX=s.fill/100;
    const r=GLASS_RIG,spec=this.spec;this.refine=options.refine??null;
    if(this.refine&&options.cells)throw new Error('A refined glass grid takes no cells.');
    const lines=this.refine?glassLines(this.refine,this.impactX+r.panelWidth/2,r.panelHeight/2):undefined;
    const cells:[number,number]=lines?[lines.x.length-1,lines.y.length-1]:options.cells??GLASS_CELLS;
    // The plate breaks no bond by itself: the crack network decides where it cracks (crack()).
    this.plate=new PlateBody({size:[r.panelWidth,r.panelHeight],cells,membrane:options.membrane??true,thickness:this.thickness,origin:[-r.panelWidth/2,r.panelCenterY-r.panelHeight/2],
      ...(lines?{lines,implicitCells:IMPLICIT_CELLS}:{}),material:{youngModulus:spec.youngModulus,poissonRatio:spec.poissonRatio,density:spec.density},addedArealMass:spec.addedArealMass,massDamping:PLATE_DAMPING,
      fracture:{strength:spec.strength,prestress:spec.prestress,tie:spec.tie,bonds:false}});
    const plate=this.plate,pads:number[]=[];
    // Rubber pads on both faces at x = +-1.32 m, y = 1.6, 2.45, 3.3 m: two springs E A / t in parallel per pad, shared by the nodes under it.
    const padStiffness=2*materialProperty('natural-rubber','youngModulus')*PAD.overlap*PAD.height/PAD.thickness*s.damping;
    for(const sx of [-1,1])for(const y of PAD_Y){
      const nodes=plate.selectNodes((x,yy)=>sx*x>=r.panelWidth/2-PAD.overlap-1e-9&&Math.abs(yy-y)<=PAD.height/2+1e-9);
      plate.addSupport(nodes,padStiffness/nodes.length);pads.push(...nodes);
      // The pads also resist rotation of the clamped strip: two rubber faces as a Winkler bed, k = 2 E H b^3 / (12 t) per pad,
      // as a spring on the slope between each clamped node and its inner neighbour.
      const rotation=2*materialProperty('natural-rubber','youngModulus')*PAD.height*PAD.overlap**3/(12*PAD.thickness)*s.damping;
      for(const n of nodes){const d=Math.abs(plate.x(n)-plate.x(n-sx));plate.addCoupling(n,n-sx,rotation/(lines?d*d:plate.hx*plate.hx)/nodes.length);}
    }
    this.supportNodes=Uint32Array.from(pads);
    // Contact springs a quarter as stiff as the stiffest bending row, so they cost a quarter more steps while the bob is near
    // (`reach`: they enter the stability limit only at the nodes the bob can touch within the tick).
    // The stiffest row counts a bridging layer as a string at full stiffness, 8 E t per node (the plate's stability bound
    // before 2026-11-17, which now uses the layer's tangent), so that the contact is as stiff as it was.
    plate.stableTimeStep();let most=0;const layer=spec.tie>0?8*spec.tie*Math.max(plate.hy/plate.hx,plate.hx/plate.hy):0;
    for(let n=0;n<plate.nodeCount;n++)if(plate.active[n]&&!plate.fixed[n])most=Math.max(most,(layer>0?plate.bendRow[n]+layer:plate.bendRow[n])/plate.mass[n]);
    const bare=most>0?2/Math.sqrt(most):Infinity;this.contactStiffness=new Float64Array(plate.nodeCount);
    if(!lines)for(let n=0;n<plate.nodeCount;n++){this.contactStiffness[n]=.25*plate.mass[n]*(2/bare)**2;}
    else{
      // A refined grid keeps the contact of the 0.1 m grid per unit area (N/m per m^2), so the bob meets the same stiffness
      // whatever the cells under it: that of the plain lab model with the same glass.
      const plain=new GlassModel(this.settings,{membrane:options.membrane}),k=plain.contactStiffness,interior=plain.plate.node(5,5),perArea=k[interior]/plain.plate.area[interior];plain.dispose?.();
      for(let n=0;n<plate.nodeCount;n++)this.contactStiffness[n]=perArea*plate.area[n];
    }
    this.pendulumMass=s.load;const R=r.bobRadius;this.pendulumInertia=s.load*(r.pendulumLength**2+r.bobOffsetZ**2+.4*R*R);
    this.angle=Math.acos(1-s.rate/Math.hypot(r.pendulumLength,r.bobOffsetZ))-Math.atan2(r.bobOffsetZ,r.pendulumLength);
    this.impactEnergy=s.load*G*s.rate;
    // The library has no glass-on-steel friction; fragments slide with glass-on-glass kinetic friction.
    this.friction=contactPair('soda-lime-glass','soda-lime-glass').kineticFriction??0;
    // The crack network: Voronoi cells round the impact (the pane's mid-height at the impact x), seeded by the specimen seed.
    const x0=-r.panelWidth/2,y0=r.panelCenterY-r.panelHeight/2,nu=spec.poissonRatio;
    const mesh=this.mesh=new CrackTessellation({width:r.panelWidth,height:r.panelHeight,origin:[x0,y0],impact:[this.impactX,r.panelCenterY],seed:s.seed,
      // On the refined grid the cells near the impact shrink with the plate's cells (they should not be finer than the mechanics).
      ...(this.refine?{cells:{minCell:CRACK_CELLS.minCell/this.refine.factor}}:{})});
    this.cracks=new CrackNetwork(mesh,{strength:spec.strength,prestress:spec.prestress,toughness:spec.toughness,bendingFactor:(1+nu)/(3+nu),speed:CRACK_SPEED,branch:CRACK_BRANCHING,dicingSpeed:spec.dicing?DICING_SPEED:0,shield:this.refine?CRACK_CELLS.minCell/this.refine.factor:CRACK_CELLS.minCell});
    const C=mesh.cellCount,F=mesh.facetCount;this.crackStep=(this.refine?CRACK_CELLS.minCell/this.refine.factor:CRACK_CELLS.minCell)/CRACK_SPEED;
    this.gone=new Uint8Array(C);this.clamped=new Uint8Array(C);this.cellW=new Float64Array(C);this.cellV=new Float64Array(C);this.cellGx=new Float64Array(C);this.cellGy=new Float64Array(C);
    this.allocate(C);
    for(let c=0;c<C;c++){
      const poly=mesh.polygons[c],cx=mesh.cx[c],cy=mesh.cy[c],vertices:V3[]=[];
      for(let k=0;k<poly.length;k+=2)vertices.push([poly[k]-cx,poly[k+1]-cy,0]);
      const radius=Math.max(...vertices.map(v=>Math.hypot(v[0],v[1])));this.largestCell=Math.max(this.largestCell,radius);
      this.pieces.push({center:[cx,cy,0],vertices,radius});this.frame.positions.set([cx,cy,0],3*c);
      // A cell is clamped when a pad presses part of it.
      for(const sx of [-1,1])for(const y of PAD_Y){const a=sx<0?x0:-x0-PAD.overlap,b=sx<0?x0+PAD.overlap:-x0;if(clippedArea(poly,a,b,y-PAD.height/2,y+PAD.height/2)>1e-6)this.clamped[c]=1;}
    }
    // Where each node, cell centroid and facet midpoint lies in the plate's grid.
    const below=(lines:Float64Array,v:number)=>{let lo=0,hi=lines.length-2;if(v<=lines[0])return 0;while(lo<hi){const m=(lo+hi+1)>>1;if(lines[m]<=v)lo=m;else hi=m-1;}return lo;};
    const locate=(x:number,y:number,nodes:Int32Array,weights:Float64Array,at:number)=>{
      const i=below(plate.xs,x-x0),j=below(plate.ys,y-y0),t=Math.max(0,Math.min(1,(x-x0-plate.xs[i])/plate.dx[i])),u=Math.max(0,Math.min(1,(y-y0-plate.ys[j])/plate.dy[j])),n=j*plate.nx+i;
      nodes[at]=n;nodes[at+1]=n+1;nodes[at+2]=n+plate.nx;nodes[at+3]=n+plate.nx+1;weights[at]=(1-t)*(1-u);weights[at+1]=t*(1-u);weights[at+2]=(1-t)*u;weights[at+3]=t*u;
    };
    this.cellOfNode=new Int32Array(plate.nodeCount);for(let n=0;n<plate.nodeCount;n++)this.cellOfNode[n]=mesh.cellAt(plate.x(n),plate.y(n));
    this.cellNodes=new Int32Array(4*C);this.cellWeights=new Float64Array(4*C);this.cellBlock=[];
    for(let c=0;c<C;c++){
      const cx=mesh.cx[c],cy=mesh.cy[c];locate(cx,cy,this.cellNodes,this.cellWeights,4*c);
      const near=new Set<number>();mesh.cellsNear(cx,cy,.5,k=>{for(const f of mesh.edgeFacet[k])if(f>=0)near.add(f);});
      for(let k=0;k<4;k++){
        const n=this.cellNodes[4*c+k],nx=plate.x(n),ny=plate.y(n),list:number[]=[];
        for(const f of near){const P=mesh.facetPoints;if(segmentsCross(cx,cy,nx,ny,P[4*f],P[4*f+1],P[4*f+2],P[4*f+3]))list.push(f);}
        this.cellBlock.push(Int32Array.from(list));
      }
    }
    this.facetNodes=new Int32Array(4*F);this.facetWeights=new Float64Array(4*F);this.facetBonds=[];
    for(let f=0;f<F;f++){
      const P=mesh.facetPoints,ax=P[4*f],ay=P[4*f+1],bx=P[4*f+2],by=P[4*f+3];locate(mesh.facetMid[2*f],mesh.facetMid[2*f+1],this.facetNodes,this.facetWeights,4*f);
      const i0=below(plate.xs,Math.min(ax,bx)-x0),i1=Math.min(plate.cx,below(plate.xs,Math.max(ax,bx)-x0)+1),j0=below(plate.ys,Math.min(ay,by)-y0),j1=Math.min(plate.cy,below(plate.ys,Math.max(ay,by)-y0)+1),list:number[]=[];
      for(let j=j0;j<=j1;j++)for(let i=i0;i<=i1;i++){
        const X=x0+plate.xs[i],Y=y0+plate.ys[j];
        if(i<plate.cx&&segmentsCross(ax,ay,bx,by,X,Y,x0+plate.xs[i+1],Y))list.push(plate.bondX(i,j));
        if(j<plate.cy&&segmentsCross(ax,ay,bx,by,X,Y,X,y0+plate.ys[j+1]))list.push(plate.bondY(i,j));
      }
      this.facetBonds.push(Int32Array.from(list));
    }
    this.flank=new Uint8Array(plate.nodeCount);this.moments=new Float64Array(3*plate.nodeCount);this.membrane=new Float64Array(3*plate.nodeCount);
    this.frame.cracks=new Uint8Array(F);this.frame.actuator=this.angle;
    this.rigid=options.fragments?new GlassFragmentWorld(options.fragments,this.thickness):null;
    this.sync();
  }
  /** Frees the Box3D world of the fragments (the model can still be read, not stepped further with contacts). */
  dispose():void {this.rigid?.destroy();}
  get bob():V3 {return glassBobPosition(this.angle,this.impactX);}
  /** Kinetic energy of the pendulum, J. */
  get pendulumEnergy():number {return .5*this.pendulumInertia*this.speed*this.speed;}
  /** For each edge of cell c (corner k to k + 1), the facet of the crack network there, or -1 on the pane's edge. */
  cellEdges(c:number):Int32Array {return this.mesh.edgeFacet[c];}
  /** Contact of the bob with the plate nodes: forces into plate.force; returns the generalized force on the pendulum. */
  private contact():number {
    const plate=this.plate,c=this.bob,R=GLASS_RIG.bobRadius+this.thickness/2,t=glassBobTangent(this.angle),bobVelocity=t.map(x=>x*this.speed);let total=0;
    plate.force.fill(0);for(const n of this.touching){plate.drag[n]=0;plate.dragVelocity[n]=0;}this.touching.length=0;
    const below=(lines:Float64Array,v:number)=>{let lo=0,hi=lines.length-1;while(lo<hi){const m=(lo+hi+1)>>1;if(lines[m]<=v)lo=m;else hi=m-1;}return lo;};
    const i0=this.refine?below(plate.xs,c[0]-R-plate.origin[0]):Math.max(0,Math.floor((c[0]-R-plate.origin[0])/plate.hx)),i1=this.refine?Math.min(plate.cx,below(plate.xs,c[0]+R-plate.origin[0])+1):Math.min(plate.cx,Math.ceil((c[0]+R-plate.origin[0])/plate.hx));
    const j0=this.refine?below(plate.ys,c[1]-R-plate.origin[1]):Math.max(0,Math.floor((c[1]-R-plate.origin[1])/plate.hy)),j1=this.refine?Math.min(plate.cy,below(plate.ys,c[1]+R-plate.origin[1])+1):Math.min(plate.cy,Math.ceil((c[1]+R-plate.origin[1])/plate.hy));
    for(let j=j0;j<=j1;j++)for(let i=i0;i<=i1;i++){
      const n=j*plate.nx+i;if(!plate.active[n])continue;
      // The node moves only along z, so the contact is measured along z: the node must stay in front of the
      // sphere's surface (the bob comes from +z). A spring plus a critically damped dashpot on the closing
      // speed (an inelastic, crushing contact), never pulling. A node beside or behind the bob's centre has
      // been passed (the glass there would have been pushed aside) and is left alone.
      const r2=(plate.x(n)-c[0])**2+(plate.y(n)-c[1])**2;if(r2>=R*R)continue;
      const depth=plate.w[n]-(c[2]-Math.sqrt(R*R-r2));if(depth<=0||plate.w[n]>=c[2])continue;
      const k=this.contactStiffness[n];plate.force[n]-=k*depth;plate.drag[n]=2*Math.sqrt(k*plate.mass[n]);plate.dragVelocity[n]=bobVelocity[2];this.touching.push(n);total+=k*depth;
    }
    this.force=total;return total*t[2];
  }
  /** The nodes the bob can touch within the next dt carry their contact springs in the plate's stability limit; the others
   * none. A node can be touched when it lies under the sphere's footprint, widened by the bob's travel, and the gap along z is
   * less than twice what the bob and the fastest node can close in dt, plus 20 mm. */
  private reach(dt:number):void {
    const plate=this.plate,c=this.bob,R=GLASS_RIG.bobRadius+this.thickness/2,travel=Math.abs(this.speed)*Math.hypot(GLASS_RIG.pendulumLength,GLASS_RIG.bobOffsetZ)*dt,wide=R+travel+.01;
    let fastest=0;for(let n=0;n<plate.nodeCount;n++)if(plate.active[n])fastest=Math.max(fastest,Math.abs(plate.v[n]));
    const gap=2*dt*(Math.abs(this.speed)*Math.hypot(GLASS_RIG.pendulumLength,GLASS_RIG.bobOffsetZ)+fastest)+.02,extra=plate.extraStiffness;let changed=false;
    for(let n=0;n<plate.nodeCount;n++){
      const dx=plate.x(n)-c[0],dy=plate.y(n)-c[1],near=plate.active[n]&&dx*dx+dy*dy<wide*wide&&c[2]-R-plate.w[n]<gap,k=near?this.contactStiffness[n]:0;
      if(extra[n]!==k){extra[n]=k;changed=true;}
    }
    if(changed)plate.setExtraStiffness([],0);
  }
  step(dt=DT):void {
    if(!Number.isFinite(dt)||dt<=0||dt>.25)throw new Error('Glass step must be in (0, 0.25] seconds');
    // Equal sub-steps: symplectic Euler gains energy when its step length changes from one step to the next,
    // so the step is set once per tick and only shortened (for the rest of the tick) when a crack lowers the limit.
    const plate=this.plate,start=this.frame.time,angle0=this.angle;this.reach(dt);let left=dt,h=dt/Math.ceil(dt/this.stepLimit());
    while(left>1e-12){
      if(h>this.stepLimit())h=left/Math.ceil(left/this.stepLimit());
      h=Math.min(h,left);
      const tangent=glassBobTangent(this.angle);
      // Gravity on the bob: potential m g y(angle), so the generalized force is -m g dy/dangle.
      const spring=this.contact(),tangentZ=glassBobTangent(this.angle)[2];
      // Until the bob first touches it the pane is exactly at rest (no load reaches w): its step would change nothing but its clock.
      if(this.still&&!this.touching.length)plate.time+=h;
      else{
        this.still=false;
        // The step is chosen from the stiffness of the last evaluation; if this one finds the plate stiffer (a membrane
        // tightening within a step), the plate refuses the step without changing its state, and the rest of the tick is
        // split again from the new limit.
        try{plate.advance(h);}
        catch(error){if((error as {code?:string}).code!=='UNSTABLE_TIME_STEP')throw error;h=left/Math.ceil(left/this.stepLimit());continue;}
        if(this.crack())this.cracked=true;
      }
      this.substeps++;
      // The dashpots' force is the one the plate saw over the step, from the nodes' new velocities.
      let damper=0;for(const n of this.touching)damper+=plate.drag[n]*(plate.dragVelocity[n]-plate.v[n]);
      this.force=Math.max(0,this.force-damper);
      this.speed+=h*(spring-damper*tangentZ-this.pendulumMass*G*tangent[1])/this.pendulumInertia;this.angle+=h*this.speed;
      left-=h;this.peakForce=Math.max(this.peakForce,this.force);this.bobImpulse.largest=Math.max(this.bobImpulse.largest,this.pendulumInertia*Math.abs(this.speed));
    }
    this.frame.time=start+dt;
    if(this.cracked){this.cracked=false;this.detach();this.flushRigid();}
    this.stepFragments(dt,angle0);
    this.peakStress=this.cracks.peakStress;
    this.sync();
  }
  /** Longest plate step: 0.9 of the stability limit, and while cracks run (a facet broke within the last millisecond, or a
   * crack tip is driven to at least half the toughness) the time a crack takes to cross one cell at the crack speed. A crack
   * then advances about a cell per step and each step's stress field includes the relief of the cracks already open; with
   * the stability step alone (about 0.2 ms) a crack crossed 0.3 m, three cells, in a field that did not yet know of the
   * cracks beside it, and the cracks near the impact branched and closed into rings. */
  private stepLimit():number {
    const stable=.9*this.plate.stableTimeStep(),net=this.cracks;
    return net.breakTime>=0&&(this.plate.time-net.lastBreak<RUNNING||net.drive>=.5)?Math.min(stable,this.crackStep):stable;
  }
  /** The surface stress the crack network reads, from the plate's moments and membrane forces (on each face sigma = N / t
   * +- 6 M / t^2): normal to a facet, at its midpoint, for initiation; at a crack tip, off the crack's flanks, for
   * propagation. Then the network's rules break facets, and the plate's bonds they cross break with them. */
  private crack():boolean {
    const plate=this.plate,net=this.cracks,mesh=this.mesh,M=this.moments,NF=this.membrane,t=this.thickness,t2=t*t,active=plate.active,flank=this.flank;
    plate.nodeMoments(M);const membrane=plate.nodeMembraneForces(NF);
    // A facet initiates only where the surface stress reaches the strength. Each node's bound (|N| / t + 6 |M| / t^2, summed
    // over the three components: above any normal or principal stress of either face, and so above any value interpolated
    // from the node) tells when none can, nor (before the first crack) raise the peak recorded: then only the facets at
    // crack tips are evaluated, for propagation.
    let bound=0;
    for(let n=0;n<plate.nodeCount;n++){if(!active[n])continue;const b=6*(Math.abs(M[3*n])+Math.abs(M[3*n+1])+Math.abs(M[3*n+2]))/t2+(membrane?(Math.abs(NF[3*n])+Math.abs(NF[3*n+1])+Math.abs(NF[3*n+2]))/t:0);if(b>bound)bound=b;}
    const initiate=net.dicing||bound>=net.law.strength+net.law.prestress||(net.breakTime<0&&bound>net.peakStress);
    const tensor=(w:number,a:number,d:number,c:number,p:number,q:number,r:number,out:Float64Array)=>{
      a/=w;d/=w;c/=w;p/=w*t;q/=w*t;r/=w*t;
      out[0]=p+6*a/t2;out[1]=q+6*d/t2;out[2]=r+6*c/t2;out[3]=p-6*a/t2;out[4]=q-6*d/t2;out[5]=r-6*c/t2;
    };
    // Initiation: the stress normal to a facet, from the four grid nodes round its midpoint (those still in the plate).
    const evaluate=(f:number)=>{
      const nx=mesh.facetNormal[2*f],ny=mesh.facetNormal[2*f+1];let w=0,a=0,d=0,c=0,p=0,q=0,r=0;
      for(let k=4*f;k<4*f+4;k++){const n=this.facetNodes[k],g=this.facetWeights[k];if(!active[n]||g===0)continue;w+=g;a+=g*M[3*n];d+=g*M[3*n+1];c+=g*M[3*n+2];if(membrane){p+=g*NF[3*n];q+=g*NF[3*n+1];r+=g*NF[3*n+2];}}
      if(w===0){net.stress[f]=0;return;}
      net.stress[f]=(nx*nx*p+ny*ny*q+2*nx*ny*r)/(w*t)+6*Math.abs(nx*nx*a+ny*ny*d+2*nx*ny*c)/(w*t2);
    };
    // A crack tip runs in the stress the plate carries there, not in the relief beside the crack's own flanks: a node on a
    // flank (one of its bonds broken) has lost the moment across the crack, so beside a running radial crack the plate's hoop
    // stress reads zero and its radial stress largest. The tip reads the grid nodes round it that no crack touches: of the
    // four round it by their bilinear weights, else of the 4 x 4 round it by inverse distance, else the four as they are.
    const tipStress=(v:number,out:Float64Array)=>{
      const x=mesh.vertexX[v],y=mesh.vertexY[v],x0=plate.origin[0],y0=plate.origin[1];
      const below=(lines:Float64Array,val:number)=>{let lo=0,hi=lines.length-2;if(val<=lines[0])return 0;while(lo<hi){const mid=(lo+hi+1)>>1;if(lines[mid]<=val)lo=mid;else hi=mid-1;}return lo;};
      const i=below(plate.xs,x-x0),j=below(plate.ys,y-y0),u=Math.max(0,Math.min(1,(x-x0-plate.xs[i])/plate.dx[i])),s=Math.max(0,Math.min(1,(y-y0-plate.ys[j])/plate.dy[j]));
      let w=0,a=0,d=0,c=0,p=0,q=0,r=0;const add=(n:number,g:number)=>{w+=g;a+=g*M[3*n];d+=g*M[3*n+1];c+=g*M[3*n+2];if(membrane){p+=g*NF[3*n];q+=g*NF[3*n+1];r+=g*NF[3*n+2];}};
      const four:[number,number][]=[[j*plate.nx+i,(1-u)*(1-s)],[j*plate.nx+i+1,u*(1-s)],[(j+1)*plate.nx+i,(1-u)*s],[(j+1)*plate.nx+i+1,u*s]];
      for(const [n,g] of four)if(active[n]&&!flank[n]&&g>0)add(n,g);
      if(w===0)for(let jj=Math.max(0,j-1);jj<=Math.min(plate.cy,j+2);jj++)for(let ii=Math.max(0,i-1);ii<=Math.min(plate.cx,i+2);ii++){const n=jj*plate.nx+ii;if(active[n]&&!flank[n])add(n,1/Math.max(1e-3,Math.hypot(plate.x(n)-x,plate.y(n)-y)));}
      if(w===0)for(const [n,g] of four)if(active[n]&&g>0)add(n,g);
      if(w===0){out.fill(0);return;}
      tensor(w,a,d,c,p,q,r,out);
    };
    const fresh=net.update(plate.time,evaluate,tipStress,initiate);if(!fresh.length)return false;
    this.breakPlate(fresh);
    if(plate.breakTime<0){plate.breakTime=net.breakTime;plate.breakOrigin[0]=net.origin[0];plate.breakOrigin[1]=net.origin[1];}
    return true;
  }
  /** Breaks the plate's bonds that the given facets cross. */
  private breakPlate(facets:number[]):void {
    const bonds:number[]=[];for(const f of facets)for(const b of this.facetBonds[f])bonds.push(b);
    if(bonds.length)this.plate.breakBonds(bonds);
    for(const b of bonds){const [p,q]=this.plate.bondNodes(b);this.flank[p]=this.flank[q]=1;}
  }
  /** Lets go of every piece no clamp pad holds (cells joined by intact facets with no pressed cell among them), each as one
   * rigid fragment; laminated and wired glass keep every piece (the layer bridges each crack). Cells whose plate nodes no
   * term of the bending energy ties to a pad hang from a ligament narrower than the plate's grid, which cannot hold them in
   * bending: they are cut free (their facets break) and let go too. */
  private detach():void {
    const net=this.cracks,mesh=this.mesh,plate=this.plate,C=mesh.cellCount;this.cellsFromPlate();
    for(let pass=0;pass<2;pass++){
      const root=net.pieces(),root_=root,held=new Uint8Array(C);
      for(let c=0;c<C;c++)if(!this.gone[c]&&this.clamped[c])held[root[c]]=1;
      if(this.spec.tie>0)break;
      const groups=new Map<number,number[]>();
      for(let c=0;c<C;c++){if(this.gone[c]||held[root[c]])continue;let g=groups.get(root[c]);if(!g)groups.set(root[c],g=[]);g.push(c);}
      // A piece every crack of which borders one other piece let go in this tick (it sits in a hole of that piece) goes with
      // it: their collision hulls, wider than the glass, would overlap all round and Box3D could only push it out of the
      // pane's plane (edge strike: a cell sat 8 mm into a 15.7 kg shard to the end).
      for(const [root,g] of groups){
        let host=-1,enclosed=true;
        for(const c of g){for(const f of mesh.edgeFacet[c]){if(f<0)continue;const o=mesh.facetCells[2*f]===c?mesh.facetCells[2*f+1]:mesh.facetCells[2*f],r=root_[o];if(r===root)continue;if(this.gone[o]||!groups.has(r)||(host>=0&&r!==host)){enclosed=false;break;}host=r;}if(!enclosed)break;}
        if(enclosed&&host>=0){groups.get(host)!.push(...g);groups.delete(root);}
      }
      for(const g of groups.values())this.handOff(g);
      const anchors:number[]=[];for(const n of this.supportNodes)if(plate.active[n])anchors.push(n);
      const tied=plate.heldNodes(anchors),loose=new Uint8Array(C),strays:number[]=[];let any=false;
      for(let n=0;n<plate.nodeCount;n++){
        if(!plate.active[n]||tied[n])continue;const c=this.cellOfNode[n];
        // A loose node in a pressed cell: the cell stays (the pad holds it), the node, which nothing in the plate holds, leaves.
        if(this.gone[c]||this.clamped[c])strays.push(n);else{loose[c]=1;any=true;}
      }
      if(strays.length){this.cutNodes(strays);this.strays+=strays.length;}
      if(!any)break;
      const cut=net.separate(loose,plate.time);this.ligaments+=cut.length;this.breakPlate(cut);
    }
    const root=net.pieces(),seen=new Set<number>();for(let c=0;c<C;c++)if(!this.gone[c])seen.add(root[c]);
    this.fragmentCount=seen.size+this.fragments.length;
    this.findRims();
  }
  /** The rims of the holes the released pieces left: the gone cells in connected groups (across any facet), each a hole
   * about its centroid; a vertex on a hole's edge that also has an intact facet between two cells still in the plate is a
   * notch from which a crack can start, outward from the hole's centre, as a crack of length NOTCH. */
  private findRims():void {
    const mesh=this.mesh,net=this.cracks,C=mesh.cellCount,parent=new Int32Array(C);for(let c=0;c<C;c++)parent[c]=c;
    const find=(c:number):number=>{while(parent[c]!==c){parent[c]=parent[parent[c]];c=parent[c];}return c;};
    for(let f=0;f<mesh.facetCount;f++){const a=mesh.facetCells[2*f],b=mesh.facetCells[2*f+1];if(this.gone[a]&&this.gone[b]){const ra=find(a),rb=find(b);if(ra!==rb)parent[Math.max(ra,rb)]=Math.min(ra,rb);}}
    const area=new Map<number,number>(),cx=new Map<number,number>(),cy=new Map<number,number>();
    for(let c=0;c<C;c++)if(this.gone[c]){const r=find(c),A=mesh.area[c];area.set(r,(area.get(r)??0)+A);cx.set(r,(cx.get(r)??0)+A*mesh.cx[c]);cy.set(r,(cy.get(r)??0)+A*mesh.cy[c]);}
    for(let v=0;v<mesh.vertexCount;v++){
      if(mesh.vertexEdge[v]||net.rim.has(v))continue;let hole=-1,open=false;
      for(const f of mesh.vertexFacets[v]){const a=mesh.facetCells[2*f],b=mesh.facetCells[2*f+1];if(this.gone[a])hole=find(a);else if(this.gone[b])hole=find(b);else if(!net.broken[f])open=true;}
      if(hole<0||!open)continue;
      const A=area.get(hole)!,x=cx.get(hole)!/A,y=cy.get(hole)!/A,dx=mesh.vertexX[v]-x,dy=mesh.vertexY[v]-y,l=Math.hypot(dx,dy)||1;
      net.rim.set(v,{a:NOTCH,hx:dx/l,hy:dy/l,t:this.plate.time});
    }
  }
  /** One piece leaves the plate as a rigid fragment: mass and inertia from its cells (each a lamina at its centroid, the
   * plate's deflection there), velocity and spin the least-squares rigid fit of the plate's velocity at the cells, angular
   * momentum about the centre the plate's. The plate nodes that lay in its cells leave the plate. */
  private handOff(group:number[]):void {
    const mesh=this.mesh,plate=this.plate,areal=this.spec.density*this.thickness+this.spec.addedArealMass,t2=this.thickness**2;
    // Along a space-filling curve, so that a body with more cells than Box3D's compound limit merges neighbours.
    group.sort((a,b)=>morton(Math.round((mesh.cx[a]+2)*50),Math.round(mesh.cy[a]*50))-morton(Math.round((mesh.cx[b]+2)*50),Math.round(mesh.cy[b]*50)));
    let M=0,X=0,Y=0,Z=0,P=0;
    for(const c of group){const m=areal*mesh.area[c];M+=m;X+=m*mesh.cx[c];Y+=m*mesh.cy[c];Z+=m*this.cellW[c];P+=m*this.cellV[c];}
    X/=M;Y/=M;Z/=M;const vz=P/M;
    let sxx=0,syy=0,sxy=0,bx=0,by=0;const I=[0,0,0,0,0,0],L=[0,0,0],offsets=new Float64Array(3*group.length),outlines:Float64Array[]=[],corners:number[]=[];
    group.forEach((c,k)=>{
      const m=areal*mesh.area[c],ox=mesh.cx[c]-X,oy=mesh.cy[c]-Y,oz=this.cellW[c]-Z,dv=this.cellV[c]-vz,v=this.cellV[c];
      offsets[3*k]=ox;offsets[3*k+1]=oy;offsets[3*k+2]=oz;
      sxx+=m*oy*oy;syy+=m*ox*ox;sxy-=m*ox*oy;bx+=m*oy*dv;by-=m*ox*dv;
      // Point mass at the centroid plus the cell's own lamina (second moments of its area, and its thickness).
      I[0]+=m*(oy*oy+oz*oz+t2/12)+areal*mesh.ixx[c];I[1]+=m*(ox*ox+oz*oz+t2/12)+areal*mesh.iyy[c];I[2]+=m*(ox*ox+oy*oy)+areal*(mesh.ixx[c]+mesh.iyy[c]);
      I[3]-=m*ox*oy+areal*mesh.ixy[c];I[4]-=m*ox*oz;I[5]-=m*oy*oz;
      // r x v with v along z: (r_y v, -r_x v, 0).
      L[0]+=m*oy*v;L[1]-=m*ox*v;
      const poly=mesh.polygons[c],outline=new Float64Array(3*poly.length/2);
      for(let i=0;i<poly.length/2;i++){outline[3*i]=poly[2*i]-X;outline[3*i+1]=poly[2*i+1]-Y;outline[3*i+2]=oz;corners.push(outline[3*i],outline[3*i+1],oz);}
      outlines.push(outline);this.gone[c]=1;
    });
    const det=sxx*syy-sxy*sxy,wx=det>1e-300?(bx*syy-by*sxy)/det:0,wy=det>1e-300?(sxx*by-sxy*bx)/det:0;
    let reach=0;for(let k=0;k<corners.length;k+=3)reach=Math.max(reach,Math.hypot(corners[k],corners[k+1],corners[k+2]));
    // The plate nodes inside leave the plate, cut from the nodes outside.
    const mine=new Uint8Array(mesh.cellCount);for(const c of group)mine[c]=1;
    const nodes:number[]=[];for(let n=0;n<plate.nodeCount;n++)if(plate.active[n]&&mine[this.cellOfNode[n]])nodes.push(n);
    this.cutNodes(nodes);
    const fragment:RigidFragment={reach,cells:Uint32Array.from(group),nodes:Uint32Array.from(nodes),mass:M,x:[X,Y,Z],v:[0,0,vz],q:[0,0,0,1],w:[wx,wy,0],
      inertia:[I[0],I[1],I[2]],tensor:I as RigidFragment['tensor'],momentum:L as V3,offsets,outlines,corners:Float64Array.from(corners),resting:0,body:-1};
    if(this.rigid)this.pending.push(fragment);
    this.fragments.push(fragment);
  }
  /** Takes nodes out of the plate, breaking their bonds to the nodes that stay. */
  private cutNodes(nodes:number[]):void {
    const plate=this.plate;if(!nodes.length)return;
    const inside=new Uint8Array(plate.nodeCount);for(const n of nodes)inside[n]=1;
    const bonds:number[]=[],nx=plate.nx;
    for(const n of nodes){
      const i=n%nx,j=(n-i)/nx,near:[number,number][]=[];
      if(i>0)near.push([n-1,plate.bondX(i-1,j)]);if(i<plate.cx)near.push([n+1,plate.bondX(i,j)]);if(j>0)near.push([n-nx,plate.bondY(i,j-1)]);if(j<plate.cy)near.push([n+nx,plate.bondY(i,j)]);
      for(const [m,b] of near)if(!inside[m]&&!plate.broken[b])bonds.push(b);
    }
    if(bonds.length)plate.breakBonds(bonds);plate.detach(plate.fragmentOf(nodes));
  }
  /** Hands a fragment to the Box3D world: its mass, centre and full inertia tensor, its velocity, and the spin that carries the
   * plate's angular momentum about the centre, I^-1 L; its cells as hulls. Records how far Box3D's body (float32) differs
   * from the plate in linear and angular momentum. */
  private toRigid(fragment:RigidFragment):number {
    const I=fragment.tensor,L=fragment.momentum,p=fragment.mass*fragment.v[2];
    // Box3D holds float32: a spin component below its smallest normal number is zero.
    const spin=solve3(I,L).map(x=>Math.abs(x)<1e-30?0:x) as V3,release:FragmentRelease={mass:fragment.mass,center:[...fragment.x],velocity:[0,0,fragment.v[2]],angularVelocity:spin,inertia:I,tiles:fragment.outlines,thickness:this.thickness};
    const rigid=this.rigid!,shift=this.outOfBob(release);
    if(shift>0){fragment.x=[...release.center] as V3;this.releaseShift.count++;this.releaseShift.largest=Math.max(this.releaseShift.largest,shift);}
    const inside=this.clampOverlap(release.center,[0,0,0,1],release.tiles,null)>CLAMP_TOUCH;if(inside)this.startedInClamp++;
    const index=rigid.add(release,!inside),state=rigid.state(index),held=rigid.world.bodyMassData(rigid.handle(index)).inertia;
    const pb=[state.mass*state.linearVelocity[0],state.mass*state.linearVelocity[1],state.mass*state.linearVelocity[2]],w=state.angularVelocity;
    const Lb=[held[0]*w[0]+held[3]*w[1]+held[4]*w[2],held[3]*w[0]+held[1]*w[1]+held[5]*w[2],held[4]*w[0]+held[5]*w[1]+held[2]*w[2]];
    const scaleP=Math.max(Math.abs(p),fragment.mass*1e-3),scaleL=Math.max(Math.hypot(...L),Math.max(I[0],I[1],I[2])*1e-3);
    this.releaseError.linear=Math.max(this.releaseError.linear,Math.hypot(pb[0],pb[1],pb[2]-p)/scaleP);
    this.releaseError.angular=Math.max(this.releaseError.angular,Math.hypot(Lb[0]-L[0],Lb[1]-L[1],Lb[2]-L[2])/scaleL);
    return index;
  }
  /** Makes the Box3D bodies of the fragments handed off in this tick. At the first release the glass still held in the frame
   * (every cell still in the plate) and the bob enter the world; a released cell's held tile leaves it. */
  private flushRigid():void {
    const rigid=this.rigid;if(!rigid||!this.pending.length)return;const C=this.mesh.cellCount;
    if(!rigid.hasBob){
      rigid.addBob(this.pendulumMass,GLASS_RIG.bobRadius,this.bob);
      for(let c=0;c<C;c++)if(!this.gone[c]){const pose=this.cellPose(c);rigid.holdTile(c,this.cellCorners(c),pose.position,pose.rotation);}
      this.near=new Uint8Array(C);this.nearNext=new Uint8Array(C);
    }
    for(const fragment of this.pending)for(const c of fragment.cells){rigid.dropTile(c);this.near[c]=0;}
    for(const fragment of this.pending)fragment.body=this.toRigid(fragment);
    this.pending.length=0;
  }
  /** Slopes [w_x, w_y] at node n (central differences inside, one-sided at the edges). */
  private slope(n:number):[number,number] {
    const plate=this.plate,i=n%plate.nx,j=Math.floor(n/plate.nx),w=plate.w,X=plate.xs,Y=plate.ys;
    const gx=i>0&&i<plate.cx?(w[n+1]-w[n-1])/(X[i+1]-X[i-1]):i===0?(w[n+1]-w[n])/(X[1]-X[0]):(w[n]-w[n-1])/(X[i]-X[i-1]);
    const gy=j>0&&j<plate.cy?(w[n+plate.nx]-w[n-plate.nx])/(Y[j+1]-Y[j-1]):j===0?(w[n+plate.nx]-w[n])/(Y[1]-Y[0]):(w[n]-w[n-plate.nx])/(Y[j]-Y[j-1]);
    return [gx,gy];
  }
  /** Deflection, velocity and slopes of every cell still in the plate: the bilinear mean over the four grid nodes around its
   * centroid that are still in the plate and on its side of every crack; a cell with none keeps its last values. */
  private cellsFromPlate():void {
    const plate=this.plate,net=this.cracks;
    for(let c=0;c<this.mesh.cellCount;c++){
      if(this.gone[c])continue;let W=0,w=0,v=0,gx=0,gy=0;
      for(let k=4*c;k<4*c+4;k++){
        const n=this.cellNodes[k],g=this.cellWeights[k];if(g===0||!plate.active[n])continue;
        let cut=false;for(const f of this.cellBlock[k])if(net.broken[f]){cut=true;break;}if(cut)continue;
        const s=this.slope(n);W+=g;w+=g*plate.w[n];v+=g*plate.v[n];gx+=g*s[0];gy+=g*s[1];
      }
      if(W>0){this.cellW[c]=w/W;this.cellV[c]=v/W;this.cellGx[c]=gx/W;this.cellGy[c]=gy/W;}
    }
  }
  /** Pose of the drawn tile of a cell still in the plate: at (x, y, w) of its centroid, turned by its slopes (XYZ Euler angles
   * w_y, -w_x, 0). */
  cellPose(c:number):{position:[number,number,number];rotation:[number,number,number,number]} {
    return {position:[this.mesh.cx[c],this.mesh.cy[c],this.cellW[c]],rotation:eulerQuaternion(this.cellGy[c],-this.cellGx[c],0)};
  }
  /** The outline corners of a cell relative to its centroid, flat (3 per corner). */
  cellCorners(c:number):Float64Array {const v=this.pieces[c].vertices,out=new Float64Array(3*v.length);v.forEach((p,k)=>{out[3*k]=p[0];out[3*k+1]=p[1];out[3*k+2]=p[2];});return out;}
  /** Largest overlap of a fragment's collision hulls (its tiles at a pose, widened by FRAGMENT_MARGIN, `hull` thick) with the
   * clamp pads and the held glass's hulls, m. */
  private clampOverlap(center:readonly number[],rotation:readonly number[],tiles:Float64Array[]|null,fragment:RigidFragment|null):number {
    const rigid=this.rigid!,half=rigid.hull/2,prisms:ReturnType<typeof tilePrism>[]=[];
    for(const t of tiles??fragment!.outlines)prisms.push(tilePrism(widenOutline(t,FRAGMENT_MARGIN),0,center,rotation,half));
    let worst=0;const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
    for(const P of prisms)for(const p of P)for(let a=0;a<3;a++){lo[a]=Math.min(lo[a],p[a]);hi[a]=Math.max(hi[a],p[a]);}
    for(const pad of this.pads){
      if(pad.lo.some((v,a)=>v>hi[a])||pad.hi.some((v,a)=>v<lo[a]))continue;
      for(const P of prisms)worst=Math.max(worst,prismOverlap(P,pad.prism));
    }
    const r=.5*Math.hypot(hi[0]-lo[0],hi[1]-lo[1])+this.largestCell+.05;
    this.mesh.cellsNear(.5*(lo[0]+hi[0]),.5*(lo[1]+hi[1]),r,c=>{
      if(this.gone[c]||!rigid.isHeld(c))return;const z=this.cellW[c];if(z-.06>hi[2]||z+.06<lo[2])return;
      const pose=this.cellPose(c),H=tilePrism(widenOutline(this.cellCorners(c),HELD_MARGIN),0,pose.position,pose.rotation,half);
      for(const P of prisms)worst=Math.max(worst,prismOverlap(P,H));
    });
    return worst;
  }
  private readonly pads=padColliders(this.thickness0()).map(f=>({prism:boxPrism(f.halfExtents,f.position),lo:f.position.map((c,a)=>c-f.halfExtents[a]),hi:f.position.map((c,a)=>c+f.halfExtents[a])}));
  private thickness0():number {return this.settings.size/1000;}
  /** Moves a fragment about to enter the world out of the bob's sphere (where the bob pressed the glass, the fragment's flat
   * tiles cut its curve): along the line from the bob's centre to the nearest point of the deepest tile (the shortest move
   * that clears it), until every hull is clear. Returns the distance moved, m (0: it was clear). Positions only: momentum is unchanged. */
  private outOfBob(release:FragmentRelease):number {
    const c=this.bob,R=GLASS_RIG.bobRadius,half=this.rigid!.hull/2,start=[...release.center];
    for(let iteration=0;iteration<12;iteration++){
      let deepest=0,dir=[0,0,-1];
      for(const t of release.tiles){
        const near=nearestOnTile(c,tilePrism(t,0,release.center,[0,0,0,1],half));
        if(R-near.distance>deepest){deepest=R-near.distance;dir=near.distance>1e-9?[0,1,2].map(a=>(near.point[a]-c[a])/near.distance):[0,0,-1];}
      }
      if(deepest<=0)break;
      for(let a=0;a<3;a++)release.center[a]+=dir[a]*(deepest+5e-4);
    }
    return Math.hypot(release.center[0]-start[0],release.center[1]-start[1],release.center[2]-start[2]);
  }
  /** The held cells near a fragment that may move this tick follow the plate (a kinematic body reaching the plate's pose at
   * the end of the tick); a cell that comes near is first put at its pose; one that is no longer near stops. */
  private followPlate(dt:number):void {
    const rigid=this.rigid!,next=this.nearNext,C=this.mesh.cellCount;next.fill(0);let slab=0;
    for(let c=0;c<C;c++)if(!this.gone[c])slab=Math.max(slab,Math.abs(this.cellW[c]));slab+=rigid.hull+.05;
    for(const f of this.fragments){
      if(f.resting>.5)continue;const r=f.reach+rigid.hull+Math.hypot(f.v[0],f.v[1],f.v[2])*dt+.05;
      if(f.x[2]-r>slab||f.x[2]+r<-slab)continue;
      this.mesh.cellsNear(f.x[0],f.x[1],r+this.largestCell,c=>{if(!this.gone[c])next[c]=1;});
    }
    for(let c=0;c<C;c++){
      if(!next[c]){if(this.near[c])rigid.stopTile(c);continue;}
      const pose=this.cellPose(c);rigid.moveTile(c,pose.position,pose.rotation,this.near[c]?dt:0);
    }
    this.near.set(next);
  }
  /** The fragments' generalized impulse on the pendulum (N m s) from what they did to the bob in its world: Q = J . t - L_x,
   * the work of the impulse J through the bob's centre on the tangent t = dr/dangle, and of the angular impulse about x on the
   * bob's turn (-1 per unit angle). */
  static generalizedImpulse(reaction:{impulse:readonly number[];angularX:number},angle:number):number {
    const t=glassBobTangent(angle);return reaction.impulse[0]*t[0]+reaction.impulse[1]*t[1]+reaction.impulse[2]*t[2]-reaction.angularX;
  }
  /** With a Box3D world (`options.fragments`) the fragments are its bodies: it steps them and they are read back. Without one
   * they fall as rigid bodies onto the tray or the floor (impulses at the deepest corner, Coulomb friction, no bounce) and do
   * not collide with each other, the frame or the pendulum. */
  private stepFragments(dt:number,angle0:number):void {
    if(this.rigid){
      const rigid=this.rigid;if(!rigid.count)return;
      this.cellsFromPlate();this.followPlate(dt);
      // The bob goes from its pose at the start of the tick to its pose now, as the pendulum went, turning with the arm.
      const a=glassBobPosition(angle0,this.impactX),b=this.bob;
      rigid.driveBob(a,[(b[0]-a[0])/dt,(b[1]-a[1])/dt,(b[2]-a[2])/dt],-(this.angle-angle0)/dt);
      rigid.step(dt);
      const Q=GlassModel.generalizedImpulse(rigid.bobReaction(),.5*(angle0+this.angle));
      this.speed+=Q/this.pendulumInertia;this.bobImpulse.net+=Q;this.bobImpulse.total+=Math.abs(Q);
      for(const f of this.fragments){
        const s=rigid.state(f.body);f.x=s.position;f.q=s.rotation;f.v=s.linearVelocity;f.w=s.angularVelocity;f.resting=s.awake?0:1;
        if(rigid.ignoring.has(f.body)&&this.clampOverlap(f.x,f.q,null,f)<=CLAMP_TOUCH)rigid.collideWithClamps(f.body);
      }
      return;
    }
    const steps=Math.max(1,Math.ceil(dt/(1/1920))),h=dt/steps,p=[0,0,0],tray=GLASS_RIG;
    for(const f of this.fragments){
      if(f.resting>.5)continue;
      for(let s=0;s<steps;s++){
        f.v[1]-=G*h;for(let a=0;a<3;a++)f.x[a]+=h*f.v[a];
        const [wx,wy,wz]=f.w,[qx,qy,qz,qw]=f.q;
        const nq0=qx+.5*h*(wx*qw+wy*qz-wz*qy),nq1=qy+.5*h*(wy*qw+wz*qx-wx*qz),nq2=qz+.5*h*(wz*qw+wx*qy-wy*qx),nq3=qw-.5*h*(wx*qx+wy*qy+wz*qz),ql=Math.hypot(nq0,nq1,nq2,nq3);
        f.q[0]=nq0/ql;f.q[1]=nq1/ql;f.q[2]=nq2/ql;f.q[3]=nq3/ql;
        // Nothing to touch while the whole piece is above the tray: skip the corner search.
        if(f.x[1]-f.reach>tray.trayTop)continue;
        // Every corner below the ground takes a normal impulse (restitution 0) and a friction impulse capped at mu j_n, in turn;
        // then the piece is lifted out by the deepest penetration.
        let deepest=0;
        for(let k=0;k<f.corners.length;k+=3){
          rotate(f.q,f.corners[k],f.corners[k+1],f.corners[k+2],p);
          const X=f.x[0]+p[0],Y=f.x[1]+p[1],Z=f.x[2]+p[2],ground=Math.abs(X)<tray.trayWidth/2&&Math.abs(Z)<tray.trayDepth/2?tray.trayTop:0,depth=ground-Y;
          if(depth<=0)continue;deepest=Math.max(deepest,depth);
          const vn=f.v[1]+f.w[2]*p[0]-f.w[0]*p[2];if(vn>=0)continue;
          const jn=-vn/effectiveMass(f,p,0,1,0);impulse(f,p,0,jn,0);
          const ux=f.v[0]+f.w[1]*p[2]-f.w[2]*p[1],uz=f.v[2]+f.w[0]*p[1]-f.w[1]*p[0],speed=Math.hypot(ux,uz);
          if(speed>1e-9){const dx=ux/speed,dz=uz/speed,jt=Math.min(speed/effectiveMass(f,p,dx,0,dz),this.friction*jn);impulse(f,p,-dx*jt,0,-dz*jt);}
        }
        if(deepest<=0)continue;
        f.x[1]+=deepest;
        if(Math.hypot(f.v[0],f.v[1],f.v[2])<.02&&Math.hypot(f.w[0],f.w[1],f.w[2])<.3)f.resting+=h;else f.resting=0;
        if(f.resting>.5){f.v=[0,0,0];f.w=[0,0,0];break;}
      }
    }
  }
  private sync():void {
    const f=this.frame,plate=this.plate,mesh=this.mesh,net=this.cracks,pos=f.positions,rot=f.rotations,d=f.damage,C=mesh.cellCount;let travel=0,held=0;
    this.cellsFromPlate();
    for(let n=0;n<plate.nodeCount;n++)if(plate.active[n])travel=Math.max(travel,Math.abs(plate.w[n]));
    for(let c=0;c<C;c++){
      if(this.gone[c])continue;held+=mesh.area[c];
      pos[3*c]=mesh.cx[c];pos[3*c+1]=mesh.cy[c];pos[3*c+2]=this.cellW[c];rot[3*c]=this.cellGy[c];rot[3*c+1]=-this.cellGx[c];rot[3*c+2]=0;
    }
    const out=[0,0,0];let throwDistance=0;
    for(const g of this.fragments){for(let k=0;k<g.cells.length;k++){
      const c=g.cells[k];rotate(g.q,g.offsets[3*k],g.offsets[3*k+1],g.offsets[3*k+2],out);
      pos[3*c]=g.x[0]+out[0];pos[3*c+1]=g.x[1]+out[1];pos[3*c+2]=g.x[2]+out[2];euler(g.q,rot,3*c);
    }throwDistance=Math.max(throwDistance,Math.abs(g.x[2]));}
    this.throwDistance=throwDistance;this.retained=Math.min(1,held/(this.panelWidth*this.panelHeight));
    d.fill(0);
    for(let e=0;e<mesh.facetCount;e++)if(net.broken[e]){d[mesh.facetCells[2*e]]=1;d[mesh.facetCells[2*e+1]]=1;}
    for(let c=0;c<C;c++)if(this.gone[c])d[c]=1;
    f.cracks!.set(net.broken);f.actuator=this.angle;
    const broken=net.breakTime>=0,falling=this.fragments.filter(g=>g.resting<=.5).length;
    f.phase=!broken?(this.frame.time===0?'Ready':this.peakForce>0?'Impact absorbed · intact':'Pendulum falling'):this.spec.tie>0?'Fractured · retained by interlayer':falling?'Fractured · fragments falling':'Fractured · fragments at rest';
    f.metrics=[this.peakForce/1000,this.peakStress/1e6,travel*1000];
    const limit=(this.spec.strength+this.spec.prestress)/1e6;
    f.status=!broken?`Impact ${this.impactEnergy.toFixed(0)} J · cracks at ${limit.toFixed(0)} MPa surface stress`:`${this.fragmentCount} pieces · ${(this.retained*100).toFixed(0)}% of the pane held`+(this.fragments.length?` · farthest fragment ${this.throwDistance.toFixed(2)} m`:'')+(this.spec.dicing?` · dicing ≈ ${Math.round(FRAGMENTS_PER_MPA*this.spec.prestress/1e6)} fragments per 50 mm square`:'');
  }
}
