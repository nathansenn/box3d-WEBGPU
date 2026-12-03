/**
 * The Studio's bridge study on the SI suspension models. This adapter keeps the Studio's runtime contract (fixed 120 Hz
 * steps, snapshots of 148 drawn particles and the drawn link topology) and fills it from an SI model: deck particles are
 * the girder nodes, cable particles the main cable points and saddles, and a link is broken when its member has failed.
 * Readings in SI travel in `snapshot.si`.
 *
 * Two SI models stand behind it, chosen by the bridge `condition` (SI_BRIDGE_CONDITIONS):
 *  - 'as-built' (default): src/engine/si-suspension.ts, the validated small-displacement model (linear frame elements,
 *    Newton cable network). Hangers fail; nothing else can, and the deck cannot fall.
 *  - the other conditions: src/engine/si-suspension-collapse.ts, the same bridge as a large-displacement model in which
 *    every strand ruptures at its breaking force (reduced for a stated corrosion section loss), steel members yield,
 *    hinge and tear, bearings tear from their piers, and the deck falls onto the riverbed under gravity.
 *
 * Controls, in SI: `targetLoad` is the pedestrian crowd in kN/m^2 (on the east half, or on the whole deck for the
 * conditions that say so; it builds up at 0.5 kN/m^2 per second), `wind` the lateral load on the deck in kN/m, and `cuts`
 * the number of hangers cut on the upstream cable (z < 0), from midspan outwards.
 */
import { FailureSimulation, FIXED_DT, STUDIES, STUDIO_SI_BRIDGE_BACKEND, RIVER_CURRENT, RIVER_SURFACE_Y, registerSiBridgeStudy, terrainHeight, type FailureEvent, type Snapshot, type SiBridgeReadout } from './physics.ts';
import type { StateObject, StateValue } from '../engine/checkpoint.ts';
import { SiSuspensionBridge, SiSuspensionStatics, structureOnlyWorld, suspensionLayout, type SiSuspensionLayout } from '../engine/si-suspension.ts';
import { SiSuspensionCollapse, strandAreas, type SiCollapseEvent } from '../engine/si-suspension-collapse.ts';

/** Crowd build-up, kN/m^2 per second. */
export const SI_BRIDGE_CROWD_RATE = .5;
/** The crowd covers these panels (the east half of the deck). */
export const SI_BRIDGE_CROWD_PANELS = Object.freeze({ from: 18, to: 36 });
/** The whole deck, for the conditions whose crowd covers it. */
export const SI_BRIDGE_FULL_DECK = Object.freeze({ from: 0, to: 36 });
/** Order in which hangers of the upstream cable are cut: midspan, then alternately west and east of it. */
export const SI_BRIDGE_CUT_ORDER = Object.freeze([18, 17, 19, 16, 20, 15, 21, 14]);
export const SI_BRIDGE_MAX_CUTS = 6;
/** Frame and cable damping, 1/s (mass-proportional): about 0.6 % of critical in the first vertical mode. */
export const SI_BRIDGE_DAMPING = Object.freeze({ frame: .1, cable: .1 });
/** Remaining metallic area at a corroded strand socket: 22 %, the lowest of the 22 to 27 % that the Taiwan Transportation
 * Safety Board measured in the corroded strands of the Nanfang'ao bridge, which collapsed in 2019 (docs/SI_BRIDGE.md). */
export const SI_BRIDGE_CORRODED_AREA = .22;

