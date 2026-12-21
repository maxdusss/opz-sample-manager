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
  assign, assignedTracks, crc32, dumps, isOurSample, isUserSample, loads, orphanErrors, orphanedUserSamples,
  slotEntries, utf8,
} from '../vendor/opz-core/index.ts';
import { L } from '../i18n';

export const DRUM_ENGINE = 'engines/sampleplayergain.engine';
export const SYNTH_ENGINE = 'engines/synthsampler.engine';
export const SAMPLES_PATH_MAX = 95;
export const TRACK_LABELS = ['kick', 'snare', 'perc', 'sample', 'bass', 'lead', 'arp', 'chord'];

/** Id de pack de l'OS = crc32 du chemin `samples`. */
export const packId = (path: string): number => (path ? crc32(utf8(path)) >>> 0 : 0);

export function packPath(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) throw new Error(L(`le nom « ${name} » n'a aucun caractère utilisable`, `the name “${name}” has no usable character`));
  const path = `${OUR_SAMPLE_PREFIX}${slug}.aif`;
  if (path.length > SAMPLES_PATH_MAX) throw new Error(L(`${path} dépasse les ${SAMPLES_PATH_MAX} caractères d'un plug`, `${path} is longer than a plug’s ${SAMPLES_PATH_MAX} characters`));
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
  /** Le plug qui occupait le slot, s'il y en avait un autre que le nôtre. */
  replaced: { id: number; kind: 'ours' | 'user' | 'other' } | null;
}

export interface Planned {
  errors: string[];
  warnings: string[];
  plan: SamplePlan | null;
}

