// Piano roll d'une piste de l'OP-Z : les notes du pattern en cours, en hauteur et en durée, modifiables.
// Unités de l'OP-Z (research/patterns.md §2) : 16 pas ; durée en 6 200es de pas ; micro-décalage de −12 à +11 tics
// (24 par pas) ; au plus 2, 4 ou 8 notes par pas selon la piste ; les pistes de batterie jouent les touches 53 à 76.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
const NOTE = ['Do', 'Do♯', 'Ré', 'Ré♯', 'Mi', 'Fa', 'Fa♯', 'Sol', 'Sol♯', 'La', 'La♯', 'Si'];
const BLACK = new Set([1, 3, 6, 8, 10]);

/** Gammes, en demi-tons depuis la tonique. */
export const SCALES: { name: string; steps: number[] }[] = [
  { name: 'majeure', steps: [0, 2, 4, 5, 7, 9, 11] },
  { name: 'mineure', steps: [0, 2, 3, 5, 7, 8, 10] },
  { name: 'dorien', steps: [0, 2, 3, 5, 7, 9, 10] },
  { name: 'phrygien', steps: [0, 1, 3, 5, 7, 8, 10] },
  { name: 'lydien', steps: [0, 2, 4, 6, 7, 9, 11] },
  { name: 'mixolydien', steps: [0, 2, 4, 5, 7, 9, 10] },
  { name: 'mineure harmonique', steps: [0, 2, 3, 5, 7, 8, 11] },
  { name: 'penta majeure', steps: [0, 2, 4, 7, 9] },
  { name: 'penta mineure', steps: [0, 3, 5, 7, 10] },
  { name: 'blues', steps: [0, 3, 5, 6, 7, 10] },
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
export const noteName = (n: number) => `${NOTE[n % 12]}${Math.floor(n / 12) - 1}`;
const keyOf = (n: RollNote) => `${n.s}:${n.note}`;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** Une durée « ouverte » (−256, écrite par l'OP-Z) se dessine sur un pas. */
const len = (d: number) => (d > 0 ? d : U);

type Drag =
  | { kind: 'move'; keys: string[]; x: number; y: number; dupe: boolean }
  | { kind: 'resize'; keys: string[]; x: number }
  | { kind: 'vel'; keys: string[] }
  | { kind: 'select'; x0: number; y0: number; x: number; y: number; add: Set<string> };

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
    if (list.length > max) throw new Error(`cette piste prend au plus ${max} note${max > 1 ? 's' : ''} par pas`);
  });
  by.forEach((list, s) => {
    const want = list.map((n) => [n.note, n.velocity, n.duration, n.micro].join()).sort().join('|');
    const have = p.notes(pat, track, s).map((n) => [n.note, n.velocity, n.duration, n.micro / 8].join()).sort().join('|');
    if (want !== have) p.setNotes(pat, track, s, list.map((n) => ({ note: n.note, velocity: n.velocity, duration: n.duration, micro: n.micro, age: n.age ?? 0 })));
  });
}

