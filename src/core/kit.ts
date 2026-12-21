// Construction et vérification de kits drum et de samples synth.

import { type SynthSettings, synthKnobs } from './synth';
import { type AifFile } from './aif';
import {
  DRUM_MAX_FRAMES, DRUM_SLICES, MARKER_PER_FRAME, SAMPLE_RATE, SYNTH_MAX_FRAMES,
  type DrumMeta, type SynthMeta, defaultDrumMeta, defaultSynthMeta, frameToMarker, isDrum,
} from './op1meta';
import { L } from '../i18n';

export interface BuiltSample {
  samples: Int16Array;
  meta: DrumMeta | SynthMeta;
}

/**
 * Concatène jusqu'à 24 tranches mono 44,1 kHz en un kit.
 * La tranche i est jouée par la touche i de l'OP-Z.
 */
export function buildDrumKit(slices: Int16Array[], name: string, opts: { pitch?: number[] } = {}): BuiltSample {
  if (slices.length === 0) throw new Error('Aucune tranche');
  if (slices.length > DRUM_SLICES) throw new Error(`${slices.length} tranches : 24 au maximum`);
  const total = slices.reduce((s, x) => s + x.length, 0);
  if (total > DRUM_MAX_FRAMES) {
    throw new Error(`Kit de ${(total / SAMPLE_RATE).toFixed(2)} s : 12 s au maximum`);
  }
  const samples = new Int16Array(total);
  const meta = defaultDrumMeta(name);
  let pos = 0;
  slices.forEach((s, i) => {
    samples.set(s, pos);
    meta.start[i] = frameToMarker(pos);
    pos += s.length;
    meta.end[i] = frameToMarker(pos);
    if (opts.pitch?.[i]) meta.pitch[i] = opts.pitch[i]!;
  });
  return { samples, meta };
}

/**
 * Un sample synth : le fichier contient exactement le son à jouer. Les knobs le font jouer du début à la fin
 * (les valeurs par défaut d'un son enregistré sur l'OP-Z commençaient à 0,12 s), avec la boucle et le gain voulus.
 */
export function buildSynthSample(samples: Int16Array, name: string, baseFreq: number, settings: SynthSettings = { loop: null, gainDb: 0 }): BuiltSample {
  if (samples.length > SYNTH_MAX_FRAMES) {
    throw new Error(`Sample de ${(samples.length / SAMPLE_RATE).toFixed(2)} s : 6 s au maximum`);
  }
  const meta = defaultSynthMeta(name, baseFreq);
  meta.knobs = synthKnobs(samples.length, settings);
  return { samples, meta };
}

export interface Problem {
  level: 'error' | 'warning';
  message: string;
}

/** Vérifie qu'un fichier lu sera accepté par l'OP-Z. */
export function checkForOpz(f: AifFile, track: 'drum' | 'synth'): Problem[] {
  const p: Problem[] = [];
  const err = (message: string) => p.push({ level: 'error', message });
  const warn = (message: string) => p.push({ level: 'warning', message });

  if (f.channels !== 1) err(`${f.channels} canaux : l'OP-Z attend du mono`);
  if (f.sampleRate !== SAMPLE_RATE) err(`${f.sampleRate} Hz : 44 100 Hz attendus`);
  if (!f.meta) { err(L('Pas de métadonnées op-1 (chunk APPL)', 'No op-1 metadata (APPL chunk)')); return p; }

  if (track === 'drum') {
    if (!isDrum(f.meta)) { err(L(`Sample de type « ${f.meta.type} » sur une piste drum`, `Sample of type “${f.meta.type}” on a drum track`)); return p; }
    if (f.frames > DRUM_MAX_FRAMES) err(L(`Durée ${(f.frames / SAMPLE_RATE).toFixed(2)} s : 12 s au maximum`, `Length ${(f.frames / SAMPLE_RATE).toFixed(2)} s: 12 s at most`));
    const m = f.meta;
    if (m.start.length !== DRUM_SLICES || m.end.length !== DRUM_SLICES) err('start/end doivent avoir 24 valeurs');
    const limit = f.frames * MARKER_PER_FRAME * 1.0001 + 1;
    m.end.forEach((e, i) => {
      if (e > limit) err(L(`Tranche ${i + 1} dépasse la fin de l'audio`, `Slice ${i + 1} runs past the end of the audio`));
      if (e < (m.start[i] ?? 0)) warn(L(`Tranche ${i + 1} : fin avant le début`, `Slice ${i + 1}: end before start`));
    });
  } else {
    if (isDrum(f.meta)) { err('Kit drum sur une piste synth'); return p; }
    if (f.meta.type !== 'sampler') err(L(`Type « ${f.meta.type} » : un sample synth doit être « sampler »`, `Type “${f.meta.type}”: a synth sample must be “sampler”`));
    if (f.frames > SYNTH_MAX_FRAMES) err(L(`Durée ${(f.frames / SAMPLE_RATE).toFixed(2)} s : 6 s au maximum`, `Length ${(f.frames / SAMPLE_RATE).toFixed(2)} s: 6 s at most`));
    if (!f.meta.base_freq) warn(L('base_freq absent : la hauteur jouée sera arbitraire', 'no base_freq: the pitch played will be arbitrary'));
  }
  return p;
}
