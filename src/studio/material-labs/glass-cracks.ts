// The crack network of the glass lab (docs/GLASS_CONTACT.md, "Crack network"): a seeded Voronoi tessellation of the pane whose
// cell facets are the paths a crack may take, and the fracture rules that decide which facets break. The plate
// (src/engine/plate.ts) stays the mechanics on its grid; the stress a facet sees is interpolated from the plate's moments.
//
// Why a tessellation and not the plate's grid: a crack that can only run along grid lines makes square, grid-aligned pieces.
// The seeds are a Poisson-disk sample, graded from 25 mm apart at the impact to CRACK_CELLS.maxCell far from it, so the
// facets run in every direction and none is preferred.
//
// Fracture rules (CrackNetwork.update), with the sources in the doc:
// - initiation: an intact facet breaks when the surface stress normal to it (bending plus membrane, on either face) less
//   the prestress reaches the flexural strength (a surface flaw opens);
// - propagation: from the tip of a crack (a vertex with one broken facet) the crack runs on when the stress intensity
//   K = F sigma_1 sqrt(pi a) reaches the fracture toughness K_Ic, with sigma_1 the largest principal surface stress there, a
//   the crack's length behind the tip and F the bending factor of a through crack in a plate. It runs perpendicular to
//   sigma_1 (the maximum principal stress criterion): into the facet whose direction is closest to that, and also into the
//   other when K reaches `branch` times K_Ic (crack branching). On a Voronoi network the path zig-zags about that direction.
//   A crack stops at the pane's edge or where it meets another crack;
// - speed: a crack's tip moves at most at `speed` (the terminal crack speed of soda-lime glass), facet by facet;
// - dicing (toughened glass): after the first crack every facet within dicingSpeed (t - t0) of its origin breaks.
import {random} from './lab-model';

/** Spacing of the seeds, m: `growth` times the distance from the impact, between `minCell` and `maxCell`. The smallest is
 * about the plate grid's 0.1 m: a crack cell much smaller than the grid would cut plate bonds (and a node standing for 0.1 m of
 * glass) around a piece the plate cannot resolve. */
export const CRACK_CELLS:{readonly minCell:number;readonly maxCell:number;readonly growth:number}={minCell:.08,maxCell:.14,growth:.35};

export interface TessellationOptions {
  /** Pane size and the position of its lower-left corner, m (world x, y). */
  width:number;height:number;origin:readonly [number,number];
  /** Where the bob strikes, m (world x, y): the centre of the rings. */
  impact:readonly [number,number];seed:number;
  cells?:Partial<typeof CRACK_CELLS>;
}

/** Labelled Sutherland-Hodgman clip of a convex polygon (x, y and the label of the edge leaving each vertex) by the half plane
 * (p - m) . d <= 0; the new edge along the clip line takes `label`. */
function clip(xs:number[],ys:number[],labels:number[],mx:number,my:number,dx:number,dy:number,label:number):[number[],number[],number[]] {
  const n=xs.length,ox:number[]=[],oy:number[]=[],ol:number[]=[];
  for(let k=0;k<n;k++){
    const q=(k+1)%n,fp=(xs[k]-mx)*dx+(ys[k]-my)*dy,fq=(xs[q]-mx)*dx+(ys[q]-my)*dy,pin=fp<=0,qin=fq<=0;
    if(pin){ox.push(xs[k]);oy.push(ys[k]);ol.push(labels[k]);}
    if(pin!==qin){
      const t=fp/(fp-fq),ix=xs[k]+t*(xs[q]-xs[k]),iy=ys[k]+t*(ys[q]-ys[k]);
      ox.push(ix);oy.push(iy);ol.push(pin?label:labels[k]);
    }
  }
  // Drop vertices that coincide with the next (a clip line through a vertex).
  for(let k=ox.length-1;k>=0&&ox.length>3;k--){const q=(k+1)%ox.length;if(Math.abs(ox[k]-ox[q])<1e-12&&Math.abs(oy[k]-oy[q])<1e-12){ox.splice(k,1);oy.splice(k,1);ol.splice(k,1);}}
  return [ox,oy,ol];
}

