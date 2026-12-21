// Fichiers audio → .aif OP-1, dans le navigateur.
import { aiffToAudioBuffer, isAiff } from '../core/aiffpcm';
import { parseAif, writeAif } from '../core/aif';
import { buildDrumKit, buildSynthSample } from '../core/kit';
import { DRUM_MAX_FRAMES, DRUM_SLICES, SAMPLE_RATE, SYNTH_MAX_FRAMES } from '../core/op1meta';
import { trimSilence } from '../core/trim';
import { speedDouble } from '../core/slice';
import { L } from '../i18n';

/** Décode n'importe quel format que lit le navigateur, en mono 16 bits à 44,1 kHz. */
export async function decodeMono44k(file: File): Promise<Int16Array> {
  const buf = await file.arrayBuffer();
  const ctx = new AudioContext();
  let audio: AudioBuffer;
  try {
    audio = await ctx.decodeAudioData(buf.slice(0));
  } catch (e) {
    // Chrome ne décode pas l'AIFF : notre propre lecteur (8 à 32 bits, flottant, AIFF-C).
    const bytes = new Uint8Array(buf);
    if (!isAiff(bytes)) throw e;
    audio = aiffToAudioBuffer(ctx, bytes);
  } finally {
    void ctx.close();
  }
  const frames = Math.ceil(audio.duration * SAMPLE_RATE);
  const off = new OfflineAudioContext(1, Math.max(1, frames), SAMPLE_RATE);
  const src = off.createBufferSource();
  src.buffer = audio;
  src.connect(off.destination); // le mixage vers 1 canal fait la moyenne des canaux
  src.start();
  const out = (await off.startRendering()).getChannelData(0);
  return Int16Array.from(out, (x) => Math.round(Math.max(-1, Math.min(1, x)) * 32767));
}

const isOp1Aif = async (file: File) => {
  if (!/\.aiff?$/i.test(file.name)) return false;
  try { return parseAif(new Uint8Array(await file.arrayBuffer())).meta !== null; } catch { return false; }
};

export interface Prepared {
  data: Uint8Array;
  name: string;
  seconds: number;
  notes: string[];
}

/** Kit drum : un .aif OP-1 tel quel, ou un fichier par touche (24 au plus, 12 s au total). */
export async function prepareDrum(files: File[]): Promise<Prepared> {
  const notes: string[] = [];
  const first = files[0]!;
  if (files.length === 1 && (await isOp1Aif(first))) {
    const data = new Uint8Array(await first.arrayBuffer());
    const f = parseAif(data);
    return { data, name: stem(first.name), seconds: f.frames / SAMPLE_RATE, notes: [L('kit OP-1 envoyé tel quel', 'OP-1 kit sent as is')] };
  }
  let list = files;
  if (list.length > DRUM_SLICES) { notes.push(L(`${list.length} fichiers : seuls les 24 premiers sont gardés`, `${list.length} files: only the first 24 are kept`)); list = list.slice(0, DRUM_SLICES); }
  const slices: Int16Array[] = [];
  let total = 0;
  let saved = 0;
  for (const f of list) {
    const t = trimSilence(await decodeMono44k(f));
    saved += t.removedStart + t.removedEnd;
    let s = t.samples;
    const room = DRUM_MAX_FRAMES - total;
    if (room <= 0) { notes.push(L(`${f.name} : plus de place dans les 12 s, ignoré`, `${f.name}: no room left in the 12 s, skipped`)); continue; }
    if (s.length > room) { s = s.slice(0, room); notes.push(L(`${f.name} : coupé pour tenir dans 12 s`, `${f.name}: cut to fit in 12 s`)); }
    slices.push(s);
    total += s.length;
  }
  const name = files.length === 1 ? stem(first.name) : `kit ${stem(first.name)}`;
  const kit = buildDrumKit(slices, name);
  notes.push(`${slices.length} touche${slices.length > 1 ? 's' : ''}, ${(total / SAMPLE_RATE).toFixed(2)} s`);
  if (saved > SAMPLE_RATE / 100) notes.push(L(`silences coupés : ${(saved / SAMPLE_RATE).toFixed(2)} s en moins`, `silences trimmed: ${(saved / SAMPLE_RATE).toFixed(2)} s shorter`));
  return { data: writeAif(kit), name, seconds: total / SAMPLE_RATE, notes };
}

/** Do 4 : la note de base par défaut d'un sample synth. */
export const C4 = 261.625575;

/**
 * Sample synth : un fichier, 6 s au plus, joué depuis Do 4 sauf .aif OP-1 qui garde son base_freq.
 * En ×2, le son est stocké accéléré deux fois (12 s tiennent dans 6) et base_freq est doublé : la synthèse de
 * l'OP-Z (vitesse = 261,626 / base_freq, OP-FREE research/samples.md §8) le rejoue alors une octave plus bas,
 * à sa hauteur d'origine.
 */
export async function prepareSynth(file: File, opts: { x2?: boolean } = {}): Promise<Prepared> {
  if (await isOp1Aif(file)) {
    const data = new Uint8Array(await file.arrayBuffer());
    const f = parseAif(data);
    return { data, name: stem(file.name), seconds: f.frames / SAMPLE_RATE, notes: [L('sample OP-1 envoyé tel quel', 'OP-1 sample sent as is')] };
  }
  return prepareSynthSamples(await decodeMono44k(file), stem(file.name), opts);
}

/** Sample synth à partir d'échantillons mono 44,1 kHz (le sampler, ou un fichier décodé). */
export function prepareSynthSamples(raw: Int16Array, name: string, opts: { x2?: boolean } = {}): Prepared {
  const notes: string[] = [];
  const t = trimSilence(raw);
  let s = t.samples;
  const saved = t.removedStart + t.removedEnd;
  if (saved > SAMPLE_RATE / 100) notes.push(L(`silences coupés : ${(saved / SAMPLE_RATE).toFixed(2)} s en moins`, `silences trimmed: ${(saved / SAMPLE_RATE).toFixed(2)} s shorter`));
  const max = opts.x2 ? 2 * SYNTH_MAX_FRAMES : SYNTH_MAX_FRAMES;
  if (s.length > max) { s = s.slice(0, max); notes.push(L(`coupé à ${opts.x2 ? 12 : 6} s`, `cut to ${opts.x2 ? 12 : 6} s`)); }
  const seconds = s.length / SAMPLE_RATE;
  if (opts.x2) {
    s = speedDouble(s);
    notes.push(L('vitesse ×2 : moitié de place, l’OP-Z le rejoue une octave plus bas (note de base Do 5 dans le fichier)', 'speed ×2: half the space, the OP-Z plays it an octave lower (root note C 5 in the file)'));
  }
  notes.push(L('note jouée sur la touche Do : celle du son d’origine (réglage de la hauteur plus tard)', 'note played on the C key: the original sound’s (pitch can be set later)'));
  const sample = buildSynthSample(s, name, opts.x2 ? 2 * C4 : C4);
  return { data: writeAif(sample), name, seconds, notes };
}

const stem = (n: string) => n.replace(/\.[^.]+$/, '');
