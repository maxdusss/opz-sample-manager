import { describe, expect, it } from 'vitest';
import { EqProcessor, flatEq, type Eq } from '../src/core/eq';

const rate = 48000;
const tone = (f: number, n = rate) => { const x = new Float32Array(n * 2); for (let i = 0; i < n; i++) { const v = 0.5 * Math.sin((2 * Math.PI * f * i) / rate); x[2 * i] = v; x[2 * i + 1] = v; } return x; };
const rms = (x: Float32Array) => { let s = 0; for (let i = x.length / 2; i < x.length; i += 2) s += x[i]! ** 2; return Math.sqrt(s / (x.length / 4)); };
const db = (f: number, e: Partial<Eq>) => {
  const x = tone(f), before = rms(x);
  new EqProcessor({ ...flatEq(), ...e }, rate).process(x);
  return 20 * Math.log10(rms(x) / before);
};

describe('eq', () => {
  it('à plat, rien ne change', () => { expect(Math.abs(db(1000, {}))).toBeLessThan(0.01); });
  it('les plateaux montent les graves et les aigus', () => {
    expect(db(50, { low: 12 })).toBeCloseTo(12, 0);
    expect(db(5000, { low: 12 })).toBeLessThan(0.5);
    expect(db(15000, { high: -12 })).toBeCloseTo(-12, 0);
  });
  it('la cloche agit autour de sa fréquence', () => {
    expect(db(2000, { mid: 9, midF: 2000 })).toBeCloseTo(9, 0);
    expect(db(100, { mid: 9, midF: 2000 })).toBeLessThan(1);
  });
});