/** Seeds of the tessellation: a Poisson-disk sample (Bridson's algorithm with a spacing that grows with the distance from the
 * impact, CRACK_CELLS), started at the impact. No direction is preferred: the facets run every way, and the stress picks the
 * crack's path among them. */
export function crackSeeds(o:TessellationOptions):Float64Array {
  const c={...CRACK_CELLS,...o.cells},rng=random(o.seed^0x5bd1e995),[px,py]=o.impact,x0=o.origin[0],y0=o.origin[1],x1=x0+o.width,y1=y0+o.height;
  const spacing=(x:number,y:number)=>Math.min(c.maxCell,Math.max(c.minCell,c.growth*Math.hypot(x-px,y-py)));
  // Buckets of the smallest spacing hold the seeds for the distance test.
  const b=c.minCell,bx=Math.ceil(o.width/b),by=Math.ceil(o.height/b),grid=new Map<number,number[]>(),xs:number[]=[],ys:number[]=[],active:number[]=[];
  const add=(x:number,y:number)=>{const k=xs.length;xs.push(x);ys.push(y);active.push(k);const key=Math.floor((y-y0)/b)*bx+Math.floor((x-x0)/b);let l=grid.get(key);if(!l)grid.set(key,l=[]);l.push(k);};
  const clear=(x:number,y:number,r:number)=>{
    const i0=Math.max(0,Math.floor((x-r-x0)/b)),i1=Math.min(bx-1,Math.floor((x+r-x0)/b)),j0=Math.max(0,Math.floor((y-r-y0)/b)),j1=Math.min(by-1,Math.floor((y+r-y0)/b));
    for(let j=j0;j<=j1;j++)for(let i=i0;i<=i1;i++){const l=grid.get(j*bx+i);if(l)for(const k of l)if((xs[k]-x)**2+(ys[k]-y)**2<r*r)return false;}
    return true;
  };
  add(px,py);
  while(active.length){
    const at=Math.floor(rng()*active.length),k=active[at],s=spacing(xs[k],ys[k]);let found=false;
    for(let tries=0;tries<24;tries++){
      const a=2*Math.PI*rng(),r=s*(1+rng()),x=xs[k]+r*Math.cos(a),y=ys[k]+r*Math.sin(a);
      // Inside the pane, a fifth of a cell clear of its edge (no slivers), and a spacing away from every seed.
      const sc=spacing(x,y);if(x<x0+.2*sc||x>x1-.2*sc||y<y0+.2*sc||y>y1-.2*sc)continue;
      if(!clear(x,y,Math.min(sc,s)))continue;add(x,y);found=true;break;
    }
    if(!found)active.splice(at,1);
  }
  const out=new Float64Array(2*xs.length);for(let k=0;k<xs.length;k++){out[2*k]=xs[k];out[2*k+1]=ys[k];}return out;
}

/** The Voronoi tessellation of the seeds, clipped to the pane: convex cells, the facets between neighbouring cells (the
 * possible crack paths), and the vertices where facets meet. */
