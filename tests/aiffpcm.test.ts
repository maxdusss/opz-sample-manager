import { describe, expect, it } from 'vitest';
import { decodeAiff } from '../src/core/aiffpcm';
import { writeAif } from '../src/core/aif';
import { defaultSynthMeta } from '../src/core/op1meta';

/** Un AIFF ou AIFF-C minimal : `put(view, offset, value)` écrit une valeur dans le format voulu. */
function aiff(opts: { bits: number; channels: number; comp?: string; size?: number }, values: number[], put: (v: DataView, o: number, x: number) => void) {
  const size = opts.size ?? Math.ceil(opts.bits / 8);
  const aifc = !!opts.comp;
  const commLen = aifc ? 24 : 18;
  const dataLen = values.length * size;
  const total = 12 + 8 + commLen + 8 + 8 + dataLen;
  const b = new Uint8Array(total);
  const v = new DataView(b.buffer);
  const s = (o: number, t: string) => [...t].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
  s(0, 'FORM'); v.setUint32(4, total - 8); s(8, aifc ? 'AIFC' : 'AIFF');
  s(12, 'COMM'); v.setUint32(16, commLen);
  v.setInt16(20, opts.channels); v.setUint32(22, values.length / opts.channels); v.setInt16(26, opts.bits);
  // 44100 en flottant 80 bits
  v.setUint16(28, 0x400e); v.setUint32(30, 0xac440000); v.setUint32(34, 0);
  if (aifc) { s(38, opts.comp!); v.setUint16(42, 0); }
  const ss = 20 + commLen;
  s(ss, 'SSND'); v.setUint32(ss + 4, 8 + dataLen); v.setUint32(ss + 8, 0); v.setUint32(ss + 12, 0);
  values.forEach((x, i) => put(v, ss + 16 + i * size, x));
  return b;
}

describe('lecture AIFF', () => {
  it('16 bits big-endian (fichier OP-1 de l’app)', () => {
    const p = decodeAiff(writeAif({ samples: Int16Array.of(0, 16384, -32768), meta: defaultSynthMeta('t') }));
    expect(p.sampleRate).toBe(44100);
    expect([...p.channels[0]!]).toEqual([0, 0.5, -1]);
  });
  it('24 bits stéréo', () => {
    const b = aiff({ bits: 24, channels: 2 }, [0x400000, -0x800000, 0x200000, 0], (v, o, x) => {
      const u = x & 0xffffff; v.setUint8(o, u >> 16); v.setUint8(o + 1, (u >> 8) & 255); v.setUint8(o + 2, u & 255);
    });
    const p = decodeAiff(b);
    expect(p.channels).toHaveLength(2);
    expect([...p.channels[0]!]).toEqual([0.5, 0.25]);
    expect([...p.channels[1]!]).toEqual([-1, 0]);
  });
  it('AIFF-C sowt (petit-boutiste) et fl32', () => {
    const sowt = decodeAiff(aiff({ bits: 16, channels: 1, comp: 'sowt' }, [8192], (v, o, x) => v.setInt16(o, x, true)));
    expect(sowt.channels[0]![0]).toBe(0.25);
    const fl = decodeAiff(aiff({ bits: 32, channels: 1, comp: 'fl32' }, [0.75], (v, o, x) => v.setFloat32(o, x)));
    expect(fl.channels[0]![0]).toBe(0.75);
  });
  it('compression inconnue : message clair', () => {
    expect(() => decodeAiff(aiff({ bits: 8, channels: 1, comp: 'ulaw', size: 1 }, [0], () => {}))).toThrow(/ulaw/);
  });
});
