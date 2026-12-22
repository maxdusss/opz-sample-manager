// Piano roll d'une piste de l'OP-Z : les notes du pattern en cours, en hauteur et en durée, modifiables.
// Unités de l'OP-Z (research/patterns.md §2) : 16 pas ; durée en 6 200es de pas ; micro-décalage de −12 à +11 tics
// (24 par pas) ; au plus 2, 4 ou 8 notes par pas selon la piste ; les pistes de batterie jouent les touches 53 à 76.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { L } from '../i18n';
import { project as proj } from '../vendor/opz-core/index.ts';

export interface RollNote { s: number; note: number; velocity: number; duration: number; micro: number; age?: number }

interface Props {
  project: proj.Project;
  pat: number;
  track: number;
  stepCount: number;
  /** Position de lecture en pas (fractionnaire), ou null à l'arrêt. */
  playPos: number | null;
  editable: boolean;
  onEdit: (apply: (p: proj.Project) => void) => void;
  onAudition?: (note: number) => void;
  onUndo?: () => void;
}

const U = proj.STEP_UNITS;
const NOTE_FR = ['Do', 'Do♯', 'Ré', 'Ré♯', 'Mi', 'Fa', 'Fa♯', 'Sol', 'Sol♯', 'La', 'La♯', 'Si'];
const NOTE_EN = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const noteLetter = (i: number) => L(NOTE_FR[i]!, NOTE_EN[i]!);
const BLACK = new Set([1, 3, 6, 8, 10]);

/** Gammes, en demi-tons depuis la tonique. */
const scale = (fr: string, en: string, steps: number[]) => ({ get name() { return L(fr, en); }, steps });
export const SCALES: { readonly name: string; steps: number[] }[] = [
  scale('majeure', 'major', [0, 2, 4, 5, 7, 9, 11]),
  scale('mineure', 'minor', [0, 2, 3, 5, 7, 8, 10]),
  scale('dorien', 'dorian', [0, 2, 3, 5, 7, 9, 10]),
  scale('phrygien', 'phrygian', [0, 1, 3, 5, 7, 8, 10]),
  scale('lydien', 'lydian', [0, 2, 4, 6, 7, 9, 11]),
  scale('mixolydien', 'mixolydian', [0, 2, 4, 5, 7, 9, 10]),
  scale('mineure harmonique', 'harmonic minor', [0, 2, 3, 5, 7, 8, 11]),
  scale('penta majeure', 'major pentatonic', [0, 2, 4, 7, 9]),
  scale('penta mineure', 'minor pentatonic', [0, 3, 5, 7, 10]),
  scale('blues', 'blues', [0, 3, 5, 6, 7, 10]),
];

export const inScale = (note: number, root: number, scale: number) =>
  scale < 0 || SCALES[scale]!.steps.includes((((note - root) % 12) + 12) % 12);

/** La gamme qui contient le plus de notes (à égalité : la première de la liste, tonique sur la note la plus jouée). */
export function guessScale(notes: number[]): { root: number; scale: number } | null {
  if (!notes.length) return null;
  const count = Array(12).fill(0) as number[];
  for (const n of notes) count[n % 12]++;
  let best = { root: 0, scale: 0, score: -1 };
  for (let scale = 0; scale < 7; scale++) {
    for (let root = 0; root < 12; root++) {
      const score = SCALES[scale]!.steps.reduce((a, st) => a + count[(root + st) % 12]!, 0) * 100 + count[root]!;
      if (score > best.score) best = { root, scale, score };
    }
  }
  return { root: best.root, scale: best.scale };
}

const stored = (k: string, d: number) => { const v = Number(localStorage.getItem(k)); return localStorage.getItem(k) !== null && Number.isFinite(v) ? v : d; };
/** Longueur de pas de la piste (octet +6) : 1 à 8 = ×1 à ×8, 9 = ×16, 10 = avance sur trig (touche 0). Lecture du
 *  manuel (touches 1…0) et des valeurs vues dans les fichiers (1, 2, 4, 8) ; inféré, à confirmer sur l'appareil. */
