// Modifications en attente, envoyées d'un coup (« push to OP-Z »).
//
// Chaque son passe par les étapes prouvées sur l'OP-Z : envoi du pack, renvoi identique (l'OP-Z doit le sauter :
// preuve qu'il l'a gardé), puis patch.json qui le déclare. La carte des slots n'est écrite qu'une fois, à la fin,
// avec tout ce qui a réussi. Un son qui échoue ne bloque pas les autres : son slot reste comme avant.
// Puis relecture ; si elle diffère, la carte des slots revient comme avant le push.

import {
  type Doc, type Opz, PATCH, SLOTS, assign, assignedTracks, crc32, dumps, isOurSample, isUserSample, loads, orphanedUserSamples,
  slotEntries, utf8,
} from '../vendor/opz-core/index.ts';
import {
  type SamplePlan, TRACK_LABELS, buildSamplesPatch, packPath, planSampleInstall, verifySampleInstall,
} from './samples';
import { L } from '../i18n';

/** Le message d'un push annulé par l'utilisateur, dans la langue choisie : l'app le reconnaît pour ne rien afficher. */
export const CANCELLED = () => L('annulé', 'cancelled');


export type Change =
  | { kind: 'put'; track: number; slot: number; data: Uint8Array; name: string; notes?: string[] }
  | { kind: 'clear'; track: number; slot: number }
  /** Remettre dans un slot un son déjà installé (la réserve) : rien à envoyer. */
  | { kind: 'assign'; track: number; slot: number; plugId: number; name: string; trusted?: boolean };

export const changeKey = (c: { track: number; slot: number }) => `${c.track}:${c.slot}`;

/** Empreinte des sons envoyés par l'app : chemin du pack → crc32 du fichier. L'OP-Z ne permet pas de relire un
 *  sample ; c'est ce qui dit qu'un son du même nom est le même. */
export type SentPacks = Map<string, number>;

export const packCrc = (data: Uint8Array) => crc32(data) >>> 0;

export interface PlannedChange {
  change: Change;
  /** Même nom et même contenu qu'un son déjà sur l'OP-Z : on l'assigne à ce slot aussi, rien à envoyer. */
  reuse?: number;
  /** Nom réellement utilisé (rendu unique si un autre son porte déjà ce nom). */
  name?: string;
  plan?: SamplePlan;
  /** Ce que le slot contenait. */
  before: { id: number; kind: 'ours' | 'user' | 'other' } | null;
  errors: string[];
  warnings: string[];
}

export interface BatchPlan {
  items: PlannedChange[];
  slotMap: Doc;
  /** Samples perso qui perdent leur slot exprès (remplacés ou supprimés). */
  userLosses: number[];
  /** Nos plugs qui ne seront plus dans aucun slot : retirés après le push (l'OP-Z efface leur fichier). */
  oursToRemove: number[];
}

const clone = (d: Doc): Doc => JSON.parse(JSON.stringify(d));

function ownerKind(plugs: Doc, id: number): 'ours' | 'user' | 'other' | 'locked' {
  const p = (plugs.plugs ?? []).find((x: Doc) => x.id === id);
  if (p && isOurSample(p)) return 'ours';
  if (p && isUserSample(p)) return 'user';
  if (p && Number(p.id) >= 60000 && !p.samples) return 'locked';
  return 'other';
}

/** Un nom dont le pack ne sert à aucun autre slot que celui-ci (sinon on lui ajoute « -2 », « -3 »…).
 *  Seulement pour un son différent : un son identique est réutilisé avant d'en arriver là. */
function uniqueName(name: string, plugs: Doc, slots: Doc, track: number, slot: number, taken: Set<string>): string {
  const ok = (n: string) => {
    let path: string;
    try { path = packPath(n); } catch { return true; } // le plan donnera l'erreur
    if (taken.has(path)) return false;
    const owner = (plugs.plugs ?? []).find((p: Doc) => p.samples === path);
    if (!owner) return true;
    const where = assignedTracks(slots, owner.id);
    // Même nom, même slot, seul endroit où il joue : c'est une mise à jour voulue.
    return where.length === 1 && where[0]![0] === track && where[0]![1] === slot;
  };
  if (ok(name)) return name;
  for (let i = 2; i < 100; i++) {
    const n = `${name.slice(0, 28)}-${i}`;
    if (ok(n)) return n;
  }
  return name;
}

