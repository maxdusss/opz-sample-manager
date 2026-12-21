// Lecture / écriture des .aif OP-1 (AIFF big-endian et AIFF-C "sowt" little-endian).
// Aucune dépendance : fonctionne tel quel dans le navigateur et dans Node.

import { type Op1Meta, SAMPLE_RATE, serializeMetaDeviceStyle } from './op1meta';
import { L } from '../i18n';

export interface RawChunk {
  id: string;
  data: Uint8Array;
}

export interface AifFile {
  form: 'AIFF' | 'AIFC';
  compression: 'NONE' | 'sowt';
  channels: number;
  bits: number;
  sampleRate: number;
  frames: number;
  /** Échantillons 16 bits, entrelacés si stéréo. */
  samples: Int16Array;
  meta: Op1Meta | null;
  /** Texte JSON brut tel que stocké (sans "op-1"), utile pour diagnostiquer. */
  metaText: string | null;
  chunks: RawChunk[];
}

export class AifError extends Error {}

const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));

function readExtended(b: Uint8Array, o: number): number {
  const exp = ((b[o]! & 0x7f) << 8) | b[o + 1]!;
  let mant = 0;
  for (let i = 0; i < 8; i++) mant = mant * 256 + b[o + 2 + i]!;
  if (exp === 0 && mant === 0) return 0;
  const sign = b[o]! & 0x80 ? -1 : 1;
  return sign * mant * 2 ** (exp - 16383 - 63);
}

function writeExtended(v: number): Uint8Array {
  // Suffisant pour les fréquences d'échantillonnage entières (44 100 Hz).
  const out = new Uint8Array(10);
  if (v === 0) return out;
  let exp = Math.floor(Math.log2(v));
  let mant = BigInt(Math.round(v * 2 ** (63 - exp)));
  if (mant >= 1n << 64n) { mant >>= 1n; exp += 1; }
  const e = exp + 16383;
  out[0] = (e >> 8) & 0x7f;
  out[1] = e & 0xff;
  for (let i = 9; i >= 2; i--) { out[i] = Number(mant & 0xffn); mant >>= 8n; }
  return out;
}

export function parseAif(input: Uint8Array): AifFile {
  const b = input;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 12 || ascii(b, 0, 4) !== 'FORM') throw new AifError('Pas un fichier AIFF (FORM manquant)');
  const form = ascii(b, 8, 4);
  if (form !== 'AIFF' && form !== 'AIFC') throw new AifError(`Type FORM inconnu : ${form}`);

  const chunks: RawChunk[] = [];
  let channels = 0, frames = 0, bits = 0, sampleRate = 0;
  let compression: 'NONE' | 'sowt' = 'NONE';
  let ssnd: Uint8Array | null = null;
  let meta: Op1Meta | null = null;
  let metaText: string | null = null;

  let i = 12;
  while (i + 8 <= b.length) {
    const id = ascii(b, i, 4);
    const size = dv.getUint32(i + 4);
    const data = b.subarray(i + 8, i + 8 + size);
    chunks.push({ id, data });
    if (id === 'COMM') {
      channels = dv.getInt16(i + 8);
      frames = dv.getUint32(i + 10);
      bits = dv.getInt16(i + 14);
      sampleRate = readExtended(b, i + 16);
      if (form === 'AIFC') {
        const c = ascii(b, i + 26, 4);
        if (c === 'sowt') compression = 'sowt';
        else if (c !== 'NONE') throw new AifError(L(`Compression AIFF-C non gérée : ${c}`, `AIFF-C compression not supported: ${c}`));
      }
    } else if (id === 'APPL' && ascii(data, 0, 4) === 'op-1') {
      metaText = new TextDecoder().decode(data.subarray(4)).replace(/[\0\s]+$/, '');
      try { meta = JSON.parse(metaText) as Op1Meta; }
      catch { throw new AifError('JSON op-1 illisible dans le chunk APPL'); }
    } else if (id === 'SSND') {
      const offset = dv.getUint32(i + 8);
      ssnd = data.subarray(8 + offset);
    }
    i += 8 + size + (size & 1);
  }
  if (!channels || !ssnd) throw new AifError('Chunks COMM ou SSND manquants');
  if (bits !== 16) throw new AifError(L(`Profondeur ${bits} bits non gérée (16 attendu)`, `${bits}-bit depth not supported (16 expected)`));

  const n = frames * channels;
  const samples = new Int16Array(n);
  const sd = new DataView(ssnd.buffer, ssnd.byteOffset, ssnd.byteLength);
  const little = compression === 'sowt';
  for (let k = 0; k < n; k++) samples[k] = sd.getInt16(k * 2, little);

  return { form, compression, channels, bits, sampleRate, frames, samples, meta, metaText, chunks };
}

export interface WriteOptions {
  samples: Int16Array; // mono
  meta: Op1Meta;
  sampleRate?: number;
}

const chunk = (id: string, body: Uint8Array): Uint8Array => {
  const pad = body.length & 1;
  const out = new Uint8Array(8 + body.length + pad);
  for (let k = 0; k < 4; k++) out[k] = id.charCodeAt(k);
  new DataView(out.buffer).setUint32(4, body.length);
  out.set(body, 8);
  return out;
};

/**
 * Écrit un .aif comme le fait l'OP-Z : AIFF big-endian, mono 16 bits,
 * chunks COMM, APPL ("op-1" + JSON style appareil), SSND.
 */
export function writeAif({ samples, meta, sampleRate = SAMPLE_RATE }: WriteOptions): Uint8Array {
  const comm = new Uint8Array(18);
  const cv = new DataView(comm.buffer);
  cv.setInt16(0, 1);
  cv.setUint32(2, samples.length);
  cv.setInt16(6, 16);
  comm.set(writeExtended(sampleRate), 8);

  const json = new TextEncoder().encode('op-1' + serializeMetaDeviceStyle(meta));

  const ssnd = new Uint8Array(8 + samples.length * 2);
  const sv = new DataView(ssnd.buffer);
  for (let k = 0; k < samples.length; k++) sv.setInt16(8 + k * 2, samples[k]!, false);

  const parts = [chunk('COMM', comm), chunk('APPL', json), chunk('SSND', ssnd)];
  const bodyLen = 4 + parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(8 + bodyLen);
  out.set([0x46, 0x4f, 0x52, 0x4d], 0); // FORM
  new DataView(out.buffer).setUint32(4, bodyLen);
  out.set([0x41, 0x49, 0x46, 0x46], 8); // AIFF
  let o = 12;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Réduit en mono 16 bits si besoin (moyenne des canaux). */
export function toMono(f: AifFile): Int16Array {
  if (f.channels === 1) return f.samples;
  const out = new Int16Array(f.frames);
  for (let k = 0; k < f.frames; k++) {
    let s = 0;
    for (let c = 0; c < f.channels; c++) s += f.samples[k * f.channels + c]!;
    out[k] = Math.round(s / f.channels);
  }
  return out;
}
