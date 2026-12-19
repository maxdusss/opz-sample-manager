import { describe, expect, it } from 'vitest';
import { crossfadeLoop, detectPitch, nearestNote, noteName, readSynthKnobs, snapToZero, synthKnobs } from '../src/core/synth';
import { defaultSynthMeta } from '../src/core/op1meta';

const wave = (f: number, secs: number, shape: 'sin' | 'saw' = 'sin') => Float32Array.from({ length: Math.round(secs * 44100) }, (_, i) => {
  const ph = (f * i) / 44100;
  return 0.6 * (shape === 'sin' ? Math.sin(2 * Math.PI * ph) : 2 * (ph - Math.floor(ph + 0.5)));
});

describe('sample synth', () => {
  it('les anciens réglages par défaut commençaient à 0,12 s ; les nouveaux au début, sans boucle', () => {
    const old = readSynthKnobs(defaultSynthMeta('x').knobs, 44100);
    expect(old.start).toBeGreaterThan(5000);
    const k = synthKnobs(44100, { loop: null, gainDb: 0 });
    expect(k.every((v) => Number.isInteger(v) && v >= 0 && v <= 32767)).toBe(true);
    expect(readSynthKnobs(k, 44100)).toEqual({ start: 0, end: 44100, loop: null, gainDb: 0 });
  });
  it('boucle et gain : relus à quelques images près', () => {
    const k = synthKnobs(100000, { loop: [12345, 67890], gainDb: 6 });
    const r = readSynthKnobs(k, 100000);
    expect(Math.abs(r.loop![0] - 12345)).toBeLessThanOrEqual(1);
    expect(Math.abs(r.loop![1] - 67890)).toBeLessThanOrEqual(1);
    expect(r.gainDb).toBeCloseTo(6, 0);
  });
  it('détecte la note : La 2 (110 Hz) sinus, Do 4 en dent de scie ; rien sur du bruit', () => {
    const a = detectPitch(wave(110, 1))!;
    expect(nearestNote(a.freq)).toEqual({ midi: 45, cents: 0 });
    expect(noteName(45)).toBe('La 2');
    const c = detectPitch(wave(261.63, 1, 'saw'))!;
    expect(nearestNote(c.freq).midi).toBe(60);
    const noise = Float32Array.from({ length: 44100 }, () => Math.random() - 0.5);
    expect(detectPitch(noise)).toBeNull();
  });
  it('passage par zéro et fondu de boucle continu', () => {
    const x = wave(100, 1);
    const z = snapToZero(x, 450);
    expect(x[z - 1]! <= 0 && x[z]! > 0).toBe(true);
    const y = crossfadeLoop(x, 10000, 30123, 2000);
    // Juste avant la fin de boucle, le son rejoint ce qui précède le début de boucle.
    expect(Math.abs(y[30122]! - x[9999]!)).toBeLessThan(0.01);
  });
});
