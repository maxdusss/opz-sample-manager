import { describe, expect, it } from 'vitest';
import { RPM_33_TO_45, encodeWav, rateOf, trimBounds, varispeed } from '../src/core/varispeed';
import { headerDuration } from '../src/library/core';

const sine = (hz: number, secs: number) => Float32Array.from({ length: Math.round(secs * 44100) }, (_, i) => Math.sin((2 * Math.PI * hz * i) / 44100));
const zeroCrossings = (x: Float32Array) => { let n = 0; for (let i = 1; i < x.length; i++) if (x[i - 1]! < 0 && x[i]! >= 0) n++; return n; };

describe('varispeed', () => {
  it('+12 demi-tons : deux fois plus court, une octave plus haut', () => {
    const x = sine(220, 1);
    const y = varispeed(x, rateOf(12));
    expect(y.length).toBe(22050);
    expect(zeroCrossings(y) / (y.length / 44100)).toBeCloseTo(440, -1);
  });
  it('33 → 45 tours : +5,19 demi-tons, ×1,35', () => {
    expect(RPM_33_TO_45).toBeCloseTo(5.2, 1);
    expect(rateOf(RPM_33_TO_45)).toBeCloseTo(1.35, 2);
  });
  it('−12 demi-tons : deux fois plus long', () => {
    expect(varispeed(sine(440, 0.5), rateOf(-12)).length).toBe(44100);
  });
  it('wav lisible et silence coupé', () => {
    expect(headerDuration(encodeWav(new Int16Array(22050)))).toBeCloseTo(0.5);
    const x = new Float32Array(44100); x.fill(0.5, 10000, 20000);
    const [a, b] = trimBounds(x);
    expect(a).toBe(10000 - 220);
    expect(b).toBe(20000 + 2205);
  });
});
