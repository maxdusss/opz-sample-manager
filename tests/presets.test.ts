import { describe, expect, it } from 'vitest';
import { emptyUserPresets, planCounts, presetEngines } from '../src/live/presets';
import {
  USER_PRESETS_RECORD, USER_PRESETS_SIZE, parseUserPresets, planBake, presetBytes, readStoredPreset, recordPlugId,
  serialiseUserPresets, storedUserPresets,
} from '../src/vendor/opz-core/index.ts';

describe('presets des moteurs dans userPresets.dat', () => {
  const engines = presetEngines();

  it('prend les moteurs d’opz-synths qui ont des presets, et eux seuls', () => {
    expect(engines.length).toBeGreaterThan(15);
    expect(engines.map((e) => e.name)).toContain('vingt');
    expect(engines.map((e) => e.name)).not.toContain('otoh');
  });

  it('un fichier vide : chaque moteur reçoit ses presets comme presets d’utilisateur', () => {
    const plan = planBake(emptyUserPresets(), engines);
    expect(plan.ok).toBe(true);
    expect(plan.lines.join('\n')).not.toMatch(/left out|error/);
    expect(plan.data!.length).toBe(USER_PRESETS_SIZE);
    const records = parseUserPresets(plan.data!);
    const vingt = records.find((r) => recordPlugId(r) === 62890)!;
    const stored = storedUserPresets(vingt);
    expect(stored.length).toBe(16);
    expect(stored.find((p) => p.slot === 1 && p.index === 0)!.name).toBe('ms lead');
    expect(planCounts(plan).added).toBe(engines.reduce((n, e) => n + e.presets.length, 0));
  });

  it('garde un preset rangé à la main et le reste du fichier', () => {
    const records = parseUserPresets(emptyUserPresets());
    // un autre plug, avec un preset d'utilisateur, et un preset rangé à la main sur vingt (slot 1, touche 1)
    const other = records[7]!;
    new DataView(other.buffer).setUint32(1752, 61234, true);
    other.set(presetBytes('', Array(18).fill(9), 0), 0);
    other[1744] = 1;
    const v = records[3]!;
    new DataView(v.buffer).setUint32(1752, 62890, true);
    v.set(presetBytes('', Array(18).fill(42), 1), 434);
    v[1736 + 2] = 1; v[1744 + 2] = 1;
    const file = serialiseUserPresets(records);
    const plan = planBake(file, engines);
    const after = parseUserPresets(plan.data!);
    expect(after[7]).toEqual(other);
    expect(readStoredPreset(after[3]!, 1, 0).values).toEqual(Array(18).fill(42));
    expect(planCounts(plan).kept).toBe(1);
    // une deuxième écriture ne change plus rien
    expect(planBake(plan.data!, engines).data).toBeNull();
  });

  it('une fiche fait 1756 octets', () => expect(USER_PRESETS_RECORD).toBe(1756));
});
