// Ce qu'un plug joue, pour l'écran : son nom et les noms de ses molettes P1 et P2.
//
// Ordre : le catalogue des moteurs tiers (zoon, zoon community, opz-synths : `engines.json`, refait par
// `scripts/engines-catalog.mjs`) par id de plug, puis par le nom du fichier du moteur dans `plugs.json` ; ensuite les
// `parameter_names` que l'installateur a pu laisser dans `plugs.json` (un moteur tiers hors catalogue) ; sinon le nom
// du fichier (pack de samples ou moteur de TE) et P1, P2.
import catalog from './engines.json';

export interface EngineInfo {
  id: number;
  name: string;
  kind: string | null;
  summary: string | null;
  source: string;
  labels: [string, string] | null;
  p1Bipolar: boolean;
  p2Bipolar: boolean;
  /** Pour les moteurs d'opz-synths : leurs presets (presets.json) et les pistes où ils vont. */
  trackmask?: number;
  presets?: { slot: number; index: number; name: string; default_octave: number; values: number[] }[];
}

export const ENGINES: readonly EngineInfo[] = catalog as EngineInfo[];

export interface PlugView {
  /** Le nom à afficher : « mini », « otoh », « TeKicks », « #62880 ». */
  name: string;
  /** D'où vient le moteur : « zoon », « zoon community », « opz-synths », null pour TE ou un sample. */
  source: string | null;
  summary: string | null;
  /** Les noms de P1 et P2. */
  labels: [string, string];
  /** La molette a un repère au centre (valeur affichée de -128 à +127). */
  p1Bipolar: boolean;
  p2Bipolar: boolean;
  /** Les noms viennent du moteur (et pas les P1, P2 génériques). */
  custom: boolean;
}

const GENERIC: [string, string] = ['P1', 'P2'];
const stem = (p: string) => p.split('/').pop()!.replace(/\.(aif|aiff|engine|engi)$/i, '').replace(/^opzk_/, '').replace(/^~/, '');

/** Le plug `id` de l'OP-Z, avec `plugs` (settings/plugs.json) quand on l'a. */
export function describePlug(id: number, plugs?: { plugs?: any[] } | null, engines: readonly EngineInfo[] = ENGINES): PlugView {
  if (!id) return { name: '—', source: null, summary: null, labels: GENERIC, p1Bipolar: false, p2Bipolar: false, custom: false };
  const device = plugs?.plugs?.find((p) => Number(p.id) === id);
  const file = device?.engine ? stem(String(device.engine)) : null;
  const known = engines.find((e) => e.id === id) ?? (file ? engines.find((e) => e.name.toLowerCase() === file.toLowerCase()) : undefined);
  if (known) {
    return {
      name: known.name, source: known.source, summary: known.summary, labels: known.labels ?? GENERIC,
      p1Bipolar: known.p1Bipolar, p2Bipolar: known.p2Bipolar, custom: !!known.labels,
    };
  }
  const flags = Number(device?.flags ?? 0);
  const names = device?.parameter_names;
  const labels: [string, string] | null = Array.isArray(names) && names.length === 2 && names.every((n) => typeof n === 'string' && n)
    ? [names[0], names[1]] : null;
  const name = device?.samples ? stem(String(device.samples)) : device?.name ? String(device.name) : file ?? `#${id}`;
  return {
    name, source: null, summary: null, labels: labels ?? GENERIC,
    p1Bipolar: (flags & 0x08) !== 0, p2Bipolar: (flags & 0x10) !== 0, custom: !!labels,
  };
}

/** La valeur d'une molette telle qu'on l'affiche : 0-255, ou -128 à +127 sur une molette à repère au centre. */
export const knobDisplay = (v: number, bipolar: boolean) => (bipolar ? (v - 128 > 0 ? `+${v - 128}` : `${v - 128}`) : `${v}`);
