// Un codec FLAC (sans perte) écrit pour chumz : 16 bits, mono ou stéréo, prédicteurs fixes (ordres 0 à 4), codes de
// Rice partitionnés, décorrélation stéréo (gauche/droite, gauche/side, side/droite, mid/side), trames de 4096
// échantillons. Le décodeur lit ce que l'encodeur écrit (sous-trames constantes, verbatim et fixes ; pas de LPC).
// La sortie est un vrai .flac (vérifié avec ffmpeg) ; la somme MD5 du STREAMINFO est laissée à zéro (« inconnue »).

const FRAME = 4096;

// -- écriture de bits ------------------------------------------------------------------------------------------

class Bits {
  buf = new Uint8Array(1 << 16);
  pos = 0; // en bits
  private grow(n: number) {
    if (((this.pos + n + 7) >> 3) + 8 <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < ((this.pos + n) >> 3) + 16) size *= 2;
    const b = new Uint8Array(size);
    b.set(this.buf);
    this.buf = b;
  }
  /** `n` bits (≤ 32) de `v`, poids fort d'abord. */
  write(v: number, n: number) {
    if (n === 0) return;
    this.grow(n);
    if (n > 24) { this.write(Math.floor(v / 2 ** (n - 16)) & 0xffff, 16); this.write(v % 2 ** (n - 16), n - 16); return; }
    v &= n === 32 ? 0xffffffff : (1 << n) - 1;
    for (let left = n; left > 0;) {
      const byte = this.pos >> 3, free = 8 - (this.pos & 7);
      const take = Math.min(free, left);
      const bits = (v >>> (left - take)) & ((1 << take) - 1);
      this.buf[byte]! |= bits << (free - take);
      this.pos += take; left -= take;
    }
  }
  /** `q` zéros puis un 1. */
  unary(q: number) {
    this.grow(q + 1);
    this.pos += q;
    this.write(1, 1);
  }
  align() { this.pos = (this.pos + 7) & ~7; }
  get bytes() { return this.pos >> 3; }
}

const CRC8 = new Uint8Array(256), CRC16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  CRC8[i] = c;
  let d = i << 8;
  for (let k = 0; k < 8; k++) d = d & 0x8000 ? ((d << 1) ^ 0x8005) & 0xffff : (d << 1) & 0xffff;
  CRC16[i] = d;
}
const crc8 = (b: Uint8Array, a: number, z: number) => { let c = 0; for (let i = a; i < z; i++) c = CRC8[c ^ b[i]!]!; return c; };
const crc16 = (b: Uint8Array, a: number, z: number) => { let c = 0; for (let i = a; i < z; i++) c = ((c << 8) & 0xffff) ^ CRC16[(c >> 8) ^ b[i]!]!; return c; };

// -- encodage ----------------------------------------------------------------------------------------------------

/** Le résidu d'un prédicteur fixe d'ordre `o` (les `o` premiers échantillons sont l'amorce). */
function residual(x: Int32Array, o: number): Int32Array {
  const n = x.length, r = new Int32Array(Math.max(0, n - o));
  for (let i = o; i < n; i++) {
    let p = 0;
    switch (o) {
      case 0: p = 0; break;
      case 1: p = x[i - 1]!; break;
      case 2: p = 2 * x[i - 1]! - x[i - 2]!; break;
      case 3: p = 3 * x[i - 1]! - 3 * x[i - 2]! + x[i - 3]!; break;
      default: p = 4 * x[i - 1]! - 6 * x[i - 2]! + 4 * x[i - 3]! - x[i - 4]!;
    }
    r[i - o] = x[i]! - p;
  }
  return r;
}

const zz = (v: number) => (v >= 0 ? 2 * v : -2 * v - 1);

/** Le meilleur paramètre de Rice pour une suite (somme des valeurs repliées) et son coût en bits. */
function riceParam(sum: number, n: number): [number, number] {
  let best = 0, bestBits = Infinity;
  for (let k = 0; k <= 14; k++) {
    const bits = n * (k + 1) + Math.floor(sum / 2 ** k);
    if (bits < bestBits) { bestBits = bits; best = k; }
  }
  return [best, bestBits + 4];
}

interface RicePlan { order: number; params: number[]; bits: number }