export interface SiBridgeCondition {
  readonly id: string; readonly name: string;
  /** 'linear': the validated small-displacement model; 'large': the large-displacement collapse model. */
  readonly model: 'linear' | 'large';
  /** Where the crowd stands. */
  readonly crowd: 'east' | 'full';
  /** Strands with corroded sockets, and the area left there. */
  readonly corrosion: null | { readonly kind: 'backstay' | 'hanger'; readonly side?: 0 | 1; readonly station?: number; readonly remaining: number };
  readonly description: string;
}
/** The bridge conditions the Studio offers. Inputs are stated in docs/SI_BRIDGE.md with their sources. */
export const SI_BRIDGE_CONDITIONS: readonly SiBridgeCondition[] = Object.freeze([
  { id: 'as-built', name: 'As built', model: 'linear', crowd: 'east', corrosion: null,
    description: 'The bridge as designed, on the validated small-displacement model.' },
  { id: 'as-built-large', name: 'As built · large-displacement model', model: 'large', crowd: 'east', corrosion: null,
    description: 'The same bridge on the large-displacement collapse model: every member can rupture, but none reaches its strength under the Studio\'s loads.' },
  { id: 'corroded-backstay', name: 'Corroded backstay socket', model: 'large', crowd: 'full', corrosion: { kind: 'backstay', side: 0, station: 0, remaining: SI_BRIDGE_CORRODED_AREA },
    description: 'The upstream west backstay keeps 22 % of its area at its anchorage socket (the worst corroded strands of the Nanfang\'ao bridge); the crowd covers the whole deck.' },
  { id: 'corroded-hangers', name: 'Corroded hanger sockets', model: 'large', crowd: 'east', corrosion: { kind: 'hanger', remaining: SI_BRIDGE_CORRODED_AREA },
    description: 'Every hanger keeps 22 % of its area at its socket; the crowd is on the east half.' },
]);
export const siBridgeCondition = (id: string): SiBridgeCondition => {
  const c = SI_BRIDGE_CONDITIONS.find(c => c.id === id); if (!c) throw new RangeError(`Unknown bridge condition: ${id}.`); return c;
};

/** What a reader of this study needs to know, from docs/SI_BRIDGE.md. */
export const SI_BRIDGE_SCOPE = 'SI model: steel frame elements (deck grillage, portal towers), tension-only steel strands with exact geometry (main cables, backstays, hangers), coupled each step. Not modelled: contact, buckling, yielding, cable slip on the saddles, aerodynamics beyond a static lateral load, timber stiffness. Utilisations are linear-elastic indicators, not a design check.';
/** The same for the large-displacement model of the corroded and the collapse conditions. */
export const SI_BRIDGE_COLLAPSE_SCOPE = 'SI large-displacement model: steel bars and plastic hinges that yield and tear, strands that rupture at their breaking force less the stated corrosion, bearings that tear from the piers, ground, riverbed and pier contact, buoyancy and drag in the river. Not modelled: member-to-member contact, local and lateral-torsional buckling, torsion, strand bending, saddle and clamp slip; pedestrians are mass on the deck.';

let template: { layout: SiSuspensionLayout; statics: SiSuspensionStatics } | undefined;
/** Form-finding once per realm: every study starts from a copy of the same form-found statics. */
function form(): { layout: SiSuspensionLayout; statics: SiSuspensionStatics } {
  if (!template) {
    const layout = suspensionLayout(), gravity = -structureOnlyWorld().gravity()[1];
    template = { layout, statics: new SiSuspensionStatics(layout, { gravity }) };
  }
  return template;
}

type Engine = SiSuspensionBridge | SiSuspensionCollapse;

export class SiBridgeStudy extends FailureSimulation {
  readonly layout: SiSuspensionLayout;
  private built?: Engine;
  private conditionId = 'as-built';
  /** The bridge condition: which model runs and with what corrosion. Set it before the first step (a reset changes it). */
  get condition(): string { return this.conditionId; }
  set condition(id: string) {
    siBridgeCondition(id);
    if (id === this.conditionId) return;
    if (this.built) throw new RangeError('The bridge condition is fixed once the model is built; reset the study to change it.');
    this.conditionId = id;
  }
  /** The time-stepped SI model, built on first use: a copy that only draws (the Studio's main thread, whose model
   * steps in a worker) never builds it and shows the form-found dead-load state. */
  get engine(): Engine {
    if (!this.built) {
      const { layout, statics } = form(), c = siBridgeCondition(this.conditionId);
      const own = new SiSuspensionStatics(layout, { gravity: statics.gravity, formFrom: statics });
      if (c.model === 'linear') this.built = new SiSuspensionBridge(structureOnlyWorld(), layout, { statics: own, damping: SI_BRIDGE_DAMPING.frame, cableDamping: SI_BRIDGE_DAMPING.cable });
      else {
        const k = c.corrosion;
        const strandArea = k ? strandAreas(own, s => s.kind === k.kind && (k.side === undefined || s.side === k.side) && (k.station === undefined || s.station === k.station), k.remaining) : undefined;
        this.built = new SiSuspensionCollapse(own, { damping: SI_BRIDGE_DAMPING.frame, ...(strandArea ? { strandArea } : {}), ground: terrainHeight, water: { level: RIVER_SURFACE_Y, current: RIVER_CURRENT } });
      }
    }
    return this.built;
  }
  /** The validated small-displacement model ('as-built'). */
  get model(): SiSuspensionBridge {
    const e = this.engine; if (!(e instanceof SiSuspensionBridge)) throw new RangeError('This bridge condition runs on the large-displacement model (see `engine`).'); return e;
  }
  /** Hangers to cut (control). */
  cuts = 0;
  private cut = 0;
  /** Hangers the control has cut so far (each cut fails one hanger that was still carrying). */
  private cutCount = 0;
  private appliedCrowd = 0; private appliedWind = 0;
  private yielded = false;
  private readonly failedSeen = new Set<number>();
  /** Events of the large-displacement model already passed on. */
  private eventsSeen = 0;
  /** PBD hanger link of each SI segment (-1 for other segments), and the hanger segment of each link (-1 otherwise). */
  private readonly linkOfSegment: Int32Array; private readonly segmentOfLink: Int32Array;
  /** For the large-displacement model: the main cable segment of each drawn cable link and the girder element of each deck link. */
  private readonly mainOfLink: Int32Array; private readonly girderOfLink: Int32Array;
  private readonly p3: [number, number, number] = [0, 0, 0];

