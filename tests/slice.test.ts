import { describe, expect, it } from 'vitest';
import { detectOnsets, process, sliceAtOnsets, sliceEvenly } from '../src/core/slice';

/** Un « beat » : des coups décroissants aux positions données, silence entre eux. */
function beat(positions: number[], length: number) {
  const x = new Int16Array(length);
  for (const p of positions) for (let k = 0; k < 6000 && p + k < length; k++) {
    x[p + k] = Math.round(Math.sin(k / 3) * 20000 * Math.exp(-k / 1200));
  }
  return x;
}

describe('découpe sur les attaques', () => {
  const hits = [0, 22050, 44100, 66150];
  it('trouve chaque coup', () => {
    const on = detectOnsets(beat(hits, 88200));
    expect(on.length).toBe(4);
    on.forEach((p, i) => expect(Math.abs(p - hits[i]!)).toBeLessThanOrEqual(441));
  });

  it('une tranche par coup, silences coupés', () => {
    const s = sliceAtOnsets(beat(hits, 88200));
    expect(s.length).toBe(4);
    for (const t of s) expect(t.length).toBeLessThan(22050);
  });

  it('jamais plus de 24 tranches', () => {
    const many = Array.from({ length: 40 }, (_, i) => i * 4410);
    expect(detectOnsets(beat(many, 40 * 4410)).length).toBe(24);
  });

  it('découpe régulière', () => {
    const parts = sliceEvenly(new Int16Array(1000), 8);
    expect(parts.length).toBe(8);
    expect(parts.reduce((n, p) => n + p.length, 0)).toBe(1000);
  });
});

describe('traitements', () => {
  it('normalise à −1 dBFS, inverse, applique un gain', () => {
    const x = Int16Array.from([0, 1000, -2000, 500]);
    const n = process(x, { normalize: true });
    expect(Math.max(...Array.from(n, Math.abs))).toBeGreaterThan(29000);
    expect(Array.from(process(x, { reverse: true }))).toEqual([500, -2000, 1000, 0]);
    expect(process(x, { gainDb: -6 })[2]).toBe(Math.round(-2000 * 10 ** (-6 / 20)));
  });
});
