// La bande gardée dans le navigateur (IndexedDB) : chaque bloc d'une seconde d'une piste, en stéréo 16 bits
// entrelacée, et les réglages (fréquence, mixage). Seuls les blocs enregistrés existent : une piste vide ne prend rien.

const DB = 'chumz-tape';
const BLOCKS = 'blocks', META = 'meta';

let db: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  db ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      for (const s of [BLOCKS, META]) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s);
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return db;
}

async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r ? r.result : (undefined as T));
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const blockKey = (track: number, block: number) => `${track}:${block}`;

export interface TapeMix { gain: number; pan: number; mute: boolean; solo: boolean }
export interface TapeMeta { rate: number; mix: TapeMix[] }

export const loadMeta = () => tx<TapeMeta | undefined>(META, 'readonly', (s) => s.get('tape'));
export const saveMeta = (m: TapeMeta) => tx(META, 'readwrite', (s) => { s.put(m, 'tape'); });

/** Tous les blocs : [clé, données]. */
export async function loadBlocks(): Promise<[string, Int16Array][]> {
  const d = await open();
  return new Promise((resolve, reject) => {
    const out: [string, Int16Array][] = [];
    const t = d.transaction(BLOCKS, 'readonly');
    const c = t.objectStore(BLOCKS).openCursor();
    c.onsuccess = () => {
      const cur = c.result;
      if (!cur) return;
      out.push([cur.key as string, new Int16Array(cur.value as ArrayBuffer)]);
      cur.continue();
    };
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
  });
}

/** Écrit (ou efface, avec null) des blocs en une transaction. */
export const putBlocks = (items: [string, Int16Array | null][]) => tx(BLOCKS, 'readwrite', (s) => {
  for (const [k, v] of items) {
    if (v) s.put(v.slice().buffer, k); else s.delete(k);
  }
});

export const clearAll = () => tx(BLOCKS, 'readwrite', (s) => { s.clear(); });
