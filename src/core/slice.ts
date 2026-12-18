// Découpe d'un long fichier (boucle, prise de batterie…) en tranches sur les attaques, et petits traitements.
import { DRUM_SLICES } from './op1meta';
import { trimSilence } from './trim';

export interface SliceOptions {
  /** Écart minimum entre deux attaques, en échantillons (60 ms). */
  minGap?: number;
  /** Sensibilité : une fenêtre doit dépasser la précédente de ce facteur pour compter comme attaque. */
  ratio?: number;
  /** Niveau minimum d'une attaque, en dBFS. */
  floorDb?: number;
  maxSlices?: number;
}

const WINDOW = 441; // 10 ms

/** Positions (en échantillons) des attaques détectées, la première toujours à 0 si le son commence fort. */
export function detectOnsets(x: Int16Array, opts: SliceOptions = {}): number[] {
  const { minGap = 2646, ratio = 2.2, floorDb = -36, maxSlices = DRUM_SLICES } = opts;
  const floor = 32768 * 10 ** (floorDb / 20);
  const env: number[] = [];
  for (let i = 0; i < x.length; i += WINDOW) {
    let peak = 0;
    for (let k = i; k < Math.min(i + WINDOW, x.length); k++) peak = Math.max(peak, Math.abs(x[k]!));
    env.push(peak);
  }
  const onsets: number[] = [];
  for (let w = 0; w < env.length; w++) {
    const prev = w > 0 ? Math.max(env[w - 1]!, 1) : 1;
    if (env[w]! >= floor && env[w]! / prev >= ratio) {
      const pos = w * WINDOW;
      if (!onsets.length || pos - onsets.at(-1)! >= minGap) onsets.push(pos);
    }
  }
  if (onsets.length > maxSlices) {
    // Garde les attaques les plus fortes, dans l'ordre.
    const strength = (p: number) => env[Math.floor(p / WINDOW)]!;
    const keep = new Set([...onsets].sort((a, b) => strength(b) - strength(a)).slice(0, maxSlices));
    return onsets.filter((p) => keep.has(p));
  }
  return onsets;
}

/** Coupe aux attaques ; chaque tranche va jusqu'à l'attaque suivante, silences de bord retirés. */
export function sliceAtOnsets(x: Int16Array, opts: SliceOptions = {}): Int16Array[] {
  const on = detectOnsets(x, opts);
  if (!on.length) return [trimSilence(x).samples];
  return on.map((start, i) => trimSilence(x.subarray(start, on[i + 1] ?? x.length).slice()).samples);
}

/** Coupe en n parts égales (boucles régulières). */
export function sliceEvenly(x: Int16Array, n: number): Int16Array[] {
  const size = Math.floor(x.length / n);
  return Array.from({ length: n }, (_, i) => x.slice(i * size, i === n - 1 ? x.length : (i + 1) * size));
}

/** Gain en dB, inversion et normalisation à −1 dBFS, appliqués dans l'audio (le JSON reste par défaut). */
export function process(x: Int16Array, o: { gainDb?: number; reverse?: boolean; normalize?: boolean }): Int16Array {
  let out = o.reverse ? x.slice().reverse() : x.slice();
  let g = 10 ** ((o.gainDb ?? 0) / 20);
  if (o.normalize) {
    let peak = 1;
    for (const v of out) peak = Math.max(peak, Math.abs(v));
    g *= (32767 * 0.891) / peak; // −1 dBFS
  }
  if (g !== 1) out = Int16Array.from(out, (v) => Math.max(-32768, Math.min(32767, Math.round(v * g))));
  return out;
}

/**
 * Vitesse ×2 : un échantillon sur deux (moyenne de chaque paire, un filtre minimal contre le repliement).
 * Deux fois moins de place ; à rejouer une octave plus bas (semitonesToPitch(-12)) pour retrouver le son,
 * avec le grain lo-fi des samplers 12 bits d'époque.
 */
export function speedDouble(x: Int16Array): Int16Array {
  const out = new Int16Array(Math.ceil(x.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = Math.round((x[2 * i]! + (x[2 * i + 1] ?? x[2 * i]!)) / 2);
  return out;
}

/** Inverse de speedDouble (interpolation linéaire) : remet à sa durée un son stocké à ×2, pour le retoucher. */
export function speedHalf(x: Int16Array): Int16Array {
  const out = new Int16Array(x.length * 2);
  for (let i = 0; i < x.length; i++) {
    out[2 * i] = x[i]!;
    out[2 * i + 1] = Math.round((x[i]! + (x[i + 1] ?? x[i]!)) / 2);
  }
  return out;
}
