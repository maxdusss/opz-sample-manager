// Bibliothèque de samples (comme le navigateur d'Ableton) : index des dossiers choisis, recherche, arborescence,
// durée lue dans l'en-tête. Rien ici n'écrit sur le disque.
import { L } from '../i18n';


export const AUDIO_EXT = ['wav', 'aif', 'aiff', 'mp3', 'flac', 'ogg', 'm4a', 'aac', 'opus'] as const;
export type Format = 'wav' | 'aif' | 'mp3' | 'flac' | 'autre';

export interface Entry {
  place: string;
  /** Chemin relatif au dossier ajouté, avec des « / ». */
  path: string;
  name: string;
  ext: string;
  size: number;
  mtime: number;
}

export const entryKey = (e: Pick<Entry, 'place' | 'path'>) => `${e.place}/${e.path}`;

export function formatOf(ext: string): Format {
  const x = ext.toLowerCase();
  if (x === 'wav') return 'wav';
  if (x === 'aif' || x === 'aiff') return 'aif';
  if (x === 'mp3') return 'mp3';
  if (x === 'flac') return 'flac';
  return 'autre';
}

const isAudio = (name: string) => {
  const i = name.lastIndexOf('.');
  return i > 0 && (AUDIO_EXT as readonly string[]).includes(name.slice(i + 1).toLowerCase());
};

export const skipName = (name: string) => name.startsWith('.') || name.startsWith('~') || name === '__MACOSX'
  || name.endsWith('.asd') || name === 'Ableton Project Info';

// -- lecture des dossiers ----------------------------------------------------------------------------------------

/** Ce dont on a besoin d'un dossier (File System Access, ou un faux dossier dans les tests). */
export interface DirLike {
  name: string;
  kind: 'directory';
  values(): AsyncIterable<DirLike | FileLike>;
}
export interface FileLike {
  name: string;
  kind: 'file';
  getFile(): Promise<{ size: number; lastModified: number }>;
}

export async function scanFolder(
  place: string, dir: DirLike, onProgress?: (n: number) => void, signal?: { cancelled: boolean },
): Promise<Entry[]> {
  const out: Entry[] = [];
  const walk = async (d: DirLike, prefix: string, depth: number) => {
    if (depth > 24) return;
    for await (const h of d.values()) {
      if (signal?.cancelled) return;
      if (skipName(h.name)) continue;
      if (h.kind === 'directory') await walk(h, prefix + h.name + '/', depth + 1);
      else if (isAudio(h.name)) {
        let size = 0;
        let mtime = 0;
        try { const f = await h.getFile(); size = f.size; mtime = f.lastModified; } catch { continue; }
        const dot = h.name.lastIndexOf('.');
        out.push({ place, path: prefix + h.name, name: h.name.slice(0, dot), ext: h.name.slice(dot + 1).toLowerCase(), size, mtime });
        if (out.length % 200 === 0) onProgress?.(out.length);
      }
    }
  };
  await walk(dir, '', 0);
  onProgress?.(out.length);
  return out.sort((a, b) => compareNames(a.path, b.path));
}

const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });
export const compareNames = (a: string, b: string) => collator.compare(a, b);

// -- durée depuis l'en-tête (wav, aif), sans décoder ---------------------------------------------------------------

/** Durée en secondes lue dans l'en-tête, ou null si l'en-tête ne la donne pas dans ces octets. */
export function headerDuration(head: Uint8Array): number | null {
  if (head.length < 12) return null;
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const tag = (o: number) => String.fromCharCode(head[o]!, head[o + 1]!, head[o + 2]!, head[o + 3]!);
  const riff = tag(0);
  if ((riff === 'RIFF' || riff === 'RF64') && tag(8) === 'WAVE') {
    let rate = 0, blockAlign = 0, ds64Data = 0;
    for (let o = 12; o + 8 <= head.length;) {
      const id = tag(o);
      const len = v.getUint32(o + 4, true);
      if (id === 'ds64' && o + 28 <= head.length) ds64Data = v.getUint32(o + 16, true) + v.getUint32(o + 20, true) * 2 ** 32;
      if (id === 'fmt ' && o + 24 <= head.length) { rate = v.getUint32(o + 12, true); blockAlign = v.getUint16(o + 20, true); }
      if (id === 'data') {
        const bytes = riff === 'RF64' && len === 0xffffffff ? ds64Data : len;
        return rate && blockAlign ? bytes / blockAlign / rate : null;
      }
      o += 8 + len + (len & 1);
    }
    return null;
  }
  if (riff === 'FORM' && (tag(8) === 'AIFF' || tag(8) === 'AIFC')) {
    for (let o = 12; o + 8 <= head.length;) {
      const id = tag(o);
      const len = v.getUint32(o + 4);
      if (id === 'COMM' && o + 26 <= head.length) {
        const frames = v.getUint32(o + 10);
        const rate = extended80(v, o + 16);
        return rate > 0 ? frames / rate : null;
      }
      o += 8 + len + (len & 1);
    }
  }
  return null;
}