export class CrackTessellation {
  readonly cellCount:number;readonly facetCount:number;readonly vertexCount:number;
  readonly seeds:Float64Array;
  /** Per cell: its outline, x and y pairs counter-clockwise (world coordinates), and per edge (vertex k to k + 1) its facet or -1
   * on the pane's edge. */
  readonly polygons:Float64Array[];readonly edgeFacet:Int32Array[];
  /** Per cell: area (m^2), centroid (m), second moments of area about the centroid: of y^2, of x^2, of x y (m^4). */
  readonly area:Float64Array;readonly cx:Float64Array;readonly cy:Float64Array;readonly ixx:Float64Array;readonly iyy:Float64Array;readonly ixy:Float64Array;
  /** Per facet: its two cells (2 per facet), its end vertices (2 per facet), end points [x0, y0, x1, y1], length, unit normal and
   * midpoint. */
  readonly facetCells:Int32Array;readonly facetEnds:Int32Array;readonly facetPoints:Float64Array;readonly facetLength:Float64Array;
  readonly facetNormal:Float64Array;readonly facetMid:Float64Array;
  /** Per vertex: position, 1 on the pane's edge, and the facets that meet there. */
  readonly vertexX:Float64Array;readonly vertexY:Float64Array;readonly vertexEdge:Uint8Array;readonly vertexFacets:Int32Array[];
  readonly width:number;readonly height:number;readonly origin:readonly [number,number];
  private bucket:number;private bx:number;private by:number;private buckets:number[][];
  constructor(o:TessellationOptions){
    this.width=o.width;this.height=o.height;this.origin=[o.origin[0],o.origin[1]];
    const seeds=this.seeds=crackSeeds(o),N=this.cellCount=seeds.length/2,x0=o.origin[0],y0=o.origin[1],x1=x0+o.width,y1=y0+o.height;
    // Seeds in buckets of about two cells, for the neighbour search and cellAt.
    const b=this.bucket=Math.max(.05,Math.sqrt(o.width*o.height/N)*1.5);this.bx=Math.ceil(o.width/b);this.by=Math.ceil(o.height/b);
    this.buckets=Array.from({length:this.bx*this.by},()=>[]);
    for(let i=0;i<N;i++)this.buckets[this.bucketOf(seeds[2*i],seeds[2*i+1])].push(i);
    const polys:{x:number[];y:number[];l:number[]}[]=[];
    for(let i=0;i<N;i++){
      const sx=seeds[2*i],sy=seeds[2*i+1];let xs=[x0,x1,x1,x0],ys=[y0,y0,y1,y1],ls=[-1,-1,-1,-1];
      // Neighbours ring by ring of buckets, until the ring is farther than twice the cell's farthest vertex (no seed beyond
      // can cut the cell).
      const bi=Math.min(this.bx-1,Math.floor((sx-x0)/b)),bj=Math.min(this.by-1,Math.floor((sy-y0)/b));
      for(let ring=0;ring<Math.max(this.bx,this.by);ring++){
        let reach=0;for(let k=0;k<xs.length;k++)reach=Math.max(reach,Math.hypot(xs[k]-sx,ys[k]-sy));
        if((ring-1)*b>2*reach)break;
        for(let j=bj-ring;j<=bj+ring;j++)for(let ii=bi-ring;ii<=bi+ring;ii++){
          if(j<0||ii<0||j>=this.by||ii>=this.bx||(Math.abs(j-bj)!==ring&&Math.abs(ii-bi)!==ring))continue;
          for(const k of this.buckets[j*this.bx+ii]){
            if(k===i)continue;const qx=seeds[2*k],qy=seeds[2*k+1];
            [xs,ys,ls]=clip(xs,ys,ls,.5*(sx+qx),.5*(sy+qy),qx-sx,qy-sy,k);
          }
        }
      }
      polys.push({x:xs,y:ys,l:ls});
    }
    // Vertices: points within 1e-7 m are one.
    const vx:number[]=[],vy:number[]=[],grid=new Map<string,number[]>(),cellSize=1e-6;
    const vertex=(x:number,y:number):number=>{
      const gx=Math.round(x/cellSize),gy=Math.round(y/cellSize);
      for(let a=-1;a<=1;a++)for(let c=-1;c<=1;c++){const list=grid.get(`${gx+a},${gy+c}`);if(list)for(const v of list)if(Math.abs(vx[v]-x)<1e-7&&Math.abs(vy[v]-y)<1e-7)return v;}
      const id=vx.length;vx.push(x);vy.push(y);const key=`${gx},${gy}`;let list=grid.get(key);if(!list)grid.set(key,list=[]);list.push(id);return id;
    };
    this.polygons=[];this.edgeFacet=[];this.area=new Float64Array(N);this.cx=new Float64Array(N);this.cy=new Float64Array(N);this.ixx=new Float64Array(N);this.iyy=new Float64Array(N);this.ixy=new Float64Array(N);
    const facetOf=new Map<number,number>(),fc:number[]=[],fe:number[]=[],fp:number[]=[];
    for(let i=0;i<N;i++){
      const {x:xs,y:ys,l:ls}=polys[i],n=xs.length,poly=new Float64Array(2*n),edges=new Int32Array(n);
      // Area moments about the seed (small numbers), then about the centroid.
      const sx=seeds[2*i],sy=seeds[2*i+1];let A=0,Sx=0,Sy=0,Ixx=0,Iyy=0,Ixy=0;
      for(let k=0;k<n;k++){
        poly[2*k]=xs[k];poly[2*k+1]=ys[k];
        const q=(k+1)%n,ax=xs[k]-sx,ay=ys[k]-sy,bx=xs[q]-sx,by=ys[q]-sy,cr=ax*by-bx*ay;
        A+=cr/2;Sx+=(ax+bx)*cr/6;Sy+=(ay+by)*cr/6;Ixx+=(ay*ay+ay*by+by*by)*cr/12;Iyy+=(ax*ax+ax*bx+bx*bx)*cr/12;Ixy+=(ax*by+2*ax*ay+2*bx*by+bx*ay)*cr/24;
      }
      const gx=Sx/A,gy=Sy/A;this.area[i]=A;this.cx[i]=sx+gx;this.cy[i]=sy+gy;this.ixx[i]=Ixx-A*gy*gy;this.iyy[i]=Iyy-A*gx*gx;this.ixy[i]=Ixy-A*gx*gy;
      for(let k=0;k<n;k++){
        const j=ls[k];if(j<0){edges[k]=-1;continue;}
        const key=Math.min(i,j)*N+Math.max(i,j);let f=facetOf.get(key);
        if(f===undefined){
          f=fc.length/2;facetOf.set(key,f);const q=(k+1)%n;
          fc.push(i,j);fe.push(vertex(xs[k],ys[k]),vertex(xs[q],ys[q]));fp.push(xs[k],ys[k],xs[q],ys[q]);
        }
        edges[k]=f;
      }
      this.polygons.push(poly);this.edgeFacet.push(edges);
    }
    // An edge whose neighbour's matching edge vanished in its own clip (a sliver below the vertex tolerance) has no facet on
    // the other side: it is kept as a facet of this cell only (both cells still border it within 1e-7 m).
    const F=this.facetCount=fc.length/2;this.facetCells=Int32Array.from(fc);this.facetEnds=Int32Array.from(fe);this.facetPoints=Float64Array.from(fp);
    this.facetLength=new Float64Array(F);this.facetNormal=new Float64Array(2*F);this.facetMid=new Float64Array(2*F);
    for(let f=0;f<F;f++){
      const dx=fp[4*f+2]-fp[4*f],dy=fp[4*f+3]-fp[4*f+1],l=Math.hypot(dx,dy);this.facetLength[f]=l;
      this.facetNormal[2*f]=l>0?dy/l:1;this.facetNormal[2*f+1]=l>0?-dx/l:0;this.facetMid[2*f]=.5*(fp[4*f]+fp[4*f+2]);this.facetMid[2*f+1]=.5*(fp[4*f+1]+fp[4*f+3]);
    }
    const V=this.vertexCount=vx.length;this.vertexX=Float64Array.from(vx);this.vertexY=Float64Array.from(vy);this.vertexEdge=new Uint8Array(V);
    const lists:number[][]=Array.from({length:V},()=>[]);for(let f=0;f<F;f++){lists[fe[2*f]].push(f);lists[fe[2*f+1]].push(f);}
    this.vertexFacets=lists.map(l=>Int32Array.from(l));
    for(let v=0;v<V;v++){const x=vx[v],y=vy[v];if(x<x0+1e-9||x>x1-1e-9||y<y0+1e-9||y>y1-1e-9)this.vertexEdge[v]=1;}
  }
  private bucketOf(x:number,y:number):number {
    const i=Math.max(0,Math.min(this.bx-1,Math.floor((x-this.origin[0])/this.bucket))),j=Math.max(0,Math.min(this.by-1,Math.floor((y-this.origin[1])/this.bucket)));return j*this.bx+i;
  }
  /** The cell that holds a point of the pane (the nearest seed). */
  cellAt(x:number,y:number):number {
    const b=this.bucket,bi=Math.max(0,Math.min(this.bx-1,Math.floor((x-this.origin[0])/b))),bj=Math.max(0,Math.min(this.by-1,Math.floor((y-this.origin[1])/b)));
    let best=-1,d2=Infinity;
    for(let ring=0;ring<Math.max(this.bx,this.by);ring++){
      // A seed in this ring of buckets is at least (ring - 1) b away.
      if(best>=0&&(ring-1)*b>Math.sqrt(d2))break;
      for(let j=bj-ring;j<=bj+ring;j++)for(let i=bi-ring;i<=bi+ring;i++){
        if(j<0||i<0||j>=this.by||i>=this.bx||(Math.abs(j-bj)!==ring&&Math.abs(i-bi)!==ring))continue;
        for(const k of this.buckets[j*this.bx+i]){const e=(this.seeds[2*k]-x)**2+(this.seeds[2*k+1]-y)**2;if(e<d2){d2=e;best=k;}}
      }
    }
    return best;
  }
  /** Cells whose seeds lie within `r` of a point (a superset of the cells that reach within r - cell size). */
  cellsNear(x:number,y:number,r:number,visit:(cell:number)=>void):void {
    const b=this.bucket,i0=Math.max(0,Math.floor((x-r-this.origin[0])/b)),i1=Math.min(this.bx-1,Math.floor((x+r-this.origin[0])/b)),j0=Math.max(0,Math.floor((y-r-this.origin[1])/b)),j1=Math.min(this.by-1,Math.floor((y+r-this.origin[1])/b));
    for(let j=j0;j<=j1;j++)for(let i=i0;i<=i1;i++)for(const k of this.buckets[j*this.bx+i])visit(k);
  }
}

