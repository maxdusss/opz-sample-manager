import { describe, expect, it } from 'vitest';
import {
  type DirLike, type Entry, type FileLike, type Filter, buildTree, formatDuration, headerDuration, scanFolder, search,
  visibleRows, folderId,
} from '../src/library/core';
import { writeAif } from '../src/core/aif';
import { defaultSynthMeta } from '../src/core/op1meta';

function wav(frames: number, rate = 48000, channels = 2, extra = 0): Uint8Array {
  const blockAlign = channels * 2;
  const b = new Uint8Array(44 + extra + 8);
  const v = new DataView(b.buffer);
  const s = (o: number, t: string) => [...t].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
  s(0, 'RIFF'); s(8, 'WAVE');
  s(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * blockAlign, true); v.setUint16(32, blockAlign, true); v.setUint16(34, 16, true);
  let o = 36;
  if (extra) { s(o, 'LIST'); v.setUint32(o + 4, extra, true); o += 8 + extra; }
  s(o, 'data'); v.setUint32(o + 4, frames * blockAlign, true);
  return b;
}

const file = (name: string, size = 10): FileLike => ({ name, kind: 'file', getFile: async () => ({ size, lastModified: 1 }) });
const dir = (name: string, items: (DirLike | FileLike)[]): DirLike => ({
  name, kind: 'directory', values: async function* () { yield* items; },
});

const none: Filter = { query: '', formats: new Set(), maxSeconds: null, collection: null };
const e = (path: string, ext = 'wav'): Entry => ({ place: 'p', path: `${path}.${ext}`, name: path.split('/').pop()!, ext, size: 1, mtime: 0 });

describe('bibliothèque', () => {
  it('durée lue dans l’en-tête wav (avec un chunk avant data) et aif', () => {
    expect(headerDuration(wav(96000))).toBeCloseTo(2);
    expect(headerDuration(wav(44100, 44100, 1, 300))).toBeCloseTo(1);
    const aif = writeAif({ samples: new Int16Array(22050), meta: defaultSynthMeta('t') });
    expect(headerDuration(aif)).toBeCloseTo(0.5);
    expect(headerDuration(Uint8Array.of(1, 2, 3))).toBeNull();
  });

  it('lit un dossier : sons seulement, sans fichiers cachés ni .asd, triés naturellement', async () => {
    const root = dir('Samples', [
      file('kick 10.wav'), file('kick 2.wav'), file('.DS_Store'), file('kick 2.wav.asd'), file('notes.txt'),
      dir('Hats', [file('hh open.AIF'), file('loop.mp3')]),
      dir('.git', [file('x.wav')]),
    ]);
    const out = await scanFolder('p1', root);
    expect(out.map((x) => x.path)).toEqual(['Hats/hh open.AIF', 'Hats/loop.mp3', 'kick 2.wav', 'kick 10.wav']);
    expect(out[0]).toMatchObject({ name: 'hh open', ext: 'aif', place: 'p1' });
  });

  it('recherche : tous les mots, accents et séparateurs ignorés, noms qui commencent en premier', () => {
    const all = [e('Drums/Snares/snare_tight'), e('Drums/Kicks/kick-808'), e('Vocals/épique snare'), e('Kicks/big kick')];
    const r = (query: string) => search(all, { ...none, query }, new Map(), new Map()).items.map((x) => x.name);
    expect(r('kick 808')).toEqual(['kick-808']);
    expect(r('epique')).toEqual(['épique snare']);
    expect(r('kick')).toEqual(['kick-808', 'big kick']);
    expect(r('snare')).toEqual(['snare_tight', 'épique snare']);
  });

  it('filtres : format, durée (inconnue gardée), collection', () => {
    const all = [e('a', 'wav'), e('b', 'mp3'), e('c', 'aif')];
    const d = new Map([['p/a.wav', 20], ['p/c.aif', 3]]);
    const col = new Map([['p/c.aif', [1]]]);
    const names = (f: Partial<Filter>) => search(all, { ...none, ...f }, d, col).items.map((x) => x.name);
    expect(names({ formats: new Set(['wav', 'aif'] as const) })).toEqual(['a', 'c']);
    expect(names({ maxSeconds: 12 })).toEqual(['b', 'c']);
    expect(names({ collection: 1 })).toEqual(['c']);
  });

  it('arborescence : dossiers ouverts seulement', () => {
    const tree = buildTree([e('Drums/Kicks/k1'), e('Drums/s1'), e('top')]);
    const closed = visibleRows('p', 'Samples', tree, new Set());
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ name: 'Samples', count: 3 });
    const open = visibleRows('p', 'Samples', tree, new Set([folderId('p', ''), folderId('p', 'Drums')]));
    expect(open.map((r) => (r.kind === 'folder' ? `[${r.name}]` : r.entry.name))).toEqual(['[Samples]', '[Drums]', '[Kicks]', 's1', 'top']);
  });

  it('durées lisibles', () => {
    expect(formatDuration(0.5)).toBe('0,50 s');
    expect(formatDuration(12.34)).toBe('12,3 s');
    expect(formatDuration(75)).toBe('1:15');
  });
});
