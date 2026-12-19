// Ce que l'app garde dans le navigateur pour les sets et les kits : les sets, les kits sauvegardés, et une copie de
// chaque pack envoyé (l'OP-Z ne permet pas de relire un sample : sans copie, un son retiré ne pourrait pas revenir).

import type { SavedSet } from '../live/sets';

const DB = 'samplez-store';
const STORES = ['sets', 'packs', 'kits'] as const;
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
  });
}

const all = <T>(store: Store) => run<T[]>(store, 'readonly', (s) => s.getAll());

// -- sets ----------------------------------------------------------------------------------------------------------
export const listSets = async () => (await all<SavedSet>('sets')).sort((a, b) => b.updated.localeCompare(a.updated));
export const saveSet = (s: SavedSet) => run('sets', 'readwrite', (st) => { st.put(s, s.id); });
export const deleteSet = (id: string) => run('sets', 'readwrite', (st) => { st.delete(id); });

// -- packs envoyés -------------------------------------------------------------------------------------------------
export interface PackCopy { path: string; crc: number; data: Uint8Array }
export const savePack = (p: PackCopy) => run('packs', 'readwrite', (st) => { st.put(p, p.path); });
export const loadPacks = async () => new Map((await all<PackCopy>('packs')).map((p) => [p.path, p]));

// -- kits sauvegardés ----------------------------------------------------------------------------------------------
export interface SavedCell { name: string; raw: Int16Array; gainDb: number; reverse: boolean; x2: boolean; start?: number; end?: number }
export interface SavedKit { id: string; name: string; created: string; updated: string; cells: (SavedCell | null)[]; seconds: number }
export const listKits = async () => (await all<SavedKit>('kits')).sort((a, b) => b.updated.localeCompare(a.updated));
export const saveKit = (k: SavedKit) => run('kits', 'readwrite', (st) => { st.put(k, k.id); });
export const deleteKit = (id: string) => run('kits', 'readwrite', (st) => { st.delete(id); });
