// Le magnéto « tape » : 12 pistes stéréo sur une bande de 5 minutes, comme la bande de l'OP-1, qui enregistre la
// sortie audio de l'OP-Z (son entrée audio USB).
//
// La bande est découpée en blocs d'une seconde par piste (stéréo 16 bits entrelacée, en mémoire et dans IndexedDB) ;
// seuls les blocs enregistrés existent. La lecture programme un AudioBufferSourceNode par bloc, un peu en avance ;
// l'enregistrement passe par un AudioWorklet qui renvoie l'entrée par paquets datés (en trames du contexte audio) :
// chaque paquet est posé à la position de bande correspondante, moins la latence de l'entrée.
// Enregistrer sur une piste remplace ce qu'elle avait à cet endroit (punch in) ; les autres pistes jouent pendant ce
// temps (overdub). Chaque prise peut être annulée.

import { type TapeMix, blockKey, clearAll, loadBlocks, loadMeta, putBlocks, saveMeta } from './store';

export const TRACKS = 12;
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

const defaultMix = (): TapeMix => ({ gain: 0.8, pan: 0, mute: false, solo: false });
const clamp1 = (v: number) => (v > 1 ? 1 : v < -1 ? -1 : v);

export class TapeEngine {
  readonly ctx: AudioContext;
  readonly rate: number;
  readonly blocks: Map<number, Int16Array>[] = Array.from({ length: TRACKS }, () => new Map());
  readonly peaks: Float32Array[] = Array.from({ length: TRACKS }, () => new Float32Array(SECONDS * PEAKS));
  mix: TapeMix[] = Array.from({ length: TRACKS }, defaultMix);
  armed = new Set<number>();
  state: TapeState = 'stop';
  level = 0;
  inputLabel = '';
  inputIsOpz = false;
  /** Latence de l'entrée, en secondes, retirée des prises. */
  latency = 0.01;

  private pos0 = 0;
  private t0 = 0;
  private anchor = { pos: 0, t: 0 };
  private gains: GainNode[] = [];
  private pans: StereoPannerNode[] = [];
  private master: GainNode;
  private scheduled = new Map<string, AudioBufferSourceNode>();
  private timer = 0;
  private stream: MediaStream | null = null;
  private rec: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  /** La prise en cours, puis la dernière : l'état d'avant de chaque bloc touché (null : il n'existait pas). */
  private take = new Map<string, Int16Array | null>();
  private lastTake: Map<string, Int16Array | null> | null = null;
  private dirty = new Set<string>();
  private listeners = new Set<() => void>();