/** L'ordre de partition et les paramètres de Rice qui coûtent le moins. */
function planRice(r: Int32Array, blockSize: number, predOrder: number): RicePlan {
  const u = new Float64Array(r.length);
  for (let i = 0; i < r.length; i++) u[i] = zz(r[i]!);
  let best: RicePlan = { order: 0, params: [0], bits: Infinity };
  for (let p = 0; p <= 6; p++) {
    const parts = 1 << p;
    if (blockSize % parts || blockSize / parts <= predOrder) break;
    const size = blockSize / parts;
    const params: number[] = [];
    let bits = 0, at = 0;
    for (let j = 0; j < parts; j++) {
      const n = j === 0 ? size - predOrder : size;
      let s = 0;
      for (let i = 0; i < n; i++) s += u[at + i]!;
      at += n;
      const [k, b] = riceParam(s, n);
      params.push(k); bits += b;
    }
    if (bits < best.bits) best = { order: p, params, bits };
  }
  return best;
}

interface SubPlan { kind: 'constant' | 'verbatim' | 'fixed'; order: number; rice?: RicePlan; r?: Int32Array; bits: number }

/** Le moins cher des sous-trames possibles pour un canal de `bps` bits. */
function planSub(x: Int32Array, bps: number): SubPlan {
  const n = x.length;
  let constant = true;
  for (let i = 1; i < n && constant; i++) if (x[i] !== x[0]) constant = false;
  if (constant) return { kind: 'constant', order: 0, bits: 8 + bps };
  let best: SubPlan = { kind: 'verbatim', order: 0, bits: 8 + n * bps };
  for (let o = 0; o <= 4 && o < n; o++) {
    const r = residual(x, o);
    const rice = planRice(r, n, o);
    const bits = 8 + o * bps + 6 + rice.bits;
    if (bits < best.bits) best = { kind: 'fixed', order: o, rice, r, bits };
  }
  return best;
}

function writeSub(w: Bits, x: Int32Array, bps: number, s: SubPlan) {
  if (s.kind === 'constant') { w.write(0, 8); w.write(x[0]!, bps); return; }
  if (s.kind === 'verbatim') { w.write(0b00000010, 8); for (let i = 0; i < x.length; i++) w.write(x[i]!, bps); return; }
  w.write(((0b001000 | s.order) << 1), 8);
  for (let i = 0; i < s.order; i++) w.write(x[i]!, bps);
  const rice = s.rice!, r = s.r!;
  w.write(0, 2); // Rice, paramètres de 4 bits
  w.write(rice.order, 4);
  const parts = 1 << rice.order, size = x.length / parts;
  let at = 0;
  for (let j = 0; j < parts; j++) {
    const n = j === 0 ? size - s.order : size, k = rice.params[j]!;
    w.write(k, 4);
    for (let i = 0; i < n; i++) {
      const u = zz(r[at + i]!);
      const q = Math.floor(u / 2 ** k);
      w.unary(q);
      if (k) w.write(u % 2 ** k, k);
    }
    at += n;
  }
}

function utf8Num(w: Bits, v: number) {
  if (v < 0x80) { w.write(v, 8); return; }
  const bytes = v < 0x800 ? 2 : v < 0x10000 ? 3 : v < 0x200000 ? 4 : v < 0x4000000 ? 5 : 6;
  const lead = (0xff << (8 - bytes)) & 0xff;
  w.write(lead | Math.floor(v / 2 ** (6 * (bytes - 1))), 8);
  for (let i = bytes - 2; i >= 0; i--) w.write(0x80 | (Math.floor(v / 2 ** (6 * i)) & 0x3f), 8);
}

