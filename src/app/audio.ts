// Fichiers audio → .aif OP-1, dans le navigateur.
import { parseAif, writeAif } from '../core/aif';
import { buildDrumKit, buildSynthSample } from '../core/kit';
import { DRUM_MAX_FRAMES, DRUM_SLICES, SAMPLE_RATE, SYNTH_MAX_FRAMES } from '../core/op1meta';
import { trimSilence } from '../core/trim';

/** Décode n'importe quel format que lit le navigateur, en mono 16 bits à 44,1 kHz. */
export async function decodeMono44k(file: File): Promise<Int16Array> {
  const buf = await file.arrayBuffer();
  const ctx = new AudioContext();
  let audio: AudioBuffer;
  try {
    audio = await ctx.decodeAudioData(buf.slice(0));
  } catch {
    // Les AIFF ne passent pas partout : on tente notre propre lecteur.
    const f = parseAif(new Uint8Array(buf));
    audio = ctx.createBuffer(f.channels, f.frames, f.sampleRate);
    for (let c = 0; c < f.channels; c++) {
      const ch = audio.getChannelData(c);
      for (let i = 0; i < f.frames; i++) ch[i] = f.samples[i * f.channels + c]! / 32768;
    }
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
    return { data, name: stem(first.name), seconds: f.frames / SAMPLE_RATE, notes: ['kit OP-1 envoyé tel quel'] };
  }
  let list = files;
  if (list.length > DRUM_SLICES) { notes.push(`${list.length} fichiers : seuls les 24 premiers sont gardés`); list = list.slice(0, DRUM_SLICES); }
  const slices: Int16Array[] = [];
  let total = 0;
  let saved = 0;
  for (const f of list) {
    const t = trimSilence(await decodeMono44k(f));
    saved += t.removedStart + t.removedEnd;
    let s = t.samples;
    const room = DRUM_MAX_FRAMES - total;
    if (room <= 0) { notes.push(`${f.name} : plus de place dans les 12 s, ignoré`); continue; }
    if (s.length > room) { s = s.slice(0, room); notes.push(`${f.name} : coupé pour tenir dans 12 s`); }
    slices.push(s);
    total += s.length;
  }
  const name = files.length === 1 ? stem(first.name) : `kit ${stem(first.name)}`;
  const kit = buildDrumKit(slices, name);
  notes.push(`${slices.length} touche${slices.length > 1 ? 's' : ''}, ${(total / SAMPLE_RATE).toFixed(2)} s`);
  if (saved > SAMPLE_RATE / 100) notes.push(`silences coupés : ${(saved / SAMPLE_RATE).toFixed(2)} s en moins`);
  return { data: writeAif(kit), name, seconds: total / SAMPLE_RATE, notes };
}

/** Sample synth : un fichier, 6 s au plus, joué depuis Do 4 sauf .aif OP-1 qui garde son base_freq. */
export async function prepareSynth(file: File): Promise<Prepared> {
  if (await isOp1Aif(file)) {
    const data = new Uint8Array(await file.arrayBuffer());
    const f = parseAif(data);
    return { data, name: stem(file.name), seconds: f.frames / SAMPLE_RATE, notes: ['sample OP-1 envoyé tel quel'] };
  }
  const notes: string[] = [];
  const t = trimSilence(await decodeMono44k(file));
  let s = t.samples;
  const saved = t.removedStart + t.removedEnd;
  if (saved > SAMPLE_RATE / 100) notes.push(`silences coupés : ${(saved / SAMPLE_RATE).toFixed(2)} s en moins`);
  if (s.length > SYNTH_MAX_FRAMES) { s = s.slice(0, SYNTH_MAX_FRAMES); notes.push('coupé à 6 s'); }
  notes.push('note de base : Do 4 (à régler plus tard)');
  return { data: writeAif(buildSynthSample(s, stem(file.name), 261.625575)), name: stem(file.name), seconds: s.length / SAMPLE_RATE, notes };
}

const stem = (n: string) => n.replace(/\.[^.]+$/, '');
