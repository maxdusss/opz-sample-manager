import { describe, expect, it } from 'vitest';
import { ENGINES, describePlug, knobDisplay } from '../src/core/engines';

describe('noms des plugs et des molettes', () => {
  it('le catalogue a les moteurs de zoon et d’opz-synths, avec leurs noms de P1 et P2', () => {
    const otoh = ENGINES.find((e) => e.name === 'otoh');
    const mini = ENGINES.find((e) => e.name === 'mini');
    expect(otoh?.labels).toEqual(['tune', 'tone']);
    expect(mini?.source).toBe('opz-synths');
    expect(new Set(ENGINES.map((e) => e.id)).size).toBe(ENGINES.length);
  });

  it('par id de plug, même sans plugs.json', () => {
    const v = describePlug(62879);
    expect(v.name).toBe('mini');
    expect(v.labels).toEqual(['contour', 'fat']);
    expect(v.custom).toBe(true);
  });

  it('par le nom du fichier du moteur quand l’id diffère', () => {
    const v = describePlug(70001, { plugs: [{ id: 70001, engine: 'engines/sept.engine', samples: '', flags: 0 }] });
    expect(v.name).toBe('sept');
    expect(v.p1Bipolar).toBe(true);
  });

  it('un moteur tiers hors catalogue : les parameter_names de plugs.json', () => {
    const v = describePlug(70002, { plugs: [{ id: 70002, name: 'truc', engine: 'engines/truc.engine', parameter_names: ['grain', 'flou'], flags: 16 }] });
    expect(v).toMatchObject({ name: 'truc', labels: ['grain', 'flou'], custom: true, p2Bipolar: true });
  });

  it('TE ou un sample : le nom du fichier et P1, P2', () => {
    expect(describePlug(121, { plugs: [{ id: 121, engine: 'engines/sampleplayergain.engine', samples: 'samplepacks/TeKicks.aif' }] }))
      .toMatchObject({ name: 'TeKicks', labels: ['P1', 'P2'], custom: false });
    expect(describePlug(10, { plugs: [{ id: 10, engine: 'engines/analoga.engine', samples: '' }] }).name).toBe('analoga');
    expect(describePlug(0).name).toBe('—');
  });

  it('une molette à repère au centre s’affiche de -128 à +127', () => {
    expect(knobDisplay(128, true)).toBe('0');
    expect(knobDisplay(255, true)).toBe('+127');
    expect(knobDisplay(0, true)).toBe('-128');
    expect(knobDisplay(200, false)).toBe('200');
  });
});
