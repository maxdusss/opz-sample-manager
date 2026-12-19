import { describe, expect, it } from 'vitest';
import { detectOnsets, process, sliceAtOnsets, sliceEvenly } from '../src/core/slice';

/** Un « beat » : des coups décroissants aux positions données, silence entre eux. */
function beat(positions: number[], length: number) {
  const x = new Int16Array(length);
  for (const p of positions) for (let k = 0; k < 6000 && p + k < length; k++) {
    x[p + k] = Math.round(Math.sin(k / 3) * 20000 * Math.exp(-k / 1200));
  }
  return x;
}

describe('découpe sur les attaques', () => {
  const hits = [0, 22050, 44100, 66150];
  it('trouve chaque coup', () => {
    const on = detectOnsets(beat(hits, 88200));
    expect(on.length).toBe(4);
    on.forEach((p, i) => expect(Math.abs(p - hits[i]!)).toBeLessThanOrEqual(441));
  });

  it('une tranche par coup, silences coupés', () => {
    const s = sliceAtOnsets(beat(hits, 88200));
    expect(s.length).toBe(4);
    for (const t of s) expect(t.length).toBeLessThan(22050);
  });

  it('jamais plus de 24 tranches', () => {
    const many = Array.from({ length: 40 }, (_, i) => i * 4410);
    expect(detectOnsets(beat(many, 40 * 4410)).length).toBe(24);
  });

  it('découpe régulière', () => {
    const parts = sliceEvenly(new Int16Array(1000), 8);
    expect(parts.length).toBe(8);
    expect(parts.reduce((n, p) => n + p.length, 0)).toBe(1000);
  });
});

describe('traitements', () => {
  it('normalise à −1 dBFS, inverse, applique un gain', () => {
    const x = Int16Array.from([0, 1000, -2000, 500]);
    const n = process(x, { normalize: true });
    expect(Math.max(...Array.from(n, Math.abs))).toBeGreaterThan(29000);
    expect(Array.from(process(x, { reverse: true }))).toEqual([500, -2000, 1000, 0]);
    expect(process(x, { gainDb: -6 })[2]).toBe(Math.round(-2000 * 10 ** (-6 / 20)));
  });
});

import { speedDouble } from '../src/core/slice';
import { buildDrumKit } from '../src/core/kit';
import { parseAif, writeAif } from '../src/core/aif';
import { isDrum, semitonesToPitch } from '../src/core/op1meta';

describe('vitesse ×2 (truc MPC / SP-1200)', () => {
  it('divise la longueur par deux', () => {
    expect(speedDouble(new Int16Array(1001)).length).toBe(501);
    expect(Array.from(speedDouble(Int16Array.from([100, 300, -50, 50])))).toEqual([200, 0]);
  });

  it('−12 demi-tons = −6144, écrit dans le JSON de la bonne touche', () => {
    expect(semitonesToPitch(-12)).toBe(-6144);
    const k = buildDrumKit([new Int16Array(500), speedDouble(new Int16Array(1000))], 'lofi', { pitch: [0, -6144] });
    const f = parseAif(writeAif(k));
    if (!f.meta || !isDrum(f.meta)) throw new Error('pas un kit');
    expect(f.meta.pitch.slice(0, 3)).toEqual([0, -6144, 0]);
    expect(f.frames).toBe(1000);
  });
});

import { speedHalf } from '../src/core/slice';
describe('aller-retour ×2', () => {
  it('speedHalf puis speedDouble rend la même longueur et presque le même son', () => {
    const x = Int16Array.from({ length: 1000 }, (_, i) => Math.round(Math.sin(i / 20) * 10000));
    const back = speedDouble(speedHalf(x));
    expect(back.length).toBe(x.length);
    const err = Math.max(...Array.from(back, (v, i) => Math.abs(v - x[i]!)));
    expect(err).toBeLessThan(300);
  });
});

import { buildSynthSample } from '../src/core/kit';
describe('sample synth en ×2', () => {
  it('stocke la moitié des échantillons avec un base_freq doublé', () => {
    const s = buildSynthSample(speedDouble(new Int16Array(44100 * 10)), 'pad', 2 * 261.625575);
    const f = parseAif(writeAif(s));
    expect(f.frames).toBe(44100 * 5); // 10 s de son dans 5 s de stockage, sous la limite de 6 s
    expect((f.meta as { base_freq?: number }).base_freq).toBeCloseTo(523.25115, 4);
  });
});

import { normalizeMarkers, slicesFromMarkers } from '../src/core/slice';
describe('découpe manuelle', () => {
  it('tranches entre repères, triés et dédoublonnés', () => {
    const x = Int16Array.from({ length: 100 }, (_, i) => i);
    const s = slicesFromMarkers(x, [50, 10, 50, 80]);
    expect(s.map((p) => [p[0], p.length])).toEqual([[10, 40], [50, 30], [80, 20]]);
  });
  it('bornes et maximum de 24', () => {
    expect(normalizeMarkers([-5, 200], 100)).toEqual([0, 99]);
    expect(normalizeMarkers(Array.from({ length: 40 }, (_, i) => i * 2), 100).length).toBe(24);
  });
});

import { DEFAULT_ONSETS, onsetMarkers } from '../src/core/slice';

describe('seuil des repères auto', () => {
  // 8 coups : 4 forts, 4 faibles (ghost notes), 0,25 s d'écart.
  const hits = () => {
    const x = new Int16Array(44100 * 2);
    for (let k = 0; k < 8; k++) {
      const amp = k % 2 ? 1500 : 20000;
      for (let i = 0; i < 4000; i++) x[k * 11025 + i] = Math.round(amp * Math.sin(i / 3) * Math.exp(-i / 600));
    }
    return x;
  };
  it('plus sensible = plus de repères', () => {
    const low = onsetMarkers(hits(), { ...DEFAULT_ONSETS, sensitivity: 10 }).length;
    const high = onsetMarkers(hits(), { ...DEFAULT_ONSETS, sensitivity: 95 }).length;
    expect(low).toBe(4);
    expect(high).toBe(8);
  });
  it('nombre voulu : exactement N, les plus fortes', () => {
    const four = onsetMarkers(hits(), { ...DEFAULT_ONSETS, sensitivity: 95, count: 4 });
    expect(four).toEqual([0, 22050, 44100, 66150].map((p) => Math.floor(p / 441) * 441));
    expect(onsetMarkers(hits(), { ...DEFAULT_ONSETS, sensitivity: 10, count: 8 })).toHaveLength(8);
  });
  it('écart minimum : fusionne les attaques trop proches', () => {
    expect(onsetMarkers(hits(), { sensitivity: 95, minGapMs: 300, count: null }).length).toBe(4);
  });
});
