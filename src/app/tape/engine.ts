// Le magnéto « tape » : 4 pistes stéréo sur une bande de 5 minutes, comme la bande de l'OP-1, qui enregistre la
// sortie audio de l'OP-Z (son entrée audio USB).
//
// La bande est découpée en blocs d'une seconde par piste, compressés en FLAC (sans perte) au fur et à mesure : un
// bloc reste brut le temps qu'on l'enregistre, puis un worker le compresse dès que l'enregistrement l'a dépassé ;
// la lecture le décompresse juste avant de le jouer. Seuls les blocs enregistrés existent. La lecture programme un AudioBufferSourceNode par bloc, un peu en avance ;
// l'enregistrement passe par un AudioWorklet qui renvoie l'entrée par paquets datés (en trames du contexte audio) :
// chaque paquet est posé à la position de bande correspondante, moins la latence de l'entrée.
// Enregistrer sur une piste remplace ce qu'elle avait à cet endroit (punch in) ; les autres pistes jouent pendant ce
// temps (overdub). Chaque prise peut être annulée.

import { decodeFlac, encodeFlac } from '../../core/flac';
import { EQ_HIGH_F, EQ_LOW_F, EQ_MID_Q, EqProcessor, flatEq, isFlat, type Eq } from '../../core/eq';
import { type Motion, endTime, segments, tapeAt } from './motion';
import { type TapeMix, blockKey, clearAll, loadBlocks, loadMeta, putBlocks, saveMeta } from './store';

export const TRACKS = 4;
export const SECONDS = 300;
/** Pics de la forme d'onde, par seconde de bande. */
export const PEAKS = 50;

const WORKLET = `
class TapeRec extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false; this.n = 0; this.start = 0; this.buf = new Float32Array(4096); this.pk = 0; this.tick = 0;
    this.port.onmessage = (e) => {
      if (!e.data && this.on && this.n) this.flush();
      this.on = !!e.data;
    };
  }
  flush() {
    this.port.postMessage({ start: this.start, data: this.buf.subarray(0, this.n) }, [this.buf.buffer]);
    this.buf = new Float32Array(4096); this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0];
    if (!ch || !ch.length) return true;
    const l = ch[0], r = ch[1] || ch[0];
    for (let i = 0; i < l.length; i++) {
      const a = Math.max(Math.abs(l[i]), Math.abs(r[i]));
      if (a > this.pk) this.pk = a;
      if (this.on) {
        if (this.n === 0) this.start = currentFrame + i;
        this.buf[this.n++] = l[i]; this.buf[this.n++] = r[i];
        if (this.n === this.buf.length) this.flush();
      }
    }
    if (++this.tick >= 16) { this.port.postMessage({ level: this.pk }); this.pk = 0; this.tick = 0; }
    return true;
  }
}
registerProcessor('tape-rec', TapeRec);
`;

export type TapeState = 'stop' | 'play' | 'rec';

/** Un bloc d'une seconde : brut (stéréo 16 bits entrelacée) pendant qu'on l'enregistre, FLAC ensuite. */
interface Blk { raw: Int16Array | null; flac: Uint8Array | null; peaks: Uint8Array; ver: number }

const defaultMix = (): TapeMix => ({ gain: 0.8, pan: 0, mute: false, solo: false });
const clamp1 = (v: number) => (v > 1 ? 1 : v < -1 ? -1 : v);

export class TapeEngine {
  readonly ctx: AudioContext;
  readonly rate: number;
  readonly blocks: Map<number, Blk>[] = Array.from({ length: TRACKS }, () => new Map());
  readonly peaks: Float32Array[] = Array.from({ length: TRACKS }, () => new Float32Array(SECONDS * PEAKS));
  mix: TapeMix[] = Array.from({ length: TRACKS }, defaultMix);
  armed = new Set<number>();
  state: TapeState = 'stop';
  level = 0;
  inputLabel = '';
  inputIsOpz = false;
  /** Latence de l'entrée, en secondes, retirée des prises. */
  latency = 0.01;
  /** La mesure 1 de la grille, en secondes de bande. */
  origin = 0;
  /** Le retard du message de lecture de l'OP-Z sur son son, en ms (calibré). */
  syncMs = 0;
  /** Les cue points, en secondes de bande, dans l'ordre (9 au plus : touches 1 à 9). */
  cues: number[] = [];
  /** Les noms des cues, par position (clé : position en ms). */
  cueNames: Record<string, string> = {};
  /** Les coups de ciseaux, par piste (secondes) : ils séparent les clips. */
  cuts: number[][] = Array.from({ length: TRACKS }, () => []);
  /** En attente du play de l'OP-Z pour enregistrer. */
  waiting = false;
  /** La fenêtre d'enregistrement, en trames de bande : les paquets hors fenêtre sont ignorés. */
  /** Les derniers paquets reçus pendant l'attente, rejoués au départ (le premier coup ne se perd pas). */
  private recent: { start: number; data: Float32Array }[] = [];

  private pos0 = 0;
  private t0 = 0;
  /** Le mouvement en cours (lecture ou enregistrement). */
  private motion: Motion = { pos0: 0, t0: 0, rate: 1, loop: null, length: SECONDS };
  /** Les mouvements de la prise en cours, datés : un changement de vitesse en route se pose au bon endroit. */
  private recMotions: { from: number; m: Motion }[] = [];
  /** La fenêtre d'enregistrement, en temps du contexte. */
  private recFrom = Infinity;
  private recTo = Infinity;
  /** Retard retiré en plus de la latence d'entrée (la sortie, quand on joue sur ce qu'on entend). */
  private comp = 0;
  /** Le dernier échantillon écrit par piste (pour remplir entre deux, à vitesse autre que 1). */
  private lastW: ({ g: number; l: number; r: number } | null)[] = [];
  /** Quand chaque bloc chaud a été touché pour la dernière fois (temps du contexte). */
  private hotAt = new Map<string, number>();
  private bufCache = new Map<string, AudioBuffer>();
  /** Vitesse (0,5 à 2 : une octave de part et d'autre), sens, boucle. */
  speed = 1;
  reverse = false;
  loop: [number, number] | null = null;
  loopOn = false;
  private gains: GainNode[] = [];
  private eqs: [BiquadFilterNode, BiquadFilterNode, BiquadFilterNode][] = [];
  private pans: StereoPannerNode[] = [];
  private master: GainNode;
  private scheduled = new Map<string, AudioBufferSourceNode>();
  private timer = 0;
  private stream: MediaStream | null = null;
  private rec: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  /** La prise en cours, puis la dernière : l'état d'avant de chaque bloc touché (null : il n'existait pas). */
  private take = new Map<string, Blk | null>();
  /** L'historique : pour chaque prise ou montage, l'état d'avant des blocs touchés (le plus récent à la fin). */
  private history: Map<string, Blk | null>[] = [];
  /** Les blocs à enregistrer dans IndexedDB (déjà en FLAC, ou effacés). */
  private dirty = new Set<string>();
  /** Les blocs bruts de la prise en cours, à compresser quand l'enregistrement les a dépassés. */
  private hot = new Set<string>();
  private worker: Worker | null = null;
  private jobs = new Map<number, (flac: Uint8Array) => void>();
  private jobId = 0;
  /** Les blocs FLAC décompressés récemment, pour la lecture. */
  private cache = new Map<string, Int16Array>();
  private listeners = new Set<() => void>();

  private constructor(ctx: AudioContext) {
    this.ctx = ctx;
    this.rate = ctx.sampleRate;
    this.master = ctx.createGain();
    this.master.connect(ctx.destination);
    for (let t = 0; t < TRACKS; t++) {
      const g = ctx.createGain(), p = ctx.createStereoPanner();
      // égaliseur : plateau grave, cloche médium, plateau aigu, puis volume et pan
      const lo = ctx.createBiquadFilter(), mid = ctx.createBiquadFilter(), hi = ctx.createBiquadFilter();
      lo.type = 'lowshelf'; lo.frequency.value = EQ_LOW_F; lo.gain.value = 0;
      mid.type = 'peaking'; mid.frequency.value = 1000; mid.Q.value = EQ_MID_Q; mid.gain.value = 0;
      hi.type = 'highshelf'; hi.frequency.value = EQ_HIGH_F; hi.gain.value = 0;
      lo.connect(mid).connect(hi).connect(g);
      g.connect(p).connect(this.master);
      this.gains.push(g); this.pans.push(p); this.eqs.push([lo, mid, hi]);
    }
  }