/** Planifie toutes les modifications ensemble, sans rien écrire. */
export function planBatch(plugs: Doc, slots: Doc, changes: Change[], sent: SentPacks = new Map()): BatchPlan {
  let working = clone(slots);
  const workingPlugs = clone(plugs);
  const items: PlannedChange[] = [];
  const userLosses = new Set<number>();
  const candidates = new Set<number>();
  const taken = new Set<string>();
  /** Sons déjà planifiés dans ce push : chemin → crc et plug, pour ne pas envoyer deux fois le même. */
  const planned = new Map<string, { crc: number; id: number }>();
  const sorted = [...changes].sort((a, b) => a.track - b.track || a.slot - b.slot);

  for (const change of sorted) {
    const { track, slot } = change;
    const entry = slotEntries(working, track).find((p: Doc) => p.slot === slot);
    const kind = entry ? ownerKind(plugs, Number(entry.id)) : null;
    const before = entry && kind !== 'locked' ? { id: Number(entry.id), kind: kind as 'ours' | 'user' | 'other' } : null;
    const item: PlannedChange = { change, before, errors: [], warnings: [] };
    items.push(item);
    if (kind === 'locked') { item.errors.push(L(`${TRACK_LABELS[track]} ${slot} : moteur tiers (zoon), verrouillé`, `${TRACK_LABELS[track]} ${slot}: third-party engine (zoon), locked`)); continue; }

    if (change.kind === 'assign') {
      const plug = (plugs.plugs ?? []).find((p: Doc) => Number(p.id) === change.plugId);
      const engine = String(plug?.engine ?? '');
      item.name = change.name;
      if (!plug) { item.errors.push(L(`le son ${change.plugId} n’est plus installé`, `sound ${change.plugId} is no longer installed`)); continue; }
      // « trusted » : le son était à cette place dans un set sauvegardé depuis l'OP-Z, la piste lui convient.
      if (!change.trusted && !plug.samples) { item.errors.push(L(`le son ${change.plugId} n’a pas de fichier de son`, `sound ${change.plugId} has no sound file`)); continue; }
      if (!change.trusted && (engine.includes('synthsampler') ? track < 4 || track > 7 : track > 3)) {
        item.errors.push(L(`« ${change.name} » ne se joue pas sur ${TRACK_LABELS[track]}`, `“${change.name}” doesn’t play on ${TRACK_LABELS[track]}`));
        continue;
      }
      if (Number(entry?.id) === change.plugId) { item.warnings.push(L('déjà dans ce slot', 'already in this slot')); item.reuse = change.plugId; continue; }
      working = assign(working, track, slot, change.plugId);
      item.reuse = change.plugId;
    } else if (change.kind === 'clear') {
      if (!entry) { item.warnings.push(L('déjà vide', 'already empty')); continue; }
      const next = clone(working);
      const tr = (next.tracks ?? []).find((t: Doc) => t.index === track);
      tr.packs = tr.packs.filter((p: Doc) => p.slot !== slot);
      working = next;
    } else {
      // Le même son (même nom, même contenu) déjà sur l'OP-Z ou déjà prévu dans ce push : on l'assigne, sans renvoi.
      let path: string | null = null;
      try { path = packPath(change.name); } catch { /* le plan donnera l'erreur */ }
      const crc = packCrc(change.data);
      const existing = path ? (workingPlugs.plugs ?? []).find((p: Doc) => p.samples === path && isOurSample(p)) : null;
      const same = path && planned.get(path)?.crc === crc ? planned.get(path)!.id
        : existing && sent.get(path!) === crc ? Number(existing.id) : null;
      if (same !== null) {
        if (Number(entry?.id) === same) { item.warnings.push(L('déjà dans ce slot', 'already in this slot')); item.reuse = same; item.name = change.name; continue; }
        working = assign(working, track, slot, same);
        item.reuse = same;
        item.name = change.name;
        item.warnings.push(L('même son que celui déjà sur l’OP-Z : assigné ici aussi, rien à envoyer', 'same sound as the one already on the OP-Z: assigned here too, nothing to send'));
        if (before?.kind === 'user') userLosses.add(before.id);
        if (before?.kind === 'ours' && before.id !== same) candidates.add(before.id);
        continue;
      }
      const name = uniqueName(change.name, workingPlugs, working, track, slot, taken);
      item.name = name;
      if (name !== change.name) item.warnings.push(L(`renommé « ${name} » : un autre son porte déjà ce nom`, `renamed “${name}”: another sound already has this name`));
      const r = planSampleInstall(workingPlugs, working, change.data, name, track, slot, { replace: true, replaceUserSample: true });
      item.errors.push(...r.errors);
      item.warnings.push(...r.warnings);
      if (!r.plan || r.errors.length) continue;
      item.plan = r.plan;
      taken.add(r.plan.path);
      planned.set(r.plan.path, { crc, id: Number(r.plan.plug.id) });
      working = r.plan.slotMap;
      const list: Doc[] = workingPlugs.plugs ?? (workingPlugs.plugs = []);
      const at = list.findIndex((p) => p.id === r.plan!.plug.id);
      if (at >= 0) list[at] = r.plan.plug; else list.push(r.plan.plug);
    }
    if (before?.kind === 'user') userLosses.add(before.id);
    if (before?.kind === 'ours' && before.id !== item.plan?.plug.id) candidates.add(before.id);
  }

  // Un sample perso ne perd son slot que s'il était dans un slot qu'on a explicitement changé.
  for (const p of orphanedUserSamples(plugs, slots, working)) {
    if (!userLosses.has(p.id)) items.push({ change: { kind: 'clear', track: -1, slot: -1 }, before: null, errors: [`le sample perso ${p.id} perdrait son slot`], warnings: [] });
  }
  const oursToRemove = [...candidates].filter((id) => !assignedTracks(working, id).length);
  return { items, slotMap: working, userLosses: [...userLosses].filter((id) => !assignedTracks(working, id).length), oursToRemove };
}