  private constructor(ctx: AudioContext) {
    this.ctx = ctx;
    this.rate = ctx.sampleRate;
    this.master = ctx.createGain();
    this.master.connect(ctx.destination);
    for (let t = 0; t < TRACKS; t++) {
      const g = ctx.createGain(), p = ctx.createStereoPanner();
      g.connect(p).connect(this.master);
      this.gains.push(g); this.pans.push(p);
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
    for (const [k, v] of await loadBlocks().catch(() => [] as [string, Int16Array][])) {
      const [t, b] = k.split(':').map(Number) as [number, number];
      if (t >= 0 && t < TRACKS && b >= 0 && b < SECONDS && v.length === e.rate * 2) {
        e.blocks[t]!.set(b, v);
        e.peaksOf(t, b);
      }
    }
    e.applyMix();
    if (!meta) void saveMeta({ rate: e.rate, mix: e.mix });
    return e;
  }

  subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private emit() { for (const f of this.listeners) f(); }

  // -- position ------------------------------------------------------------------------------------------------

  position(): number {
    if (this.state === 'stop') return this.pos0;
    return Math.min(SECONDS, this.pos0 + Math.max(0, this.ctx.currentTime - this.t0));
  }

  /** La fin de ce qui est enregistré, en secondes (0 : bande vierge). */
  end(): number {
    let e = 0;
    for (const m of this.blocks) for (const b of m.keys()) e = Math.max(e, b + 1);
    return e;
  }

  /** Mo utilisés en mémoire par la bande. */
  megabytes(): number {
    let n = 0;
    for (const m of this.blocks) n += m.size;
    return (n * this.rate * 4) / 1e6;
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
    if (this.pos0 >= SECONDS) this.pos0 = 0;
    this.t0 = this.ctx.currentTime + 0.05;
    this.state = 'play';
    this.schedule();
    this.timer = window.setInterval(() => this.tickPlay(), 50);
    this.emit();
  }

  /** Enregistre sur les pistes armées, depuis la position actuelle (les autres jouent). */
  async record() {
    if (!this.armed.size) throw new Error('arm a track first');
    if (!this.rec) await this.openInput();
    if (this.state === 'rec') return;
    if (this.state === 'play') this.stop();
    this.take = new Map();
    await this.play();
    // l'ancre de la prise : les paquets qui arrivent après l'arrêt se posent encore au bon endroit
    this.anchor = { pos: this.pos0, t: this.t0 };
    this.state = 'rec';
    this.rec!.port.postMessage(true);
    this.emit();
  }

  stop() {
    if (this.state === 'stop') return;
    const pos = this.position();
    const wasRec = this.state === 'rec';
    if (wasRec) this.rec?.port.postMessage(false);
    clearInterval(this.timer);
    for (const s of this.scheduled.values()) { try { s.stop(); } catch { /* déjà fini */ } }
    this.scheduled.clear();
    this.state = 'stop';
    this.pos0 = pos;
    if (wasRec) {
      // le dernier paquet arrive juste après l'arrêt : on attend un peu avant de clore la prise
      setTimeout(() => {
        if (this.take.size) this.lastTake = this.take;
        this.take = new Map();
        void this.flush();
        this.emit();
      }, 200);
    }
    this.emit();
  }

  rewind() { this.seek(0); }

  private tickPlay() {
    if (this.position() >= SECONDS) { this.stop(); return; }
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
  private schedule() {
    const now = this.ctx.currentTime;
    const from = this.position(), to = Math.min(SECONDS, from + 0.4);
    for (let t = 0; t < TRACKS; t++) {
      if (!this.audible(t)) continue;
      for (let b = Math.floor(from); b < to; b++) {
        const k = blockKey(t, b);
        if (this.scheduled.has(k)) continue;
        const data = this.blocks[t]!.get(b);
        if (!data) continue;
        const when = this.t0 + (b - this.pos0);
        if (when + 1 <= now) continue;
        const buf = this.ctx.createBuffer(2, this.rate, this.rate);
        const l = buf.getChannelData(0), r = buf.getChannelData(1);
        for (let i = 0; i < this.rate; i++) { l[i] = data[2 * i]! / 32768; r[i] = data[2 * i + 1]! / 32768; }
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.gains[t]!);
        if (when >= now) src.start(when); else src.start(now, now - when);
        src.onended = () => { if (this.scheduled.get(k) === src) this.scheduled.delete(k); };
        this.scheduled.set(k, src);
      }
    }
  }

  // -- entrée ----------------------------------------------------------------------------------------------------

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
    this.emit();
  }

  closeInput() {
    if (this.state === 'rec') this.stop();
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
    const tape = this.anchor.pos + (startFrame / this.rate - this.anchor.t) - this.latency;
    let idx = Math.round(tape * this.rate);
    const frames = data.length / 2;
    const total = SECONDS * this.rate;
    for (const t of this.armed) {
      const blocks = this.blocks[t]!;
      for (let i = 0, g = idx; i < frames; i++, g++) {
        if (g < 0) continue;
        if (g >= total) break;
        const b = Math.floor(g / this.rate), off = g - b * this.rate;
        const k = blockKey(t, b);
        let blk = blocks.get(b);
        if (!this.take.has(k)) this.take.set(k, blk ? blk.slice() : null);
        if (!blk) { blk = new Int16Array(this.rate * 2); blocks.set(b, blk); }
        blk[2 * off] = Math.round(clamp1(data[2 * i]!) * 32767);
        blk[2 * off + 1] = Math.round(clamp1(data[2 * i + 1]!) * 32767);
        this.dirty.add(k);
      }
      // la forme d'onde des secondes touchées
      const b0 = Math.max(0, Math.floor(idx / this.rate)), b1 = Math.min(SECONDS - 1, Math.floor((idx + frames) / this.rate));
      for (let b = b0; b <= b1; b++) this.peaksOf(t, b);
    }
    idx += frames;
    if (idx >= total && this.state === 'rec') this.stop();
  }

  // -- forme d'onde ----------------------------------------------------------------------------------------------

  private peaksOf(t: number, b: number) {
    const blk = this.blocks[t]!.get(b);
    const per = this.rate / PEAKS;
    const p = this.peaks[t]!;
    for (let j = 0; j < PEAKS; j++) {
      let m = 0;
      if (blk) {
        const a = Math.floor(j * per) * 2, z = Math.floor((j + 1) * per) * 2;
        for (let i = a; i < z; i++) { const v = blk[i]!; const x = v < 0 ? -v : v; if (x > m) m = x; }
      }
      p[b * PEAKS + j] = m / 32768;
    }
  }

  // -- prises, effacement, sauvegarde -------------------------------------------------------------------------

