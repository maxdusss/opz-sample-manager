// Lecteur AIFF / AIFF-C général, pour la préécoute et l'import : Chrome ne décode pas l'AIFF lui-même.
// Gère le PCM entier 8, 16, 24 et 32 bits (gros-boutiste ; « sowt » petit-boutiste), et le flottant fl32 / fl64.

import { L } from '../i18n';
export interface Pcm { sampleRate: number; channels: Float32Array[]; frames: number }

export class AiffError extends Error {}

const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));

function extended80(v: DataView, o: number): number {
  const exp = v.getUint16(o) & 0x7fff;
  const hi = v.getUint32(o + 2);
  const lo = v.getUint32(o + 6);
  if (exp === 0 && hi === 0 && lo === 0) return 0;
  return (hi * 2 ** 32 + lo) * 2 ** (exp - 16383 - 63);
}

export const isAiff = (b: Uint8Array) => b.length >= 12 && ascii(b, 0, 4) === 'FORM' && ['AIFF', 'AIFC'].includes(ascii(b, 8, 4));

export function decodeAiff(input: Uint8Array): Pcm {
  if (!isAiff(input)) throw new AiffError('pas un fichier AIFF');
  const v = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const aifc = ascii(input, 8, 4) === 'AIFC';
  let channels = 0, frames = 0, bits = 0, rate = 0, comp = 'NONE';
  let data = -1;
  for (let o = 12; o + 8 <= input.length;) {
    const id = ascii(input, o, 4);
    const len = v.getUint32(o + 4);
    if (id === 'COMM') {
      channels = v.getInt16(o + 8);
      frames = v.getUint32(o + 10);
      bits = v.getInt16(o + 14);
      rate = extended80(v, o + 16);
      if (aifc && len >= 22) comp = ascii(input, o + 26, 4);
    } else if (id === 'SSND') {
      data = o + 16 + v.getUint32(o + 8); // offset du bloc
    }
    o += 8 + len + (len & 1);
  }
  if (!channels || data < 0 || !rate) throw new AiffError('AIFF incomplet (COMM ou SSND manquant)');

  type Reader = (o: number) => number;
  let size: number;
  let read: Reader;
  const c = comp.toLowerCase();
  if (c === 'fl32' || c === 'fl64') {
    size = c === 'fl32' ? 4 : 8;
    read = size === 4 ? (o) => v.getFloat32(o) : (o) => v.getFloat64(o);
  } else if (c === 'none' || c === 'twos' || c === 'sowt' || c === 'in24' || c === 'in32' || c === 'raw ') {
    const b = c === 'in24' ? 24 : c === 'in32' ? 32 : bits;
    size = Math.ceil(b / 8);
    const little = c === 'sowt';
    if (c === 'raw ') read = (o) => (input[o]! - 128) / 128; // 8 bits non signé
    else if (size === 1) read = (o) => v.getInt8(o) / 128;
    else if (size === 2) read = (o) => v.getInt16(o, little) / 32768;
    else if (size === 3) read = little
      ? (o) => ((input[o + 2]! << 24) | (input[o + 1]! << 16) | (input[o]! << 8)) / 2147483648
      : (o) => ((input[o]! << 24) | (input[o + 1]! << 16) | (input[o + 2]! << 8)) / 2147483648;
    else if (size === 4) read = (o) => v.getInt32(o, little) / 2147483648;
    else throw new AiffError(L(`profondeur ${b} bits non gérée`, `${b}-bit depth not supported`));
  } else {
    throw new AiffError(L(`compression AIFF-C « ${comp.trim()} » non gérée`, `AIFF-C compression “${comp.trim()}” not supported`));
  }

  const n = Math.min(frames, Math.floor((input.length - data) / (size * channels)));
  const out = Array.from({ length: channels }, () => new Float32Array(n));
  for (let i = 0, o = data; i < n; i++) {
    for (let ch = 0; ch < channels; ch++, o += size) out[ch]![i] = read(o);
  }
  return { sampleRate: rate, channels: out, frames: n };
}

/** Un AudioBuffer prêt à jouer, à partir d'un AIFF. */
export function aiffToAudioBuffer(ctx: BaseAudioContext, input: Uint8Array): AudioBuffer {
  const p = decodeAiff(input);
  const buf = ctx.createBuffer(p.channels.length, Math.max(1, p.frames), p.sampleRate);
  p.channels.forEach((d, i) => buf.copyToChannel(d as Float32Array<ArrayBuffer>, i));
  return buf;
}