function extended80(v: DataView, o: number): number {
  const exp = v.getUint16(o) & 0x7fff;
  const hi = v.getUint32(o + 2);
  const lo = v.getUint32(o + 6);
  if (exp === 0 && hi === 0 && lo === 0) return 0;
  return (hi * 2 ** 32 + lo) * 2 ** (exp - 16383 - 63);
}

// -- recherche et filtres ------------------------------------------------------------------------------------------

export interface Filter {
  query: string;
  formats: Set<Format>;
  /** Durée maximale en secondes (12 : kit, 6 : synth), ou null. Les durées inconnues restent visibles. */
  maxSeconds: number | null;
  /** Collection, ou null pour tout. */
  collection: number | null;
}

const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function matches(e: Entry, f: Filter, durations: Map<string, number>, collections: Map<string, number[]>): boolean {
  if (f.formats.size && !f.formats.has(formatOf(e.ext))) return false;
  const key = entryKey(e);
  if (f.maxSeconds !== null) {
    const d = durations.get(key);
    if (d !== undefined && d > f.maxSeconds) return false;
  }
  if (f.collection !== null && !(collections.get(key) ?? []).includes(f.collection)) return false;
  const q = fold(f.query).split(/[\s_\-./]+/).filter(Boolean);
  if (!q.length) return true;
  const hay = fold(e.path).replace(/[_\-.]+/g, ' ');
  return q.every((t) => hay.includes(t));
}

/** Les résultats d'abord par nom qui commence par la recherche, puis par chemin. */
export function search(entries: Entry[], f: Filter, durations: Map<string, number>, collections: Map<string, number[]>, limit = 500) {
  const first = fold(f.query).trim().split(/\s+/)[0] ?? '';
  const hits = entries.filter((e) => matches(e, f, durations, collections));
  if (first) hits.sort((a, b) => Number(!fold(a.name).startsWith(first)) - Number(!fold(b.name).startsWith(first)) || compareNames(a.path, b.path));
  return { total: hits.length, items: hits.slice(0, limit) };
}

export const isFiltering = (f: Filter) => !!f.query.trim() || f.formats.size > 0 || f.maxSeconds !== null || f.collection !== null;

// -- arborescence --------------------------------------------------------------------------------------------------

export interface Folder { name: string; path: string; folders: Folder[]; files: Entry[] }

export function buildTree(entries: Entry[]): Folder {
  const root: Folder = { name: '', path: '', folders: [], files: [] };
  const index = new Map<string, Folder>([['', root]]);
  const folder = (path: string): Folder => {
    let f = index.get(path);
    if (f) return f;
    const cut = path.lastIndexOf('/');
    const parent = folder(cut < 0 ? '' : path.slice(0, cut));
    f = { name: path.slice(cut + 1), path, folders: [], files: [] };
    parent.folders.push(f);
    index.set(path, f);
    return f;
  };
  for (const e of entries) {
    const cut = e.path.lastIndexOf('/');
    folder(cut < 0 ? '' : e.path.slice(0, cut)).files.push(e);
  }
  const sort = (f: Folder) => {
    f.folders.sort((a, b) => compareNames(a.name, b.name));
    f.files.sort((a, b) => compareNames(a.name, b.name));
    f.folders.forEach(sort);
  };
  sort(root);
  return root;
}

/** Une ligne visible du navigateur : un dossier (lieu ou sous-dossier) ou un fichier. */
export type Row =
  | { kind: 'folder'; id: string; name: string; depth: number; open: boolean; count: number; place: string; path: string }
  | { kind: 'file'; id: string; depth: number; entry: Entry };

export const folderId = (place: string, path: string) => `d:${place}/${path}`;
export const fileId = (e: Entry) => `f:${entryKey(e)}`;

const countFiles = (f: Folder): number => f.files.length + f.folders.reduce((n, x) => n + countFiles(x), 0);

/** Les lignes visibles d'une arborescence, selon les dossiers ouverts. */
export function visibleRows(place: string, label: string, tree: Folder, open: Set<string>): Row[] {
  const rows: Row[] = [];
  const walk = (f: Folder, depth: number) => {
    const id = folderId(place, f.path);
    const isOpen = open.has(id);
    rows.push({ kind: 'folder', id, name: f.path ? f.name : label, depth, open: isOpen, count: countFiles(f), place, path: f.path });
    if (!isOpen) return;
    for (const c of f.folders) walk(c, depth + 1);
    for (const e of f.files) rows.push({ kind: 'file', id: fileId(e), depth: depth + 1, entry: e });
  };
  walk(tree, 0);
  return rows;
}

export function formatDuration(s: number | undefined): string {
  if (s === undefined) return '';
  if (s < 10) return `${s.toFixed(2).replace('.', L(',', '.'))} s`;
  if (s < 60) return `${s.toFixed(1).replace('.', L(',', '.'))} s`;
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.round(s - m * 60)).padStart(2, '0')}`;
}