  constructor(controls: { targetLoad?: number; wind?: number; cuts?: number; condition?: string } = {}) {
    super('bridge', {}, STUDIO_SI_BRIDGE_BACKEND);
    const { layout } = form();
    this.layout = layout;
    this.targetLoad = 0; this.wind = 0; this.strength = 1; this.load = 0;
    this.linkOfSegment = new Int32Array(layout.segments.length).fill(-1); this.segmentOfLink = new Int32Array(this.links.length).fill(-1);
    this.mainOfLink = new Int32Array(this.links.length).fill(-1); this.girderOfLink = new Int32Array(this.links.length).fill(-1);
    const main = [new Int32Array(layout.params.panels + 1).fill(-1), new Int32Array(layout.params.panels + 1).fill(-1)];
    layout.segments.forEach((s, i) => { if (s.kind === 'main') main[s.side][s.station] = i; });
    this.links.forEach((link, index) => {
      const station = Math.floor(link.a / 4), side = link.a % 4;
      if (link.kind === 'hanger') {
        const segment = layout.hangers[side][station];
        if (segment >= 0) { this.linkOfSegment[segment] = index; this.segmentOfLink[index] = segment; }
      } else if (link.kind === 'cable' && side >= 2 && Math.floor(link.b / 4) === station + 1) this.mainOfLink[index] = main[side - 2][station + 1];
      else if (link.kind === 'deck' && side < 2 && Math.floor(link.b / 4) === station + 1) this.girderOfLink[index] = layout.girderElements[side][station];
    });
    Object.assign(this, controls);
  }
  private get crowdPanels() { return siBridgeCondition(this.conditionId).crowd === 'full' ? SI_BRIDGE_FULL_DECK : SI_BRIDGE_CROWD_PANELS; }

  /** Unstressed length (m) of the SI hanger drawn by link `link`, or 0 for a link that is not an SI hanger. */
  hangerLength(link: number): number { const segment = this.segmentOfLink[link] ?? -1; return segment >= 0 ? form().statics.restLengths[segment] : 0; }
  /** Hanger segment cut by the n-th cut. */
  cutSegment(n: number): number { return this.layout.hangers[0][SI_BRIDGE_CUT_ORDER[n]]; }
  /** Is drawn link `i` broken in the running model? */
  private linkBroken(i: number): boolean {
    const m = this.engine, segment = this.segmentOfLink[i];
    if (segment >= 0) return m.isFailed(segment);
    if (m instanceof SiSuspensionCollapse) {
      if (this.mainOfLink[i] >= 0) return m.segmentBroken(this.mainOfLink[i]);
      if (this.girderOfLink[i] >= 0) return m.elementBroken(this.girderOfLink[i]);
    }
    return false;
  }

