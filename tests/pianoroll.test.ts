// Le piano roll écrit les notes pas par pas, dans les limites de l'OP-Z.
import { describe, expect, it } from 'vitest';
import { readNotes, writeNotes } from '../src/app/PianoRoll';
import { project as proj } from '../src/vendor/opz-core/index.ts';

describe('piano roll', () => {
  it('écrit, relit et refuse trop de notes par pas', () => {
    const p = new proj.Project();
    writeNotes(p, 2, 5, [{ s: 0, note: 60, velocity: 90, duration: 3100, micro: -4 }, { s: 0, note: 64, velocity: 80, duration: 6200, micro: 0 },
      { s: 9, note: 67, velocity: 100, duration: 12400, micro: 11 }]);
    expect(readNotes(p, 2, 5)).toEqual([
      { s: 0, note: 60, velocity: 90, duration: 3100, micro: -4, age: 0 }, { s: 0, note: 64, velocity: 80, duration: 6200, micro: 0, age: 0 },
      { s: 9, note: 67, velocity: 100, duration: 12400, micro: 11, age: 0 }]);
    expect(p.patternInUse(2)).toBe(true);
    expect(() => writeNotes(p, 2, 0, [53, 54, 55].map((note) => ({ s: 3, note, velocity: 100, duration: 6200, micro: 0 })))).toThrow(/au plus 2 notes/);
    writeNotes(p, 2, 5, []);
    expect(readNotes(p, 2, 5)).toEqual([]);
    expect(p.problems()).toEqual([]);
  });
});
