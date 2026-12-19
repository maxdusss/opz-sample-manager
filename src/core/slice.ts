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
  const rise = new Map<number, number>();
  for (let w = 0; w < env.length; w++) {
    const prev = w > 0 ? Math.max(env[w - 1]!, 1) : 1;
    if (env[w]! >= floor && env[w]! / prev >= ratio) {
      const pos = w * WINDOW;
      if (!onsets.length || pos - onsets.at(-1)! >= minGap) { onsets.push(pos); rise.set(pos, env[w]! - (w > 0 ? env[w - 1]! : 0)); }
    }
  }
  if (onsets.length > maxSlices) {
    // Garde les attaques qui montent le plus fort, dans l'ordre.
    const strength = (p: number) => rise.get(p)!;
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

/**
 * Découpe manuelle : chaque repère (en échantillons) ouvre une tranche qui va jusqu'au repère suivant, la dernière
 * jusqu'à la fin. Repères triés, dédoublonnés, bornés au son ; 24 au plus. Le son avant le premier repère est ignoré.
 */
export function normalizeMarkers(markers: number[], length: number, max = DRUM_SLICES): number[] {
  const m = [...new Set(markers.map((v) => Math.max(0, Math.min(length - 1, Math.round(v)))))].sort((a, b) => a - b);
  return m.slice(0, max);
}

export function slicesFromMarkers(x: Int16Array, markers: number[]): Int16Array[] {
  const m = normalizeMarkers(markers, x.length);
  return m.map((start, i) => x.slice(start, m[i + 1] ?? x.length));
}

/** Retire seulement le silence de fin (le début reste exactement au repère). */
export function trimTail(x: Int16Array, thresholdDb = -50): Int16Array {
  const limit = Math.round(32768 * 10 ** (thresholdDb / 20));
  let last = x.length - 1;
  while (last > 0 && Math.abs(x[last]!) <= limit) last--;
  return x.slice(0, Math.min(x.length, last + 1 + 220));
}

/** Repères de départ : sur les attaques, ou n parts égales. */
/** Réglages de la détection, tels qu'on les montre : sensibilité 0-100, écart minimum en ms, nombre voulu. */
export interface OnsetSettings {
  /** 0 : seulement les attaques franches ; 100 : la moindre montée. 56 = les anciens réglages fixes. */
  sensitivity: number;
  minGapMs: number;
  /** Nombre exact de repères voulu (les attaques les plus fortes), ou null pour tout ce qui dépasse le seuil. */
  count: number | null;
}

export const DEFAULT_ONSETS: OnsetSettings = { sensitivity: 56, minGapMs: 60, count: null };

export function onsetOptions(s: Pick<OnsetSettings, 'sensitivity' | 'minGapMs'>): SliceOptions {
  const t = Math.min(100, Math.max(0, s.sensitivity)) / 100;
  return {
    ratio: 5 * (1.12 / 5) ** t, // 5 → 1,12
    floorDb: -16 - 36 * t, // −16 → −52 dBFS
    minGap: Math.max(1, Math.round((s.minGapMs / 1000) * 44100)),
  };
}

/** Repères sur les attaques selon les réglages. Avec un nombre voulu, on monte la sensibilité jusqu'à en trouver
 *  assez, puis on garde les plus fortes. */
export function onsetMarkers(x: Int16Array, s: OnsetSettings = DEFAULT_ONSETS): number[] {
  const want = s.count === null ? null : Math.min(DRUM_SLICES, Math.max(1, Math.round(s.count)));
  let on = detectOnsets(x, { ...onsetOptions(s), maxSlices: want ?? DRUM_SLICES });
  if (want !== null && on.length < want) {
    for (let sens = s.sensitivity + 5; sens <= 100 && on.length < want; sens += 5) {
      on = detectOnsets(x, { ...onsetOptions({ ...s, sensitivity: sens }), maxSlices: want });
    }
  }
  return on.length ? on : [0];
}

export function autoMarkers(x: Int16Array, mode: 'onsets' | number, settings: OnsetSettings = DEFAULT_ONSETS): number[] {
  if (mode === 'onsets') return onsetMarkers(x, settings);
  return Array.from({ length: mode }, (_, i) => Math.floor((i * x.length) / mode));
}