/** Cosine of the largest turn, 75 degrees, of a running crack from one facet to the next. A running crack is directionally
 * stable: it follows the principal stress and curves, it does not turn back on itself. On the Voronoi network the facets at
 * a vertex meet at about 120 degrees, so a crack going straight on the average turns about 60 degrees at each vertex,
 * alternately left and right; 75 degrees lets it do that and forbids the sharper turns that would wrap it round in a ring
 * (with no limit the network shattered a disc round the impact larger than the bob and no crack left it). Where a vertex
 * offers no facet within 75 degrees the crack may turn up to 105. The bound is a modelling choice of this discretisation,
 * not a measured value. */
export const TURN=Math.cos(75*Math.PI/180);
/** The fracture law of the network, SI. */
export interface CrackLaw {
  /** Flexural (surface) strength and residual surface compression, Pa: a facet initiates at strength + prestress. */
  strength:number;prestress:number;
  /** Fracture toughness K_Ic, Pa m^0.5, and the factor F of K = F sigma sqrt(pi a) for a through crack in a bent plate. */
  toughness:number;bendingFactor:number;
  /** Largest crack speed, m/s; K / K_Ic at which a running crack branches; speed of the dicing front (0: none), m/s. */
  speed:number;branch:number;dicingSpeed:number;
}