  /** Ouvre la bande gardée dans le navigateur (à sa fréquence d'origine, s'il y en a une). */
  static async open(): Promise<TapeEngine> {
    const meta = await loadMeta().catch(() => undefined);
    const ctx = new AudioContext({ latencyHint: 'interactive', ...(meta?.rate ? { sampleRate: meta.rate } : {}) });
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const e = new TapeEngine(ctx);
    if (meta?.mix?.length === TRACKS) e.mix = meta.mix.map((m) => ({ ...defaultMix(), ...m }));
    e.origin = meta?.origin ?? 0;
    e.syncMs = meta?.syncMs ?? 0;
    e.loop = meta?.loop ?? null;
    e.loopOn = !!meta?.loopOn && !!e.loop;
    e.cueNames = meta?.cueNames ?? {};
    if (meta?.cuts?.length === TRACKS) e.cuts = meta.cuts.map((c) => [...c].sort((a, b) => a - b));
    e.cues = (meta?.cues ?? []).filter((c) => c >= 0 && c <= SECONDS).sort((a, b) => a - b).slice(0, 9);
    for (const [k, v] of await loadBlocks().catch(() => [])) {
      const [t, b] = k.split(':').map(Number) as [number, number];
      if (!(t >= 0 && t < TRACKS && b >= 0 && b < SECONDS)) continue;
      if (v instanceof Int16Array) {
        // le son brut des premières versions : compressé maintenant
        if (v.length !== e.rate * 2) continue;
        e.blocks[t]!.set(b, { raw: v, flac: null, peaks: new Uint8Array(PEAKS), ver: 0 });
        e.peaksOf(t, b);
        e.compress(t, b);
      } else {
        e.blocks[t]!.set(b, { raw: null, flac: new Uint8Array(v.flac), peaks: new Uint8Array(v.peaks), ver: 0 });
        e.showPeaks(t, b);
      }
    }
    e.applyMix();
    if (!meta) e.saveMeta();
    // l'OP-Z qu'on entendait la dernière fois : on rebranche (Chrome se souvient de la permission)
    if (e.monitorOn) void e.openInput().catch(() => { e.monitorOn = false; e.emit(); });
    return e;
  }

  subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private emit() { for (const f of this.listeners) f(); }

  // -- position ------------------------------------------------------------------------------------------------

  position(): number {
    if (this.state === 'stop') return this.pos0;
    return tapeAt(this.motion, this.ctx.currentTime);
  }

  /** La vitesse signée de la bande. */
  get rateNow() { return this.speed * (this.reverse ? -1 : 1); }
  private loopNow(): [number, number] | null {
    return this.loopOn && this.loop && this.loop[1] - this.loop[0] >= 0.05 ? this.loop : null;
  }
  /** Le mouvement qui part de `pos` au temps `t`, avec la vitesse, le sens et la boucle actuels. */
  private moveFrom(pos: number, t: number): Motion {
    const rate = this.rateNow, loop = this.loopNow();
    let p = Math.max(0, Math.min(SECONDS, pos));
    if (loop && (p < loop[0] || p > loop[1])) p = rate > 0 ? loop[0] : loop[1];
    if (!loop && rate > 0 && p >= SECONDS - 0.01) p = 0;
    if (!loop && rate < 0 && p <= 0.01) p = this.end() || SECONDS;
    return { pos0: p, t0: t, rate, loop, length: SECONDS };
  }

  /** Change vitesse, sens ou boucle en route : on repart d'ici avec le nouveau mouvement. */
  private retime() {
    if (this.state === 'stop') { this.emit(); return; }
    const now = this.ctx.currentTime, p = this.position();
    for (const x of this.scheduled.values()) { try { x.stop(); } catch { /* fini */ } }
    this.scheduled.clear();
    this.motion = this.moveFrom(p, now);
    if (this.state === 'rec') { this.recMotions.push({ from: now, m: this.motion }); this.lastW = []; }
    this.schedule();
    this.emit();
  }
  setSpeed(v: number) { this.speed = Math.max(0.5, Math.min(2, v)); this.retime(); }
  setReverse(on: boolean) { this.reverse = on; this.retime(); }
  setLoop(range: [number, number] | null, on = !!range) {
    this.loop = range ? [Math.max(0, Math.min(range[0], range[1])), Math.min(SECONDS, Math.max(range[0], range[1]))] : null;
    this.loopOn = on && !!this.loop;
    this.saveMeta();
    this.retime();
  }
  setLoopOn(on: boolean) { this.loopOn = on && !!this.loop; this.saveMeta(); this.retime(); }

  /** La fin de ce qui est enregistré, en secondes (0 : bande vierge). */
  end(): number {
    let e = 0;
    for (const m of this.blocks) for (const b of m.keys()) e = Math.max(e, b + 1);
    return e;
  }

  /** Mo utilisés en mémoire par la bande. */
  megabytes(): number {
    let n = 0;
    for (const m of this.blocks) for (const k of m.values()) n += k.flac ? k.flac.length : (k.raw?.length ?? 0) * 2;
    return n / 1e6;
  }

  /** La part prise par la compression (FLAC / brut), sur les blocs déjà compressés. */
  ratio(): number {
    let f = 0, n = 0;
    for (const m of this.blocks) for (const k of m.values()) if (k.flac) { f += k.flac.length; n++; }
    return n ? f / (n * this.rate * 4) : 1;
  }

  /** Le son d'un bloc (décompressé si besoin, gardé en cache). */
  pcm(t: number, b: number): Int16Array | null {
    const blk = this.blocks[t]!.get(b);
    if (!blk) return null;
    if (blk.raw) return blk.raw;
    const k = `${blockKey(t, b)}:${blk.ver}`;
    let x = this.cache.get(k);
    if (!x) {
      x = decodeFlac(blk.flac!).pcm;
      this.cache.set(k, x);
      if (this.cache.size > 48) this.cache.delete(this.cache.keys().next().value!);
    }
    return x;
  }

  seek(pos: number) {
    const p = Math.max(0, Math.min(SECONDS, pos));
    const was = this.state;
    if (was !== 'stop') this.stop();
    this.pos0 = p;
    if (was === 'play') void this.play();
    this.emit();
  }

  // -- transport -----------------------------------------------------------------------------------------------

  async play() {
    if (this.state !== 'stop') return;
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.motion = this.moveFrom(this.pos0, this.ctx.currentTime + 0.05);
    this.pos0 = this.motion.pos0;
    this.t0 = this.motion.t0;
    this.state = 'play';
    this.schedule();
    this.timer = window.setInterval(() => this.tickPlay(), 50);
    this.emit();
  }

  /** Une pièce jouée en même temps qu'on enregistre : ce qu'on entend sort en retard de la latence de sortie. */
  private outLatency(): number {
    const c = this.ctx as AudioContext & { outputLatency?: number };
    const hearing = this.mix.some((_, t) => !this.armed.has(t) && this.blocks[t]!.size > 0 && this.audible(t));
    return hearing ? (c.outputLatency || 0) + (c.baseLatency || 0) : 0;
  }

  private beginTake(m: Motion, comp: number) {
    this.take = new Map();
    this.recMotions = [{ from: -Infinity, m }];
    this.recFrom = m.t0; this.recTo = Infinity;
    this.comp = comp;
    this.lastW = [];
    this.waiting = false;
    this.state = 'rec';
  }

  /** Enregistre sur les pistes armées, depuis la position actuelle (les autres jouent). */
  async record() {
    if (!this.armed.size) throw new Error('arm a track first');
    if (!this.rec) await this.openInput();
    if (this.state === 'rec') return;
    if (this.state === 'play') this.stop();
    const comp = this.outLatency();
    await this.play();
    // les paquets qui arrivent après l'arrêt se posent encore au bon endroit (le mouvement est daté)
    this.beginTake(this.motion, comp);
    this.rec!.port.postMessage(true);
    this.emit();
  }

