// Envoi direct de samples sur l'OP-Z, sans content mode ni redémarrage.
// Port de `samples_install` / `samples_remove` de tools/opz.py d'OP-FREE (MIT), la procédure validée sur
// l'OP-Z de Max le 2026-12-18 (kit test sur snare 10, toujours là après redémarrage).
//
// Le pack va dans samplepacks/opzk_<nom>.aif (un seul niveau : le service de fichiers ne sait pas écrire plus
// profond), avec un plug à nous (61400-61499) sur le lecteur de samples de TE. Trois envois :
//   1. le pack ;
//   2. le même pack, que l'OP-Z doit ignorer : c'est la preuve qu'il garde exactement ces octets ;
//   3. patch.json (le plug) + la carte des slots ; puis relecture et vérification.
// Règles de sécurité : un plug ne nomme jamais un pack absent ; aucun sample perso ne perd son slot ;
// on ne retire que nos propres plugs (retirer un plug efface son fichier).

import { parseAif } from '../core/aif';
import { checkForOpz } from '../core/kit';
import { isDrum } from '../core/op1meta';
import {
  type Doc, type Opz, OUR_SAMPLE_PLUG_MAX, OUR_SAMPLE_PLUG_MIN, OUR_SAMPLE_PREFIX, PATCH, SLOTS,
  assign, assignedTracks, crc32, dumps, isOurSample, loads, orphanErrors, orphanedUserSamples, slotEntries, utf8,
} from '../vendor/opz-core/index.ts';

export const DRUM_ENGINE = 'engines/sampleplayergain.engine';
export const SYNTH_ENGINE = 'engines/synthsampler.engine';
export const SAMPLES_PATH_MAX = 95;
export const TRACK_LABELS = ['kick', 'snare', 'perc', 'sample', 'bass', 'lead', 'arp', 'chord'];

/** Id de pack de l'OS = crc32 du chemin `samples`. */
export const packId = (path: string): number => (path ? crc32(utf8(path)) >>> 0 : 0);

export function packPath(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) throw new Error(`le nom « ${name} » n'a aucun caractère utilisable`);
  const path = `${OUR_SAMPLE_PREFIX}${slug}.aif`;
  if (path.length > SAMPLES_PATH_MAX) throw new Error(`${path} dépasse les ${SAMPLES_PATH_MAX} caractères d'un plug`);
  return path;
}

export interface SamplePlan {
  plug: Doc;
  engine: Doc | null;
  assign: Array<[number, number]>;
  slotMap: Doc;
  update: boolean;
  path: string;
  kind: 'drum' | 'synth';
}

export interface Planned {
  errors: string[];
  warnings: string[];
  plan: SamplePlan | null;
}

/** Plan pour mettre `data` (un .aif OP-1) dans track/slot. Aucune écriture. */
export function planSampleInstall(
  plugs: Doc, slots: Doc, data: Uint8Array, name: string, track: number, slot: number,
  opts: { replace?: boolean } = {},
): Planned {
  const errors: string[] = [];
  const warnings: string[] = [];
  let kind: 'drum' | 'synth';
  try {
    const f = parseAif(data);
    kind = f.meta && isDrum(f.meta) ? 'drum' : 'synth';
    for (const p of checkForOpz(f, kind)) (p.level === 'error' ? errors : warnings).push(p.message);
  } catch (e) {
    return { errors: [`fichier illisible : ${(e as Error).message}`], warnings, plan: null };
  }
  let path: string;
  try { path = packPath(name); } catch (e) { return { errors: [(e as Error).message], warnings, plan: null }; }

  const drumTrack = track >= 0 && track < 4;
  if (kind === 'drum' && !drumTrack) errors.push(`un kit drum se joue sur kick, snare, perc ou sample, pas sur ${TRACK_LABELS[track]}`);
  if (kind === 'synth' && (track < 4 || track > 7)) errors.push(`un sample synth se joue sur bass, lead, arp ou chord, pas sur ${TRACK_LABELS[track]}`);
  if (slot < 1 || slot > 10) errors.push(`slot ${slot} : 1 à 10`);

  const enginePath = kind === 'drum' ? DRUM_ENGINE : SYNTH_ENGINE;
  const engine = (plugs.engines ?? []).find((e: Doc) => e.path === enginePath) ?? null;
  if (!engine) errors.push(`${enginePath} n'est pas installé sur cet OP-Z`);

  const all: Doc[] = plugs.plugs ?? [];
  const users = all.filter((p) => p.samples === path);
  const ours = users.filter(isOurSample);
  if (users.length > ours.length || ours.length > 1) errors.push(`${path} est déjà utilisé par d'autres plugs ; choisis un autre nom`);
  const pid = packId(path);
  if (all.some((p) => p.samples && p.samples !== path && packId(p.samples) === pid)) errors.push(`${path} a le même id de pack qu'un autre plug ; choisis un autre nom`);

  const old = ours.length === 1 ? ours[0] : null;
  let plugId: number, version: number;
  if (old) {
    plugId = old.id;
    version = Number(old.version) + 1;
    warnings.push(`mise à jour du plug ${plugId} : si l'ancien son reste, redémarre l'OP-Z`);
  } else {
    const taken = new Set(all.map((p) => p.id));
    let free: number | null = null;
    for (let i = OUR_SAMPLE_PLUG_MIN; i <= OUR_SAMPLE_PLUG_MAX; i++) if (!taken.has(i)) { free = i; break; }
    if (free === null) return { errors: [...errors, 'les 100 ids de plug 61400-61499 sont pris'], warnings, plan: null };
    plugId = free;
    version = 1;
  }
  if (!(version > 0 && version < 128)) errors.push('version hors de 1..127');

  const existing = slotEntries(slots, track).find((p: Doc) => p.slot === slot);
  if (existing && existing.id !== plugId) {
    const owner = all.find((p) => p.id === existing.id);
    if (owner && (Number(owner.flags ?? 0) & 2)) errors.push(`${TRACK_LABELS[track]} ${slot} contient un de tes samples perso : jamais remplacé automatiquement`);
    else if (owner && Number(owner.id) >= 60000 && !isOurSample(owner)) errors.push(`${TRACK_LABELS[track]} ${slot} contient un moteur tiers (zoon) : verrouillé`);
    else if (!opts.replace) errors.push(`${TRACK_LABELS[track]} ${slot} contient le plug ${existing.id} : confirmer le remplacement`);
  }

  const slotMap = assign(slots, track, slot, plugId);
  errors.push(...orphanErrors(plugs, slots, slotMap));

  const plan: SamplePlan = {
    plug: {
      id: plugId, version, name: name.slice(0, 32), engine: enginePath, samples: path, flags: 0,
      trackmask: kind === 'drum' ? 0x000f : 0x00f0, parameter_names: [], presets: [],
    },
    engine: engine ? { path: engine.path, memoryslot: engine.memoryslot, version: engine.version } : null,
    assign: [[track, slot]], slotMap, update: !!old, path, kind,
  };
  return { errors, warnings, plan };
}