export function PianoRoll({ project, pat, track, stepCount, playPos, editable, onEdit, onAudition, onUndo }: Props) {
  const drum = track < 4;
  const hi = drum ? 76 : 127, lo = drum ? 53 : 0;
  const [root, setRoot] = useState(() => stored('samplez-roll-root', 0));
  const [scale, setScale] = useState(() => stored('samplez-roll-scale', -1));
  const [fold, setFold] = useState(() => localStorage.getItem('samplez-roll-fold') === '1');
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
        : { kind: 'move', keys, x, y, dupe: e.metaKey || e.ctrlKey };
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      return;
    }
    // case vide : sélection au lasso avec Maj, sinon une note
    if (e.shiftKey || !editable) {
      drag.current = { kind: 'select', x0: x, y0: y, x, y, add: e.shiftKey ? new Set(sel) : new Set() };
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      if (!e.shiftKey) setSel(new Set());
      return;
    }
    const s = Math.floor(x / colW), note = noteAtY(y);
    if (s < 0 || s >= proj.STEPS) return;
    if (s >= stepCount) { setMsg(`la piste joue ${stepCount} pas`); return; }
    if (notes.filter((n) => n.s === s).length >= max) { setMsg(`cette piste prend au plus ${max} note${max > 1 ? 's' : ''} par pas`); return; }
    const n: RollNote = { s, note, velocity: last.current.velocity, duration: last.current.duration, micro: 0 };
    const next = [...notes.filter((m) => keyOf(m) !== keyOf(n)), n];
    orig.current = next;
    setPreview(next);
    setSel(new Set([keyOf(n)]));
    onAudition?.(note);
    drag.current = { kind: 'resize', keys: [keyOf(n)], x: (s + 1) * colW - 3 };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const transform = (d: Drag, x: number, y: number, alt: boolean): RollNote[] => {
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
    const next = transform(d, x, y, e.altKey);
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
    const { x, y } = at(e);
    const next = transform(d, x, y, e.altKey);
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
      keep = new Set(next.filter((n) => !was.has(keyOf(n)) || d.keys.includes(keyOf(n))).map(keyOf));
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
    if (!editable || !sel.size) return;
    if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); remove(sel); return; }
    const dn = e.key === 'ArrowUp' ? (e.shiftKey ? 12 : 1) : e.key === 'ArrowDown' ? (e.shiftKey ? -12 : -1) : 0;
    const dt = e.key === 'ArrowRight' ? (e.altKey ? 1 : 24) : e.key === 'ArrowLeft' ? (e.altKey ? -1 : -24) : 0;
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
  const rowLabel = (n: number) => (drum ? `${n - 52}` : n % 12 === (scale >= 0 ? root : 0) ? noteName(n) : folded ? NOTE[n % 12] : '');
  const selNotes = notes.filter((n) => sel.has(keyOf(n)));

  return (
    <div className="roll">
      {!drum && (
        <div className="row roll-scale">
          <span className="label">gamme</span>
          <select aria-label="Tonique" value={root} onChange={(e) => setRoot(Number(e.target.value))} disabled={scale < 0}>
            {NOTE.map((n, i) => <option key={n} value={i}>{n}</option>)}
          </select>
          <select aria-label="Gamme" value={scale} onChange={(e) => setScale(Number(e.target.value))}>
            <option value={-1}>aucune</option>
            {SCALES.map((sc, i) => <option key={sc.name} value={i}>{sc.name}</option>)}
          </select>
          <button type="button" className="btn small" onClick={() => {
            const all: number[] = [];
            for (let t = 4; t < 8; t++) for (const n of readNotes(project, pat, t)) all.push(n.note);
            const g = guessScale(all.length ? all : base.map((n) => n.note));
            if (g) { setRoot(g.root); setScale(g.scale); } else setMsg('pas de notes pour deviner la gamme');
          }}>deviner</button>
          <label className="check"><input type="checkbox" checked={fold} disabled={scale < 0} onChange={(e) => setFold(e.target.checked)} /> replier sur la gamme</label>
          {scale >= 0 && base.some((n) => !inScale(n.note, root, scale)) && <span className="label">{base.filter((n) => !inScale(n.note, root, scale)).length} note(s) hors gamme</span>}
        </div>
      )}
      <div className="roll-ruler" style={{ ['--sbw' as string]: `${sbw}px` }} aria-hidden="true">
        <span />
        <div>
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
        <div ref={gridRef} className={`roll-grid ${editable ? 'edit' : ''}`} style={{ height: rows * rowH, ['--rh' as string]: `${rowH}px` }} tabIndex={0}
          role="application" aria-label={`Piano roll, ${notes.length} notes`}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; setPreview(null); setLasso(null); }}
          onKeyDown={key} onDoubleClick={(e) => {
            const k = (e.target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key;
            if (k) remove(new Set([k]));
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
                title={`${drum ? `touche ${n.note - 52}` : noteName(n.note)} · pas ${n.s + 1}${n.micro ? ` ${n.micro > 0 ? '+' : ''}${n.micro} tics` : ''} · vélocité ${n.velocity} · ${n.duration > 0 ? `${(n.duration / U).toFixed(2).replace(/\.?0+$/, '')} pas` : 'ouverte'}`} />
            );
          })}
          {lasso && <div className="roll-lasso" style={{ left: lasso.x0, top: lasso.y0, width: lasso.x1 - lasso.x0, height: lasso.y1 - lasso.y0 }} />}
          {playPos != null && <div className="roll-head" style={{ left: playPos * colW }} />}
        </div>
      </div>
      <div className="roll-vel-row">
        <span className="label roll-vel-label">vélocité</span>
        <div className={`roll-vel ${editable ? 'edit' : ''}`} style={{ ['--sbw' as string]: `${sbw}px` }} onPointerDown={velDown} onPointerMove={(e) => drag.current?.kind === 'vel' && velSet(e)}
          onPointerUp={velUp} aria-label="Vélocité des notes">
          {notes.map((n) => (
            <span key={keyOf(n)} className={`roll-bar ${sel.has(keyOf(n)) ? 'sel' : ''}`}
              style={{ left: left(n) + 2, height: `${(n.velocity / 127) * 100}%` }} />
          ))}
        </div>
      </div>
      <p className="label roll-help" aria-live="polite">
        {msg ? <strong>{msg}</strong>
          : selNotes.length === 1 ? `${drum ? `touche ${selNotes[0]!.note - 52}` : noteName(selNotes[0]!.note)} · pas ${selNotes[0]!.s + 1} · vélocité ${selNotes[0]!.velocity}`
            : selNotes.length > 1 ? `${selNotes.length} notes sélectionnées`
              : editable ? 'clic : note · glisser : déplacer · bord droit : durée · ⌥ : au tic près · ⌘ glisser : copier · Maj : lasso · ⌫ ou double-clic : effacer · ↑↓ : transposer'
                : 'lecture seule'}
      </p>
    </div>
  );
}
