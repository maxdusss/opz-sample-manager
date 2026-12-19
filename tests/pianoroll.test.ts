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

describe('gammes', () => {
  it('devine la gamme et la tonique', async () => {
    const { guessScale, inScale, SCALES } = await import('../src/app/PianoRoll');
    // Do mineur : Do Ré Mi♭ Fa Sol La♭ Si♭, Do le plus joué
    expect(guessScale([60, 60, 62, 63, 65, 67, 68, 70, 72, 48])).toEqual({ root: 0, scale: 1 });
    // La mineur, la même gamme que Do majeur : la tonique la plus jouée tranche
    expect(guessScale([57, 57, 57, 59, 60, 62, 64, 65, 67, 69])).toEqual({ root: 9, scale: 1 });
    expect(guessScale([])).toBeNull();
    expect(inScale(61, 0, 0)).toBe(false);
    expect(inScale(64, 0, 0)).toBe(true);
    expect(SCALES[7]!.steps.length).toBe(5);
  });
});

describe('longueur de pas', () => {
  it('lit l’octet de la piste', async () => {
    const { stepMultiplier, stepLengthLabel } = await import('../src/app/PianoRoll');
    expect([1, 2, 4, 8, 9, 10].map(stepMultiplier)).toEqual([1, 2, 4, 8, 16, 0]);
    expect(stepLengthLabel(9)).toBe('×16');
    expect(stepLengthLabel(10)).toBe('sur trig');
  });
});