  override step(dt = FIXED_DT): void {
    if (Math.abs(dt - FIXED_DT) > 1e-12) throw new RangeError('The SI bridge steps at the Studio\'s fixed 120 Hz only.');
    if (!(this.targetLoad >= 0 && this.targetLoad <= 10) || !(this.wind >= -5 && this.wind <= 5)) throw new RangeError('Crowd 0 to 10 kN/m^2 and wind -5 to 5 kN/m.');
    const m = this.engine;
    this.load += Math.min(dt * SI_BRIDGE_CROWD_RATE, Math.max(-dt * SI_BRIDGE_CROWD_RATE, this.targetLoad - this.load));
    if (Math.abs(this.load - this.targetLoad) < 1e-9) this.load = this.targetLoad;
    if (this.load !== this.appliedCrowd) {
      m.setCrowd(this.load > 0 ? { pressure: this.load * 1e3, ...this.crowdPanels } : null);
      this.appliedCrowd = this.load;
    }
    if (this.wind !== this.appliedWind) { m.setWind(this.wind * 1e3); this.appliedWind = this.wind; }
    const wanted = Math.max(0, Math.min(SI_BRIDGE_MAX_CUTS, Math.round(this.cuts)));
    while (this.cut < wanted) {
      const segment = this.cutSegment(this.cut++);
      if (m.failHanger(segment)) {
        this.failedSeen.add(segment); this.cutCount++;
        this.events.push({ time: this.time, type: 'break', message: `Hanger ${this.hangerLabel(segment)} cut`, connection: this.linkOfSegment[segment] });
      }
    }
    m.step();
    this.time = m.out.time;
    if (m instanceof SiSuspensionCollapse) this.collapseEvents(m);
    else for (const segment of m.failed) if (!this.failedSeen.has(segment)) {
      this.failedSeen.add(segment);
      this.events.push({ time: this.time, type: 'break', message: `Hanger ${this.hangerLabel(segment)} ruptured over its breaking force`, connection: this.linkOfSegment[segment] });
    }
    const out = m.out;
    if (!this.yielded && Math.max(out.girderUtilisation, out.crossbeamUtilisation, out.towerUtilisation, out.maxHangerUtilisation, out.maxMainUtilisation) >= 1) {
      this.yielded = true;
      this.events.push({ time: this.time, type: 'yield', message: m instanceof SiSuspensionCollapse ? 'A member reaches its stated strength' : 'A member reaches its stated strength (linear-elastic indicator)', connection: 0 });
    }
    let broken = 0;
    for (let i = 0; i < this.links.length; i++) {
      // A failed member is a broken link with full damage, as the Studio's checkpoint requires.
      if (this.linkBroken(i)) { broken++; if (!this.links[i].broken) { this.links[i].broken = true; this.links[i].damage = 1; } }
    }
    this.brokenCount = broken; this.topologyVersion = broken;
  }
  /** Passes the large-displacement model's events on as Studio events (cuts are reported by step()). */
  private collapseEvents(m: SiSuspensionCollapse): void {
    for (; this.eventsSeen < m.events.length; this.eventsSeen++) {
      const e: SiCollapseEvent = m.events[this.eventsSeen];
      if (e.kind === 'cut') continue;
      if (e.kind === 'hanger') this.failedSeen.add(e.index);
      // The Studio keeps one yield event (the first plastic hinge; the readings count the rest) and one collapse event.
      if (e.kind === 'hinge') { if (!this.yielded) { this.yielded = true; this.events.push({ time: e.time, type: 'yield', message: e.message, connection: 0 }); } continue; }
      if (e.kind === 'water') { if (!this.collapseRecorded) { this.collapseRecorded = true; this.events.push({ time: e.time, type: 'collapse', message: e.message, connection: -1 }); } continue; }
      const connection = e.kind === 'hanger' ? this.linkOfSegment[e.index] : e.kind === 'main' ? this.mainOfLink.indexOf(e.index) : 0;
      const type: FailureEvent['type'] = 'break';
      this.events.push({ time: e.time, type, message: e.message, connection: Math.max(0, connection) });
    }
  }
  hangerLabel(segment: number): string { const s = this.layout.segments[segment]; return `${s.side === 0 ? 'U' : 'D'}${s.station}`; }