export const STEP_LENGTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
export const stepMultiplier = (raw: number) => (raw >= 1 && raw <= 8 ? raw : raw === 9 ? 16 : raw === 10 ? 0 : 1);
export const stepLengthLabel = (raw: number) => (raw === 10 ? L('sur trig', 'on trig') : `×${stepMultiplier(raw)}`);
export const noteName = (n: number) => `${noteLetter(n % 12)}${Math.floor(n / 12) - 1}`;
const keyOf = (n: RollNote) => `${n.s}:${n.note}`;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** Une durée « ouverte » (−256, écrite par l'OP-Z) se dessine sur un pas. */
const len = (d: number) => (d > 0 ? d : U);

type Drag =
  | { kind: 'move'; keys: string[]; x: number; y: number; dupe: boolean }
  | { kind: 'resize'; keys: string[]; x: number }
  | { kind: 'vel'; keys: string[] }
  | { kind: 'select'; x0: number; y0: number; x: number; y: number; add: Set<string> }
  | { kind: 'paint'; erase: boolean; pitch: number | null; last: string | null };

/** Comme dans Ableton Live :
 *  - flèche (mode sélection) : glisser dans le vide = lasso, double-clic = ajouter ou effacer, glisser une note = la
 *    déplacer (⌥ : la copier, ⌘ : sans grille), bord = durée, ⌘D = dupliquer, flèches = déplacer ;
 *  - crayon (Draw Mode, B) : clic = une note d'un pas, clic sur une note = l'effacer ; glisser = dessiner (ou effacer,
 *    si on part d'une note) sur la même hauteur ;
 *  - pinceau : le crayon, mais la hauteur suit le pointeur. */
export type Tool = 'arrow' | 'pencil' | 'brush';
const tool = (fr: string, en: string) => ({ get name() { return L(fr, en); } });
const TOOLS: { id: Tool; readonly name: string; key: string; icon: string }[] = [
  { id: 'arrow', ...tool('flèche', 'arrow'), key: 'V', icon: 'M4 2l12 8-5.5 1.2L14 17l-2.2 1-2.6-5.6L5 16z' },
  { id: 'pencil', ...tool('crayon', 'pencil'), key: 'B', icon: 'M3 17l1-4.2L13.6 3.2a1.4 1.4 0 0 1 2 0l1.2 1.2a1.4 1.4 0 0 1 0 2L7.2 16 3 17zm2.3-3.6l-.5 2.3 2.3-.5' },
  { id: 'brush', ...tool('pinceau', 'brush'), key: 'P', icon: 'M16.8 2.4a1.3 1.3 0 0 1 1.8 1.8l-7.4 8.6-3-3zM7.2 10.6l3.2 3.2c-.4 2.6-2.6 4.3-5.6 4.2-1 0-2-.3-2.8-.8 1.4-.6 1.8-1.6 1.9-2.8.2-2.2 1.6-3.7 3.3-3.8z' },
];

export function readNotes(project: proj.Project, pat: number, track: number): RollNote[] {
  const out: RollNote[] = [];
  // `notes()` rend le micro-décalage brut (tics × 8) ; `setNotes()` prend des tics.
  for (let s = 0; s < proj.STEPS; s++) for (const n of project.notes(pat, track, s)) out.push({ s, ...n, micro: n.micro / 8 });
  return out;
}

/** Remplace les notes de la piste par `next`, pas par pas (seulement les pas qui changent). Lève une erreur si un pas
 *  reçoit plus de notes que la piste n'en prend. */
export function writeNotes(p: proj.Project, pat: number, track: number, next: RollNote[]) {
  const max = proj.NOTES_PER_STEP[track]!;
  const by = Array.from({ length: proj.STEPS }, () => [] as RollNote[]);
  for (const n of next) by[n.s]!.push(n);
  by.forEach((list, s) => {
    if (list.length > max) throw new Error(L(`cette piste prend au plus ${max} note${max > 1 ? 's' : ''} par pas`, `this track takes at most ${max} note${max > 1 ? 's' : ''} per step`));
  });
  by.forEach((list, s) => {
    const want = list.map((n) => [n.note, n.velocity, n.duration, n.micro].join()).sort().join('|');
    const have = p.notes(pat, track, s).map((n) => [n.note, n.velocity, n.duration, n.micro / 8].join()).sort().join('|');
    if (want !== have) p.setNotes(pat, track, s, list.map((n) => ({ note: n.note, velocity: n.velocity, duration: n.duration, micro: n.micro, age: n.age ?? 0 })));
  });
}

export function PianoRoll({ project, pat, track, stepCount: count, playPos, editable, onEdit, onAudition, onUndo }: Props) {
  const [countDrag, setCountDrag] = useState<number | null>(null);
  const stepCount = countDrag ?? count;
  const stepLength = project.track(pat, track).step_length || 1;
  const setTrackOpt = (o: { step_count?: number; step_length?: number }) => onEdit((p) => p.setTrack(pat, track, o));
  /** Fin de boucle sur la règle : glisser pour changer le nombre de pas (comme la boucle d'un clip). */
  const ruler = (e: React.PointerEvent) => {
    if (!editable || (e.type === 'pointermove' && countDrag === null)) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const n = clamp(Math.ceil((e.clientX - r.left) / colW), 1, proj.STEPS);
    if (e.type === 'pointerdown') (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (e.type === 'pointerup') { setCountDrag(null); if (n !== count) setTrackOpt({ step_count: n }); return; }
    setCountDrag(n);
  };
  const drum = track < 4;
  const hi = drum ? 76 : 127, lo = drum ? 53 : 0;
  const [root, setRoot] = useState(() => stored('samplez-roll-root', 0));
  const [scale, setScale] = useState(() => stored('samplez-roll-scale', -1));
  const [fold, setFold] = useState(() => localStorage.getItem('samplez-roll-fold') === '1');
  const [tool, setTool] = useState<Tool>(() => (localStorage.getItem('samplez-roll-tool') as Tool | null) ?? 'pencil');
  useEffect(() => { localStorage.setItem('samplez-roll-tool', tool); }, [tool]);
  useEffect(() => {
    localStorage.setItem('samplez-roll-root', String(root));
    localStorage.setItem('samplez-roll-scale', String(scale));
    localStorage.setItem('samplez-roll-fold', fold ? '1' : '0');
  }, [root, scale, fold]);
  const folded = !drum && fold && scale >= 0;
  const baseNotes = useMemo(() => readNotes(project, pat, track), [project, pat, track]);
  /** Les hauteurs affichées, de haut en bas : toutes, ou (replié) celles de la gamme plus celles qui ont des notes. */
  const pitches = useMemo(() => {
    const out: number[] = [];
    const used = new Set(baseNotes.map((n) => n.note));
    for (let n = hi; n >= lo; n--) if (!folded || inScale(n, root, scale) || used.has(n)) out.push(n);
    return out;
  }, [hi, lo, folded, root, scale, baseNotes]);
  const rowIndex = useMemo(() => new Map(pitches.map((n, i) => [n, i])), [pitches]);
  const rowOf = (n: number) => rowIndex.get(n) ?? pitches.findIndex((p) => p < n);
  /** Monter ou descendre de `d` rangées (des degrés de la gamme quand c'est replié). */
  const shift = (n: number, d: number) => pitches[clamp(rowOf(n) - d, 0, pitches.length - 1)]!;
  const rows = pitches.length;
  const [viewH, setViewH] = useState(400);
  const rowH = drum ? Math.max(14, Math.floor((viewH - 2) / rows)) : folded ? 16 : 12;
  const max = proj.NOTES_PER_STEP[track]!;
  const base = baseNotes;
  const [preview, setPreview] = useState<RollNote[] | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState<string | null>(null);
  const [width, setWidth] = useState(640);
  const [lasso, setLasso] = useState<{ x0: number; x1: number; y0: number; y1: number } | null>(null);
  const heard = useRef<number | null>(null);
  const [sbw, setSbw] = useState(0);
  const drag = useRef<Drag | null>(null);
  const orig = useRef<RollNote[]>([]);
  const last = useRef({ duration: U, velocity: 100 });
  const scroller = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const notes = preview ?? base;
  const colW = width / proj.STEPS;

  useLayoutEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setWidth(el.clientWidth || 640);
      const sc = scroller.current;
      if (sc) { setSbw(sc.offsetWidth - sc.clientWidth); setViewH(sc.clientHeight); }
    });
    ro.observe(el);
    if (scroller.current) ro.observe(scroller.current);
    setWidth(el.clientWidth || 640);
    return () => ro.disconnect();
  }, []);

  // Nouvelle piste : centrer la vue sur ses notes (ou sur Do4).
  useEffect(() => {
    setSel(new Set());
    const el = scroller.current;
    if (!el || drum) return;
    const ns = readNotes(project, pat, track);
    const mid = ns.length ? (Math.max(...ns.map((n) => n.note)) + Math.min(...ns.map((n) => n.note))) / 2 : 60;
    el.scrollTop = rowOf(Math.round(mid)) * rowH - el.clientHeight / 2;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track, pat, folded]);

  useEffect(() => {
    if (!msg) return;
    const id = setTimeout(() => setMsg(null), 2600);
    return () => clearTimeout(id);
  }, [msg]);

  const commit = (next: RollNote[], keep?: Set<string>) => {
    setPreview(null);
    try {
      const probe = new proj.Project(undefined, project.bank);
      writeNotes(probe, pat, track, next);
    } catch (e) { setMsg((e as Error).message); return; }
    onEdit((p) => writeNotes(p, pat, track, next));
    if (keep) setSel(keep);
  };

  // -- géométrie ----------------------------------------------------------------------------------------------------
  const at = (e: { clientX: number; clientY: number }) => {
    const r = gridRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const noteAtY = (y: number) => pitches[clamp(Math.floor(y / rowH), 0, pitches.length - 1)]!;
  const left = (n: RollNote) => (n.s + n.micro / 24) * colW;

  // -- souris sur la grille -----------------------------------------------------------------------------------------
  const down = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    gridRef.current?.focus({ preventScroll: true });
    const { x, y } = at(e);
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-key]');
    const k = target?.dataset.key;
    const r0 = target?.getBoundingClientRect();
    const edge = !!r0 && e.clientX > r0.right - 6;
    // ⌥ sur une note : la dupliquer en la glissant, avec n'importe quel outil (comme dans Ableton)
    if (editable && (tool === 'pencil' || tool === 'brush') && !edge && !e.shiftKey && !(e.altKey && k)) {
      // Draw Mode : partir d'une note efface, partir du vide dessine ; le crayon garde la hauteur du départ.
      const startNote = k ? notes.find((m) => keyOf(m) === k)!.note : noteAtY(y);
      orig.current = notes;
      drag.current = { kind: 'paint', erase: !!k, pitch: tool === 'pencil' ? startNote : null, last: null };
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      if (k) { orig.current = notes.filter((m) => keyOf(m) !== k); setPreview(orig.current); drag.current.last = `${notes.find((m) => keyOf(m) === k)!.s}:${startNote}`; }
      else paint(drag.current, x, y);
      return;
    }
    if (k) {
      const n = notes.find((m) => keyOf(m) === k);
      if (!n) return;
      const next = e.shiftKey ? new Set(sel) : sel.has(k) ? new Set(sel) : new Set<string>();
      if (e.shiftKey && sel.has(k)) next.delete(k); else next.add(k);
      setSel(next);
      onAudition?.(n.note);
      if (!editable) return;
      const r = target!.getBoundingClientRect();
      const keys = [...next];
      orig.current = notes;
      heard.current = n.note;
      drag.current = e.clientX > r.right - 6
        ? { kind: 'resize', keys, x }
        : { kind: 'move', keys, x, y, dupe: e.altKey };
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      return;
    }
    // case vide : lasso avec la flèche (ou Maj), une note avec le crayon
    if (e.shiftKey || !editable || tool === 'arrow') {
      drag.current = { kind: 'select', x0: x, y0: y, x, y, add: e.shiftKey ? new Set(sel) : new Set() };
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      if (!e.shiftKey) setSel(new Set());
      return;
    }
  };

  /** Pinceau : une note au pas sous le pointeur (ou on l'efface avec ⌥), une fois par case traversée. */
  const paint = (d: Extract<Drag, { kind: 'paint' }>, x: number, y: number) => {
    const s = Math.floor(x / colW), note = d.pitch ?? noteAtY(y);
    const cell = `${s}:${note}`;
    if (s < 0 || s >= stepCount || cell === d.last) return;
    d.last = cell;
    const cur = orig.current;
    if (d.erase) {
      const hit = cur.filter((n) => n.s === s && n.note === note);
      if (hit.length) { orig.current = cur.filter((n) => !hit.includes(n)); setPreview(orig.current); }
      return;
    }
    if (cur.some((n) => n.s === s && n.note === note)) return;
    if (cur.filter((n) => n.s === s).length >= max) { setMsg(L(`cette piste prend au plus ${max} note${max > 1 ? 's' : ''} par pas`, `this track takes at most ${max} note${max > 1 ? 's' : ''} per step`)); return; }
    orig.current = [...cur, { s, note, velocity: last.current.velocity, duration: U, micro: 0 }];
    setPreview(orig.current);
    if (note !== heard.current) { heard.current = note; onAudition?.(note); }
  };

  const transform = (d: Drag, x: number, y: number, alt: boolean): RollNote[] => {
    if (d.kind === 'paint') return orig.current;
    const set = new Set(d.kind === 'select' ? [] : d.keys);
    if (d.kind === 'move') {
      const dt = alt ? Math.round(((x - d.x) / colW) * 24) : Math.round((x - d.x) / colW) * 24;
      const dr = Math.round(-(y - d.y) / rowH);
      const moved = orig.current.filter((n) => set.has(keyOf(n))).map((n) => {
        const ticks = clamp(n.s * 24 + n.micro + dt, -12, proj.STEPS * 24 - 13);
        const s = Math.floor((ticks + 12) / 24);
        return { ...n, s, micro: ticks - s * 24, note: shift(n.note, dr) };
      });
      const keys = new Set(moved.map(keyOf));
      const rest = orig.current.filter((n) => (d.dupe || !set.has(keyOf(n))) && !keys.has(keyOf(n)));
      return [...rest, ...moved];
    }
    if (d.kind === 'resize') {
      const q = alt ? U / 24 : U / 4;
      const dd = ((x - d.x) / colW) * U;
      return orig.current.map((n) => set.has(keyOf(n))
        ? { ...n, duration: clamp(Math.round((len(n.duration) + dd) / q) * q, q, U * 64) } : n);
    }
    return orig.current;
  };

  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const { x, y } = at(e);
    if (d.kind === 'select') {
      d.x = x; d.y = y;
      const [x0, x1] = [Math.min(d.x0, x), Math.max(d.x0, x)], [y0, y1] = [Math.min(d.y0, y), Math.max(d.y0, y)];
      const next = new Set(d.add);
      for (const n of notes) {
        const nx = left(n), ny = rowOf(n.note) * rowH;
        if (nx + (len(n.duration) / U) * colW > x0 && nx < x1 && ny + rowH > y0 && ny < y1) next.add(keyOf(n));
      }
      setSel(next);
      setPreview(null);
      setLasso({ x0, x1, y0, y1 });
      return;
    }
    if (d.kind === 'paint') { paint(d, x, y); return; }
    const next = transform(d, x, y, e.metaKey || e.ctrlKey);
    if (d.kind === 'move') {
      const first = orig.current.find((n) => d.keys.includes(keyOf(n)));
      const pitch = first ? shift(first.note, Math.round(-(y - d.y) / rowH)) : null;
      if (pitch != null && pitch !== heard.current) { heard.current = pitch; if (pitch !== first!.note) onAudition?.(pitch); }
    }
    setPreview(next);
  };

  const up = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    setLasso(null);
    if (!d || d.kind === 'select' || d.kind === 'vel') return;
    if (d.kind === 'paint') { heard.current = null; commit(orig.current, new Set()); return; }
    const { x, y } = at(e);
    const next = transform(d, x, y, e.metaKey || e.ctrlKey);
    const changed = JSON.stringify(next.map(keyOf).sort()) !== JSON.stringify(base.map(keyOf).sort())
      || next.some((n) => { const b = base.find((m) => keyOf(m) === keyOf(n)); return !b || b.duration !== n.duration || b.micro !== n.micro || b.velocity !== n.velocity; });
    if (!changed) { setPreview(null); return; }
    if (d.kind === 'resize') {
      const r = next.find((n) => d.keys.includes(keyOf(n)));
      if (r) last.current.duration = r.duration;
    }
    // les clés des notes déplacées
    let keep: Set<string> | undefined;
    if (d.kind === 'move') {
      const was = new Set(orig.current.map(keyOf));
      keep = new Set(next.filter((n) => !was.has(keyOf(n)) || (!d.dupe && d.keys.includes(keyOf(n)))).map(keyOf));   // une copie : seule la copie reste choisie
      if (!keep.size) keep = new Set(d.keys);
    }
    commit(next, keep);
  };

  const remove = (keys: Set<string>) => {
    if (!editable || !keys.size) return;
    commit(base.filter((n) => !keys.has(keyOf(n))), new Set());
  };

  const key = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); onUndo?.(); return; }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); setSel(new Set(base.map(keyOf))); return; }
    if (e.key === 'Escape') { setSel(new Set()); return; }
    if (!e.metaKey && !e.ctrlKey && !e.altKey) {
      if (e.key.toUpperCase() === 'B') { setTool((t) => (t === 'pencil' ? 'arrow' : 'pencil')); return; }
      const t = TOOLS.find((x) => x.key === e.key.toUpperCase() || String(TOOLS.indexOf(x) + 1) === e.key);
      if (t) { setTool(t.id); return; }
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      if (!editable || !sel.size) return;
      const chosen = base.filter((n) => sel.has(keyOf(n)));
      const span = Math.max(...chosen.map((n) => n.s)) - Math.min(...chosen.map((n) => n.s)) + 1;
      const copies = chosen.map((n) => ({ ...n, s: n.s + span })).filter((n) => n.s < proj.STEPS);
      const keys = new Set(copies.map(keyOf));
      if (copies.length) commit([...base.filter((n) => !keys.has(keyOf(n))), ...copies], keys);
      return;
    }
    if (!editable || !sel.size) return;
    if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); remove(sel); return; }
    const dn = e.key === 'ArrowUp' ? (e.shiftKey ? 12 : 1) : e.key === 'ArrowDown' ? (e.shiftKey ? -12 : -1) : 0;
    const fine = e.metaKey || e.ctrlKey || e.altKey;
    const dt = e.key === 'ArrowRight' ? (fine ? 1 : 24) : e.key === 'ArrowLeft' ? (fine ? -1 : -24) : 0;
    if (!dn && !dt) return;
    e.preventDefault();
    const moved = base.filter((n) => sel.has(keyOf(n))).map((n) => {
      const ticks = clamp(n.s * 24 + n.micro + dt, -12, proj.STEPS * 24 - 13);
      const s = Math.floor((ticks + 12) / 24);
      const note = !dn ? n.note : Math.abs(dn) === 12 || !folded ? clamp(n.note + dn, lo, hi) : shift(n.note, dn);
      return { ...n, s, micro: ticks - s * 24, note };
    });
    const keys = new Set(moved.map(keyOf));
    if (dn && moved[0]) onAudition?.(moved[0].note);
    commit([...base.filter((n) => !sel.has(keyOf(n)) && !keys.has(keyOf(n))), ...moved], keys);
  };

  // -- vélocité -----------------------------------------------------------------------------------------------------
  const velAt = (e: React.PointerEvent, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return { s: Math.floor((e.clientX - r.left) / colW), v: clamp(Math.round((1 - (e.clientY - r.top) / r.height) * 127), 1, 127) };
  };
  const velSet = (e: React.PointerEvent) => {
    const { s, v } = velAt(e, e.currentTarget as HTMLElement);
    const inStep = notes.filter((n) => n.s === s);
    const chosen = inStep.filter((n) => sel.has(keyOf(n)));
    const keys = new Set((chosen.length ? chosen : inStep).map(keyOf));
    if (!keys.size) return;
    setPreview((preview ?? base).map((n) => (keys.has(keyOf(n)) ? { ...n, velocity: v } : n)));
    last.current.velocity = v;
  };
  const velDown = (e: React.PointerEvent) => {
    if (!editable || e.button !== 0) return;
    drag.current = { kind: 'vel', keys: [] };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    velSet(e);
  };
  const velUp = () => {
    if (drag.current?.kind !== 'vel') return;
    drag.current = null;
    if (preview) commit(preview);
  };

  // -- rendu --------------------------------------------------------------------------------------------------------
  const playing = playPos != null ? new Set(notes.filter((n) => {
    const a = n.s + n.micro / 24;
    return playPos >= a && playPos < a + len(n.duration) / U;
  }).map(keyOf)) : new Set<string>();
  const rowLabel = (n: number) => (drum ? `${n - 52}` : n % 12 === (scale >= 0 ? root : 0) ? noteName(n) : folded ? noteLetter(n % 12) : '');
  const selNotes = notes.filter((n) => sel.has(keyOf(n)));

  return (
    <div className="roll">
      <div className="row roll-scale">
        <span className="seg roll-tools-seg" role="radiogroup" aria-label={L('Outil', 'Tool')}>
          {TOOLS.map((t) => (
            <button key={t.id} type="button" role="radio" aria-checked={tool === t.id} className={tool === t.id ? 'on' : ''}
              title={`${t.name} (${t.key})`} aria-label={t.name} disabled={!editable} onClick={() => setTool(t.id)}>
              <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d={t.icon} fill="currentColor" /></svg>
            </button>
          ))}
        </span>
 <span className="label">{L('pas', 'steps')}</span>
        <select aria-label={L('Nombre de pas', 'Step count')} value={count} disabled={!editable} onChange={(e) => setTrackOpt({ step_count: Number(e.target.value) })}>
          {Array.from({ length: proj.STEPS }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
        </select>
        <span className="label">{L('longueur', 'length')}</span>
        <select aria-label={L('Longueur de pas', 'Step length')} value={stepLength} disabled={!editable} onChange={(e) => setTrackOpt({ step_length: Number(e.target.value) })}
          title={L('Chaque pas dure ce multiple d’une double-croche (manuel de l’OP-Z : piste + Maj + touche 1…0)', 'Each step lasts this multiple of a sixteenth note (OP-Z manual: track + Shift + key 1…0)')}>
          {STEP_LENGTHS.map((v) => <option key={v} value={v}>{stepLengthLabel(v)}</option>)}
        </select>
        {!drum && (<>
          <span className="label">{L('gamme', 'scale')}</span>
          <select aria-label={L('Tonique', 'Root')} value={root} onChange={(e) => setRoot(Number(e.target.value))} disabled={scale < 0}>
            {NOTE_FR.map((_, i) => <option key={i} value={i}>{noteLetter(i)}</option>)}
          </select>
          <select aria-label={L('Gamme', 'Scale')} value={scale} onChange={(e) => setScale(Number(e.target.value))}>
            <option value={-1}>{L('aucune', 'none')}</option>
            {SCALES.map((sc, i) => <option key={i} value={i}>{sc.name}</option>)}
          </select>
          <button type="button" className="btn small" onClick={() => {
            const all: number[] = [];
            for (let t = 4; t < 8; t++) for (const n of readNotes(project, pat, t)) all.push(n.note);
            const g = guessScale(all.length ? all : base.map((n) => n.note));
            if (g) { setRoot(g.root); setScale(g.scale); } else setMsg(L('pas de notes pour deviner la gamme', 'no notes to guess the scale from'));
          }}>{L('deviner', 'guess')}</button>
          <label className="check"><input type="checkbox" checked={fold} disabled={scale < 0} onChange={(e) => setFold(e.target.checked)} /> {L('replier', 'fold')}</label>
          {scale >= 0 && base.some((n) => !inScale(n.note, root, scale)) && <span className="label">{base.filter((n) => !inScale(n.note, root, scale)).length} {L('note(s) hors gamme', 'note(s) out of scale')}</span>}
        </>)}
      </div>
      <div className="roll-ruler" style={{ ['--sbw' as string]: `${sbw}px` }}>
        <span />
        <div className={editable ? 'edit' : ''} onPointerDown={ruler} onPointerMove={ruler} onPointerUp={ruler}
          title={editable ? 'glisser : nombre de pas de la piste' : undefined} aria-label={`${stepCount} pas`}>
          <b className="roll-loop" style={{ width: stepCount * colW }} />
          {Array.from({ length: proj.STEPS }, (_, s) => (
            <span key={s} className={`${s % 4 === 0 ? 'rb' : ''} ${s >= stepCount ? 'ro' : ''}`} style={{ left: s * colW, width: colW }}>{s + 1}</span>
          ))}
          {playPos != null && <i style={{ left: playPos * colW }} />}
        </div>
      </div>
      <div className="roll-scroll" ref={scroller}>
        <div className="roll-keys" style={{ height: rows * rowH }} aria-hidden="true">
          {pitches.map((n) => {
            return (
              <div key={n} className={`roll-key ${!drum && !folded && BLACK.has(n % 12) ? 'black' : ''} ${!drum && scale >= 0 && n % 12 === root ? 'root' : ''}`} style={{ height: rowH }}
                onPointerDown={() => onAudition?.(n)} title={drum ? `touche ${n - 52}` : noteName(n)}>
                {rowLabel(n)}
              </div>
            );
          })}
        </div>
        <div ref={gridRef} className={`roll-grid ${editable ? `edit tool-${tool}` : ''}`} style={{ height: rows * rowH, ['--rh' as string]: `${rowH}px` }} tabIndex={0}
          role="application" aria-label={`Piano roll, ${notes.length} notes`}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; setPreview(null); setLasso(null); }}
          onKeyDown={key} onDoubleClick={(e) => {
            const k = (e.target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key;
            if (k && tool === 'arrow') remove(new Set([k]));
            else if (!k && tool === 'arrow' && editable) {
              const { x, y } = at(e);
              const s = Math.floor(x / colW), note = noteAtY(y);
              if (s >= 0 && s < stepCount && base.filter((n) => n.s === s).length < max) {
                const n = { s, note, velocity: last.current.velocity, duration: U, micro: 0 };
                commit([...base, n], new Set([keyOf(n)]));
                onAudition?.(note);
              }
            }
          }}>
          {pitches.map((n, i) => {
            if (drum) return null;
            const out = scale >= 0 && !inScale(n, root, scale);
            const cls = out ? 'out' : scale >= 0 && n % 12 === root ? 'root' : scale < 0 && BLACK.has(n % 12) ? 'black' : '';
            return cls ? <div key={n} className={`roll-row ${cls}`} style={{ top: i * rowH, height: rowH }} /> : null;
          })}
          {Array.from({ length: proj.STEPS + 1 }, (_, s) => (
            <div key={`c${s}`} className={`roll-col ${s % 4 === 0 ? 'rb' : ''}`} style={{ left: s * colW }} />
          ))}
          {stepCount < proj.STEPS && <div className="roll-off" style={{ left: stepCount * colW, right: 0 }} />}
          {notes.map((n) => {
            const k = keyOf(n);
            return (
              <div key={k} data-key={k}
                className={`roll-note ${sel.has(k) ? 'sel' : ''} ${playing.has(k) ? 'now' : ''} ${n.duration <= 0 ? 'open' : ''}`}
                style={{ left: left(n), top: rowOf(n.note) * rowH, width: Math.max(5, (len(n.duration) / U) * colW - 1), height: rowH - 1,
                  opacity: 0.35 + (0.65 * n.velocity) / 127 }}
                title={`${drum ? `${L('touche', 'key')} ${n.note - 52}` : noteName(n.note)} · ${L('pas', 'step')} ${n.s + 1}${n.micro ? ` ${n.micro > 0 ? '+' : ''}${n.micro} ${L('tics', 'ticks')}` : ''} · ${L('vélocité', 'velocity')} ${n.velocity} · ${n.duration > 0 ? `${(n.duration / U).toFixed(2).replace(/\.?0+$/, '')} ${L('pas', 'steps')}` : L('ouverte', 'open')}`} />
            );
          })}
          {lasso && <div className="roll-lasso" style={{ left: lasso.x0, top: lasso.y0, width: lasso.x1 - lasso.x0, height: lasso.y1 - lasso.y0 }} />}
          {playPos != null && <div className="roll-head" style={{ left: playPos * colW }} />}
        </div>
      </div>
      <div className="roll-vel-row">
        <span className="label roll-vel-label">{L('vélocité', 'velocity')}</span>
        <div className={`roll-vel ${editable ? 'edit' : ''}`} style={{ ['--sbw' as string]: `${sbw}px` }} onPointerDown={velDown} onPointerMove={(e) => drag.current?.kind === 'vel' && velSet(e)}
          onPointerUp={velUp} aria-label={L('Vélocité des notes', 'Note velocity')}>
          {notes.map((n) => (
            <span key={keyOf(n)} className={`roll-bar ${sel.has(keyOf(n)) ? 'sel' : ''}`}
              style={{ left: left(n) + 2, height: `${(n.velocity / 127) * 100}%` }} />
          ))}
        </div>
      </div>
      <p className="label roll-help" aria-live="polite">
        {msg ? <strong>{msg}</strong>
          : selNotes.length === 1 ? `${drum ? `${L('touche', 'key')} ${selNotes[0]!.note - 52}` : noteName(selNotes[0]!.note)} · ${L('pas', 'step')} ${selNotes[0]!.s + 1} · ${L('vélocité', 'velocity')} ${selNotes[0]!.velocity}`
            : selNotes.length > 1 ? L(`${selNotes.length} notes sélectionnées`, `${selNotes.length} notes selected`)
              : editable ? (tool === 'arrow' ? L('flèche : glisser dans le vide : lasso · glisser une note : déplacer (⌥ copier, ⌘ sans grille) · bord : durée · double-clic : ajouter ou effacer · ⌘D dupliquer · ⌫ effacer · ↑↓ transposer', 'arrow: drag in empty space: lasso · drag a note: move (⌥ duplicate, ⌘ off the grid) · edge: length · double-click: add or erase · ⌘D duplicate · ⌫ erase · ↑↓ transpose')
                : tool === 'pencil' ? L('crayon : clic : une note · clic sur une note : l’effacer · glisser : dessiner (ou effacer) sur la même hauteur · ⌥ + glisser une note : la dupliquer', 'pencil: click: a note · click a note: erase it · drag: draw (or erase) on the same pitch · ⌥ + drag a note: duplicate')
                  : L('pinceau : glisser : dessiner en suivant la hauteur · partir d’une note : effacer', 'brush: drag: draw following the pitch · start on a note: erase')) + L(' · B : crayon ↔ flèche · V flèche · P pinceau', ' · B: pencil ↔ arrow · V arrow · P brush')
                : L('lecture seule', 'read only')}
      </p>
    </div>
  );
}
