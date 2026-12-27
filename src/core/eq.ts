// L'égaliseur des pistes du tape : trois bandes (grave en plateau à 200 Hz, médium en cloche réglable, aigu en
// plateau à 4 kHz), ±12 dB. Les mêmes formules (RBJ) servent au calcul hors ligne (bounce, exports), pour que le
// fichier sonne comme ce qu'on entend.

export interface Eq { low: number; mid: number; midF: number; high: number }
export const flatEq = (): Eq => ({ low: 0, mid: 0, midF: 1000, high: 0 });
export const isFlat = (e: Eq | undefined) => !e || (Math.abs(e.low) < 0.05 && Math.abs(e.mid) < 0.05 && Math.abs(e.high) < 0.05);
export const EQ_LOW_F = 200, EQ_HIGH_F = 4000, EQ_MID_Q = 0.9;

type Coefs = [number, number, number, number, number]; // b0 b1 b2 a1 a2 (normalisés)

function shelf(kind: 'low' | 'high', f: number, db: number, rate: number): Coefs {
  // pente S = 1, comme le BiquadFilterNode
  const A = 10 ** (db / 40), w = (2 * Math.PI * f) / rate, cs = Math.cos(w), sn = Math.sin(w);
  const alpha = (sn / 2) * Math.sqrt(2), k = 2 * Math.sqrt(A) * alpha;
  let b0, b1, b2, a0, a1, a2;
  if (kind === 'low') {
    b0 = A * (A + 1 - (A - 1) * cs + k); b1 = 2 * A * (A - 1 - (A + 1) * cs); b2 = A * (A + 1 - (A - 1) * cs - k);
    a0 = A + 1 + (A - 1) * cs + k; a1 = -2 * (A - 1 + (A + 1) * cs); a2 = A + 1 + (A - 1) * cs - k;
  } else {
    b0 = A * (A + 1 + (A - 1) * cs + k); b1 = -2 * A * (A - 1 + (A + 1) * cs); b2 = A * (A + 1 + (A - 1) * cs - k);
    a0 = A + 1 - (A - 1) * cs + k; a1 = 2 * (A - 1 - (A + 1) * cs); a2 = A + 1 - (A - 1) * cs - k;
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

function peak(f: number, db: number, q: number, rate: number): Coefs {
  const A = 10 ** (db / 40), w = (2 * Math.PI * f) / rate, alpha = Math.sin(w) / (2 * q), cs = Math.cos(w);
  const a0 = 1 + alpha / A;
  return [(1 + alpha * A) / a0, (-2 * cs) / a0, (1 - alpha * A) / a0, (-2 * cs) / a0, (1 - alpha / A) / a0];
}

/** Un égaliseur stéréo qui garde son état d'un bout à l'autre (on lui passe le son par morceaux, dans l'ordre). */
export class EqProcessor {
  private c: Coefs[];
  private z = new Float64Array(3 * 2 * 4); // 3 filtres × 2 canaux × (x1 x2 y1 y2)
  constructor(e: Eq, rate: number) {
    this.c = [shelf('low', EQ_LOW_F, e.low, rate), peak(e.midF, e.mid, EQ_MID_Q, rate), shelf('high', EQ_HIGH_F, e.high, rate)];
  }
  /** Traite du stéréo entrelacé en place. */
  process(x: Float32Array) {
    const n = x.length >> 1, z = this.z;
    for (let f = 0; f < 3; f++) {
      const [b0, b1, b2, a1, a2] = this.c[f]!;
      for (let ch = 0; ch < 2; ch++) {
        const o = (f * 2 + ch) * 4;
        let x1 = z[o]!, x2 = z[o + 1]!, y1 = z[o + 2]!, y2 = z[o + 3]!;
        for (let i = 0; i < n; i++) {
          const v = x[2 * i + ch]!;
          const y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
          x2 = x1; x1 = v; y2 = y1; y1 = y;
          x[2 * i + ch] = y;
        }
        z[o] = x1; z[o + 1] = x2; z[o + 2] = y1; z[o + 3] = y2;
      }
    }
  }
}
