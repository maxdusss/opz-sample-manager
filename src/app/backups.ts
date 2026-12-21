// Backups des réglages (plugs.json, slotConfiguration.json) gardés dans IndexedDB, pour survivre à un rechargement.
import type { BackupStore } from '../vendor/opz-core/index.ts';
import { L } from '../i18n';

const DB = 'opz-sample-manager';
const STORE = 'backups';
const ARCHIVES = 'archives';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 2);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE);
      if (!r.result.objectStoreNames.contains(ARCHIVES)) r.result.createObjectStore(ARCHIVES);
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>, store = STORE): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const r = fn(db.transaction(store, mode).objectStore(store));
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
    if (!e) throw new Error(L(`backup ${id} introuvable`, `backup ${id} not found`));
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

// -- Archives : les .zip de backup datés, gardés dans le navigateur pour les retélécharger -------------------------

export interface ArchiveInfo { name: string; at: string; kind: 'usb' | 'disque'; bytes: number; files: number }
type Archive = ArchiveInfo & { zip: Uint8Array };

export async function saveArchive(a: Archive): Promise<void> {
  await tx('readwrite', (s) => s.put(a, a.name), ARCHIVES);
}

export async function listArchives(): Promise<ArchiveInfo[]> {
  const all = (await tx('readonly', (s) => s.getAll(), ARCHIVES)) as Archive[];
  return all.map(({ zip: _zip, ...info }) => info).sort((a, b) => b.at.localeCompare(a.at));
}

export async function getArchive(name: string): Promise<Uint8Array | null> {
  const a = (await tx('readonly', (s) => s.get(name), ARCHIVES)) as Archive | undefined;
  return a?.zip ?? null;
}

export async function deleteArchive(name: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(name), ARCHIVES);
}

export function download(name: string, data: Uint8Array, type = 'application/zip') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data as Uint8Array<ArrayBuffer>], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
