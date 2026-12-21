// Pitch façon platine (varispeed) : vitesse et hauteur bougent ensemble, comme un disque joué plus vite.

import { L } from '../i18n';
/** Facteur de vitesse pour un décalage en demi-tons (+12 = ×2, −12 = ×½). */
export const rateOf = (semitones: number) => 2 ** (semitones / 12);

/** 33 ⅓ → 45 tours : +5,19 demi-tons. */
export const RPM_33_TO_45 = 12 * Math.log2(45 / (100 / 3));

/**
 * Rejoue `x` à `rate` fois sa vitesse (interpolation d'Hermite à 4 points), à la même fréquence d'échantillonnage.
 * Plus rapide = plus court et plus aigu.
 */
export function varispeed(x: Float32Array, rate: number): Float32Array {
  if (rate <= 0) throw new Error(L('vitesse invalide', 'invalid speed'));
  const n = Math.max(1, Math.floor(x.length / rate));
  const out = new Float32Array(n);
  const at = (i: number) => x[Math.min(x.length - 1, Math.max(0, i))]!;
  for (let k = 0; k < n; k++) {
    const pos = k * rate;
    const i = Math.floor(pos);
    const t = pos - i;
    const y0 = at(i - 1), y1 = at(i), y2 = at(i + 1), y3 = at(i + 2);
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    out[k] = ((c3 * t + c2) * t + c1) * t + y1;
  }
  return out;
}

export function toInt16(x: Float32Array): Int16Array {
  return Int16Array.from(x, (v) => Math.round(Math.max(-1, Math.min(1, v)) * 32767));
}

/** Un .wav mono 16 bits. */
export function encodeWav(x: Int16Array, rate = 44100): Uint8Array {
  const b = new Uint8Array(44 + x.length * 2);
  const v = new DataView(b.buffer);
  const s = (o: number, t: string) => [...t].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); s(8, 'WAVE');
  s(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  s(36, 'data'); v.setUint32(40, x.length * 2, true);
  x.forEach((val, i) => v.setInt16(44 + i * 2, val, true));
  return b;
}

/** Début et fin utiles : coupe le silence avant et après (sous `floorDb`), pour un enregistrement lancé en avance. */
export function trimBounds(x: Float32Array, floorDb = -50): [number, number] {
  const floor = 10 ** (floorDb / 20);
  let a = 0, b = x.length;
  while (a < b && Math.abs(x[a]!) < floor) a++;
  while (b > a && Math.abs(x[b - 1]!) < floor) b--;
  return [Math.max(0, a - 220), Math.min(x.length, b + 2205)];
}