/** Which facets of a tessellation are broken, when, and how long the crack is that reached each. The caller fills `stress`
 * (the surface stress normal to each facet, Pa), `principal` (the largest principal surface stress at each facet's midpoint,
 * Pa) and `direction` (the unit vector, x and y, along which that principal stress acts), then calls update. */
export class CrackNetwork {
  readonly broken:Uint8Array;
  /** Per facet: the time its crack reached its far end, s, and the crack's length there, m. */
  readonly time:Float64Array;readonly length:Float64Array;
  /** How each broken facet broke: 1 initiation, 2 propagation, 3 branch, 4 dicing, 5 released (a ligament the plate cannot hold). */
  readonly cause:Uint8Array;
  /** Per facet a crack ran into: the crack direction it ran with (unit, x and y). */
  readonly heading:Float64Array;
  readonly stress:Float64Array;readonly principal:Float64Array;readonly direction:Float64Array;
  /** Broken facets at each vertex. */
  private brokenAt:Uint8Array;private tips:number[]=[];private seen:Uint32Array;private seenTip:Uint32Array;private stamp=0;
  breakTime=-1;readonly origin:[number,number]=[0,0];
  /** Largest facet stress seen before the first crack, Pa. */
  peakStress=0;count=0;
  readonly mesh:CrackTessellation;readonly law:CrackLaw;
  constructor(mesh:CrackTessellation,law:CrackLaw){
    this.mesh=mesh;this.law=law;const F=mesh.facetCount;this.broken=new Uint8Array(F);this.time=new Float64Array(F);this.length=new Float64Array(F);this.cause=new Uint8Array(F);this.heading=new Float64Array(2*F);
    this.stress=new Float64Array(F);this.principal=new Float64Array(F);this.direction=new Float64Array(2*F);this.brokenAt=new Uint8Array(mesh.vertexCount);this.seen=new Uint32Array(F);this.seenTip=new Uint32Array(F);
  }
  /** True while a dicing front is still sweeping the pane. */
  get dicing():boolean {return this.law.dicingSpeed>0&&this.breakTime>=0&&this.count<this.mesh.facetCount;}
  /** Breaks facet f, reached at time t by a crack of length `a` at its far end. */
  breakFacet(f:number,t:number,a:number,cause:number,out:number[]):void {
    if(this.broken[f])return;this.broken[f]=1;this.time[f]=t;this.length[f]=a;this.cause[f]=cause;this.count++;out.push(f);
    for(const v of [this.mesh.facetEnds[2*f],this.mesh.facetEnds[2*f+1]]){if(++this.brokenAt[v]===1&&!this.mesh.vertexEdge[v])this.tips.push(v);}
    if(this.breakTime<0){this.breakTime=t;this.origin[0]=this.mesh.facetMid[2*f];this.origin[1]=this.mesh.facetMid[2*f+1];}
  }
  /** Breaks the facets the rules break at time t, from `stress` (initiation) and `principal`, `direction` (propagation);
   * returns them. `evaluate(f, tip)` fills a facet's `stress` (tip false) or its `principal` and `direction` (tip true); it
   * is called at most once each per facet. With `initiate` false no facet is checked for initiation (the caller knows none
   * can reach the strength), and only the facets at crack tips are evaluated. */
  update(t:number,evaluate:(f:number,tip:boolean)=>void,initiate=true):number[] {
    const m=this.mesh,L=this.law,F=m.facetCount,out:number[]=[],limit=L.strength+L.prestress,stamp=++this.stamp,seen=this.seen,seenTip=this.seenTip;
    const read=(f:number)=>{if(seen[f]!==stamp){seen[f]=stamp;evaluate(f,false);}};
    const readTip=(f:number)=>{if(seenTip[f]!==stamp){seenTip[f]=stamp;evaluate(f,true);}};
    if(initiate)for(let f=0;f<F;f++){
      if(this.broken[f])continue;read(f);const s=this.stress[f];
      if(this.breakTime<0&&s>this.peakStress)this.peakStress=s;
      if(s>=limit)this.breakFacet(f,t,m.facetLength[f],1,out);
    }
    if(L.dicingSpeed>0&&this.breakTime>=0){
      const reach=L.dicingSpeed*(t-this.breakTime);
      for(let f=0;f<F;f++)if(!this.broken[f]&&Math.hypot(m.facetMid[2*f]-this.origin[0],m.facetMid[2*f+1]-this.origin[1])<=reach)this.breakFacet(f,t,m.facetLength[f],4,out);
    }
    // Propagation from the tips, facet by facet, as far as the crack speed allows by t.
    for(let changed=true;changed;){
      changed=false;const tips=this.tips;this.tips=[];
      for(const v of tips){
        if(this.brokenAt[v]!==1){continue;}
        let g=-1;for(const f of m.vertexFacets[v])if(this.broken[f]){g=f;break;}
        const a=this.length[g],t0=this.time[g],x=m.vertexX[v],y=m.vertexY[v];let best=-1,second=-1,kBest=0,aBest=-2,aSecond=-2,sharp=-1,aSharp=-2,bx=0,by=0,cx=0,cy=0,sx=0,sy=0;
        // The direction the crack arrives in (from the far end of its last facet to the tip).
        const eg=m.facetEnds[2*g]===v?1:0,lg=m.facetLength[g]||1,inX=(x-m.facetPoints[4*g+2*eg])/lg,inY=(y-m.facetPoints[4*g+2*eg+1])/lg;
        // The way the crack is heading: the direction it ran last (perpendicular to sigma_1), or from a facet that opened on
        // its own, along that facet. The crack direction at the next facet is turned to agree with it, so that a crack never
        // reverses where its path turns across sigma_1.
        const run=this.cause[g]===2||this.cause[g]===3,hx=run?this.heading[2*g]:inX,hy=run?this.heading[2*g+1]:inY;
        for(const f of m.vertexFacets[v]){
          if(this.broken[f])continue;readTip(f);
          const K=L.bendingFactor*this.principal[f]*Math.sqrt(Math.PI*a);if(K<L.toughness)continue;
          // How well the facet runs perpendicular to the principal stress, onward: its direction against the crack direction
          // (perpendicular to sigma_1, turned to point the way the crack came), 1 exactly, -1 back.
          const e=m.facetEnds[2*f]===v?1:0,l=m.facetLength[f]||1,dx=(m.facetPoints[4*f+2*e]-x)/l,dy=(m.facetPoints[4*f+2*e+1]-y)/l;
          let tx=-this.direction[2*f+1],ty=this.direction[2*f];if(tx*hx+ty*hy<0){tx=-tx;ty=-ty;}
          const align=dx*tx+dy*ty;if(align<=0)continue;
          // A running crack does not turn back: it goes on within TURN of the way it came. Where the network offers no such
          // facet it takes the best of those within 105 degrees that still lead onward, rather than stop for want of a path.
          const turn=dx*inX+dy*inY;if(turn<TURN){if(turn>=-TURN&&align>aSharp){sharp=f;aSharp=align;sx=tx;sy=ty;}continue;}
          if(align>aBest){second=best;aSecond=aBest;cx=bx;cy=by;best=f;aBest=align;kBest=K;bx=tx;by=ty;}else if(align>aSecond){second=f;aSecond=align;cx=tx;cy=ty;}
        }
        if(best<0&&sharp>=0){best=sharp;kBest=0;bx=sx;by=sy;}
        // The crack reaches the chosen facet's far end only after its length at the crack speed: until then it waits.
        if(best<0||t0+m.facetLength[best]/L.speed>t){this.tips.push(v);continue;}
        if(second>=0&&t0+m.facetLength[second]/L.speed>t)second=-1;
        // A branch shares the crack's energy with the other: each goes on as a crack of half the length (K / sqrt 2), so a
        // crack branches again only once it has doubled its length.
        const branching=second>=0&&kBest>=L.branch*L.toughness,ahead=branching?a/2:a;
        this.breakFacet(best,t0+m.facetLength[best]/L.speed,ahead+m.facetLength[best],2,out);this.heading[2*best]=bx;this.heading[2*best+1]=by;changed=true;
        if(branching){this.breakFacet(second,t0+m.facetLength[second]/L.speed,ahead+m.facetLength[second],3,out);this.heading[2*second]=cx;this.heading[2*second+1]=cy;}
      }
    }
    return out;
  }
  /** Breaks every intact facet between a cell in `inside` and one outside (a piece let go as a whole); returns them. */
  separate(inside:Uint8Array,t:number):number[] {
    const m=this.mesh,out:number[]=[];
    for(let f=0;f<m.facetCount;f++)if(!this.broken[f]&&inside[m.facetCells[2*f]]!==inside[m.facetCells[2*f+1]])this.breakFacet(f,t,m.facetLength[f],5,out);
    return out;
  }
  /** Connected pieces: cells joined by intact facets. Returns the piece of each cell (the smallest cell index in it). */
  pieces():Int32Array {
    const m=this.mesh,parent=new Int32Array(m.cellCount);for(let i=0;i<parent.length;i++)parent[i]=i;
    const find=(n:number):number=>{while(parent[n]!==n){parent[n]=parent[parent[n]];n=parent[n];}return n;};
    for(let f=0;f<m.facetCount;f++){if(this.broken[f])continue;const a=find(m.facetCells[2*f]),b=find(m.facetCells[2*f+1]);if(a!==b)parent[Math.max(a,b)]=Math.min(a,b);}
    for(let i=0;i<parent.length;i++)parent[i]=find(i);return parent;
  }
}
