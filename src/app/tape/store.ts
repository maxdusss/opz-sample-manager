// La bande gardée dans le navigateur (IndexedDB) : chaque bloc d'une seconde d'une piste, compressé en FLAC (stéréo
// 16 bits, sans perte) avec les pics de sa forme d'onde, et les réglages (fréquence, mixage). Seuls les blocs
// enregistrés existent : une piste vide ne prend rien. (Les premières versions gardaient le son brut : un ArrayBuffer
// seul, compressé à l'ouverture.)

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

export interface TapeMix { gain: number; pan: number; mute: boolean; solo: boolean; eq?: import('../../core/eq').Eq }
export interface TapeMeta { rate: number; mix: TapeMix[]; origin?: number; syncMs?: number; cues?: number[]; loop?: [number, number] | null; loopOn?: boolean; cueNames?: Record<string, string>; cuts?: number[][] }

export const loadMeta = () => tx<TapeMeta | undefined>(META, 'readonly', (s) => s.get('tape'));
export const saveMeta = (m: TapeMeta) => tx(META, 'readwrite', (s) => { s.put(m, 'tape'); });

export interface StoredBlock { flac: ArrayBuffer; peaks: ArrayBuffer }

/** Tous les blocs : [clé, bloc FLAC, ou son brut des premières versions]. */
export async function loadBlocks(): Promise<[string, StoredBlock | Int16Array][]> {
  const d = await open();
  return new Promise((resolve, reject) => {
    const out: [string, StoredBlock | Int16Array][] = [];
    const t = d.transaction(BLOCKS, 'readonly');
    const c = t.objectStore(BLOCKS).openCursor();
    c.onsuccess = () => {
      const cur = c.result;
      if (!cur) return;
      const v = cur.value as StoredBlock | ArrayBuffer;
      out.push([cur.key as string, v instanceof ArrayBuffer ? new Int16Array(v) : v]);
      cur.continue();
    };
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
  });
}

/** Écrit (ou efface, avec null) des blocs en une transaction. */
export const putBlocks = (items: [string, { flac: Uint8Array; peaks: Uint8Array } | null][]) => tx(BLOCKS, 'readwrite', (s) => {
  for (const [k, v] of items) {
    if (v) s.put({ flac: v.flac.slice().buffer, peaks: v.peaks.slice().buffer } satisfies StoredBlock, k); else s.delete(k);
  }
});

export const clearAll = () => tx(BLOCKS, 'readwrite', (s) => { s.clear(); });
