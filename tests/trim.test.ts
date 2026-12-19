// Début et fin d'un one-shot : non destructif, fondu court aux bords coupés, aimanté au passage par zéro.
import { describe, expect, it } from 'vitest';
import { nearestZero, trimmed } from '../src/app/TrimWave';

describe('début et fin', () => {
  const x = Int16Array.from({ length: 4410 }, (_, i) => Math.round(Math.sin((i / 44.1) * 2 * Math.PI) * 10000));
  it('garde le son entier sans repères', () => {
    expect(trimmed(x)).toBe(x);
    expect(trimmed(x, 0, x.length)).toBe(x);
  });
  it('coupe, avec un fondu aux bords coupés seulement', () => {
    const t = trimmed(x, 1000, 3000);
    expect(t.length).toBe(2000);
    expect(t[0]).toBe(0);
    expect(t[t.length - 1]).toBe(0);
    expect(t[1000]).toBe(x[2000]);
    const head = trimmed(x, 0, 2000);
    expect(head[10]).toBe(x[10]); // pas de fondu au début gardé
    expect(x[1000]).not.toBe(t[0]);
  });
  it('aimante au passage par zéro le plus proche', () => {
    const z = nearestZero(x, 1110);
    expect(Math.abs(x[z]!)).toBeLessThan(1500);
    expect(Math.abs(z - 1110)).toBeLessThanOrEqual(88);
  });
});
