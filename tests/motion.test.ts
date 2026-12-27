import { describe, expect, it } from 'vitest';
import { cycle, segments, tapeAt, type Motion } from '../src/app/tape/motion';

const m = (o: Partial<Motion>): Motion => ({ pos0: 0, t0: 0, rate: 1, loop: null, length: 300, ...o });

describe('motion', () => {
  it('avance, recule, s’arrête aux bornes', () => {
    expect(tapeAt(m({ pos0: 10 }), 2)).toBeCloseTo(12);
    expect(tapeAt(m({ pos0: 10, rate: 2 }), 2)).toBeCloseTo(14);
    expect(tapeAt(m({ pos0: 10, rate: -1 }), 3)).toBeCloseTo(7);
    expect(tapeAt(m({ pos0: 1, rate: -1 }), 3)).toBe(0);
  });
  it('boucle en avant et à l’envers', () => {
    const f = m({ pos0: 2, loop: [2, 4] });
    expect(tapeAt(f, 1)).toBeCloseTo(3);
    expect(tapeAt(f, 2.5)).toBeCloseTo(2.5);
    expect(cycle(f, 2.5)).toBe(1);
    const r = m({ pos0: 4, rate: -1, loop: [2, 4] });
    expect(tapeAt(r, 0.5)).toBeCloseTo(3.5);
    expect(tapeAt(r, 2.5)).toBeCloseTo(3.5);
    expect(cycle(r, 2.5)).toBe(1);
  });
  it('découpe en morceaux aux sauts de boucle', () => {
    const s = segments(m({ pos0: 3, loop: [2, 4] }), 0, 3);
    expect(s.map((x) => [+x.t.toFixed(3), +x.a.toFixed(3), +x.b.toFixed(3), x.cycle])).toEqual([[0, 3, 4, 0], [1, 2, 4, 1], [3 - 0, 0, 0, 0]].slice(0, 2));
    const r = segments(m({ pos0: 3, rate: -2, loop: [2, 4] }), 0, 1);
    expect(r.map((x) => [+x.t.toFixed(3), +x.a.toFixed(3), +x.b.toFixed(3)])).toEqual([[0, 3, 2], [0.5, 4, 3]]);
    expect(segments(m({ pos0: 299 }), 0, 5).reduce((d, x) => d + x.dur, 0)).toBeCloseTo(1);
  });
});