export type BatchStep =
  | { phase: 'backup' }
  | { phase: 'send'; index: number; total: number; name: string; bytes: number }
  | { phase: 'slots' }
  | { phase: 'verify' }
  | { phase: 'cleanup' }
  | { phase: 'done' };

export interface BatchResult {
  ok: boolean;
  backupId?: string;
  applied: string[];
  failed: Array<{ key: string; error: string }>;
  errors: string[];
  restored: boolean;
}

/**
 * Applique les modifications. `confirm` reçoit le plan (rien n'est écrit avant son accord).
 * `onStep` suit la progression.
 */
export async function pushBatch(
  opz: Opz, changes: Change[],
  opts: {
    confirm?: (plan: BatchPlan) => boolean | Promise<boolean>;
    onStep?: (s: BatchStep) => void;
    /** Empreintes des sons déjà envoyés ; complétées avec ceux de ce push. */
    sent?: SentPacks;
    /** Nos packs à garder installés même hors slot (cités par un set) : ils restent dans la réserve. */
    keep?: Set<string>;
    /** Appelé pour chaque pack arrivé sur l'OP-Z (pour en garder une copie). */
    onLanded?: (path: string, crc: number, data: Uint8Array) => void;
  } = {},
): Promise<BatchResult> {
  const sent = opts.sent ?? new Map<string, number>();
  const step = opts.onStep ?? (() => {});
  const res: BatchResult = { ok: false, applied: [], failed: [], errors: [], restored: false };
  step({ phase: 'backup' });
  const b = await opz.backup('push');
  res.backupId = b.id;
  const plan = planBatch(b.plugs, b.slots, changes, sent);

  const blocking = plan.items.filter((i) => i.change.track < 0);
  if (blocking.length) { res.errors.push(...blocking.flatMap((i) => i.errors)); return res; }
  for (const i of plan.items) if (i.errors.length) res.failed.push({ key: changeKey(i.change), error: i.errors.join(' ; ') });
  const ready = plan.items.filter((i) => !i.errors.length);
  if (!ready.length) { res.errors.push(L('rien à envoyer', 'nothing to send')); return res; }
  if (opts.confirm && !(await opts.confirm(plan))) { res.errors.push(CANCELLED()); return res; }

  // 1. Les sons, un par un (étapes prouvées), sans toucher aux slots.
  const puts = ready.filter((i) => i.plan);
  const landed = new Set<PlannedChange>();
  for (const [n, item] of puts.entries()) {
    const p = item.plan!;
    const data = (item.change as Extract<Change, { kind: 'put' }>).data;
    step({ phase: 'send', index: n + 1, total: puts.length, name: item.name!, bytes: data.length });
    try {
      await opz.push([[p.path, data]]);
      const probe = await opz.push([[p.path, data]]);
      if (!probe.skipped.includes(p.path)) throw new Error(L('l’OP-Z ne l’a pas gardé (il l’a redemandé)', 'the OP-Z didn’t keep it (it asked for it again)'));
      await opz.push([[PATCH, buildSamplesPatch(p)]]);
      landed.add(item);
      sent.set(p.path, packCrc(data));
      opts.onLanded?.(p.path, packCrc(data), data);
    } catch (e) {
      res.failed.push({ key: changeKey(item.change), error: (e as Error).message });
    }
  }

  // 2. La carte des slots, une fois : la carte de départ + ce qui a réussi.
  // Un son réutilisé dont l'original prévu dans ce push a échoué : il échoue aussi.
  const failedPaths = new Set(puts.filter((i) => !landed.has(i)).map((i) => i.plan!.path));
  const kept = ready.filter((i) => {
    if (i.change.kind === 'clear' || i.change.kind === 'assign' || landed.has(i)) return true;
    if (i.reuse === undefined) return false;
    let path = '';
    try { path = packPath(i.name!); } catch { /* */ }
    if (failedPaths.has(path)) { res.failed.push({ key: changeKey(i.change), error: L('le son à réutiliser n’a pas pu être envoyé', 'the sound to reuse couldn’t be sent') }); return false; }
    return true;
  });
  const keptPlan = planBatch(b.plugs, b.slots, kept.map((i) => (i.change.kind === 'put' ? { ...i.change, name: i.name! } : i.change)), sent);
  step({ phase: 'slots' });
  await opz.push([[SLOTS, utf8(dumps(keptPlan.slotMap, { separators: [',', ':'] }))]]);

  // 3. Relecture.
  step({ phase: 'verify' });
  const [p2, s2] = (await opz.readSettings()).map((x) => loads(x));
  const problems: string[] = [];
  for (const item of keptPlan.items) {
    if (item.plan) problems.push(...verifySampleInstall(p2, s2, item.plan, b.slots).filter((x) => !/sample perso/.test(x)));
    else if (item.reuse !== undefined && !assignedTracks(s2, item.reuse).some(([t, sl]) => t === item.change.track && sl === item.change.slot)) {
      problems.push(L(`${TRACK_LABELS[item.change.track]} ${item.change.slot} : le son ${item.reuse} n’y est pas`, `${TRACK_LABELS[item.change.track]} ${item.change.slot}: sound ${item.reuse} isn’t there`));
    }
    else if (item.change.kind === 'clear' && slotEntries(s2, item.change.track).some((p: Doc) => p.slot === item.change.slot)) {
      problems.push(L(`${TRACK_LABELS[item.change.track]} ${item.change.slot} est encore occupé`, `${TRACK_LABELS[item.change.track]} ${item.change.slot} is still taken`));
    }
  }
  for (const p of orphanedUserSamples(b.plugs, b.slots, s2)) if (!keptPlan.userLosses.includes(p.id)) problems.push(L(`le sample perso ${p.id} n’est plus dans un slot`, `your sample ${p.id} is no longer in a slot`));
  if (problems.length) {
    await opz.restore(b.id, { yes: true });
    res.restored = true;
    res.errors.push(...problems, L('relecture différente : la carte des slots est revenue comme avant le push', 'read-back differs: the slot map went back to how it was before the push'));
    return res;
  }

  // 4. Nos anciens sons qui ne jouent plus nulle part : retirés (leur fichier est effacé).
  step({ phase: 'cleanup' });
  const keepIds = new Set((p2.plugs ?? []).filter((p: Doc) => opts.keep?.has(String(p.samples))).map((p: Doc) => Number(p.id)));
  for (const id of keptPlan.oursToRemove.filter((x) => !keepIds.has(x))) {
    try { await opz.remove(id, true, { yes: true }); } catch (e) { res.errors.push(L(`plug ${id} non retiré : ${(e as Error).message}`, `plug ${id} not removed: ${(e as Error).message}`)); }
  }
  res.applied = kept.map((i) => changeKey(i.change));
  res.ok = res.failed.length === 0 && res.errors.length === 0;
  step({ phase: 'done' });
  return res;
}
