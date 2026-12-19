import { describe, expect, it } from 'vitest';
import { trimSilence } from '../src/core/trim';

const tone = (n: number) => Int16Array.from({ length: n }, (_, i) => Math.round(Math.sin(i / 5) * 10000));
const withSilence = (pre: number, body: Int16Array, post: number) => {
  const out = new Int16Array(pre + body.length + post);
  out.set(body, pre);
  return out;
};

describe('coupe des silences', () => {
  it('retire le silence de tête et de queue en gardant une marge', () => {
    const body = tone(4410);
    const { samples, removedStart, removedEnd } = trimSilence(withSilence(10000, body, 20000));
    expect(removedStart).toBeGreaterThan(9800);
    expect(removedEnd).toBeGreaterThan(19500);
    expect(samples.length).toBeLessThan(4410 + 88 + 220 + 10);
  });

  it('termine par un fondu (pas de clic)', () => {
    const { samples } = trimSilence(withSilence(0, Int16Array.from({ length: 1000 }, () => 20000), 5000));
    expect(Math.abs(samples.at(-1)!)).toBeLessThan(200);
  });

  it('laisse intact un son sans silence et un son tout silencieux', () => {
    const body = tone(1000);
    expect(trimSilence(body).samples.length).toBeGreaterThanOrEqual(990);
    const silent = new Int16Array(500);
    expect(trimSilence(silent).samples).toBe(silent);
  });

  it('garde un bruit faible au-dessus du seuil', () => {
    const quiet = Int16Array.from({ length: 2000 }, (_, i) => (i % 2 ? 200 : -200)); // ≈ −44 dBFS
    expect(trimSilence(quiet).removedStart).toBe(0);
  });
});
