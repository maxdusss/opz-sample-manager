import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAif, writeAif } from '../src/core/aif';
import { buildDrumKit, checkForOpz } from '../src/core/kit';
import { MARKER_PER_FRAME, frameToMarker, isDrum } from '../src/core/op1meta';
import { isLocked, readSlots, type FileEntry } from '../src/core/slots';

// Copie du disque en content mode (non versionnée). Ex. : OPZ_DISK=~/opz npm test
const DISK = process.env.OPZ_DISK ?? '/home/claude/opz_raw';
const SP = join(DISK, 'samplepacks');
const hasDisk = existsSync(SP);

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

const userAifs = hasDisk
  ? walk(SP).filter((p) => p.endsWith('.aif') && statSync(p).size > 0)
  : [];

describe.skipIf(!hasDisk)('codec .aif sur les fichiers de l’OP-Z', () => {
  it('trouve les samples perso', () => {
    expect(userAifs.length).toBeGreaterThan(0);
  });

  for (const path of userAifs) {
    const rel = relative(SP, path);
    const bytes = new Uint8Array(readFileSync(path));
    const f = parseAif(bytes);
    const deviceMade = f.form === 'AIFF' && f.meta?.name === 'user';

    it(`${rel} : se lit, mono 16 bits 44,1 kHz`, () => {
      expect(f.channels).toBe(1);
      expect(f.bits).toBe(16);
      expect(f.sampleRate).toBe(44100);
      expect(f.meta).not.toBeNull();
    });

    it(`${rel} : réécriture puis relecture sans perte`, () => {
      const again = parseAif(writeAif({ samples: f.samples, meta: f.meta! }));
      expect(Array.from(again.samples)).toEqual(Array.from(f.samples));
      expect(again.meta).toEqual(f.meta);
    });

    if (deviceMade) {
      it(`${rel} : réécriture identique à l’octet au fichier de l’OP-Z`, () => {
        const out = writeAif({ samples: f.samples, meta: f.meta! });
        expect(out.length).toBe(bytes.length);
        expect(Buffer.from(out).equals(Buffer.from(bytes))).toBe(true);
      });
    }

    it(`${rel} : passe la vérification OP-Z`, () => {
      const track = f.meta && isDrum(f.meta) ? 'drum' : 'synth';
      expect(checkForOpz(f, track).filter((p) => p.level === 'error')).toEqual([]);
    });

    if (deviceMade && f.meta && isDrum(f.meta)) {
      it(`${rel} : marqueurs = frame × (2³¹−1)/529 200`, () => {
        const m = f.meta as import('../src/core/op1meta').DrumMeta;
        for (const v of [...m.start, ...m.end]) {
          const frame = v / MARKER_PER_FRAME;
          expect(Math.abs(frame - Math.round(frame))).toBeLessThan(0.01);
        }
      });
    }
  }
});

describe.skipIf(!hasDisk)('lecture des slots', () => {
  const entries: FileEntry[] = (hasDisk ? walk(SP) : []).map((p) => ({ path: relative(SP, p), size: statSync(p).size }));
  const slots = hasDisk ? readSlots(entries) : [];
  const at = (t: string, i: number) => slots.find((s) => s.track === t && s.index === i)!;

  it('80 slots', () => expect(slots).toHaveLength(80));
  it('moteurs zoon reconnus et verrouillés', () => {
    expect(at('1-kick', 8)).toMatchObject({ kind: 'custom-engine', engineId: 62909 });
    expect(at('1-kick', 9)).toMatchObject({ kind: 'custom-engine', engineId: 62905 });
    expect(isLocked(at('1-kick', 8))).toBe(true);
  });
  it('samples perso, références, moteurs TE et slots vides', () => {
    expect(at('1-kick', 5)).toMatchObject({ kind: 'user', name: 'user756007331' });
    expect(at('1-kick', 1)).toMatchObject({ kind: 'reference', name: 'AlainKicks' });
    expect(at('5-bass', 1)).toMatchObject({ kind: 'engine', engineId: 26 });
    expect(at('1-kick', 10).kind).toBe('empty');
  });
});

describe('construction d’un kit', () => {
  it('place les 24 tranches aux bons marqueurs', () => {
    const slices = Array.from({ length: 24 }, (_, i) => new Int16Array(1000 + i * 10));
    const { samples, meta } = buildDrumKit(slices, 'test');
    const f = parseAif(writeAif({ samples, meta }));
    const m = f.meta!;
    expect(isDrum(m)).toBe(true);
    if (!isDrum(m)) return;
    expect(m.start[0]).toBe(0);
    expect(m.end[23]).toBe(frameToMarker(samples.length));
    expect(m.start[1]).toBe(m.end[0]);
    expect(checkForOpz(f, 'drum').filter((p) => p.level === 'error')).toEqual([]);
  });

  it('refuse plus de 12 s', () => {
    expect(() => buildDrumKit([new Int16Array(44100 * 13)], 'trop long')).toThrow(/12 s/);
  });
});