/** patch.json : le moteur de TE répété tel quel, et notre plug. Identique à build_samples_patch en Python. */
export function buildSamplesPatch(plan: SamplePlan): Uint8Array {
  const doc = { auto_import: [{ engine: plan.engine, plug: plan.plug, tracks: [] }] };
  return utf8(dumps(doc, { separators: [',', ':'], sortKeys: true }));
}

export function verifySampleInstall(plugs: Doc, slots: Doc, plan: SamplePlan, before: Doc): string[] {
  const problems = orphanedUserSamples(plugs, before, slots)
    .map((p) => `le sample perso ${p.id} (${p.samples}) n'est plus dans un slot`);
  const p = (plugs.plugs ?? []).find((x: Doc) => x.id === plan.plug.id);
  if (!p) problems.push(`plug ${plan.plug.id} absent de plugs.json`);
  else if (p.samples !== plan.plug.samples || p.engine !== plan.plug.engine || p.version !== plan.plug.version) {
    problems.push(`plug ${plan.plug.id} différent de ce qui a été envoyé`);
  }
  const got = assignedTracks(slots, plan.plug.id);
  for (const [t, s] of plan.assign) {
    if (!got.some(([gt, gs]) => gt === t && gs === s)) problems.push(`plug ${plan.plug.id} absent de ${TRACK_LABELS[t]} ${s}`);
  }
  return problems;
}

export type Step = 'backup' | 'pack' | 'probe' | 'assign' | 'verify' | 'done';

export interface InstallResult {
  ok: boolean;
  backupId?: string;
  plugId?: number;
  errors: string[];
}

/**
 * Envoie un .aif OP-1 sur l'OP-Z et l'assigne à track/slot. `confirm` reçoit le plan lisible et doit
 * renvoyer true pour écrire. `onStep` suit la progression.
 */
export async function installSample(
  opz: Opz, data: Uint8Array, name: string, track: number, slot: number,
  opts: {
    replace?: boolean;
    confirm?: (summary: string, warnings: string[]) => boolean | Promise<boolean>;
    onStep?: (s: Step) => void;
  } = {},
): Promise<InstallResult> {
  const step = opts.onStep ?? (() => {});
  step('backup');
  const b = await opz.backup(`samples-${name}`);
  const { errors, warnings, plan } = planSampleInstall(b.plugs, b.slots, data, name, track, slot, opts);
  if (errors.length || !plan) return { ok: false, backupId: b.id, errors };

  const summary = `${plan.update ? 'Mettre à jour' : 'Envoyer'} « ${name} » (${(data.length / 1024).toFixed(0)} Ko) `
    + `dans ${TRACK_LABELS[track]} ${slot}, plug ${plan.plug.id}`;
  if (opts.confirm && !(await opts.confirm(summary, warnings))) return { ok: false, backupId: b.id, errors: ['annulé'] };

  step('pack');
  await opz.push([[plan.path, data]]);
  step('probe');
  const probe = await opz.push([[plan.path, data]]);
  if (!probe.skipped.includes(plan.path)) {
    return {
      ok: false, backupId: b.id,
      errors: ['l\'OP-Z a redemandé le fichier : il ne l\'a pas gardé. Aucun plug installé, rien n\'a changé dans les slots.'],
    };
  }
  step('assign');
  await opz.push([[PATCH, buildSamplesPatch(plan)], [SLOTS, utf8(dumps(plan.slotMap, { separators: [',', ':'] }))]]);
  step('verify');
  const [p2, s2] = (await opz.readSettings()).map((x) => loads(x));
  const problems = verifySampleInstall(p2, s2, plan, b.slots);
  if (problems.length) {
    await opz.restore(b.id, { yes: true });
    return { ok: false, backupId: b.id, errors: [...problems, `carte des slots restaurée depuis le backup ${b.id}`] };
  }
  step('done');
  return { ok: true, backupId: b.id, plugId: plan.plug.id, errors: [] };
}

/** Retire un plug à nous (désassigné d'abord) ; l'OP-Z efface son fichier. Refuse tout autre plug. */
export async function removeOurSample(opz: Opz, plugId: number): Promise<boolean> {
  const plugs = loads((await opz.readSettings())[0]);
  const rec = (plugs.plugs ?? []).find((p: Doc) => p.id === plugId);
  if (!rec || !isOurSample(rec)) return false;
  return opz.remove(plugId, true, { yes: true });
}
