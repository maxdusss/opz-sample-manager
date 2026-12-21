// Samples synth de l'OP-Z : ce que synthsampler lit dans le fichier (OP-FREE research/samples.md §8), la note de
// base, et la boucle.
//
// knobs (8 valeurs 0-32767), en unités de 6 s (Q15 de 264 600 images, tronqué) :
//   [0] début, [3] fin, [1] << 16 | [5] << 1 début de boucle, [2] << 16 | [6] << 1 fin de boucle (Q31),
//   [4] sens de lecture (seulement pour un son « éditable »), [7] volume (gain = (v / 8192)², 8192 = 0 dB).
// L'OS ramène tout dans 0..images du fichier ; la note boucle tant qu'elle est tenue si début < fin de boucle < images.
// base_freq : la note sur laquelle le son joue à sa vitesse d'origine.

import { L } from '../i18n';
import { SYNTH_MAX_FRAMES } from './op1meta';

const UNIT = SYNTH_MAX_FRAMES; // 264 600 images = 6 s
const Q31 = 2 ** 31;

export interface SynthSettings {
  /** Boucle en images, ou null pour un son joué une fois. */
  loop: [number, number] | null;
  /** Gain en dB (0 = tel quel), −24 à +12. */
  gainDb: number;
}

/** Les 8 knobs pour un fichier qui contient exactement le son à jouer (début 0, fin = tout le fichier). */
export function synthKnobs(frames: number, s: SynthSettings): number[] {
  const q31 = (f: number) => Math.min(Q31 - 1, Math.max(0, Math.round((f / UNIT) * Q31)));
  // Pas de boucle : début et fin de boucle tout au bout, ramenés à la fin du fichier par l'OS → pas de boucle.
  let ls = Q31 - 1, le = Q31 - 1;
  if (s.loop) {
    const a = Math.max(0, Math.min(frames - 2, Math.round(s.loop[0])));
    const b = Math.max(a + 1, Math.min(frames - 1, Math.round(s.loop[1]))); // la fin de boucle doit rester < images
    ls = q31(a);
    le = q31(b);
  }
  const volume = Math.min(32767, Math.max(0, Math.round(8192 * 10 ** (s.gainDb / 40))));
  return [0, ls >>> 16, le >>> 16, 32767, 8192, (ls & 0xffff) >>> 1, (le & 0xffff) >>> 1, volume];
}

/** Relit les knobs d'un sample synth : début, fin, boucle (en images, ramenés au fichier) et gain. */
export function readSynthKnobs(knobs: number[], frames: number): { start: number; end: number; loop: [number, number] | null; gainDb: number } {
  const k = (i: number) => Number(knobs[i] ?? 0);
  const q15 = (v: number) => Math.floor((v / 32768) * UNIT);
  const start = Math.min(frames, q15(k(0)));
  const end = Math.min(frames, Math.max(start, q15(k(3))));
  const q = (hi: number, lo: number) => Math.floor((((hi << 16) | (lo << 1)) >>> 0) / Q31 * UNIT);
  const ls = Math.min(end, Math.max(start, q(k(1), k(5))));
  const le = Math.min(end, Math.max(ls, q(k(2), k(6))));
  const loop: [number, number] | null = ls < le && le < frames ? [ls, le] : null;
  const v = k(7) || 8192;
  return { start, end, loop, gainDb: Math.round(40 * Math.log10(v / 8192) * 10) / 10 };
}

// -- notes ---------------------------------------------------------------------------------------------------------

const NOTES_FR = ['Do', 'Do♯', 'Ré', 'Ré♯', 'Mi', 'Fa', 'Fa♯', 'Sol', 'Sol♯', 'La', 'La♯', 'Si'];
const NOTES_EN = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
/** Les noms des notes dans la langue choisie. */
export const noteNames = (): string[] => (L('fr', 'en') === 'en' ? NOTES_EN : NOTES_FR);
export const freqOfMidi = (m: number) => 440 * 2 ** ((m - 69) / 12);
export const midiOfFreq = (f: number) => 69 + 12 * Math.log2(f / 440);
/** Do 4 = 60. */
export const noteName = (m: number) => `${noteNames()[((Math.round(m) % 12) + 12) % 12]} ${Math.floor(Math.round(m) / 12) - 1}`;

/** Note la plus proche et écart en cents. */
export function nearestNote(freq: number): { midi: number; cents: number } {
  const m = midiOfFreq(freq);
  const midi = Math.round(m);
  return { midi, cents: Math.round((m - midi) * 100) };
}

