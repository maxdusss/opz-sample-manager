// Les presets des moteurs d'opz-synths, gardés pour de bon sur l'OP-Z : écrits dans config/userPresets.dat, sur le
// disque en content mode, comme des presets d'utilisateur (ceux qu'on garde en tenant piste + touche blanche 2 s).
//
// Pourquoi : l'OP-Z garde les presets importés avec un moteur en mémoire seulement ; au redémarrage (après chaque
// installation) il les oublie et un pattern neuf reçoit ses octets de secours (P1 0, P2 0…). Au démarrage, il recharge
// en revanche les presets d'utilisateur de userPresets.dat pour chaque moteur installé (zoon, dev/docs/content.md,
// prouvé sur l'appareil). Le format et la fusion viennent d'OP-FREE (vendor/opz-core/userpresets.ts) :
//   - un fichier qui ne passe pas les vérifications (taille, version, relecture octet pour octet) : rien n'est écrit ;
//   - un preset rangé à la main sur l'appareil, à la même touche, est gardé (jamais remplacé) ;
//   - nos presets d'une écriture précédente sont mis à jour ; tout le reste du fichier reste tel quel.
// L'ancien fichier est téléchargé avant l'écriture, puis le fichier écrit est relu et comparé.

import { ENGINES } from '../core/engines';
import {
  type BakeEngine, type BakePlan, USER_PRESETS_RECORD, USER_PRESETS_RECORDS, planBake, readUserPresetsFile,
  serialiseUserPresets,
} from '../vendor/opz-core/index.ts';
import { L } from '../i18n';

/** Les moteurs du catalogue qui ont des presets (ceux d'opz-synths), sous la forme que la fusion attend. */
export function presetEngines(): BakeEngine[] {
  return ENGINES.filter((e) => e.presets?.length).map((e) => ({
    name: e.name,
    manifest: { name: e.name, plug: { id: e.id, trackmask: e.trackmask ?? 0 } },
    presets: e.presets!.map((p) => ({ ...p })),
  }));
}

/** Un userPresets.dat vide : 200 fiches libres (quand l'OP-Z n'en a pas encore). */
export const emptyUserPresets = () =>
  serialiseUserPresets(Array.from({ length: USER_PRESETS_RECORDS }, () => new Uint8Array(USER_PRESETS_RECORD)));

export interface DiskPresetPlan {
  plan: BakePlan;
  /** Le fichier lu sur le disque, null s'il n'existait pas. */
  before: Uint8Array | null;
  config: FileSystemDirectoryHandle;
}

/** Le dossier config du disque de l'OP-Z (refuse un dossier qui n'est pas le disque d'un OP-Z). */
async function configDir(disk: FileSystemDirectoryHandle): Promise<FileSystemDirectoryHandle> {
  try {
    await disk.getDirectoryHandle('samplepacks');
    return await disk.getDirectoryHandle('config');
  } catch {
    throw new Error(L('ce dossier n’est pas le disque d’un OP-Z (pas de dossiers config et samplepacks) : choisis le disque « OP-Z » en content mode',
      'this folder isn’t an OP-Z’s disk (no config and samplepacks folders): pick the “OP-Z” disk in content mode'));
  }
}

/** Lit userPresets.dat et prépare la fusion, sans rien écrire. */
export async function planDiskPresets(disk: FileSystemDirectoryHandle, engines = presetEngines()): Promise<DiskPresetPlan> {
  const config = await configDir(disk);
  let before: Uint8Array | null = null;
  try {
    const f = await (await config.getFileHandle('userPresets.dat')).getFile();
    before = new Uint8Array(await f.arrayBuffer());
  } catch { before = null; }
  const base = before ?? emptyUserPresets();
  if (before) {
    const read = await readUserPresetsFile(before);
    if (!read.records) {
      throw new Error(L(`userPresets.dat ne passe pas les vérifications, rien n’est écrit (${read.lines.join(' ')})`,
        `userPresets.dat fails the checks, nothing is written (${read.lines.join(' ')})`));
    }
  }
  return { plan: planBake(base, engines), before, config };
}

/** Écrit le fichier prévu, puis le relit : lève une erreur s'il ne revient pas octet pour octet. */
export async function writeDiskPresets(config: FileSystemDirectoryHandle, data: Uint8Array): Promise<void> {
  const handle = await config.getFileHandle('userPresets.dat', { create: true });
  const w = await handle.createWritable();
  await w.write(data as Uint8Array<ArrayBuffer>);
  await w.close();
  const back = new Uint8Array(await (await handle.getFile()).arrayBuffer());
  if (back.length !== data.length || back.some((b, i) => b !== data[i])) {
    throw new Error(L('userPresets.dat relu ne correspond pas à ce qui a été écrit : remets l’ancien fichier téléchargé',
      'userPresets.dat read back doesn’t match what was written: put back the old file that was downloaded'));
  }
}

/** Combien de presets la fusion ajoute, met à jour ou garde (rangés à la main). */
export function planCounts(plan: BakePlan) {
  let added = 0, updated = 0, kept = 0, same = 0;
  for (const r of plan.report.values()) { added += r.new + r.replaced; updated += r.updated; kept += r.kept.length; same += r.same; }
  return { added, updated, kept, same, engines: plan.report.size };
}
