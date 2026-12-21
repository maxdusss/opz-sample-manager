// Restaurer un backup .zip (fait par chumz) sur l'OP-Z, par USB en mode normal.
//
// - Projets : réécriture de projects/projectNN.opz par le service de fichiers. Prouvé sur un OP-Z (OP-FREE
//   research/patterns.md H-P1) : l'OP-Z recharge le projet aussitôt. Le projet ouvert perd ses changements non
//   sauvegardés (Q-39 ouvert) : on demande d'ouvrir un autre projet avant.
// - Carte des slots : opz.writeSlotMap (backup, vérifie que chaque plug existe, relit, revient en arrière).
// - plugs.json n'est jamais réécrit : c'est le registre de l'OP-Z, il ne ramène pas les fichiers.
// - Samples : seuls les .aif pleins d'un backup disque (samples enregistrés sur l'OP-Z, fichiers en attente)
//   peuvent être renvoyés, slot par slot, par l'envoi habituel. Les packs « ~nom.aif » sont vides en content mode.

import { unzipSync } from 'fflate';
import { type Opz, SLOTS, loads, project as proj } from '../vendor/opz-core/index.ts';
import { L } from '../i18n';

export interface SampleInBackup { path: string; track: number; slot: number; name: string; data: Uint8Array }

export interface ParsedBackup {
  kind: 'usb' | 'disque' | 'inconnu';
  created: string | null;
  projects: Map<number, Uint8Array>;
  slots: Uint8Array | null;
  samples: SampleInBackup[];
  /** Packs présents seulement comme « ~nom » vides : leur son n'est pas dans le backup. */
  placeholders: string[];
  problems: string[];
}

const PROJECT_RE = /(?:^|\/)projects\/project(\d\d)\.opz$/;
const SAMPLE_RE = /(?:^|\/)samplepacks\/(\d+)-[a-z0-9]+\/(\d\d)\/([^/]+)\.aif$/i;

/** Lit un .zip de backup. Accepte aussi un zip du disque fait à la main (dossier racine quelconque). */
export function parseBackupZip(zip: Uint8Array): ParsedBackup {
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(zip); } catch { throw new Error(L('ce fichier n’est pas un .zip lisible', 'this file isn’t a readable .zip')); }
  const out: ParsedBackup = { kind: 'inconnu', created: null, projects: new Map(), slots: null, samples: [], placeholders: [], problems: [] };
  for (const [path, data] of Object.entries(files)) {
    if (path.endsWith('/') || path.split('/').some((p) => p.startsWith('.') || p === '__MACOSX')) continue;
    if (path.endsWith('backup.json')) {
      try {
        const m = JSON.parse(new TextDecoder().decode(data));
        if (m.kind === 'usb' || m.kind === 'disque') out.kind = m.kind;
        out.created = typeof m.created === 'string' ? m.created : null;
      } catch { /* manifeste illisible : on continue sans */ }
      continue;
    }
    const pm = PROJECT_RE.exec(path);
    if (pm) {
      const n = Number(pm[1]);
      if (n < 1 || n > proj.PROJECTS) continue;
      try {
        proj.Project.parse(data);
        out.projects.set(n, data);
      } catch (e) {
        out.problems.push(L(`projet ${n} illisible (${(e as Error).message}) : ignoré`, `project ${n} unreadable (${(e as Error).message}): skipped`));
      }
      continue;
    }
    if (path.endsWith(SLOTS)) { out.slots = data; continue; }
    const sm = SAMPLE_RE.exec(path);
    if (sm) {
      const track = Number(sm[1]) - 1;
      const slot = Number(sm[2]);
      const file = sm[3]!;
      if (track < 0 || track > 7 || slot < 1 || slot > 10) continue;
      if (file.startsWith('~') || data.length === 0) out.placeholders.push(file.replace(/^~/, ''));
      else out.samples.push({ path, track, slot, name: file, data });
    }
  }
  if (out.kind === 'inconnu') out.kind = out.slots ? 'usb' : out.samples.length || out.placeholders.length ? 'disque' : 'inconnu';
  out.samples.sort((a, b) => a.track - b.track || a.slot - b.slot);
  out.placeholders = [...new Set(out.placeholders)].sort();
  if (!out.projects.size && !out.slots && !out.samples.length) out.problems.push(L('rien à restaurer dans ce .zip', 'nothing to restore in this .zip'));
  return out;
}

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Projets du backup qui diffèrent de ceux de l'OP-Z (lus juste avant, ex. par le backup de sécurité). */
export function changedProjects(wanted: Map<number, Uint8Array>, current: Map<number, Uint8Array>): number[] {
  return [...wanted.keys()].filter((n) => { const c = current.get(n); return !c || !sameBytes(c, wanted.get(n)!); }).sort((a, b) => a - b);
}

export interface ProjectRestoreResult { ok: boolean; written: number[]; failed: number[]; rolledBack: boolean; errors: string[] }

/**
 * Écrit les projets choisis, relit chacun, et remet les projets d'avant si une relecture diffère.
 * `before` : les projets de l'OP-Z lus juste avant (le backup de sécurité).
 */
export async function restoreProjects(
  opz: Opz, wanted: Map<number, Uint8Array>, before: Map<number, Uint8Array>, onStep?: (s: string) => void,
): Promise<ProjectRestoreResult> {
  const numbers = [...wanted.keys()].sort((a, b) => a - b);
  const res: ProjectRestoreResult = { ok: false, written: [], failed: [], rolledBack: false, errors: [] };
  if (!numbers.length) { res.ok = true; return res; }
  for (const n of numbers) if (!before.has(n)) { res.errors.push(L(`projet ${n} : pas de copie de sécurité, rien écrit`, `project ${n}: no safety copy, nothing written`)); return res; }

  onStep?.(`envoi de ${numbers.length} projet${numbers.length > 1 ? 's' : ''}`);
  await opz.push(numbers.map((n) => [proj.projectPath(n), wanted.get(n)!] as [string, Uint8Array]));

  onStep?.('relecture');
  await opz.session(async (s) => {
    for (const n of numbers) {
      const got = await s.pull(proj.projectPath(n), 2.5, 12_000_000, proj.projectFileId(n));
      (sameBytes(got, wanted.get(n)!) ? res.written : res.failed).push(n);
    }
  });
  if (!res.failed.length) { res.ok = true; return res; }

  onStep?.(L('retour en arrière', 'rolling back'));
  res.errors.push(L(`relecture différente pour ${res.failed.map((n) => `projet ${n}`).join(', ')} : tous les projets reviennent comme avant`, `read-back differs for ${res.failed.map((n) => `project ${n}`).join(', ')}: every project goes back to how it was`));
  try {
    await opz.push(numbers.map((n) => [proj.projectPath(n), before.get(n)!] as [string, Uint8Array]));
    res.rolledBack = true;
  } catch (e) {
    res.errors.push(L(`retour en arrière impossible : ${(e as Error).message}. Le backup de sécurité est dans l’historique.`, `couldn’t roll back: ${(e as Error).message}. The safety backup is in the history.`));
  }
  return res;
}

/** Restaure la carte des slots du backup. Refusé si un plug qu'elle cite n'est plus sur l'OP-Z. */
export async function restoreSlotMap(opz: Opz, raw: Uint8Array): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  const log = (opz as unknown as { log: (s: string) => void });
  const keep = log.log;
  log.log = (s: string) => { lines.push(s); keep.call(opz, s); };
  try {
    const ok = await opz.writeSlotMap(loads(raw), null, 'restauration', { yes: true });
    return { ok, lines };
  } finally {
    log.log = keep;
  }
}