  override deflection(): number { if (!this.built) return 0; let drop = 0; for (const value of this.built.out.deckDeflection) drop = Math.max(drop, -value); return drop; }
  /** The snapshot of a model not built yet: the form-found dead-load state of the shared statics, at rest. */
  private deadSnapshot(target: Snapshot): Snapshot {
    const { statics: s } = form(), L = this.layout, u = s.dead.displacements, N = L.params.panels, p: [number, number, number] = [0, 0, 0], si = target.si!;
    for (let j = 0; j <= N; j++) for (let side = 0; side < 2; side++) {
      target.positions.set(s.endPosition(L.girders[side][j], u, p), (j * 4 + side) * 3);
      const point = L.cablePoints[side][j];
      target.positions.set(s.endPosition(point >= 0 ? -point - 1 : L.towers[j === 0 ? 0 : 1].saddles[side], u, p), (j * 4 + 2 + side) * 3);
    }
    target.strains.fill(0); target.broken.fill(0); target.topologyVersion = 0; target.topologyIdentity = 'si-bridge:'; target.punchY = 0;
    Object.assign(target.response, { time: 0, load: 0, deflection: 0, strain: 0, broken: 0, damage: 0, plastic: 0, phase: 'Ready' });
    let hanger = 0, main = 0;
    L.segments.forEach((seg, i) => { if (seg.kind === 'hanger') hanger = Math.max(hanger, s.dead.tensions[i]); else main = Math.max(main, s.dead.tensions[i]); });
    const c = siBridgeCondition(this.conditionId);
    Object.assign(si, { crowd: 0, wind: 0, hangersFailed: 0, hangersCut: 0, midspan: 0, drop: 0, lateral: 0, maxHanger: hanger / 1e3, hangerUtilisation: hanger / L.params.hanger.breakingLoad, maxMain: main / 1e3, mainUtilisation: main / L.params.mainCable.breakingLoad, girderStress: 0, girderUtilisation: 0, towerUtilisation: 0, saddle: 0,
      model: c.model, condition: c.id, strandsRuptured: 0, steelRuptured: 0, bearingsBroken: 0, plasticHinges: 0, backstaysBroken: 0, lowestDeck: L.params.deckY, deckInWater: 0 });
    si.saddles.fill(0);
    for (let side = 0; side < 2; side++) for (let j = 1; j < N; j++) si.hangers[side * (N - 1) + j - 1] = s.dead.tensions[L.hangers[side][j]] / 1e3;
    return target;
  }

