// La ligne d'automation sous le piano roll : un verrou de paramètre par pas (parameter lock de l'OP-Z), dessiné comme
// la vélocité. L'OP-Z ne garde qu'une valeur par pas : c'est un escalier de 16 marches, pas une courbe.
//   glisser : dessiner les valeurs · ⌥ + glisser (ou clic droit) : enlever les verrous · « effacer » : toute la ligne.
// Un pas sans verrou montre la valeur du son de la piste (trait pointillé).
import { useEffect, useRef, useState } from 'react';
import { project as proj } from '../vendor/opz-core/index.ts';
import { L } from '../i18n';

interface Props {
  project: proj.Project;
  pat: number;
  track: number;
  stepCount: number;
  colW: number;
  /** La largeur de la barre de défilement de la grille, pour aligner les pas. */
  sbw: number;
  editable: boolean;
  onEdit: (apply: (p: proj.Project) => void) => void;
  /** Le nom d'un paramètre (P1 et P2 : les noms des molettes du moteur). */
  name: (p: proj.Param) => string;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const KEY = 'samplez-roll-auto';

export function AutoLane({ project, pat, track, stepCount, colW, sbw, editable, onEdit, name }: Props) {
  const [param, setParam] = useState<proj.Param>(() => {
    const v = localStorage.getItem(KEY) as proj.Param | null;
    return v && (proj.PARAMS as readonly string[]).includes(v) ? v : 'filter';
  });
  useEffect(() => { localStorage.setItem(KEY, param); }, [param]);
  const [draft, setDraft] = useState<Map<number, number | null> | null>(null);
  const [hover, setHover] = useState<{ s: number; v: number } | null>(null);
  const erase = useRef(false);

  const i = proj.PARAMS.indexOf(param);
  const base = project.sound(pat, track)[i]!;
  const locks = Array.from({ length: proj.STEPS }, (_, s) => project.step(pat, track, s).locks[param] ?? null);
  const shown = (s: number) => (draft?.has(s) ? draft.get(s)! : locks[s]!);
  const count = locks.filter((v) => v !== null).length;

  const at = (e: React.PointerEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return { s: Math.floor((e.clientX - r.left) / colW), v: clamp(Math.round((1 - (e.clientY - r.top) / r.height) * 255), 0, 255) };
  };
  const paint = (e: React.PointerEvent, d: Map<number, number | null>) => {
    const { s, v } = at(e);
    if (s < 0 || s >= stepCount) return d;
    const next = new Map(d);
    next.set(s, erase.current ? null : v);
    return next;
  };
  const down = (e: React.PointerEvent) => {
    if (!editable || (e.button !== 0 && e.button !== 2)) return;
    e.preventDefault();
    erase.current = e.altKey || e.button === 2;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDraft(paint(e, new Map()));
  };
  const move = (e: React.PointerEvent) => {
    const h = at(e);
    setHover(h.s >= 0 && h.s < stepCount ? h : null);
    if (draft) setDraft(paint(e, draft));
  };
  const up = () => {
    if (!draft) return;
    const d = draft;
    setDraft(null);
    const changed = [...d].filter(([s, v]) => locks[s] !== v);
    if (changed.length) onEdit((p) => { for (const [s, v] of changed) p.setLock(pat, track, s, param, v); });
  };
  const clearAll = () => {
    if (!count) return;
    onEdit((p) => { for (let s = 0; s < proj.STEPS; s++) if (locks[s] !== null) p.setLock(pat, track, s, param, null); });
  };

  return (
    <div className="roll-auto">
      <div className="row roll-auto-head">
        <span className="label">automation</span>
        <select value={param} onChange={(e) => setParam(e.target.value as proj.Param)} aria-label={L('Paramètre automatisé', 'Automated parameter')}>
          {proj.PARAMS.map((p) => <option key={p} value={p}>{name(p)}</option>)}
        </select>
        <span className="label">
          {hover ? `${L('pas', 'step')} ${hover.s + 1} · ${shown(hover.s) ?? `${base} (${L('son de la piste', 'track sound')})`}`
            : count ? L(`${count} pas verrouillés`, `${count} locked steps`) : L('aucun verrou : la valeur du son', 'no locks: the sound’s value')}
        </span>
        <button type="button" className="btn small ghost" disabled={!editable || !count} onClick={clearAll}>{L('effacer', 'clear')}</button>
      </div>
      <div className="roll-vel-row">
        <span className="label roll-vel-label">{name(param)}</span>
        <div className={`roll-vel roll-auto-lane ${editable ? 'edit' : ''}`} style={{ ['--sbw' as string]: `${sbw}px` }}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDraft(null)} onPointerLeave={() => setHover(null)}
          onContextMenu={(e) => e.preventDefault()}
          aria-label={L(`Automation de ${name(param)}, un verrou par pas`, `${name(param)} automation, one lock per step`)}>
          <span className="auto-base" style={{ bottom: `${(base / 255) * 100}%` }} />
          {Array.from({ length: proj.STEPS }, (_, s) => {
            const v = shown(s);
            return v === null ? null : (
              <span key={s} className={`auto-bar ${s >= stepCount ? 'off' : ''}`}
                style={{ left: s * colW + 2, width: Math.max(2, colW - 4), height: `${(v / 255) * 100}%` }} />
            );
          })}
        </div>
      </div>
    </div>
  );
}