/** Plan pour mettre `data` (un .aif OP-1) dans track/slot. Aucune écriture. */
export function planSampleInstall(
  plugs: Doc, slots: Doc, data: Uint8Array, name: string, track: number, slot: number,
  opts: { replace?: boolean; replaceUserSample?: boolean } = {},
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
  if (kind === 'drum' && !drumTrack) errors.push(L(`un kit drum se joue sur kick, snare, perc ou sample, pas sur ${TRACK_LABELS[track]}`, `a drum kit plays on kick, snare, perc or sample, not on ${TRACK_LABELS[track]}`));
  if (kind === 'synth' && (track < 4 || track > 7)) errors.push(L(`un sample synth se joue sur bass, lead, arp ou chord, pas sur ${TRACK_LABELS[track]}`, `a synth sample plays on bass, lead, arp or chord, not on ${TRACK_LABELS[track]}`));
  if (slot < 1 || slot > 10) errors.push(L(`slot ${slot} : 1 à 10`, `slot ${slot}: 1 to 10`));

  const enginePath = kind === 'drum' ? DRUM_ENGINE : SYNTH_ENGINE;
  const engine = (plugs.engines ?? []).find((e: Doc) => e.path === enginePath) ?? null;
  if (!engine) errors.push(L(`${enginePath} n'est pas installé sur cet OP-Z`, `${enginePath} isn’t installed on this OP-Z`));

  const all: Doc[] = plugs.plugs ?? [];
  const users = all.filter((p) => p.samples === path);
  const ours = users.filter(isOurSample);
  if (users.length > ours.length || ours.length > 1) errors.push(L(`${path} est déjà utilisé par d'autres plugs ; choisis un autre nom`, `${path} is already used by other plugs; pick another name`));
  const pid = packId(path);
  if (all.some((p) => p.samples && p.samples !== path && packId(p.samples) === pid)) errors.push(L(`${path} a le même id de pack qu'un autre plug ; choisis un autre nom`, `${path} has the same pack id as another plug; pick another name`));

  const old = ours.length === 1 ? ours[0] : null;
  let plugId: number, version: number;
  if (old) {
    plugId = old.id;
    version = Number(old.version) + 1;
    warnings.push(L(`mise à jour du plug ${plugId} : si l'ancien son reste, redémarre l'OP-Z`, `updating plug ${plugId}: if the old sound stays, restart the OP-Z`));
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
  let replaced: SamplePlan['replaced'] = null;
  if (existing && existing.id !== plugId) {
    const owner = all.find((p) => p.id === existing.id);
    if (owner && isUserSample(owner)) {
      if (!opts.replaceUserSample) errors.push(L(`${TRACK_LABELS[track]} ${slot} contient un de tes samples perso : confirmer qu'il sera supprimé`, `${TRACK_LABELS[track]} ${slot} holds one of your samples: confirm it will be deleted`));
      replaced = { id: owner.id, kind: 'user' };
    } else if (owner && Number(owner.id) >= 60000 && !isOurSample(owner)) {
      errors.push(L(`${TRACK_LABELS[track]} ${slot} contient un moteur tiers (zoon) : verrouillé, il se gère depuis zoon`, `${TRACK_LABELS[track]} ${slot} holds a third-party engine (zoon): locked, it’s managed from zoon`));
    } else {
      if (!opts.replace) errors.push(`${TRACK_LABELS[track]} ${slot} contient le plug ${existing.id} : confirmer le remplacement`);
      replaced = { id: Number(existing.id), kind: owner && isOurSample(owner) ? 'ours' : 'other' };
    }
  }

  const slotMap = assign(slots, track, slot, plugId);
  // Le sample perso qu'on remplace exprès perd son slot : c'est voulu (l'OP-Z l'effacera au prochain content mode).
  const allowed = replaced?.kind === 'user' && opts.replaceUserSample ? replaced.id : null;
  errors.push(...orphanedUserSamples(plugs, slots, slotMap).filter((p: Doc) => p.id !== allowed)
    .map((p: Doc) => `le sample perso ${p.id} (${p.samples}) perdrait son slot`));
  void orphanErrors;

  const plan: SamplePlan = {
    plug: {
      id: plugId, version, name: name.slice(0, 32), engine: enginePath, samples: path, flags: 0,
      trackmask: kind === 'drum' ? 0x000f : 0x00f0, parameter_names: [], presets: [],
    },
    engine: engine ? { path: engine.path, memoryslot: engine.memoryslot, version: engine.version } : null,
    assign: [[track, slot]], slotMap, update: !!old, path, kind, replaced,
  };
  return { errors, warnings, plan };
}

/** patch.json : le moteur de TE répété tel quel, et notre plug. Identique à build_samples_patch en Python. */
export function buildSamplesPatch(plan: SamplePlan): Uint8Array {
  const doc = { auto_import: [{ engine: plan.engine, plug: plan.plug, tracks: [] }] };
  return utf8(dumps(doc, { separators: [',', ':'], sortKeys: true }));
}

export function verifySampleInstall(plugs: Doc, slots: Doc, plan: SamplePlan, before: Doc): string[] {
  const allowed = plan.replaced?.kind === 'user' ? plan.replaced.id : null;
  const problems = orphanedUserSamples(plugs, before, slots).filter((p: Doc) => p.id !== allowed)
    .map((p) => `le sample perso ${p.id} (${p.samples}) n'est plus dans un slot`);
  const p = (plugs.plugs ?? []).find((x: Doc) => x.id === plan.plug.id);
  if (!p) problems.push(L(`plug ${plan.plug.id} absent de plugs.json`, `plug ${plan.plug.id} missing from plugs.json`));
  else if (p.samples !== plan.plug.samples || p.engine !== plan.plug.engine || p.version !== plan.plug.version) {
    problems.push(L(`plug ${plan.plug.id} différent de ce qui a été envoyé`, `plug ${plan.plug.id} differs from what was sent`));
  }
  const got = assignedTracks(slots, plan.plug.id);
  for (const [t, s] of plan.assign) {
    if (!got.some(([gt, gs]) => gt === t && gs === s)) problems.push(L(`plug ${plan.plug.id} absent de ${TRACK_LABELS[t]} ${s}`, `plug ${plan.plug.id} missing from ${TRACK_LABELS[t]} ${s}`));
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
    replaceUserSample?: boolean;
    confirm?: (summary: string, warnings: string[]) => boolean | Promise<boolean>;
    onStep?: (s: Step) => void;
  } = {},
): Promise<InstallResult> {
  const step = opts.onStep ?? (() => {});
  step('backup');
  const b = await opz.backup(`samples-${name}`);
  const { errors, warnings, plan } = planSampleInstall(b.plugs, b.slots, data, name, track, slot, opts);
  if (errors.length || !plan) return { ok: false, backupId: b.id, errors };

  const summary = L(`${plan.update ? 'Mettre à jour' : 'Envoyer'} « ${name} » (${(data.length / 1024).toFixed(0)} Ko) `
    + `dans ${TRACK_LABELS[track]} ${slot}, plug ${plan.plug.id}`,
  `${plan.update ? 'Update' : 'Send'} “${name}” (${(data.length / 1024).toFixed(0)} KB) to ${TRACK_LABELS[track]} ${slot}, plug ${plan.plug.id}`);
  if (opts.confirm && !(await opts.confirm(summary, warnings))) return { ok: false, backupId: b.id, errors: [L('annulé', 'cancelled')] };

  step('pack');
  await opz.push([[plan.path, data]]);
  step('probe');
  const probe = await opz.push([[plan.path, data]]);
  if (!probe.skipped.includes(plan.path)) {
    return {
      ok: false, backupId: b.id,
      errors: [L('l’OP-Z a redemandé le fichier : il ne l’a pas gardé. Aucun plug installé, rien n’a changé dans les slots.', 'the OP-Z asked for the file again: it didn’t keep it. No plug installed, nothing changed in the slots.')],
    };
  }
  step('assign');
  await opz.push([[PATCH, buildSamplesPatch(plan)], [SLOTS, utf8(dumps(plan.slotMap, { separators: [',', ':'] }))]]);
  step('verify');
  const [p2, s2] = (await opz.readSettings()).map((x) => loads(x));
  const problems = verifySampleInstall(p2, s2, plan, b.slots);
  if (problems.length) {
    await opz.restore(b.id, { yes: true });
    return { ok: false, backupId: b.id, errors: [...problems, L(`carte des slots restaurée depuis le backup ${b.id}`, `slot map restored from backup ${b.id}`)] };
  }
  // Un de nos anciens packs remplacé par un autre nom : plus dans aucun slot, on le retire (l'OP-Z efface son fichier).
  if (plan.replaced?.kind === 'ours' && plan.replaced.id !== plan.plug.id && !assignedTracks(s2, plan.replaced.id).length) {
    await opz.remove(plan.replaced.id, true, { yes: true });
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

export interface ClearResult {
  ok: boolean;
  /** Backup pris avant : « annuler » remet la carte des slots telle quelle (sauf pour nos packs, effacés). */
  backupId?: string;
  undoable: boolean;
  errors: string[];
}

/**
 * Vide un slot. Son d'usine ou moteur TE : il reste installé, seul le slot change. Sample perso : il perd son slot,
 * l'OP-Z efface son fichier au prochain content mode (annulable d'ici là). Notre pack : retiré, fichier effacé.
 * Moteur tiers (zoon) : refusé.
 */
export async function clearSlot(
  opz: Opz, track: number, slot: number,
  opts: { confirm?: (summary: string) => boolean | Promise<boolean> } = {},
): Promise<ClearResult> {
  const b = await opz.backup(`clear-${TRACK_LABELS[track]}-${slot}`);
  const entry = slotEntries(b.slots, track).find((p: Doc) => p.slot === slot);
  if (!entry) return { ok: true, backupId: b.id, undoable: false, errors: [] };
  const plug = (b.plugs.plugs ?? []).find((p: Doc) => p.id === entry.id);
  if (plug && Number(plug.id) >= 60000 && !isOurSample(plug) && !plug.samples) {
    return { ok: false, undoable: false, errors: [L('moteur tiers (zoon) : verrouillé, il se gère depuis zoon', 'third-party engine (zoon): locked, it’s managed from zoon')] };
  }
  const ours = !!plug && isOurSample(plug);
  const user = !!plug && isUserSample(plug);
  const what = ours ? L('Retirer ce son envoyé par l’app : son fichier est effacé tout de suite.', 'Remove this sound sent by the app: its file is erased right away.')
    : user ? L('Supprimer ce sample perso : le slot se vide maintenant et l’OP-Z effacera le fichier au prochain content mode. Annulable jusque-là.', 'Delete this sample of yours: the slot empties now and the OP-Z will erase the file at the next content mode. Can be undone until then.')
      : L('Vider ce slot : le son reste installé sur l’OP-Z et pourra être remis.', 'Clear this slot: the sound stays installed on the OP-Z and can be put back.');
  if (opts.confirm && !(await opts.confirm(`${TRACK_LABELS[track]} ${slot} — ${what}`))) {
    return { ok: false, backupId: b.id, undoable: false, errors: [L('annulé', 'cancelled')] };
  }

  const after = clone(b.slots);
  const tr = (after.tracks ?? []).find((t: Doc) => t.index === track);
  tr.packs = tr.packs.filter((p: Doc) => p.slot !== slot);
  const others = orphanedUserSamples(b.plugs, b.slots, after).filter((p: Doc) => p.id !== entry.id);
  if (others.length) return { ok: false, undoable: false, errors: others.map((p: Doc) => `le sample perso ${p.id} perdrait son slot`) };

  await opz.push([[SLOTS, utf8(dumps(after, { separators: [',', ':'] }))]]);
  const s2 = loads((await opz.readSettings())[1]);
  if (slotEntries(s2, track).some((p: Doc) => p.slot === slot)) {
    await opz.restore(b.id, { yes: true });
    return { ok: false, backupId: b.id, undoable: false, errors: [L('le slot est encore occupé à la relecture : carte des slots restaurée', 'the slot is still taken at read-back: slot map restored')] };
  }
  if (ours && !assignedTracks(s2, entry.id).length) await opz.remove(entry.id, true, { yes: true });
  return { ok: true, backupId: b.id, undoable: !ours, errors: [] };
}

const clone = (d: Doc): Doc => JSON.parse(JSON.stringify(d));
