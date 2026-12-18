// État lu en direct (plugs.json + slotConfiguration.json) → grille de slots pour l'interface.
import { type Doc, isOurSample, slotEntries } from '../vendor/opz-core/index.ts';

export const TRACKS = [
  { index: 0, label: 'kick', group: 'drums' }, { index: 1, label: 'snare', group: 'drums' },
  { index: 2, label: 'perc', group: 'drums' }, { index: 3, label: 'sample', group: 'drums' },
  { index: 4, label: 'bass', group: 'synths' }, { index: 5, label: 'lead', group: 'synths' },
  { index: 6, label: 'arp', group: 'synths' }, { index: 7, label: 'chord', group: 'synths' },
] as const;

export type Kind = 'empty' | 'user' | 'ours' | 'factory' | 'te' | 'custom' | 'unknown';

export const KIND_LABEL: Record<Kind, string> = {
  empty: 'vide', user: 'perso', ours: 'envoyé ici', factory: 'usine', te: 'moteur TE', custom: 'moteur tiers', unknown: '?',
};

export interface SlotView {
  track: number;
  slot: number;
  kind: Kind;
  name: string;
  plugId?: number;
  samples?: string;
  engine?: string;
  /** Peut recevoir un envoi : vide, ou un de nos plugs (remplacement). */
  writable: boolean;
  /** Ce slot ne doit jamais être remplacé automatiquement. */
  locked: boolean;
}

const base = (p: string) => p.split('/').pop()!.replace(/\.(aif|aiff|engine)$/i, '');

export function classify(plug: Doc | undefined): Kind {
  if (!plug) return 'unknown';
  const id = Number(plug.id);
  if (plug.samples) {
    if (Number(plug.flags ?? 0) & 2) return 'user';
    if (isOurSample(plug)) return 'ours';
    return id < 60000 ? 'factory' : 'unknown';
  }
  return id < 60000 ? 'te' : 'custom';
}

export function slotGrid(plugs: Doc, slots: Doc, track: number): SlotView[] {
  const byId = new Map<number, Doc>((plugs.plugs ?? []).map((p: Doc) => [Number(p.id), p]));
  const entries = slotEntries(slots, track);
  return Array.from({ length: 10 }, (_, i) => {
    const slot = i + 1;
    const e = entries.find((x: Doc) => x.slot === slot);
    if (!e) return { track, slot, kind: 'empty', name: '—', writable: true, locked: false };
    const plug = byId.get(Number(e.id));
    const kind = classify(plug);
    const name = plug?.samples ? base(plug.samples).replace(/^opzk_/, '') : plug?.engine ? base(plug.engine) : `#${e.id}`;
    return {
      track, slot, kind, name, plugId: Number(e.id), samples: plug?.samples, engine: plug?.engine,
      writable: kind === 'ours', locked: kind === 'user' || kind === 'custom',
    };
  });
}

/** Nos packs et les samples perso en direct : utile pour l'espace utilisé (taille inconnue sans content mode). */
export function counts(plugs: Doc) {
  const all: Doc[] = plugs.plugs ?? [];
  return {
    user: all.filter((p) => classify(p) === 'user').length,
    ours: all.filter((p) => classify(p) === 'ours').length,
    plugs: all.length,
  };
}
