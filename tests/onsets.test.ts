import { describe, expect, it } from 'vitest';
import { gridOffset, onsets } from '../src/core/onsets';

const rate = 44100;
function kicks(times: number[], len: number) {
  const pcm = new Int16Array(Math.round(len * rate) * 2);
  for (const t of times) {
    const f0 = Math.round(t * rate);
    for (let i = 0; i < rate * 0.15 && f0 + i < pcm.length / 2; i++) {
      const v = Math.round(20000 * Math.exp(-i / (rate * 0.04)) * Math.sin((2 * Math.PI * 55 * i) / rate + 1));
      pcm[2 * (f0 + i)] = v; pcm[2 * (f0 + i) + 1] = v;
    }
  }
  return pcm;
}

describe('onsets', () => {
  it('trouve chaque kick à quelques ms près', () => {
    const times = [0.1, 0.6, 1.1, 1.6, 2.1];
    const got = onsets(kicks(times, 2.5), rate);
    expect(got.length).toBe(5);
    got.forEach((g, i) => expect(Math.abs(g - times[i]!)).toBeLessThan(0.003));
  });
  it('mesure le décalage par rapport à la grille', () => {
    const beat = 0.5;
    const times = [0, 1, 2, 3, 4].map((k) => 1 + k * beat + 0.023);
    const got = onsets(kicks(times, 4), rate);
    expect(gridOffset(got, 1, beat)!).toBeCloseTo(0.023, 2);
    expect(gridOffset(times.map((t) => t - 0.06), 1, beat)!).toBeCloseTo(-0.037, 3);
  });
  it('rien dans le silence', () => { expect(onsets(new Int16Array(2000), rate)).toEqual([]); });
});