  override createSnapshotTarget(): Snapshot {
    const target: Snapshot = {
      study: 'bridge', positions: new Float32Array(this.nodes.length * 3), broken: new Uint8Array(this.links.length), strains: new Float32Array(this.nodes.length),
      topologyVersion: 0, topologyIdentity: '', punchY: 0, response: { time: 0, load: 0, deflection: 0, strain: 0, broken: 0, damage: 0, plastic: 0, phase: '' },
      si: { crowd: 0, wind: 0, hangersFailed: 0, hangersCut: 0, midspan: 0, drop: 0, lateral: 0, maxHanger: 0, hangerUtilisation: 0, maxMain: 0, mainUtilisation: 0, girderStress: 0, girderUtilisation: 0, towerUtilisation: 0, saddle: 0, hangers: new Array(70).fill(0),
        model: 'linear', condition: 'as-built', strandsRuptured: 0, steelRuptured: 0, bearingsBroken: 0, plasticHinges: 0, backstaysBroken: 0, lowestDeck: 0, deckInWater: 0, saddles: new Array(12).fill(0) },
    };
    return this.snapshotInto(target);
  }
  override snapshotInto(target: Snapshot): Snapshot {
    if (!target || target.study !== 'bridge' || !(target.positions instanceof Float32Array) || target.positions.length !== this.nodes.length * 3 ||
      !(target.strains instanceof Float32Array) || target.strains.length !== this.nodes.length || !(target.broken instanceof Uint8Array) || target.broken.length !== this.links.length ||
      !target.si || target.si.hangers.length !== 70 || !Array.isArray(target.si.saddles) || target.si.saddles.length !== 12) throw new RangeError('Invalid Studio snapshot target: expected independent, writable buffers for the SI bridge');
    if (!this.built) return this.deadSnapshot(target);
    const L = this.layout, m = this.built, out = m.out, p = this.p3, N = L.params.panels, threshold = STUDIES.bridge.threshold;
    const large = m instanceof SiSuspensionCollapse;
    // Utilisation of the girders at each station (largest of the elements that meet there) and of the cables at each panel point.
    let girderAt: Float64Array;
    if (m instanceof SiSuspensionCollapse) girderAt = m.out.girderAt;
    else {
      girderAt = new Float64Array((N + 1) * 2);
      const s = m.statics;
      for (let side = 0; side < 2; side++) for (let j = 0; j < N; j++) {
        const ratio = s.memberStress(L.girderElements[side][j], m.frame.couplingViews().displacements) / L.params.girder.yieldStress;
        girderAt[2 * j + side] = Math.max(girderAt[2 * j + side], ratio); girderAt[2 * (j + 1) + side] = Math.max(girderAt[2 * (j + 1) + side], ratio);
      }
    }
    let lateral = 0, drop = 0;
    for (let j = 0; j <= N; j++) {
      for (let side = 0; side < 2; side++) {
        const deck = j * 4 + side, cable = j * 4 + 2 + side;
        m.nodePosition(L.girders[side][j], p);target.positions.set(p, deck * 3);
        const point = L.cablePoints[side][j];
        if (point >= 0) m.endPosition(L.hangers[side][j], 0, p); else m.nodePosition(L.towers[j === 0 ? 0 : 1].saddles[side], p);
        target.positions.set(p, cable * 3);
        const hanger = L.hangers[side][j];
        target.strains[deck] = girderAt[2 * j + side] * threshold;
        target.strains[cable] = (hanger >= 0 ? out.utilisation[hanger] : 0) * threshold;
        lateral = Math.max(lateral, Math.abs(target.positions[deck * 3 + 2] - this.nodes[deck].rest[2]));
      }
      drop = Math.max(drop, -out.deckDeflection[j]);
    }
    const brokenLinks: number[] = [];
    for (let i = 0; i < this.links.length; i++) { const b = this.linkBroken(i); target.broken[i] = b ? 1 : 0; if (b) brokenLinks.push(i); }
    target.topologyVersion = brokenLinks.length;
    target.topologyIdentity = large ? `si-bridge-large:${brokenLinks.join(',')}` : `si-bridge:${[...m.failed].sort((a, b) => a - b).join(',')}`;
    target.punchY = 0;
    let saddle = 0; for (const value of out.saddleShift) saddle = Math.max(saddle, Math.abs(value));
    const steel = Math.max(out.girderUtilisation, out.crossbeamUtilisation, out.towerUtilisation), strands = Math.max(out.maxHangerUtilisation, out.maxMainUtilisation);
    const r = target.response, si = target.si;
    r.time = this.time; r.load = this.load; r.deflection = drop; r.strain = Math.max(steel, strands); r.broken = m.failed.length;
    r.damage = Math.min(1, out.maxHangerUtilisation); r.plastic = 0;
    const c = siBridgeCondition(this.conditionId);
    si.model = c.model; si.condition = c.id;
    if (m instanceof SiSuspensionCollapse) {
      const o = m.out;
      let backstays = 0;
      L.segments.forEach((s, i) => { if (s.kind === 'backstay' && m.segmentBroken(i)) backstays |= 1 << ((s.station === 0 ? 0 : 2) + s.side); });
      Object.assign(si, { strandsRuptured: o.strandsRuptured, steelRuptured: o.steelRuptured, bearingsBroken: o.bearingsBroken, plasticHinges: o.plasticHinges, backstaysBroken: backstays, lowestDeck: o.lowestDeck, deckInWater: o.deckInWater });
      for (let k = 0; k < 12; k++) si.saddles[k] = o.saddles[k];
      r.plastic = o.plasticHinges;
      r.phase = o.deckInWater > 0 ? 'Collapsed into the river' : o.strandsRuptured > 0 || o.steelRuptured > 0 || o.bearingsBroken > 0 ? 'Collapsing' : o.plasticHinges > 0 ? 'Yielding' : m.failed.length ? 'Hangers failed' : this.load > .02 || this.wind !== 0 ? 'Elastic response' : 'Ready';
    } else {
      Object.assign(si, { strandsRuptured: m.failed.length - this.cutCount, steelRuptured: 0, bearingsBroken: 0, plasticHinges: 0, backstaysBroken: 0, lowestDeck: L.params.deckY - drop, deckInWater: 0 });
      L.towers.forEach((t, ti) => { for (let side = 0; side < 2; side++) { m.nodePosition(t.saddles[side], p); for (let k = 0; k < 3; k++) si.saddles[3 * (2 * ti + side) + k] = p[k] - L.positions[3 * t.saddles[side] + k]; } });
      r.phase = Math.max(steel, strands) >= 1 ? 'Beyond stated strength' : m.failed.length ? 'Hangers failed' : this.load > .02 || this.wind !== 0 ? 'Elastic response' : 'Ready';
    }
    si.crowd = this.load; si.wind = this.wind; si.hangersFailed = m.failed.length; si.hangersCut = this.cutCount;
    si.midspan = -out.midspanDeflection * 1e3; si.drop = drop * 1e3; si.lateral = lateral * 1e3;
    si.maxHanger = out.maxHangerTension / 1e3; si.hangerUtilisation = out.maxHangerUtilisation; si.maxMain = out.maxMainTension / 1e3; si.mainUtilisation = out.maxMainUtilisation;
    si.girderStress = out.girderUtilisation * L.params.girder.yieldStress / 1e6; si.girderUtilisation = out.girderUtilisation; si.towerUtilisation = out.towerUtilisation;
    si.saddle = saddle * 1e3;
    for (let side = 0; side < 2; side++) for (let j = 1; j < N; j++) si.hangers[side * (N - 1) + j - 1] = out.tension[L.hangers[side][j]] / 1e3;
    return target;
  }
  /** The SI model's exact state (saveState of the model that runs) and this adapter's counters. A checkpoint builds the model. */
  protected override saveSIState(): StateObject {
    return { model: this.engine.saveState(), cuts: this.cuts, cut: this.cut, cutCount: this.cutCount, appliedCrowd: this.appliedCrowd, appliedWind: this.appliedWind, yielded: this.yielded,
      failedSeen: Int32Array.from([...this.failedSeen].sort((a, b) => a - b)), condition: this.conditionId, eventsSeen: this.eventsSeen };
  }
  protected override restoreSIState(value: StateValue): void {
    const s = value as Record<string, StateValue>;
    // Checkpoints from before the bridge conditions carry eight fields and are the as-built bridge.
    const keys = s && typeof s === 'object' ? Object.keys(s).length : 0;
    if (!s || typeof s !== 'object' || !('model' in s) || !(s.failedSeen instanceof Int32Array) || typeof s.yielded !== 'boolean' ||
      !['cuts', 'cut', 'cutCount', 'appliedCrowd', 'appliedWind'].every(key => typeof s[key] === 'number') ||
      !(keys === 8 || (keys === 10 && typeof s.condition === 'string' && SI_BRIDGE_CONDITIONS.some(c => c.id === s.condition) && typeof s.eventsSeen === 'number'))) throw new RangeError('Invalid Studio checkpoint: si.bridge');
    if (this.built && (s.condition ?? 'as-built') !== this.conditionId) this.built = undefined;
    this.conditionId = (s.condition as string | undefined) ?? 'as-built';
    this.engine.restoreState(s.model);
    this.cuts = s.cuts as number; this.cut = s.cut as number; this.cutCount = s.cutCount as number;
    this.appliedCrowd = s.appliedCrowd as number; this.appliedWind = s.appliedWind as number; this.yielded = s.yielded as boolean;
    this.eventsSeen = (s.eventsSeen as number | undefined) ?? 0;
    this.failedSeen.clear(); for (const segment of s.failedSeen) this.failedSeen.add(segment);
    let broken = 0; for (let i = 0; i < this.links.length; i++) if (this.linkBroken(i)) broken++;
    this.brokenCount = broken; this.topologyVersion = broken;
  }
}
registerSiBridgeStudy(() => new SiBridgeStudy());
/** Length at which a failed hanger is drawn hanging from its clamp: its unstressed length in the SI model, 0 if the study is not the SI bridge. */
export const hangingLength = (sim: FailureSimulation, link: number): number => sim instanceof SiBridgeStudy ? sim.hangerLength(link) : 0;
export type { SiBridgeReadout };
