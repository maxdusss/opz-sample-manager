// Métadonnées OP-1 / OP-Z stockées dans le chunk APPL ("op-1" + JSON).
// Tout ce qui est ici a été vérifié sur des fichiers écrits par un OP-Z (OS 1.2.45).

export const SAMPLE_RATE = 44100;
export const DRUM_MAX_SECONDS = 12;
export const SYNTH_MAX_SECONDS = 6;
export const DRUM_MAX_FRAMES = SAMPLE_RATE * DRUM_MAX_SECONDS; // 529 200
export const SYNTH_MAX_FRAMES = SAMPLE_RATE * SYNTH_MAX_SECONDS; // 264 600
export const DRUM_SLICES = 24;

/**
 * Les marqueurs start/end ne sont pas en échantillons : la pleine durée de 12 s
 * correspond à 2^31 - 1. Un OP-Z écrit exactement frame × (2^31 - 1) / 529 200.
 * (Le Drum Utility de TE arrondit un peu différemment, ~4057,84 par frame.)
 */
export const MARKER_PER_FRAME = 2147483647 / DRUM_MAX_FRAMES; // ≈ 4057,98119

export const frameToMarker = (frame: number): number => Math.round(frame * MARKER_PER_FRAME);
export const markerToFrame = (marker: number): number => Math.round(marker / MARKER_PER_FRAME);

/**
 * Pitch d'une touche de kit : 512 par demi-ton, ±48 demi-tons (OP-FREE research/samples.md §8, lu dans le code
 * de l'OS). −6144 = une octave plus bas = demi-vitesse : le vieux truc MPC60 / SP-1200 du son stocké à ×2.
 */
export const PITCH_PER_SEMITONE = 512;
export const semitonesToPitch = (st: number): number => Math.round(st * PITCH_PER_SEMITONE);

type Params8 = [number, number, number, number, number, number, number, number];

export interface DrumMeta {
  type: 'drum';
  drum_version: number;
  name: string;
  octave: number;
  start: number[];
  end: number[];
  pitch: number[];
  playmode: number[];
  reverse: number[];
  volume: number[];
  dyna_env: number[];
  fx_active: boolean;
  fx_type: string;
  fx_params: number[];
  lfo_active: boolean;
  lfo_type: string;
  lfo_params: number[];
  editable?: boolean;
  [key: string]: unknown;
}

export interface SynthMeta {
  type: 'sampler' | string;
  synth_version: number;
  name: string;
  octave: number;
  base_freq?: number;
  adsr: number[];
  knobs: number[];
  fx_active: boolean;
  fx_type: string;
  fx_params: number[];
  lfo_active: boolean;
  lfo_type: string;
  lfo_params: number[];
  [key: string]: unknown;
}

export type Op1Meta = DrumMeta | SynthMeta;

export const isDrum = (m: Op1Meta): m is DrumMeta => m.type === 'drum';

const fill = (n: number, v: number) => Array.from({ length: n }, () => v);

/** Valeurs par défaut copiées d'un kit enregistré sur l'OP-Z (drum_version 3). */
export function defaultDrumMeta(name: string): DrumMeta {
  return {
    type: 'drum',
    drum_version: 3,
    dyna_env: [0, 8192, 0, 0, 0, 0, 0, 0],
    editable: true,
    end: fill(DRUM_SLICES, 0),
    fx_active: false,
    fx_params: fill(8, 8000) as Params8,
    fx_type: 'delay',
    lfo_active: false,
    lfo_params: fill(8, 0) as Params8,
    lfo_type: 'tremolo',
    name,
    octave: 0,
    pitch: fill(DRUM_SLICES, 0),
    playmode: fill(DRUM_SLICES, 16384),
    reverse: fill(DRUM_SLICES, 8192),
    start: fill(DRUM_SLICES, 0),
    volume: fill(DRUM_SLICES, 8192),
  };
}

/** Valeurs par défaut copiées d'un sample synth enregistré sur l'OP-Z (synth_version 2). */
export function defaultSynthMeta(name: string, baseFreq = 261.625575): SynthMeta {
  return {
    type: 'sampler',
    synth_version: 2,
    adsr: [64, 10746, 32767, 10000, 4000, 64, 4000, 4000],
    base_freq: baseFreq,
    fx_active: false,
    fx_params: fill(8, 8000),
    fx_type: 'delay',
    knobs: [633, 1873, 31940, 31940, 8192, 14675, 12415, 8192],
    lfo_active: false,
    lfo_params: [16000, 0, 0, 16000, 0, 0, 0, 0],
    lfo_type: 'tremolo',
    name,
    octave: 0,
  };
}

/**
 * Sérialise comme l'OP-Z : clés triées, `{ "k" : v, ... }`, tableaux `[ a, b ]`,
 * puis une espace finale. Reproduit à l'octet près les fichiers écrits par l'appareil.
 */
export function serializeMetaDeviceStyle(meta: Op1Meta): string {
  const val = (v: unknown): string => {
    if (Array.isArray(v)) return v.length ? `[ ${v.map(val).join(', ')} ]` : '[ ]';
    if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
    return JSON.stringify(v);
  };
  // L'OP-Z écrit un JSON « à la JsonCpp » dont les retours à la ligne sont des espaces :
  // un tableau long reçoit une espace de plus avant son crochet. Observé : longueur ≤ 78
  // → une espace, ≥ 146 → deux. Le seuil exact est inconnu et purement cosmétique
  // (l'OP-Z accepte aussi le JSON compact du Drum Utility) ; 100 reproduit tous les cas vus.
  const MARGIN = 100;
  const multiline = (v: unknown[]) =>
    4 + 2 * (v.length - 1) + v.reduce<number>((s, x) => s + val(x).length, 0) > MARGIN;
  const keys = Object.keys(meta).filter((k) => meta[k] !== undefined).sort();
  const pair = (k: string) => {
    const v = meta[k];
    const sep = Array.isArray(v) && v.length && multiline(v) ? ' :  ' : ' : ';
    return `${JSON.stringify(k)}${sep}${val(v)}`;
  };
  return `{ ${keys.map(pair).join(', ')} } `;
}
