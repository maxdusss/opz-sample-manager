// Backups datés de l'OP-Z, en .zip.
//
// - Par USB (mode normal, sans redémarrer) : settings/plugs.json, settings/slotConfiguration.json et les 10 projets
//   (ids 3-12 du service de fichiers, prouvé sur un OP-Z : OP-FREE research/patterns.md H-P1). Les samples ne peuvent
//   pas être relus par USB : ce backup ne les contient pas.
// - Disque complet (content mode) : tout le disque monté, samples compris, lu avec File System Access.

import { zipSync } from 'fflate';
import { type Opz, PLUGS, SLOTS, project as proj } from '../vendor/opz-core/index.ts';
import { L } from '../i18n';

export const PROJECTS = 10;

export interface BackupFile { path: string; data: Uint8Array }

export interface BackupResult {
  name: string;
  zip: Uint8Array;
  files: number;
  bytes: number;
}

/** « opz-backup-usb-2026-12-18-19h12 » (heure locale). */
export function backupName(kind: 'usb' | 'disque', d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `opz-backup-${kind}-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}h${p(d.getMinutes())}`;
}

export function makeZip(name: string, files: BackupFile[], info: Record<string, unknown>): BackupResult {
  const tree: Record<string, Uint8Array> = {};
  for (const f of files) tree[`${name}/${f.path}`] = f.data;
  const manifest = { ...info, created: new Date().toISOString(), files: files.map((f) => ({ path: f.path, bytes: f.data.length })) };
  tree[`${name}/backup.json`] = new TextEncoder().encode(JSON.stringify(manifest, null, 2) + '\n');
  const bytes = files.reduce((n, f) => n + f.data.length, 0);
  return { name, zip: zipSync(tree, { level: 6 }), files: files.length, bytes };
}

/** Backup par USB : réglages + 10 projets. `onFile` suit la progression (un appel par fichier lu). */
export async function usbBackup(opz: Opz, onFile?: (done: number, total: number, path: string) => void,
  signal?: AbortSignal): Promise<BackupResult> {
  const total = 2 + PROJECTS;
  const files: BackupFile[] = [];
  onFile?.(0, total, L('ouverture de la session…', 'opening the session…'));
  await opz.session(async (s) => {
    for (const path of [PLUGS, SLOTS]) {
      signal?.throwIfAborted();
      files.push({ path, data: await s.pull(path) });
      onFile?.(files.length, total, path);
    }
    for (let n = 1; n <= PROJECTS; n++) {
      signal?.throwIfAborted();
      const path = proj.projectPath(n);
      files.push({ path, data: await s.pull(path, 2.5, 12_000_000, proj.projectFileId(n)) });
      onFile?.(files.length, total, path);
    }
  });
  return makeZip(backupName('usb'), files, {
    kind: 'usb',
    note: L('Réglages et projets lus par USB. Les samples ne sont pas inclus : le protocole ne permet pas de les relire. '
      + 'Pour un backup complet, utilise le backup du disque en content mode.',
    'Settings and projects read over USB. The samples aren’t included: the protocol can’t read them back. '
      + 'For a full backup, use the content mode disk backup.'),
  });
}

/** Fichiers à ne pas copier depuis le disque : métadonnées du Mac et fichiers cachés. */
export const skipDiskEntry = (name: string) => name.startsWith('.') || name === 'System Volume Information';

/** Backup complet du disque en content mode (dossier choisi dans Chrome). */
export async function diskBackup(
  dir: FileSystemDirectoryHandle, onFile?: (done: number, path: string) => void,
): Promise<BackupResult> {
  const files: BackupFile[] = [];
  const walk = async (d: FileSystemDirectoryHandle, prefix: string) => {
    // @ts-expect-error : values() existe dans Chrome (File System Access), pas encore dans tous les types DOM.
    for await (const entry of d.values() as AsyncIterable<FileSystemHandle>) {
      if (skipDiskEntry(entry.name)) continue;
      const path = prefix + entry.name;
      if (entry.kind === 'directory') await walk(entry as FileSystemDirectoryHandle, path + '/');
      else {
        const file = await (entry as FileSystemFileHandle).getFile();
        files.push({ path, data: new Uint8Array(await file.arrayBuffer()) });
        onFile?.(files.length, path);
      }
    }
  };
  await walk(dir, '');
  if (!files.some((f) => f.path.startsWith('samplepacks/'))) {
    throw new Error(L('ce dossier ne ressemble pas au disque de l’OP-Z (pas de samplepacks/)', 'this folder doesn’t look like the OP-Z’s disk (no samplepacks/)'));
  }
  return makeZip(backupName('disque'), files, { kind: 'disque', note: L('Copie du disque en content mode : projets, réglages et samples enregistrés sur l’OP-Z. Les packs « ~nom » sont vides en content mode : leur son n’est pas copié.', 'Copy of the disk in content mode: projects, settings and samples recorded on the OP-Z. The “~name” packs are empty in content mode: their sound isn’t copied.') });
}
