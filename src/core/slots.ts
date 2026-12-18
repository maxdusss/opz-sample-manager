// Lecture du dossier samplepacks du disque en content mode.
// Règles observées sur un OP-Z en OS 1.2.45 avec des moteurs zoon installés.

export const TRACKS = [
  '1-kick', '2-snare', '3-perc', '4-fx', '5-bass', '6-lead', '7-arpeggio', '8-chord',
] as const;
export type Track = (typeof TRACKS)[number];
export const isDrumTrack = (t: Track) => TRACKS.indexOf(t) < 4;

/** Budget total de données de samples de l'OP-Z (how_to_import.txt). */
export const SAMPLE_BUDGET_BYTES = 24 * 1024 * 1024;

export type SlotKind =
  | 'empty'        // dossier sans fichier
  | 'user'         // .aif avec données : un sample perso
  | 'reference'    // ~nom.aif de 0 octet : pack déjà stocké dans l'appareil (usine ou doublon)
  | 'engine'       // ~id.engine : moteur de synthèse de TE (ID < 1000)
  | 'custom-engine'// moteur tiers (zoon 629xx, OP-FREE 61xxx), à ne pas écraser sans confirmation
  | 'unknown';

export interface FileEntry {
  /** Chemin relatif à samplepacks/, ex. "1-kick/05/kick.aif". */
  path: string;
  size: number;
}

export interface Slot {
  track: Track;
  index: number; // 1 à 10
  kind: SlotKind;
  file?: FileEntry;
  /** Nom lisible : nom du fichier sans ~ ni extension. */
  name?: string;
  /** Identifiant numérique des moteurs (.engine / .engi). */
  engineId?: number;
  /** Plusieurs fichiers dans le slot : l'OP-Z n'en importera qu'un et rejettera les autres. */
  extraFiles?: FileEntry[];
}

const classify = (f: FileEntry): Pick<Slot, 'kind' | 'name' | 'engineId'> => {
  const base = f.path.split('/').pop()!;
  const tilde = base.startsWith('~');
  const stem = base.replace(/^~/, '').replace(/\.[^.]+$/, '');
  const ext = (base.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase();
  // Le content mode tronque les noms à 12 octets : « ~62909.engine » devient « ~62909.engi ».
  // L'extension ne dit donc rien ; c'est l'ID qui distingue : TE < 1000, OP-FREE 61xxx, zoon 629xx.
  if (ext === 'engine' || ext === 'engi') {
    const id = Number(stem);
    return { kind: id >= 60000 ? 'custom-engine' : 'engine', name: stem, engineId: id };
  }
  if (ext === 'aif' || ext === 'aiff') {
    if (f.size === 0 && tilde) return { kind: 'reference', name: stem };
    if (f.size > 0) return { kind: 'user', name: stem };
  }
  return { kind: 'unknown', name: stem };
};

/** Construit la grille 8 × 10 à partir de la liste des fichiers de samplepacks/. */
export function readSlots(files: FileEntry[]): Slot[] {
  const slots: Slot[] = [];
  for (const track of TRACKS) {
    for (let index = 1; index <= 10; index++) {
      const dir = `${track}/${String(index).padStart(2, '0')}/`;
      const inside = files
        .filter((f) => f.path.startsWith(dir) && !f.path.slice(dir.length).includes('/'))
        .filter((f) => !f.path.split('/').pop()!.startsWith('.'));
      if (inside.length === 0) { slots.push({ track, index, kind: 'empty' }); continue; }
      const main = inside.find((f) => f.size > 0) ?? inside[0]!;
      const slot: Slot = { track, index, file: main, ...classify(main) };
      const extra = inside.filter((f) => f !== main);
      if (extra.length) slot.extraFiles = extra;
      slots.push(slot);
    }
  }
  return slots;
}

/** Octets de samples perso (les références ~ ne comptent pas). */
export const usedSampleBytes = (slots: Slot[]) =>
  slots.filter((s) => s.kind === 'user').reduce((n, s) => n + (s.file?.size ?? 0), 0);

/** Un slot que l'outil ne doit jamais remplacer sans confirmation explicite. */
export const isLocked = (s: Slot) => s.kind === 'custom-engine';
