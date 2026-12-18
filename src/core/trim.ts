// Coupe les silences au début et à la fin d'un son, pour des fichiers plus petits et des envois plus courts.

export interface TrimOptions {
  /** Seuil sous lequel un échantillon compte comme silence, en dBFS. */
  thresholdDb?: number;
  /** Marge gardée avant la première attaque, en échantillons (2 ms à 44,1 kHz). */
  preRoll?: number;
  /** Fondu de sortie appliqué après la dernière partie audible, en échantillons (5 ms). */
  fadeOut?: number;
}

export interface Trimmed {
  samples: Int16Array;
  removedStart: number;
  removedEnd: number;
}

export function trimSilence(input: Int16Array, opts: TrimOptions = {}): Trimmed {
  const { thresholdDb = -50, preRoll = 88, fadeOut = 220 } = opts;
  const limit = Math.round(32768 * 10 ** (thresholdDb / 20));
  let first = 0;
  while (first < input.length && Math.abs(input[first]!) <= limit) first++;
  if (first === input.length) return { samples: input, removedStart: 0, removedEnd: 0 }; // tout est silence : on ne touche à rien
  let last = input.length - 1;
  while (last > first && Math.abs(input[last]!) <= limit) last--;

  const start = Math.max(0, first - preRoll);
  const end = Math.min(input.length, last + 1 + fadeOut);
  const out = input.slice(start, end);
  // Fondu sur la queue gardée, pour éviter un clic à la coupure.
  const tail = end - (last + 1);
  for (let i = 0; i < tail; i++) {
    const k = out.length - tail + i;
    out[k] = Math.round(out[k]! * (1 - (i + 1) / tail));
  }
  return { samples: out, removedStart: start, removedEnd: input.length - end };
}