/** Encode des échantillons 16 bits (entrelacés si stéréo) en .flac. */
export function encodeFlac(pcm: Int16Array, channels: 1 | 2, rate: number): Uint8Array {
  const total = pcm.length / channels;
  const w = new Bits();
  // fLaC + STREAMINFO (dernier bloc de métadonnées)
  for (const c of 'fLaC') w.write(c.charCodeAt(0), 8);
  w.write(0x80, 8); w.write(34, 24);
  w.write(FRAME, 16); w.write(FRAME, 16); w.write(0, 24); w.write(0, 24);
  w.write(rate, 20); w.write(channels - 1, 3); w.write(15, 5);
  w.write(Math.floor(total / 2 ** 32), 4); w.write(total >>> 0, 32);
  for (let i = 0; i < 16; i++) w.write(0, 8);

  for (let f = 0, at = 0; at < total; f++, at += FRAME) {
    const n = Math.min(FRAME, total - at);
    const start = w.bytes;
    const L = new Int32Array(n), R = new Int32Array(channels === 2 ? n : 0);
    for (let i = 0; i < n; i++) {
      L[i] = pcm[(at + i) * channels]!;
      if (channels === 2) R[i] = pcm[(at + i) * 2 + 1]!;
    }
    let assign = 0, subs: { x: Int32Array; bps: number; plan: SubPlan }[];
    if (channels === 1) {
      subs = [{ x: L, bps: 16, plan: planSub(L, 16) }];
    } else {
      const S = new Int32Array(n), M = new Int32Array(n);
      for (let i = 0; i < n; i++) { S[i] = L[i]! - R[i]!; M[i] = (L[i]! + R[i]!) >> 1; }
      const pl = planSub(L, 16), pr = planSub(R, 16), ps = planSub(S, 17), pm = planSub(M, 16);
      const choices: [number, number][] = [[1, pl.bits + pr.bits], [8, pl.bits + ps.bits], [9, ps.bits + pr.bits], [10, pm.bits + ps.bits]];
      choices.sort((a, b) => a[1] - b[1]);
      assign = choices[0]![0];
      subs = assign === 1 ? [{ x: L, bps: 16, plan: pl }, { x: R, bps: 16, plan: pr }]
        : assign === 8 ? [{ x: L, bps: 16, plan: pl }, { x: S, bps: 17, plan: ps }]
          : assign === 9 ? [{ x: S, bps: 17, plan: ps }, { x: R, bps: 16, plan: pr }]
            : [{ x: M, bps: 16, plan: pm }, { x: S, bps: 17, plan: ps }];
    }
    // en-tête de trame : synchro, taille sur 16 bits, fréquence du STREAMINFO, 16 bits par échantillon
    w.write(0xfff8, 16);
    w.write(0b0111, 4); w.write(0, 4);
    w.write(channels === 1 ? 0 : assign, 4); w.write(0b100, 3); w.write(0, 1);
    utf8Num(w, f);
    w.write(n - 1, 16);
    w.write(crc8(w.buf, start, w.bytes), 8);
    for (const s of subs) writeSub(w, s.x, s.bps, s.plan);
    w.align();
    w.write(crc16(w.buf, start, w.bytes), 16);
  }
  return w.buf.slice(0, w.bytes);
}

// -- décodage ----------------------------------------------------------------------------------------------------

class Reader {
  pos = 0;
  constructor(readonly b: Uint8Array) {}
  read(n: number): number {
    if (n === 0) return 0;
    if (n > 24) return this.read(n - 16) * 65536 + this.read(16);
    let v = 0;
    for (let left = n; left > 0;) {
      const byte = this.b[this.pos >> 3];
      if (byte === undefined) throw new Error('flac: truncated');
      const free = 8 - (this.pos & 7), take = Math.min(free, left);
      v = (v << take) | ((byte >> (free - take)) & ((1 << take) - 1));
      this.pos += take; left -= take;
    }
    return v >>> 0;
  }
  signed(n: number) { const v = this.read(n); return v >= 2 ** (n - 1) ? v - 2 ** n : v; }
  unary() { let q = 0; while (this.read(1) === 0) q++; return q; }
  align() { this.pos = (this.pos + 7) & ~7; }
}

export interface FlacAudio { pcm: Int16Array; channels: number; rate: number }

