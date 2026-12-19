// Ce que la bibliothèque garde dans le navigateur (IndexedDB) : les dossiers ajoutés (l'accès que Chrome a donné),
// leur index, les durées connues et les collections. Les sons eux-mêmes restent sur le disque.

import type { Entry } from './core';

export interface Place { id: string; name: string; handle: FileSystemDirectoryHandle; added: string; scanned: string | null; count: number }

const DB = 'samplez-library';
const STORES = ['places', 'entries', 'durations', 'tags', 'settings'] as const;
type Store = (typeof STORES)[number];

let db: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  db ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { for (const s of STORES) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return db;
}

async function run<T>(store: Store, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r ? r.result : (undefined as T));
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

async function all<T>(store: Store): Promise<Map<string, T>> {
  const d = await open();
  return new Promise((resolve, reject) => {
    const out = new Map<string, T>();
    const r = d.transaction(store).objectStore(store).openCursor();
    r.onsuccess = () => {
      const c = r.result;
      if (!c) { resolve(out); return; }
      out.set(String(c.key), c.value as T);
      c.continue();
    };
    r.onerror = () => reject(r.error);
  });
}

export const listPlaces = async () => [...(await all<Place>('places')).values()].sort((a, b) => a.added.localeCompare(b.added));
export const savePlace = (p: Place) => run('places', 'readwrite', (s) => s.put(p, p.id));
export async function removePlace(id: string) {
  await run('places', 'readwrite', (s) => s.delete(id));
  await run('entries', 'readwrite', (s) => s.delete(id));
}

export const loadEntries = async (place: string) => (await run<Entry[] | undefined>('entries', 'readonly', (s) => s.get(place))) ?? [];
export const saveEntries = (place: string, entries: Entry[]) => run('entries', 'readwrite', (s) => s.put(entries, place));

export const loadDurations = () => all<number>('durations');
export const saveDurations = (items: [string, number][]) => run('durations', 'readwrite', (s) => { for (const [k, v] of items) s.put(v, k); });

export const loadTags = () => all<number[]>('tags');
export const saveTags = (key: string, tags: number[]) => run('tags', 'readwrite', (s) => { if (tags.length) s.put(tags, key); else s.delete(key); });

export const loadSetting = <T>(key: string) => run<T | undefined>('settings', 'readonly', (s) => s.get(key));
export const saveSetting = (key: string, value: unknown) => run('settings', 'readwrite', (s) => s.put(value, key));

// -- accès au disque -----------------------------------------------------------------------------------------------

type PermissionHandle = FileSystemDirectoryHandle & {
  queryPermission(o: { mode: 'read' }): Promise<PermissionState>;
  requestPermission(o: { mode: 'read' }): Promise<PermissionState>;
};

export const hasAccess = async (p: Place) => (await (p.handle as PermissionHandle).queryPermission({ mode: 'read' })) === 'granted';
/** Doit être appelé pendant un clic ou une touche (Chrome l'exige). */
export const askAccess = async (p: Place) => (await (p.handle as PermissionHandle).requestPermission({ mode: 'read' })) === 'granted';

const dirCache = new Map<string, FileSystemDirectoryHandle>();

/** Le fichier d'une entrée, lu sur le disque. */
export async function fileOf(place: Place, path: string): Promise<File> {
  const parts = path.split('/');
  const name = parts.pop()!;
  let dir = place.handle;
  let at = place.id;
  for (const part of parts) {
    at += '/' + part;
    const cached = dirCache.get(at);
    dir = cached ?? (await dir.getDirectoryHandle(part));
    if (!cached) dirCache.set(at, dir);
  }
  return (await dir.getFileHandle(name)).getFile();
}

export const forgetDirs = (place: string) => { for (const k of [...dirCache.keys()]) if (k.startsWith(place + '/')) dirCache.delete(k); };
