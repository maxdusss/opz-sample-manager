// Sets : la configuration complète des 80 slots, sauvegardée sous un nom, et rechargée en modifications en attente.
//
// Charger un set ne réécrit que ce qui diffère. Un son encore installé est remis en place sans envoi (même pour un
// son d'usine). Un de nos sons qui n'est plus sur l'OP-Z est renvoyé depuis la copie gardée par l'app ; s'il est
// encore là (même nom, même contenu), il est seulement réassigné. Un slot tiers (zoon) n'est jamais changé.

import { type Doc, isOurSample, slotEntries } from '../vendor/opz-core/index.ts';
import { type Change, type SentPacks } from './batch';
import { classify } from '../app/model';

export type SetKind = ReturnType<typeof classify>;

export interface SetSlot {
  track: number;
  slot: number;
  plugId: number;
  kind: SetKind;
  /** Nom affiché (le pack sans « opzk_ », ou le moteur). */
  name: string;
  samples?: string;
  /** Empreinte du pack, pour nos sons envoyés par l'app. */
  crc?: number;
}

export interface SavedSet {
  id: string;
  name: string;
  created: string;
  updated: string;
  slots: SetSlot[];
}

const base = (p: string) => p.split('/').pop()!.replace(/\.(aif|aiff|engine)$/i, '');

/** L'état actuel des 80 slots. */
export function captureSet(plugs: Doc, slots: Doc, sent: SentPacks): SetSlot[] {
  const byId = new Map<number, Doc>((plugs.plugs ?? []).map((p: Doc) => [Number(p.id), p]));
  const out: SetSlot[] = [];
  for (let track = 0; track < 8; track++) {
    for (const e of slotEntries(slots, track)) {
      const plug = byId.get(Number(e.id));
      const samples: string | undefined = plug?.samples || undefined;
      const s: SetSlot = {
        track, slot: Number(e.slot), plugId: Number(e.id), kind: classify(plug),
        name: samples ? base(samples).replace(/^opzk_/, '') : plug?.engine ? base(plug.engine) : `#${e.id}`,
      };
      if (samples) s.samples = samples;
      if (plug && isOurSample(plug) && sent.has(samples!)) s.crc = sent.get(samples!);
      out.push(s);
    }
  }
  return out.sort((a, b) => a.track - b.track || a.slot - b.slot);
}

export interface SetRestore {
  changes: Change[];
  /** Slots du set qu'on ne peut pas remettre : son absent de l'OP-Z et pas de copie. */
  unavailable: SetSlot[];
  /** Slots tiers (zoon) laissés tels quels. */
  locked: number;
  /** Nos sons à renvoyer (absents de l'OP-Z), en octets. */
  sendBytes: number;
  same: number;
}

/**
 * Les modifications qui font passer l'OP-Z au set.
 * `pack(path)` : la copie gardée d'un de nos packs ({ crc, data }), si l'app l'a.
 */
export function planSetRestore(
  plugs: Doc, slots: Doc, set: SetSlot[], pack: (path: string) => { crc: number; data: Uint8Array } | undefined,
): SetRestore {
  const byId = new Map<number, Doc>((plugs.plugs ?? []).map((p: Doc) => [Number(p.id), p]));
  const bySamples = new Map<string, Doc>((plugs.plugs ?? []).filter((p: Doc) => p.samples).map((p: Doc) => [String(p.samples), p]));
  const want = new Map(set.map((s) => [`${s.track}:${s.slot}`, s]));
  const res: SetRestore = { changes: [], unavailable: [], locked: 0, sendBytes: 0, same: 0 };
  const resent = new Set<string>();

  for (let track = 0; track < 8; track++) {
    const now = new Map<number, number>(slotEntries(slots, track).map((e: Doc) => [Number(e.slot), Number(e.id)]));
    for (let slot = 1; slot <= 10; slot++) {
      const cur = now.get(slot);
      const w = want.get(`${track}:${slot}`);
      const curKind = cur === undefined ? null : classify(byId.get(cur));
      if (curKind === 'custom' && cur !== w?.plugId) { res.locked++; continue; }
      if (!w) {
        if (cur === undefined) res.same++;
        else res.changes.push({ kind: 'clear', track, slot });
        continue;
      }
      if (w.kind === 'custom') {
        // Un slot zoon du set : remis seulement si le moteur est encore installé.
        if (cur === w.plugId) res.same++;
        else if (byId.has(w.plugId)) res.changes.push({ kind: 'assign', track, slot, plugId: w.plugId, name: w.name, trusted: true });
        else res.unavailable.push(w);
        continue;
      }
      if (w.kind === 'ours' && w.samples) {
        const installed = bySamples.get(w.samples);
        const copy = pack(w.samples);
        // Le même pack (même chemin) est encore installé : on le réassigne, sauf si on sait qu'il a changé de contenu.
        if (installed && (w.crc === undefined || copy?.crc === w.crc || !copy)) {
          if (cur === Number(installed.id)) res.same++;
          else res.changes.push({ kind: 'assign', track, slot, plugId: Number(installed.id), name: w.name, trusted: true });
          continue;
        }
        if (copy && (w.crc === undefined || copy.crc === w.crc)) {
          res.changes.push({ kind: 'put', track, slot, name: w.name, data: copy.data, notes: ['depuis le set'] });
          if (!resent.has(w.samples)) { resent.add(w.samples); res.sendBytes += copy.data.length; } // envoyé une fois
          continue;
        }
        res.unavailable.push(w);
        continue;
      }
      if (cur === w.plugId) { res.same++; continue; }
      if (byId.has(w.plugId)) res.changes.push({ kind: 'assign', track, slot, plugId: w.plugId, name: w.name, trusted: true });
      else res.unavailable.push(w);
    }
  }
  return res;
}

/** Nos plugs cités par au moins un set : on les garde installés (dans la réserve) au lieu de les effacer. */
export function oursInSets(sets: SavedSet[]): Set<string> {
  const out = new Set<string>();
  for (const s of sets) for (const x of s.slots) if (x.kind === 'ours' && x.samples) out.add(x.samples);
  return out;
}
