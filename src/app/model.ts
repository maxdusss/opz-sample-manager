// État lu en direct (plugs.json + slotConfiguration.json) → grille de slots pour l'interface.
import { type Doc, isOurSample, slotEntries } from '../vendor/opz-core/index.ts';
import { L } from '../i18n';

export const TRACKS = [
  { index: 0, label: 'kick', group: 'drums' }, { index: 1, label: 'snare', group: 'drums' },
  { index: 2, label: 'perc', group: 'drums' }, { index: 3, label: 'sample', group: 'drums' },
  { index: 4, label: 'bass', group: 'synths' }, { index: 5, label: 'lead', group: 'synths' },
  { index: 6, label: 'arp', group: 'synths' }, { index: 7, label: 'chord', group: 'synths' },
] as const;

export type Kind = 'empty' | 'user' | 'ours' | 'factory' | 'te' | 'custom' | 'unknown';

/** Lu à chaque affichage : suit la langue choisie. */
export const KIND_LABEL: Record<Kind, string> = {
  get empty() { return L('vide', 'empty'); },
  get user() { return L('perso', 'yours'); },
  get ours() { return L('envoyé ici', 'sent from here'); },
  get factory() { return L('usine', 'factory'); },
  get te() { return L('moteur TE', 'TE engine'); },
  get custom() { return L('moteur tiers', 'third-party engine'); },
  unknown: '?',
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
      writable: kind !== 'custom', locked: kind === 'custom',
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

export interface ReserveItem { plugId: number; name: string; kind: Kind; group: 'drums' | 'synths'; samples: string }

/**
 * La réserve : les sons installés (avec un fichier de son) qui ne sont dans aucun slot. Les moteurs sans fichier
 * (TE, zoon) n'y sont pas : on ne sait pas sur quelles pistes ils peuvent aller.
 */
export function reserve(plugs: Doc, slots: Doc): ReserveItem[] {
  const used = new Set<number>();
  for (const t of slots.tracks ?? []) for (const p of t.packs ?? []) used.add(Number(p.id));
  return (plugs.plugs ?? [])
    .filter((p: Doc) => p.samples && !used.has(Number(p.id)))
    .map((p: Doc) => {
      const engine = String(p.engine ?? '');
      const group = engine.includes('synthsampler') ? 'synths' : engine.includes('sampleplayer') ? 'drums' : null;
      return group && { plugId: Number(p.id), name: base(p.samples).replace(/^opzk_/, ''), kind: classify(p), group, samples: p.samples };
    })
    .filter((x: ReserveItem | null): x is ReserveItem => !!x)
    .sort((a: ReserveItem, b: ReserveItem) => a.name.localeCompare(b.name, 'fr', { numeric: true }));
}
