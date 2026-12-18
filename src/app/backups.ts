// Backups des réglages (plugs.json, slotConfiguration.json) gardés dans IndexedDB, pour survivre à un rechargement.
import type { BackupStore } from '../vendor/opz-core/index.ts';

const DB = 'opz-sample-manager';
const STORE = 'backups';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const r = fn(db.transaction(STORE, mode).objectStore(STORE));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

type Entry = { label: string; at: string; files: Record<string, Uint8Array> };

export class IdbBackupStore implements BackupStore {
  async save(label: string, files: Map<string, Uint8Array>): Promise<string> {
    const at = new Date().toISOString();
    const id = at.replace(/[-:.]/g, '') + (label ? '-' + label : '');
    await tx('readwrite', (s) => s.put({ label, at, files: Object.fromEntries(files) } satisfies Entry, id));
    return id;
  }

  async load(id: string): Promise<Map<string, Uint8Array>> {
    const e = (await tx('readonly', (s) => s.get(id))) as Entry | undefined;
    if (!e) throw new Error(`backup ${id} introuvable`);
    return new Map(Object.entries(e.files));
  }

  async annotate(id: string, name: string, data: Uint8Array): Promise<void> {
    const e = (await tx('readonly', (s) => s.get(id))) as Entry | undefined;
    if (!e) return;
    e.files[name] = data;
    await tx('readwrite', (s) => s.put(e, id));
  }

  async latest(): Promise<{ id: string; at: string } | null> {
    const keys = (await tx('readonly', (s) => s.getAllKeys())) as string[];
    const id = keys.sort().at(-1);
    if (!id) return null;
    const e = (await tx('readonly', (s) => s.get(id))) as Entry;
    return { id, at: e.at };
  }
}