  stop() {
    if (this.state === 'stop') return;
    const pos = this.position();
    const wasRec = this.state === 'rec';
    if (wasRec) { this.rec?.port.postMessage(false); this.recTo = this.ctx.currentTime; }
    clearInterval(this.timer);
    for (const s of this.scheduled.values()) { try { s.stop(); } catch { /* déjà fini */ } }
    this.scheduled.clear();
    this.state = 'stop';
    this.pos0 = pos;
    if (wasRec) {
      // le dernier paquet arrive juste après l'arrêt : on attend un peu avant de clore la prise
      setTimeout(() => {
        if (this.take.size) this.pushHistory(this.take);
        this.take = new Map();
        for (const k of this.hot) { const [t, b] = k.split(':').map(Number) as [number, number]; this.compress(t, b); }
        this.hot.clear();
        this.hotAt.clear();
        void this.flush();
        this.emit();
      }, 200);
    }
    this.emit();
  }

  rewind() { this.seek(0); }

  // -- bobinage : avance et retour rapides, avec le son de la bande qui défile ----------------------------------------

  /** Le sens du bobinage en cours (0 : aucun). */
  windDir = 0;
  private wind: {
    dir: number; speed: number; start: number; release: number; resume: boolean; next: number; timer: number;
    out: GainNode; motor: GainNode; band: BiquadFilterNode; whine: OscillatorNode; noise: AudioBufferSourceNode; lp: BiquadFilterNode;
  } | null = null;
  private noiseBuf: AudioBuffer | null = null;

  private noise(): AudioBuffer {
    if (!this.noiseBuf) {
      const b = this.ctx.createBuffer(1, this.rate, this.rate), d = b.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      this.noiseBuf = b;
    }
    return this.noiseBuf;
  }