// -- détection de la hauteur (YIN) ---------------------------------------------------------------------------------

/**
 * Fréquence fondamentale d'un son, mesurée sur plusieurs fenêtres après l'attaque (médiane). null si le son n'a pas
 * de hauteur nette (bruit, percussion).
 */
export function detectPitch(x: Float32Array, rate = 44100): { freq: number; confidence: number } | null {
  const W = 2048;
  const minF = 40, maxF = 2000;
  const maxLag = Math.min(W - 1, Math.floor(rate / minF));
  const minLag = Math.floor(rate / maxF);
  // On évite l'attaque : on commence après le pic, quand le son s'installe.
  let peakAt = 0, peak = 0;
  for (let i = 0; i < Math.min(x.length, rate); i++) { const v = Math.abs(x[i]!); if (v > peak) { peak = v; peakAt = i; } }
  if (peak < 1e-3) return null;
  const from = Math.min(Math.max(0, x.length - 2 * W), peakAt + Math.floor(rate * 0.04));
  const found: { f: number; c: number }[] = [];
  for (let s = from; s + 2 * W <= x.length && found.length < 12; s += W / 2) {
    let rms = 0;
    for (let i = 0; i < W; i++) rms += x[s + i]! ** 2;
    if (Math.sqrt(rms / W) < peak * 0.05) break; // le son est fini
    const d = new Float32Array(maxLag + 1);
    for (let lag = 1; lag <= maxLag; lag++) {
      let sum = 0;
      for (let i = 0; i < W; i++) { const v = x[s + i]! - x[s + i + lag]!; sum += v * v; }
      d[lag] = sum;
    }
    // Différence normalisée cumulée, puis premier creux sous le seuil.
    let run = 0;
    let best = -1, bestV = 1;
    for (let lag = 1; lag <= maxLag; lag++) {
      run += d[lag]!;
      d[lag] = run > 0 ? (d[lag]! * lag) / run : 1;
    }
    for (let lag = minLag; lag <= maxLag; lag++) {
      if (d[lag]! < 0.15) {
        while (lag + 1 <= maxLag && d[lag + 1]! < d[lag]!) lag++;
        best = lag; bestV = d[lag]!;
        break;
      }
    }
    if (best < 0) continue;
    // Interpolation parabolique autour du creux.
    const a = d[best - 1] ?? d[best]!, b = d[best]!, c = d[best + 1] ?? d[best]!;
    const shift = a + c - 2 * b !== 0 ? (a - c) / (2 * (a + c - 2 * b)) : 0;
    found.push({ f: rate / (best + shift), c: 1 - bestV });
  }
  if (found.length < 2) return null;
  const fs = found.map((v) => v.f).sort((p, q) => p - q);
  const median = fs[Math.floor(fs.length / 2)]!;
  const agree = found.filter((v) => Math.abs(1200 * Math.log2(v.f / median)) < 30);
  if (agree.length < Math.ceil(found.length / 2)) return null;
  return { freq: agree.reduce((n, v) => n + v.f, 0) / agree.length, confidence: agree.reduce((n, v) => n + v.c, 0) / agree.length };
}

// -- boucle --------------------------------------------------------------------------------------------------------

/** Le passage par zéro (montant) le plus proche de `pos`, dans un rayon donné ; sinon `pos`. */
export function snapToZero(x: Float32Array, pos: number, radius = 600): number {
  let best = pos, d = Infinity;
  for (let i = Math.max(1, pos - radius); i < Math.min(x.length, pos + radius); i++) {
    if (x[i - 1]! <= 0 && x[i]! > 0 && Math.abs(i - pos) < d) { d = Math.abs(i - pos); best = i; }
  }
  return best;
}

/**
 * Adoucit la boucle : les `n` images avant la fin de boucle se fondent (à puissance constante) dans les `n` images
 * avant le début de boucle. Au saut fin → début, le son est alors continu. Écrit dans une copie.
 */
export function crossfadeLoop(x: Float32Array, ls: number, le: number, n: number): Float32Array {
  const out = x.slice();
  const len = Math.min(n, ls, le - ls);
  for (let i = 0; i < len; i++) {
    const t = (i + 1) / (len + 1);
    const a = Math.cos((t * Math.PI) / 2), b = Math.sin((t * Math.PI) / 2);
    out[le - len + i] = x[le - len + i]! * a + x[ls - len + i]! * b;
  }
  return out;
}