/** Décode un .flac écrit par encodeFlac. */
export function decodeFlac(bytes: Uint8Array): FlacAudio {
  const r = new Reader(bytes);
  if (String.fromCharCode(r.read(8), r.read(8), r.read(8), r.read(8)) !== 'fLaC') throw new Error('flac: not a FLAC file');
  let rate = 0, channels = 0, total = 0;
  for (let last = 0; !last;) {
    last = r.read(1);
    const type = r.read(7), len = r.read(24);
    const end = r.pos + len * 8;
    if (type === 0) {
      r.read(16); r.read(16); r.read(24); r.read(24);
      rate = r.read(20); channels = r.read(3) + 1;
      if (r.read(5) + 1 !== 16) throw new Error('flac: only 16-bit audio');
      total = r.read(4) * 2 ** 32 + r.read(32);
    }
    r.pos = end;
  }
  const out = new Int16Array(total * channels);
  let at = 0;
  while (at < total && (r.pos >> 3) + 2 < bytes.length) {
    if (r.read(16) >>> 2 !== 0xfff8 >>> 2) throw new Error('flac: lost sync');
    const bsCode = r.read(4); r.read(4);
    const assign = r.read(4); r.read(3); r.read(1);
    // le numéro de trame (UTF-8)
    let lead = r.read(8), extra = 0;
    while (lead & 0x80) { lead = (lead << 1) & 0xff; extra++; }
    for (let i = 1; i < extra; i++) r.read(8);
    const n = bsCode === 0b0110 ? r.read(8) + 1 : bsCode === 0b0111 ? r.read(16) + 1
      : bsCode === 1 ? 192 : bsCode <= 5 ? 576 << (bsCode - 2) : 256 << (bsCode - 8);
    r.read(8); // CRC-8
    const nch = assign < 8 ? assign + 1 : 2;
    const ch: Int32Array[] = [];
    for (let c = 0; c < nch; c++) {
      const bps = 16 + ((assign === 8 && c === 1) || (assign === 9 && c === 0) || (assign === 10 && c === 1) ? 1 : 0);
      r.read(1);
      const type = r.read(6);
      if (r.read(1)) throw new Error('flac: wasted bits not supported');
      const x = new Int32Array(n);
      if (type === 0) { x.fill(r.signed(bps)); }
      else if (type === 1) { for (let i = 0; i < n; i++) x[i] = r.signed(bps); }
      else if (type >= 8 && type <= 12) {
        const o = type - 8;
        for (let i = 0; i < o; i++) x[i] = r.signed(bps);
        const method = r.read(2), pBits = method === 0 ? 4 : 5, esc = method === 0 ? 15 : 31;
        const po = r.read(4), parts = 1 << po, size = n / parts;
        let i = o;
        for (let j = 0; j < parts; j++) {
          const cnt = j === 0 ? size - o : size;
          const k = r.read(pBits);
          if (k === esc) {
            const raw = r.read(5);
            for (let m = 0; m < cnt; m++) x[i++] = raw ? r.signed(raw) : 0;
          } else {
            for (let m = 0; m < cnt; m++) {
              const u = r.unary() * 2 ** k + r.read(k);
              x[i++] = u % 2 ? -(u + 1) / 2 : u / 2;
            }
          }
        }
        for (let s = o; s < n; s++) {
          const p = o === 0 ? 0 : o === 1 ? x[s - 1]! : o === 2 ? 2 * x[s - 1]! - x[s - 2]!
            : o === 3 ? 3 * x[s - 1]! - 3 * x[s - 2]! + x[s - 3]! : 4 * x[s - 1]! - 6 * x[s - 2]! + 4 * x[s - 3]! - x[s - 4]!;
          x[s] += p;
        }
      } else throw new Error('flac: LPC subframes not supported');
      ch.push(x);
    }
    r.align(); r.read(16); // CRC-16
    let L = ch[0]!, R = ch[1];
    if (assign === 8) { R = new Int32Array(n); for (let i = 0; i < n; i++) R[i] = L[i]! - ch[1]![i]!; }
    else if (assign === 9) { L = new Int32Array(n); for (let i = 0; i < n; i++) L[i] = ch[0]![i]! + ch[1]![i]!; R = ch[1]!; }
    else if (assign === 10) {
      L = new Int32Array(n); R = new Int32Array(n);
      for (let i = 0; i < n; i++) { const s = ch[1]![i]!, m = ch[0]![i]! * 2 + (s & 1); L[i] = (m + s) >> 1; R[i] = (m - s) >> 1; }
    }
    for (let i = 0; i < n && at + i < total; i++) {
      out[(at + i) * channels] = L[i]!;
      if (channels === 2) out[(at + i) * 2 + 1] = R![i]!;
    }
    at += n;
  }
  return { pcm: out, channels, rate };
}