  get canUndo() { return !!this.lastTake && this.state === 'stop'; }

  /** Annule la dernière prise : chaque bloc touché revient comme avant. */
  undo() {
    if (!this.lastTake || this.state !== 'stop') return;
    for (const [k, prev] of this.lastTake) {
      const [t, b] = k.split(':').map(Number) as [number, number];
      if (prev) this.blocks[t]!.set(b, prev); else this.blocks[t]!.delete(b);
      this.peaksOf(t, b);
      this.dirty.add(k);
    }
    this.lastTake = null;
    void this.flush();
    this.emit();
  }

  /** Efface une piste (toute la bande). */
  clearTrack(t: number) {
    if (this.state !== 'stop') this.stop();
    for (const b of this.blocks[t]!.keys()) this.dirty.add(blockKey(t, b));
    this.blocks[t]!.clear();
    this.peaks[t]!.fill(0);
    this.lastTake = null;
    void this.flush();
    this.emit();
  }

  async clearTape() {
    if (this.state !== 'stop') this.stop();
    for (let t = 0; t < TRACKS; t++) { this.blocks[t]!.clear(); this.peaks[t]!.fill(0); }
    this.dirty.clear();
    this.lastTake = null;
    this.pos0 = 0;
    await clearAll();
    this.emit();
  }

  private async flush() {
    if (!this.dirty.size) return;
    const items: [string, Int16Array | null][] = [...this.dirty].map((k) => {
      const [t, b] = k.split(':').map(Number) as [number, number];
      return [k, this.blocks[t]!.get(b) ?? null];
    });
    this.dirty.clear();
    await putBlocks(items);
  }

  // -- mixage ----------------------------------------------------------------------------------------------------

  setMix(t: number, m: Partial<TapeMix>) {
    this.mix[t] = { ...this.mix[t]!, ...m };
    this.applyMix();
    // une piste qui redevient audible pendant la lecture : ses blocs sont programmés au prochain tour
    if (this.state !== 'stop' && !this.audible(t)) {
      for (const [k, s] of this.scheduled) if (k.startsWith(`${t}:`)) { try { s.stop(); } catch { /* fini */ } this.scheduled.delete(k); }
    }
    void saveMeta({ rate: this.rate, mix: this.mix });
    this.emit();
  }

  private applyMix() {
    for (let t = 0; t < TRACKS; t++) {
      this.gains[t]!.gain.value = this.mix[t]!.gain;
      this.pans[t]!.pan.value = this.mix[t]!.pan;
    }
  }

  setArmed(t: number, on: boolean) {
    if (this.state === 'rec') return;
    if (on) this.armed.add(t); else this.armed.delete(t);
    this.emit();
  }

  // -- export --------------------------------------------------------------------------------------------------

  /** Une piste, du début de la bande à la fin de ce qui est enregistré, en .wav stéréo 16 bits. */
  exportTrack(t: number): Uint8Array {
    const n = this.end() * this.rate;
    const out = new Int16Array(n * 2);
    for (const [b, blk] of this.blocks[t]!) if (b * this.rate < n) out.set(blk, b * this.rate * 2);
    return wav16(out, this.rate);
  }

  /** Le mix des pistes audibles (volume et pan), en .wav stéréo 16 bits. */
  exportMix(): Uint8Array {
    const n = this.end() * this.rate;
    const acc = new Float32Array(n * 2);
    const anySolo = this.mix.some((m) => m.solo);
    for (let t = 0; t < TRACKS; t++) {
      const m = this.mix[t]!;
      if (anySolo ? !m.solo : m.mute) continue;
      // le panoramique d'un StereoPannerNode sur une source stéréo
      const p = m.pan, x = p <= 0 ? p + 1 : p;
      const gl = Math.cos((x * Math.PI) / 2), gr = Math.sin((x * Math.PI) / 2);
      for (const [b, blk] of this.blocks[t]!) {
        const o = b * this.rate * 2;
        for (let i = 0; i < this.rate; i++) {
          const l = blk[2 * i]! / 32768, r = blk[2 * i + 1]! / 32768;
          let ol: number, or: number;
          if (p <= 0) { ol = l + r * gl; or = r * gr; } else { ol = l * gl; or = r + l * gr; }
          acc[o + 2 * i] += ol * m.gain;
          acc[o + 2 * i + 1] += or * m.gain;
        }
      }
    }
    return wav16(Int16Array.from(acc, (v) => Math.round(clamp1(v) * 32767)), this.rate);
  }

  async dispose() {
    this.stop();
    this.closeInput();
    await this.flush();
    await this.ctx.close();
  }
}

/** Un .wav stéréo 16 bits (échantillons entrelacés). */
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