  /** Le « clac » mécanique d'une touche de magnéto. */
  private clunk(level = 0.25) {
    const t = this.ctx.currentTime, n = this.ctx.createBufferSource(), f = this.ctx.createBiquadFilter(), g = this.ctx.createGain();
    n.buffer = this.noise(); f.type = 'lowpass'; f.frequency.value = 900;
    g.gain.setValueAtTime(level, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
    n.connect(f).connect(g).connect(this.ctx.destination);
    n.start(t, Math.random() * 0.5, 0.06);
  }

  // -- la bande tournée à la main : la tête suit une cible avec un ressort amorti, le son suit la vitesse ------------

  private scrub: { target: number; pos: number; vel: number; next: number; timer: number; idle: number; resume: boolean; out: GainNode } | null = null;

  /** Fait tourner la bande de `delta` secondes « à la main » : le mouvement est fluide et on entend la bande défiler. */
  scrubBy(delta: number) {
    if (this.state === 'rec' || this.wind) return;
    if (!this.scrub) {
      const resume = this.state === 'play';
      if (resume) this.stop();
      void this.ctx.resume();
      const out = this.ctx.createGain(); out.gain.value = 0.8;
      const lp = this.ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 9000;
      out.connect(lp).connect(this.ctx.destination);
      this.scrub = { target: this.pos0, pos: this.pos0, vel: 0, next: this.ctx.currentTime + 0.02, timer: 0, idle: 0, resume, out };
      this.scrub.timer = window.setInterval(() => this.scrubTick(), 10);
    }
    this.scrub.target = Math.max(0, Math.min(SECONDS, this.scrub.target + delta));
    this.scrub.idle = 0;
  }
  get scrubbing() { return !!this.scrub; }

  private scrubTick() {
    const sc = this.scrub!, c = this.ctx, CH = 0.01, n = Math.round(CH * this.rate);
    while (sc.next < c.currentTime + 0.05) {
      // ressort critique : la tête rattrape la cible sans dépasser, comme une bobine qu'on pousse du doigt
      const k = 120, damp = 2 * Math.sqrt(k);
      const v0 = sc.vel;
      sc.vel = Math.max(-16, Math.min(16, sc.vel + (k * (sc.target - sc.pos) - damp * sc.vel) * CH));
      const v1 = sc.vel;
      const buf = this.renderMoving(sc.pos, v0, v1, n);
      const src = c.createBufferSource(); src.buffer = buf; src.connect(sc.out); src.start(sc.next);
      sc.pos = Math.max(0, Math.min(SECONDS, sc.pos + ((v0 + v1) / 2) * CH));
      this.pos0 = sc.pos;
      sc.next += CH;
      if (Math.abs(sc.target - sc.pos) < 0.003 && Math.abs(sc.vel) < 0.05) sc.idle += CH; else sc.idle = 0;
      if (sc.idle > 0.12) { this.scrubEnd(); return; }
    }
    this.emit();
  }

  private scrubEnd() {
    const sc = this.scrub!;
    clearInterval(sc.timer);
    this.scrub = null;
    this.pos0 = sc.target;
    setTimeout(() => sc.out.disconnect(), 300);
    if (sc.resume) void this.play();
    this.emit();
  }

  /** Un bout de mix lu à une vitesse qui passe de v0 à v1 (négatif : à l'envers), à partir de `from` secondes. */
  private renderMoving(from: number, v0: number, v1: number, n: number): AudioBuffer {
    const buf = this.ctx.createBuffer(2, n, this.rate), L = buf.getChannelData(0), R = buf.getChannelData(1);
    const anySolo = this.mix.some((m) => m.solo), f0 = from * this.rate, total = SECONDS * this.rate;
    for (let t = 0; t < TRACKS; t++) {
      const m = this.mix[t]!;
      if (m.mute || (anySolo && !m.solo) || !this.blocks[t]!.size) continue;
      const gl = m.gain * Math.min(1, 1 - m.pan), gr = m.gain * Math.min(1, 1 + m.pan);
      let blk = -1, data: Int16Array | null = null;
      for (let i = 0; i < n; i++) {
        const f = f0 + v0 * i + ((v1 - v0) * i * i) / (2 * n);
        if (f < 0 || f >= total - 1) continue;
        const fi = Math.floor(f), fr = f - fi, b = Math.floor(fi / this.rate);
        if (b !== blk) { blk = b; data = this.pcm(t, b); }
        if (!data) continue;
        const o = (fi - b * this.rate) * 2;
        const nx = o + 2 < data.length ? o + 2 : o;
        L[i]! += ((data[o]! + (data[nx]! - data[o]!) * fr) / 32768) * gl;
        R[i]! += ((data[o + 1]! + (data[nx + 1]! - data[o + 1]!) * fr) / 32768) * gr;
      }
    }
    return buf;
  }

  /** Un petit bout de son (80 ms) à `pos`, pour entendre où on est en se promenant à la molette. */
  grain(pos: number, dir = 1) {
    if (this.state !== 'stop' || this.wind) return;
    void this.ctx.resume();
    const c = this.ctx, n = Math.round(0.08 * this.rate), buf = c.createBuffer(2, n, this.rate);
    const L = buf.getChannelData(0), R = buf.getChannelData(1), anySolo = this.mix.some((m) => m.solo);
    const f0 = Math.round(pos * this.rate);
    for (let t = 0; t < TRACKS; t++) {
      const m = this.mix[t]!;
      if (m.mute || (anySolo && !m.solo) || !this.blocks[t]!.size) continue;
      const x = this.readRange(t, dir > 0 ? f0 : Math.max(0, f0 - n), n);
      const gl = m.gain * Math.min(1, 1 - m.pan), gr = m.gain * Math.min(1, 1 + m.pan);
      for (let i = 0; i < n; i++) { const j = dir > 0 ? i : n - 1 - i; L[i]! += (x[2 * j]! / 32768) * gl; R[i]! += (x[2 * j + 1]! / 32768) * gr; }
    }
    for (let i = 0; i < n; i++) { const w = Math.sin((Math.PI * i) / n); L[i]! *= w; R[i]! *= w; }
    const src = c.createBufferSource(), g = c.createGain();
    src.buffer = buf; g.gain.value = 0.7;
    src.connect(g).connect(c.destination);
    src.start();
  }

  /** Commence à bobiner (1 : avance, −1 : retour) ; la vitesse monte tant que la touche est tenue. */
  windStart(dir: 1 | -1) {
    if (this.state === 'rec' || this.wind || this.scrub) return;
    const resume = this.state === 'play';
    if (resume) this.stop();
    void this.ctx.resume();
    const c = this.ctx, now = c.currentTime;
    // le son de la bande, étouffé (elle décolle de la tête en bobinage)
    const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 2600; lp.Q.value = 0.4;
    const hp = c.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 140;
    const out = c.createGain(); out.gain.value = 0.5;
    out.connect(hp).connect(lp).connect(c.destination);
    // le moteur : un souffle filtré et un sifflement qui montent avec la vitesse
    const noise = c.createBufferSource(); noise.buffer = this.noise(); noise.loop = true;
    const band = c.createBiquadFilter(); band.type = 'bandpass'; band.Q.value = 1.2; band.frequency.value = 300;
    const whine = c.createOscillator(); whine.type = 'sawtooth'; whine.frequency.value = 60;
    const wf = c.createBiquadFilter(); wf.type = 'lowpass'; wf.frequency.value = 700;
    const wg = c.createGain(); wg.gain.value = 0.25;
    const motor = c.createGain(); motor.gain.setValueAtTime(0, now); motor.gain.linearRampToValueAtTime(0.06, now + 0.15);
    noise.connect(band).connect(motor);
    whine.connect(wf).connect(wg).connect(motor);
    motor.connect(c.destination);
    noise.start(); whine.start();
    this.clunk();
    this.windDir = dir;
    this.wind = { dir, speed: 1, start: now, release: 0, resume, next: now + 0.03, timer: 0, out, motor, band, whine, noise, lp };
    this.wind.timer = window.setInterval(() => this.windTick(), 20);
    this.emit();
  }

  /** Lâche la touche : la bande ralentit (le son descend) puis s'arrête ; la lecture reprend si elle tournait. */
  windRelease() {
    if (this.wind && !this.wind.release) this.wind.release = this.ctx.currentTime;
  }

  private windTick() {
    const w = this.wind!, c = this.ctx, CH = 0.03, n = Math.round(CH * this.rate);
    while (w.next < c.currentTime + 0.09) {
      const t = w.next;
      // vitesse : monte jusqu'à ×12 en tenant, retombe vite au relâchement
      w.speed = w.release ? w.speed * Math.exp(-CH / 0.07) : 1.5 + 10.5 * (1 - Math.exp(-(t - w.start) / 0.9));
      const step = w.speed * w.dir;
      const from = this.pos0;
      let to = from + (step * n) / this.rate;
      const hitEnd = to <= 0 || to >= SECONDS;
      to = Math.max(0, Math.min(SECONDS, to));
      // un bout de mix lu en accéléré (ou à l'envers)
      const buf = c.createBuffer(2, n, this.rate), L = buf.getChannelData(0), R = buf.getChannelData(1);
      const anySolo = this.mix.some((m) => m.solo);
      for (let tr = 0; tr < TRACKS; tr++) {
        const m = this.mix[tr]!;
        if (m.mute || (anySolo && !m.solo) || !this.blocks[tr]!.size) continue;
        const gl = m.gain * Math.min(1, 1 - m.pan), gr = m.gain * Math.min(1, 1 + m.pan);
        let blkNo = -1, data: Int16Array | null = null;
        for (let i = 0; i < n; i++) {
          const f = (from * this.rate) + i * step;
          if (f < 0 || f >= SECONDS * this.rate) break;
          const fi = Math.floor(f), b = Math.floor(fi / this.rate);
          if (b !== blkNo) { blkNo = b; data = this.pcm(tr, b); }
          if (!data) continue;
          const o = (fi - b * this.rate) * 2;
          L[i]! += (data[o]! / 32768) * gl; R[i]! += (data[o + 1]! / 32768) * gr;
        }
      }
      const fade = Math.min(64, n >> 2);
      for (let i = 0; i < fade; i++) { const k = i / fade; L[i]! *= k; R[i]! *= k; L[n - 1 - i]! *= k; R[n - 1 - i]! *= k; }
      const src = c.createBufferSource(); src.buffer = buf; src.connect(w.out); src.start(t);
      // le moteur suit la vitesse ; le son s'éclaircit en accélérant
      w.band.frequency.setTargetAtTime(220 + w.speed * 90, t, 0.03);
      w.whine.frequency.setTargetAtTime(45 + w.speed * 16, t, 0.03);
      w.lp.frequency.setTargetAtTime(1800 + w.speed * 220, t, 0.03);
      this.pos0 = to;
      w.next += CH;
      if (hitEnd || (w.release && w.speed < 0.25)) { this.windEnd(t + CH); return; }
    }
    this.emit();
  }

  private windEnd(at: number) {
    const w = this.wind!;
    clearInterval(w.timer);
    w.motor.gain.setTargetAtTime(0, at, 0.02);
    w.noise.stop(at + 0.15); w.whine.stop(at + 0.15);
    setTimeout(() => { w.out.disconnect(); w.motor.disconnect(); }, 400);
    this.wind = null;
    this.windDir = 0;
    setTimeout(() => { this.clunk(0.18); if (w.resume) void this.play(); this.emit(); }, Math.max(0, (at - this.ctx.currentTime) * 1000));
    this.emit();
  }

  // -- synchro avec l'OP-Z ---------------------------------------------------------------------------------------

  /** Attend le prochain play de l'OP-Z pour enregistrer : l'entrée tourne déjà, pour ne rien perdre du départ. */
  async armWait(on: boolean) {
    if (on) {
      if (!this.armed.size) throw new Error('arm a track first');
      if (!this.rec) await this.openInput();
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      this.recFrom = this.recTo = Infinity;
      this.recent = [];
      this.rec!.port.postMessage(true);
      this.waiting = true;
    } else if (this.waiting) {
      if (this.state !== 'rec') this.rec?.port.postMessage(false);
      this.waiting = false;
      this.recent = [];
    }
    this.emit();
  }

  /**
   * Part au play de l'OP-Z : la bande est à `pos` au moment `at` (performance.now(), déjà corrigé du retard du
   * message). Enregistre si on attendait, sinon lit.
   */
  startAt(pos: number, at: number, rec: boolean) {
    if (this.state !== 'stop') this.stop();
    void this.ctx.resume();
    const t = this.ctx.currentTime - (performance.now() - at) / 1000;
    this.motion = this.moveFrom(pos, t);
    this.pos0 = this.motion.pos0; this.t0 = t;
    if (rec && this.rec && this.armed.size) {
      this.beginTake(this.motion, 0);
      this.rec.port.postMessage(true);
      const back = this.recent; this.recent = [];
      for (const p of back) this.write(p.start, p.data);
    } else this.state = 'play';
    this.waiting = false;
    this.schedule();
    this.timer = window.setInterval(() => this.tickPlay(), 50);
    this.emit();
  }

  setOrigin(sec: number) { this.origin = Math.max(-SECONDS, Math.min(SECONDS, sec)); this.saveMeta(); this.emit(); }
  setSyncMs(ms: number) { this.syncMs = Math.max(-250, Math.min(400, Math.round(ms))); this.saveMeta(); this.emit(); }
  private saveMeta() {
    void saveMeta({ rate: this.rate, mix: this.mix, origin: this.origin, syncMs: this.syncMs, cues: this.cues, loop: this.loop, loopOn: this.loopOn, cueNames: this.cueNames, cuts: this.cuts });
  }

  // -- cue points ------------------------------------------------------------------------------------------------

  /** Pose un cue (ou enlève celui qui est déjà là, à 50 ms près) ; renvoie son numéro, ou -1. */
  toggleCue(pos: number): number {
    const p = Math.max(0, Math.min(SECONDS, pos));
    const near = this.cues.findIndex((c) => Math.abs(c - p) < 0.05);
    if (near >= 0) { this.cues.splice(near, 1); this.saveMeta(); this.emit(); return -1; }
    if (this.cues.length >= 9) return -1;
    this.cues = [...this.cues, p].sort((a, b) => a - b);
    this.saveMeta(); this.emit();
    return this.cues.indexOf(p);
  }
  /** Déplace un cue ; renvoie son nouveau numéro (l'ordre suit la bande). */
  moveCue(i: number, pos: number, save = true): number {
    const p = Math.max(0, Math.min(SECONDS, pos));
    const old = cueKey(this.cues[i]!), name = this.cueNames[old];
    if (name !== undefined) { delete this.cueNames[old]; this.cueNames[cueKey(p)] = name; }
    const c = this.cues.slice(); c[i] = p; c.sort((a, b) => a - b);
    this.cues = c;
    if (save) this.saveMeta();
    this.emit();
    return c.indexOf(p);
  }
  /** Un coup de ciseaux sur une piste (ou l'enlève s'il y en a déjà un à 30 ms près). */
  toggleCut(t: number, s: number) {
    const c = this.cuts[t]!, near = c.findIndex((x) => Math.abs(x - s) < 0.03);
    if (near >= 0) c.splice(near, 1); else { c.push(Math.max(0, Math.min(SECONDS, s))); c.sort((a, b) => a - b); }
    this.saveMeta(); this.emit();
  }
  clearCuts() { this.cuts = Array.from({ length: TRACKS }, () => []); this.saveMeta(); this.emit(); }

  /**
   * Le clip sous `s` sur la piste `t` : le son continu autour (les silences de moins de 0,3 s n'en coupent pas),
   * borné par les coups de ciseaux. null dans le silence.
   */
  clipAt(t: number, s: number): { s0: number; s1: number } | null {
    const pk = this.peaks[t]!, thr = 0.012, gap = Math.round(0.3 * PEAKS);
    const i = Math.floor(s * PEAKS);
    if (i < 0 || i >= pk.length) return null;
    const near = (j: number) => { for (let k = Math.max(0, j - 2); k <= Math.min(pk.length - 1, j + 2); k++) if (pk[k]! > thr) return true; return false; };
    if (!near(i)) return null;
    const cuts = this.cuts[t]!;
    const left = [...cuts].reverse().find((c) => c <= s) ?? -1, right = cuts.find((c) => c > s) ?? Infinity;
    let a = i, quiet = 0;
    while (a > 0 && (a - 1) / PEAKS >= left) { if (pk[a - 1]! > thr) quiet = 0; else if (++quiet > gap) break; a--; }
    // un bord dans le silence prend une case de marge (20 ms) pour ne pas rogner l'attaque
    let s0 = left >= 0 && (a - 1) / PEAKS < left && quiet <= gap ? left : Math.max(left, (a + quiet - 1) / PEAKS);
    let b = i; quiet = 0;
    while (b < pk.length - 1 && (b + 1) / PEAKS < right) { if (pk[b + 1]! > thr) quiet = 0; else if (++quiet > gap) break; b++; }
    let s1 = right !== Infinity && (b + 1) / PEAKS >= right && quiet <= gap ? right : Math.min(right, (b + 2 - quiet) / PEAKS);
    s0 = Math.max(0, s0); s1 = Math.min(SECONDS, s1);
    return s1 - s0 > 0.01 ? { s0, s1 } : null;
  }

  removeCue(i: number) { delete this.cueNames[cueKey(this.cues[i]!)]; this.cues.splice(i, 1); this.saveMeta(); this.emit(); }
  cueName(i: number) { return this.cueNames[cueKey(this.cues[i] ?? -1)] ?? ''; }
  nameCue(i: number, name: string) {
    const k = cueKey(this.cues[i]!);
    if (name.trim()) this.cueNames[k] = name.trim().slice(0, 24); else delete this.cueNames[k];
    this.saveMeta(); this.emit();
  }
  clearCues() { this.cueNames = {}; this.cues = []; this.saveMeta(); this.emit(); }
  // -- bounce et sortie --------------------------------------------------------------------------------------------

  /**
   * Mixe des pistes (avec leurs volumes et pans) sur une piste, sur [s0, s1] (secondes) ; vide les pistes d'origine
   * si demandé. S'annule comme un montage.
   */
  bounce(from: number[], to: number, s0: number, s1: number, clearSources: boolean) {
    const f0 = Math.round(s0 * this.rate), n = Math.round(s1 * this.rate) - f0;
    if (n <= 0 || !from.length) return;
    const out = new Float32Array(n * 2);
    for (const t of from) {
      const m = this.mix[t]!, x = this.eqRange(t, f0, n);
      const gl = m.gain * Math.min(1, 1 - m.pan), gr = m.gain * Math.min(1, 1 + m.pan);
      for (let i = 0; i < n; i++) { out[2 * i] += x[2 * i]! * gl; out[2 * i + 1] += x[2 * i + 1]! * gr; }
    }
    const pcm = new Int16Array(n * 2);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(clamp1(out[i]!) * 32767);
    this.edit((write) => {
      if (clearSources) for (const t of from) if (t !== to) write(t, f0, null, n);
      write(to, f0, pcm, n);
    });
    // la piste de destination joue maintenant le mix : ses réglages reviennent au neutre
    if (!from.includes(to) || from.length > 1) this.setMix(to, { gain: 1, pan: 0, eq: flatEq() });
    else this.setMix(to, { eq: flatEq() });
  }

  /** Le son de [s0, s1] en mono 44,1 kHz (pour le sampler, les kits et synth) : les pistes données, mixées. */
  monoRange(tracks: number[], s0: number, s1: number, target = 44100): Float32Array {
    const f0 = Math.round(s0 * this.rate), n = Math.round(s1 * this.rate) - f0;
    if (n <= 0) return new Float32Array(0);
    const mono = new Float32Array(n);
    for (const t of tracks) {
      const m = this.mix[t]!, x = this.eqRange(t, f0, n);
      for (let i = 0; i < n; i++) mono[i] += ((x[2 * i]! + x[2 * i + 1]!) / 2) * m.gain;
    }
    if (this.rate === target) return mono;
    const len = Math.floor((n * target) / this.rate), out = new Float32Array(len), k = this.rate / target;
    for (let i = 0; i < len; i++) { const p = i * k, j = Math.floor(p), f = p - j; out[i] = mono[j]! + ((mono[j + 1] ?? mono[j]!) - mono[j]!) * f; }
    return out;
  }

  /** Le son de [s0, s1] en stéréo, pour un fichier : les pistes données, mixées. */
  stereoRange(tracks: number[], s0: number, s1: number): Int16Array {
    const f0 = Math.round(s0 * this.rate), n = Math.round(s1 * this.rate) - f0;
    const out = new Float32Array(Math.max(0, n) * 2);
    for (const t of tracks) {
      const m = this.mix[t]!, x = this.eqRange(t, f0, n);
      const gl = m.gain * Math.min(1, 1 - m.pan), gr = m.gain * Math.min(1, 1 + m.pan);
      for (let i = 0; i < n; i++) { out[2 * i] += x[2 * i]! * gl; out[2 * i + 1] += x[2 * i + 1]! * gr; }
    }
    const pcm = new Int16Array(out.length);
    for (let i = 0; i < out.length; i++) pcm[i] = Math.round(clamp1(out[i]!) * 32767);
    return pcm;
  }

  /** Le cue suivant (dir 1) ou précédent (−1) depuis `pos` ; null s'il n'y en a pas. */
  nextCue(pos: number, dir: number): number | null {
    if (dir > 0) return this.cues.find((c) => c > pos + 0.01) ?? null;
    for (let i = this.cues.length - 1; i >= 0; i--) if (this.cues[i]! < pos - 0.25) return this.cues[i]!;
    return null;
  }

  private tickPlay() {
    if (this.ctx.currentTime >= endTime(this.motion)) { this.stop(); return; }
    this.schedule();
    this.emit();
  }

  private audible(t: number) {
    if (this.state === 'rec' && this.armed.has(t)) return false; // la piste qu'on enregistre ne joue pas
    const anySolo = this.mix.some((m) => m.solo);
    const m = this.mix[t]!;
    return anySolo ? m.solo : !m.mute;
  }

  /** Programme les blocs des 0,4 s à venir. */
  /** Un bloc en AudioBuffer (retourné pour la lecture à l'envers), gardé un moment. */
  private bufferFor(t: number, b: number, data: Int16Array, rev: boolean): AudioBuffer {
    const k = `${t}:${b}:${this.blocks[t]!.get(b)?.ver ?? 0}:${rev ? 1 : 0}`;
    let buf = this.bufCache.get(k);
    if (buf && !this.hot.has(blockKey(t, b))) return buf;
    buf = this.ctx.createBuffer(2, this.rate, this.rate);
    const l = buf.getChannelData(0), r = buf.getChannelData(1), n = this.rate;
    for (let i = 0; i < n; i++) {
      const j = rev ? n - 1 - i : i;
      l[i] = data[2 * j]! / 32768; r[i] = data[2 * j + 1]! / 32768;
    }
    this.bufCache.set(k, buf);
    if (this.bufCache.size > 24) this.bufCache.delete(this.bufCache.keys().next().value!);
    return buf;
  }

  /** Pose les blocs à jouer dans les 0,4 s qui viennent, à la vitesse et dans le sens du mouvement, boucle comprise. */
  private schedule() {
    const now = this.ctx.currentTime, m = this.motion, speed = Math.abs(m.rate);
    for (const seg of segments(m, now, now + 0.4)) {
      const lo = Math.min(seg.a, seg.b), hi = Math.max(seg.a, seg.b);
      for (let t = 0; t < TRACKS; t++) {
        if (!this.audible(t)) continue;
        for (let b = Math.floor(lo); b < hi; b++) {
          const x0 = Math.max(lo, b), x1 = Math.min(hi, b + 1);
          if (x1 - x0 < 1e-4) continue;
          const k = `${seg.cycle}:${t}:${b}:${m.t0}`;
          if (this.scheduled.has(k)) continue;
          const data = this.pcm(t, b);
          if (!data) continue;
          let ts: number, off: number;
          if (m.rate > 0) { ts = seg.t + (x0 - seg.a) / m.rate; off = x0 - b; }
          else { ts = seg.t + (seg.a - x1) / speed; off = b + 1 - x1; }
          let dur = x1 - x0;
          if (ts < now) { const d = (now - ts) * speed; off += d; dur -= d; ts = now; }
          if (dur <= 1e-4) continue;
          const src = this.ctx.createBufferSource();
          src.buffer = this.bufferFor(t, b, data, m.rate < 0);
          src.playbackRate.value = speed;
          src.connect(this.eqs[t]![0]);
          src.start(ts, off, dur);
          src.onended = () => { if (this.scheduled.get(k) === src) this.scheduled.delete(k); };
          this.scheduled.set(k, src);
        }
      }
    }
  }

  // -- entrée ----------------------------------------------------------------------------------------------------

  /** Entendre l'OP-Z dans les haut-parleurs de l'ordi (ce qui entre passe aussi à la sortie). */
  monitorOn = localStorage.getItem('samplez-tape-monitor') === '1';
  monitorLevel = Number(localStorage.getItem('samplez-tape-monitor-level') ?? 0.9);
  private monGain: GainNode | null = null;

  async setMonitor(on: boolean) {
    this.monitorOn = on;
    localStorage.setItem('samplez-tape-monitor', on ? '1' : '0');
    if (on && !this.rec) await this.openInput();
    this.routeMonitor();
    this.emit();
  }
  setMonitorLevel(v: number) {
    this.monitorLevel = Math.max(0, Math.min(1.5, v));
    localStorage.setItem('samplez-tape-monitor-level', String(this.monitorLevel));
    if (this.monGain) this.monGain.gain.setTargetAtTime(this.monitorLevel, this.ctx.currentTime, 0.02);
    this.emit();
  }
  private routeMonitor() {
    if (!this.source) return;
    if (this.monitorOn && !this.monGain) {
      this.monGain = this.ctx.createGain();
      this.monGain.gain.value = this.monitorLevel;
      this.source.connect(this.monGain).connect(this.ctx.destination);
      void this.ctx.resume();
    } else if (!this.monitorOn && this.monGain) {
      this.monGain.disconnect();
      try { this.source.disconnect(this.monGain); } catch { /* déjà */ }
      this.monGain = null;
    }
  }

  /** L'entrée audio de l'OP-Z (sinon celle par défaut, signalée). */
  async openInput() {
    if (this.rec) return;
    const raw = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 };
    let stream = await navigator.mediaDevices.getUserMedia({ audio: raw });
    const opz = (await navigator.mediaDevices.enumerateDevices()).find((d) => d.kind === 'audioinput' && /op-?z/i.test(d.label));
    if (opz && stream.getAudioTracks()[0]?.getSettings().deviceId !== opz.deviceId) {
      stream.getTracks().forEach((t) => t.stop());
      stream = await navigator.mediaDevices.getUserMedia({ audio: { ...raw, deviceId: { exact: opz.deviceId } } });
    }
    const track = stream.getAudioTracks()[0];
    this.inputLabel = track?.label ?? '';
    this.inputIsOpz = !!opz;
    const lat = (track?.getSettings() as MediaTrackSettings & { latency?: number }).latency;
    this.latency = typeof lat === 'number' && lat > 0 ? lat : 0.01;
    this.stream = stream;
    this.source = this.ctx.createMediaStreamSource(stream);
    this.rec = new AudioWorkletNode(this.ctx, 'tape-rec', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 2, channelCountMode: 'explicit' });
    this.rec.port.onmessage = (e: MessageEvent<{ level?: number; start?: number; data?: Float32Array }>) => {
      if (e.data.level !== undefined) { this.level = e.data.level; return; }
      if (e.data.data && e.data.start !== undefined) this.write(e.data.start, e.data.data);
    };
    this.source.connect(this.rec);
    this.routeMonitor();
    this.emit();
  }

  closeInput() {
    if (this.state === 'rec') this.stop();
    this.monGain?.disconnect(); this.monGain = null;
    this.source?.disconnect();
    this.rec?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.source = null; this.rec = null; this.stream = null;
    this.level = 0;
    this.emit();
  }

  get inputOpen() { return !!this.rec; }

  /** Pose un paquet de l'entrée (stéréo entrelacée, daté en trames du contexte) sur les pistes armées. */
  private write(startFrame: number, data: Float32Array) {
    if (this.recFrom === Infinity) {
      // en attente : on garde la dernière demi-seconde
      if (this.waiting) {
        this.recent.push({ start: startFrame, data: data.slice() });
        while (this.recent.length > 1 && (this.recent.length - 1) * (data.length / 2) > this.rate / 2) this.recent.shift();
      }
      return;
    }
    const frames = data.length / 2, total = SECONDS * this.rate, sr = this.rate;
    const shift = this.latency + this.comp;
    const touched = new Set<string>();
    const now = this.ctx.currentTime;
    let mi = 0;
    for (let i = 0; i < frames; i++) {
      const ti = (startFrame + i) / sr - shift;
      if (ti < this.recFrom || ti >= this.recTo) continue;
      while (mi + 1 < this.recMotions.length && this.recMotions[mi + 1]!.from <= ti) mi++;
      const m = this.recMotions[mi]!.m;
      if (!m.loop && ti >= endTime(m)) { if (this.state === 'rec') this.stop(); break; }
      const g = tapeAt(m, ti) * sr;
      const l = clamp1(data[2 * i]!), r = clamp1(data[2 * i + 1]!);
      const maxGap = Math.max(4, Math.abs(m.rate) * 3);
      for (const t of this.armed) {
        const last = this.lastW[t];
        if (last && Math.abs(g - last.g) <= maxGap && Math.abs(g - last.g) > 0) {
          // remplir les trames de bande entre l'échantillon précédent et celui-ci (vitesse ≠ 1)
          const up = g > last.g;
          const j0 = up ? Math.floor(last.g) + 1 : Math.ceil(last.g) - 1, j1 = up ? Math.floor(g) : Math.ceil(g);
          for (let j = j0; up ? j <= j1 : j >= j1; j += up ? 1 : -1) {
            const f = (j - last.g) / (g - last.g);
            this.put(t, j, last.l + (l - last.l) * f, last.r + (r - last.r) * f, total, touched);
          }
        } else this.put(t, Math.round(g), l, r, total, touched);
        this.lastW[t] = { g, l, r };
      }
    }
    for (const k of touched) {
      const [t, b] = k.split(':').map(Number) as [number, number];
      this.peaksOf(t, b);
      this.hotAt.set(k, now);
    }
    // les secondes que l'enregistrement a quittées depuis un moment : compressées
    for (const [k, at] of this.hotAt) {
      if (now - at > 1.5 && this.hot.has(k)) {
        const [t, b] = k.split(':').map(Number) as [number, number];
        this.hot.delete(k); this.hotAt.delete(k); this.compress(t, b);
      }
    }
  }

  /** Écrit une trame de bande (la prise garde l'état d'avant de chaque bloc touché). */
  private put(t: number, j: number, l: number, r: number, total: number, touched: Set<string>) {
    if (j < 0 || j >= total) return;
    const b = Math.floor(j / this.rate), off = j - b * this.rate;
    const k = blockKey(t, b);
    const blocks = this.blocks[t]!;
    let blk = blocks.get(b);
    if (!this.take.has(k)) this.take.set(k, blk ? { ...blk, raw: blk.raw?.slice() ?? null, peaks: blk.peaks.slice() } : null);
    if (!blk) { blk = { raw: new Int16Array(this.rate * 2), flac: null, peaks: new Uint8Array(PEAKS), ver: 0 }; blocks.set(b, blk); }
    if (!blk.raw) { blk.raw = this.pcm(t, b)!.slice(); blk.flac = null; }
    if (!this.hot.has(k)) { this.hot.add(k); blk.ver++; }
    blk.raw[2 * off] = Math.round(l * 32767);
    blk.raw[2 * off + 1] = Math.round(r * 32767);
    touched.add(k);
  }

  // -- forme d'onde ----------------------------------------------------------------------------------------------

  /** Recalcule les pics d'un bloc depuis son son. */
  private peaksOf(t: number, b: number) {
    const blk = this.blocks[t]!.get(b);
    if (!blk) { this.peaks[t]!.fill(0, b * PEAKS, (b + 1) * PEAKS); return; }
    const x = this.pcm(t, b)!;
    const per = this.rate / PEAKS;
    for (let j = 0; j < PEAKS; j++) {
      let m = 0;
      const a = Math.floor(j * per) * 2, z = Math.floor((j + 1) * per) * 2;
      for (let i = a; i < z; i++) { const v = x[i]!; const y = v < 0 ? -v : v; if (y > m) m = y; }
      blk.peaks[j] = Math.min(255, Math.ceil((m / 32768) * 255));
    }
    this.showPeaks(t, b);
  }

  private showPeaks(t: number, b: number) {
    const blk = this.blocks[t]!.get(b), p = this.peaks[t]!;
    for (let j = 0; j < PEAKS; j++) p[b * PEAKS + j] = blk ? blk.peaks[j]! / 255 : 0;
  }

  // -- compression ---------------------------------------------------------------------------------------------

  /** FLAC d'un son stéréo 16 bits, dans le worker (sur le fil principal si les workers manquent, en test). */
  private encode(pcm: Int16Array): Promise<Uint8Array> {
    if (!this.worker && typeof Worker !== 'undefined') {
      try {
        this.worker = new Worker(new URL('./flac.worker.ts', import.meta.url), { type: 'module' });
        this.worker.onmessage = (e: MessageEvent<{ id: number; flac: Uint8Array }>) => {
          this.jobs.get(e.data.id)?.(e.data.flac);
          this.jobs.delete(e.data.id);
        };
      } catch { this.worker = null; }
    }
    if (!this.worker) return Promise.resolve(encodeFlac(pcm, 2, this.rate));
    const id = ++this.jobId;
    return new Promise((resolve) => { this.jobs.set(id, resolve); this.worker!.postMessage({ id, pcm, rate: this.rate }, [pcm.buffer]); });
  }

  /** Compresse un bloc brut ; s'il a changé entre-temps, la compression suivante le prendra. */
  private compress(t: number, b: number) {
    const blk = this.blocks[t]!.get(b);
    if (!blk?.raw) return;
    const ver = blk.ver;
    void this.encode(blk.raw.slice()).then((flac) => {
      const now = this.blocks[t]!.get(b);
      if (now !== blk || blk.ver !== ver || this.hot.has(blockKey(t, b))) return;
      blk.flac = flac;
      blk.raw = null;
      this.dirty.add(blockKey(t, b));
      void this.flush();
      this.emit();
    });
  }

  // -- prises, effacement, sauvegarde -------------------------------------------------------------------------

  get canUndo() { return this.history.length > 0 && this.state === 'stop'; }

  private pushHistory(m: Map<string, Blk | null>) {
    this.history.push(m);
    if (this.history.length > 30) this.history.shift();
  }

  private static snap(blk: Blk | undefined): Blk | null {
    return blk ? { raw: blk.raw?.slice() ?? null, flac: blk.flac, peaks: blk.peaks.slice(), ver: blk.ver } : null;
  }

  /** Annule la dernière prise ou le dernier montage : chaque bloc touché revient comme avant. */
  undo() {
    const last = this.history.pop();
    if (!last || this.state !== 'stop') { if (last) this.history.push(last); return; }
    for (const [k, prev] of last) {
      const [t, b] = k.split(':').map(Number) as [number, number];
      if (prev) {
        const blk = { ...prev, raw: prev.raw?.slice() ?? null, peaks: prev.peaks.slice(), ver: (this.blocks[t]!.get(b)?.ver ?? 0) + 1 };
        this.blocks[t]!.set(b, blk);
        this.showPeaks(t, b);
        if (blk.raw) this.compress(t, b); else this.dirty.add(k);
      } else {
        this.blocks[t]!.delete(b);
        this.showPeaks(t, b);
        this.dirty.add(k);
      }
    }
    void this.flush();
    this.emit();
  }

  // -- montage (en trames : un échantillon stéréo) ---------------------------------------------------------------

  /** Le son d'une piste de `start` à `start + frames` (silence là où rien n'est enregistré). */
  readRange(t: number, start: number, frames: number): Int16Array {
    const out = new Int16Array(frames * 2);
    for (let f = Math.max(0, start); f < start + frames && f < SECONDS * this.rate;) {
      const b = Math.floor(f / this.rate), off = f - b * this.rate;
      const n = Math.min(this.rate - off, start + frames - f);
      const x = this.pcm(t, b);
      if (x) out.set(x.subarray(off * 2, (off + n) * 2), (f - start) * 2);
      f += n;
    }
    return out;
  }

  /** Écrit (remplace) le son d'une piste à partir de `start` ; `data` null : du silence sur `frames` trames. */
  private writeRange(t: number, start: number, data: Int16Array | null, frames: number, hist: Map<string, Blk | null>) {
    const total = SECONDS * this.rate, end = Math.min(total, start + frames);
    const touched: number[] = [];
    for (let f = Math.max(0, start); f < end;) {
      const b = Math.floor(f / this.rate), off = f - b * this.rate;
      const n = Math.min(this.rate - off, end - f);
      const k = blockKey(t, b);
      let blk = this.blocks[t]!.get(b);
      if (!hist.has(k)) hist.set(k, TapeEngine.snap(blk));
      if (!blk) {
        if (!data) { f += n; continue; } // du silence sur rien : rien à faire
        blk = { raw: new Int16Array(this.rate * 2), flac: null, peaks: new Uint8Array(PEAKS), ver: 0 };
        this.blocks[t]!.set(b, blk);
      }
      if (!blk.raw) { blk.raw = this.pcm(t, b)!.slice(); blk.flac = null; }
      if (data) blk.raw.set(data.subarray((f - start) * 2, (f - start + n) * 2), off * 2);
      else blk.raw.fill(0, off * 2, (off + n) * 2);
      blk.ver++;
      touched.push(b);
      f += n;
    }
    for (const b of touched) {
      const blk = this.blocks[t]!.get(b)!;
      if (blk.raw!.every((v) => v === 0)) { this.blocks[t]!.delete(b); this.dirty.add(blockKey(t, b)); this.showPeaks(t, b); continue; }
      this.peaksOf(t, b);
      this.compress(t, b);
    }
  }

  /** Un montage : arrête la lecture, applique `fn`, le met dans l'historique et sauve. */
  edit(fn: (write: (t: number, start: number, data: Int16Array | null, frames: number) => void) => void) {
    if (this.state !== 'stop') this.stop();
    const hist = new Map<string, Blk | null>();
    fn((t, start, data, frames) => this.writeRange(t, start, data, frames, hist));
    if (hist.size) this.pushHistory(hist);
    void this.flush();
    this.emit();
  }

  /** Efface une piste (toute la bande) ; s'annule comme un montage. */
  clearTrack(t: number) {
    this.edit((write) => write(t, 0, null, SECONDS * this.rate));
  }

  async clearTape() {
    if (this.state !== 'stop') this.stop();
    for (let t = 0; t < TRACKS; t++) { this.blocks[t]!.clear(); this.peaks[t]!.fill(0); }
    this.dirty.clear();
    this.history = [];
    this.pos0 = 0;
    this.origin = 0;
    this.cues = [];
    await clearAll();
    this.saveMeta();
    this.emit();
  }

  private async flush() {
    if (!this.dirty.size) return;
    const items: [string, { flac: Uint8Array; peaks: Uint8Array } | null][] = [];
    for (const k of [...this.dirty]) {
      const [t, b] = k.split(':').map(Number) as [number, number];
      const blk = this.blocks[t]!.get(b);
      if (blk && !blk.flac) continue; // encore brut : enregistré quand il sera compressé
      items.push([k, blk ? { flac: blk.flac!, peaks: blk.peaks } : null]);
      this.dirty.delete(k);
    }
    if (items.length) await putBlocks(items);
  }

  // -- mixage ----------------------------------------------------------------------------------------------------

  setMix(t: number, m: Partial<TapeMix>) {
    this.mix[t] = { ...this.mix[t]!, ...m };
    this.applyMix();
    // une piste qui redevient audible pendant la lecture : ses blocs sont programmés au prochain tour
    if (this.state !== 'stop' && !this.audible(t)) {
      for (const [k, s] of this.scheduled) if (k.startsWith(`${t}:`)) { try { s.stop(); } catch { /* fini */ } this.scheduled.delete(k); }
    }
    this.saveMeta();
    this.emit();
  }

  private applyMix() {
    for (let t = 0; t < TRACKS; t++) {
      this.gains[t]!.gain.value = this.mix[t]!.gain;
      this.pans[t]!.pan.value = this.mix[t]!.pan;
      const e = this.mix[t]!.eq ?? flatEq(), [lo, mid, hi] = this.eqs[t]!, now = this.ctx.currentTime;
      lo.gain.setTargetAtTime(e.low, now, 0.01);
      mid.gain.setTargetAtTime(e.mid, now, 0.01);
      mid.frequency.setTargetAtTime(e.midF, now, 0.01);
      hi.gain.setTargetAtTime(e.high, now, 0.01);
    }
  }

  setEq(t: number, e: Partial<Eq>) { this.setMix(t, { eq: { ...(this.mix[t]!.eq ?? flatEq()), ...e } }); }

  /** La courbe de l'égaliseur d'une piste (dB) aux fréquences données. */
  eqResponse(t: number, freqs: Float32Array<ArrayBuffer>): Float32Array {
    const out = new Float32Array(freqs.length), mag = new Float32Array(freqs.length), ph = new Float32Array(freqs.length);
    for (const f of this.eqs[t]!) { f.getFrequencyResponse(freqs, mag, ph); for (let i = 0; i < out.length; i++) out[i] += 20 * Math.log10(mag[i]!); }
    return out;
  }

  /** Une piste en float stéréo sur [f0, f0 + n], passée par son égaliseur. */
  private eqRange(t: number, f0: number, n: number): Float32Array {
    const x = this.readRange(t, f0, n), out = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) out[i] = x[i]! / 32768;
    const e = this.mix[t]!.eq;
    if (!isFlat(e)) new EqProcessor(e!, this.rate).process(out);
    return out;
  }

  setArmed(t: number, on: boolean) {
    if (this.state === 'rec') return;
    if (on) this.armed.add(t); else this.armed.delete(t);
    this.emit();
  }

  // -- export --------------------------------------------------------------------------------------------------

  /** Une piste, du début de la bande à la fin de ce qui est enregistré, en .wav stéréo 16 bits. */
  private trackPcm(t: number): Int16Array {
    const n = this.end() * this.rate;
    const out = new Int16Array(n * 2);
    for (const b of this.blocks[t]!.keys()) if (b * this.rate < n) out.set(this.pcm(t, b)!, b * this.rate * 2);
    return out;
  }

  async exportTrack(t: number, format: 'wav' | 'flac'): Promise<Uint8Array> {
    const x = this.trackPcm(t);
    return format === 'wav' ? wav16(x, this.rate) : this.encode(x);
  }

  /** Le mix des pistes audibles (volume et pan), en .wav stéréo 16 bits. */
  async exportMix(format: 'wav' | 'flac'): Promise<Uint8Array> {
    const n = this.end() * this.rate;
    const acc = new Float32Array(n * 2);
    const anySolo = this.mix.some((m) => m.solo);
    for (let t = 0; t < TRACKS; t++) {
      const m = this.mix[t]!;
      if (anySolo ? !m.solo : m.mute) continue;
      // le panoramique d'un StereoPannerNode sur une source stéréo
      const p = m.pan, x = p <= 0 ? p + 1 : p;
      const gl = Math.cos((x * Math.PI) / 2), gr = Math.sin((x * Math.PI) / 2);
      // les blocs dans l'ordre, silences compris, pour que l'égaliseur garde son état d'un bloc à l'autre
      const e = m.eq, eqp = isFlat(e) ? null : new EqProcessor(e!, this.rate);
      const last = Math.max(-1, ...this.blocks[t]!.keys());
      const fb = new Float32Array(this.rate * 2);
      for (let b = 0; b <= last && b * this.rate < n; b++) {
        const blk = this.blocks[t]!.has(b) ? this.pcm(t, b)! : null;
        if (!blk && !eqp) continue;
        if (blk) for (let i = 0; i < fb.length; i++) fb[i] = blk[i]! / 32768; else fb.fill(0);
        eqp?.process(fb);
        const o = b * this.rate * 2;
        for (let i = 0; i < this.rate && o + 2 * i < acc.length; i++) {
          const l = fb[2 * i]!, r = fb[2 * i + 1]!;
          let ol: number, or: number;
          if (p <= 0) { ol = l + r * gl; or = r * gr; } else { ol = l * gl; or = r + l * gr; }
          acc[o + 2 * i] += ol * m.gain;
          acc[o + 2 * i + 1] += or * m.gain;
        }
      }
    }
    const x = Int16Array.from(acc, (v) => Math.round(clamp1(v) * 32767));
    return format === 'wav' ? wav16(x, this.rate) : this.encode(x);
  }

  async dispose() {
    this.stop();
    this.closeInput();
    await this.flush();
    this.worker?.terminate();
    await this.ctx.close();
  }
}

/** Un .wav stéréo 16 bits (échantillons entrelacés). */
const cueKey = (pos: number) => String(Math.round(pos * 1000));

export function wav16(x: Int16Array, rate: number): Uint8Array {
  const b = new Uint8Array(44 + x.length * 2);
  const v = new DataView(b.buffer);
  const s = (o: number, t: string) => [...t].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); s(8, 'WAVE');
  s(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  s(36, 'data'); v.setUint32(40, x.length * 2, true);
  new Int16Array(b.buffer, 44, x.length).set(x);
  return b;
}
