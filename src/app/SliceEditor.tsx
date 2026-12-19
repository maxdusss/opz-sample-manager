import { useEffect, useRef, useState } from 'react';
import { SAMPLE_RATE } from '../core/op1meta';

interface Props {
  samples: Int16Array;
  markers: number[];
  onChange: (markers: number[]) => void;
  selected: number | null;
  onSelect: (i: number | null) => void;
  /** Appelé au clic (pas pendant un glissement) avec la liste de repères à jour, pour faire entendre la tranche. */
  onPick?: (i: number, markers: number[]) => void;
  max?: number;
}

const HEIGHT = 140;
const GRAB_PX = 10; // autour de la ligne d'un repère
const FLAG_W = 18; // le carré numéroté, à droite de la ligne
const FLAG_H = 16;
const MOVE_PX = 4; // en deçà, c'est un clic, pas un glissement

/**
 * Forme d'onde d'un long son avec des repères de découpe. Clic dans le vide : ajoute un repère ; clic sur un repère
 * (sa ligne ou son numéro) : le choisit et fait entendre sa tranche ; glisser : le déplace ;
 * Suppr / Retour arrière : retire le repère choisi ; flèches : le déplace de 10 ms (Maj : 1 ms). Zoom et défilement.
 */
export function SliceEditor({ samples, markers, onChange, selected, onSelect, onPick, max = 24 }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [zoom, setZoom] = useState(1);
  const [scroll, setScroll] = useState(0); // 0..1, début de la fenêtre visible
  /** Repère attrapé (index), point de départ, et s'il a vraiment bougé ; ou un clic dans le vide (index null). */
  const press = useRef<{ index: number | null; x0: number; moved: boolean } | null>(null);
  const [hover, setHover] = useState(false);

  const visible = Math.max(1, Math.floor(samples.length / zoom));
  const start = Math.floor(scroll * (samples.length - visible));
  const toX = (pos: number, w: number) => ((pos - start) / visible) * w;
  const toPos = (x: number, w: number) => Math.round(start + (x / w) * visible);

  useEffect(() => { if (zoom === 1) setScroll(0); }, [zoom]);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = devicePixelRatio;
    const w = (c.width = c.clientWidth * dpr);
    const h = (c.height = HEIGHT * dpr);
    const g = c.getContext('2d')!;
    g.clearRect(0, 0, w, h);
    // Fond alterné par tranche, pour lire les découpes d'un coup d'œil.
    markers.forEach((m, i) => {
      if (i % 2) return;
      const x0 = Math.max(0, toX(m, w)), x1 = Math.min(w, toX(markers[i + 1] ?? samples.length, w));
      if (x1 > x0) { g.fillStyle = '#efefef'; g.fillRect(x0, 0, x1 - x0, h); }
    });
    g.fillStyle = '#000';
    const per = visible / w;
    for (let x = 0; x < w; x++) {
      const a = start + Math.floor(x * per), b = Math.min(samples.length, start + Math.floor((x + 1) * per));
      let peak = 0;
      for (let i = a; i < b; i++) peak = Math.max(peak, Math.abs(samples[i]!));
      const ph = (peak / 32768) * (h - 20 * dpr);
      if (ph > 0) g.fillRect(x, (h - ph) / 2, 1, Math.max(1, ph));
    }
    g.font = `${11 * dpr}px Barlow, sans-serif`;
    markers.forEach((m, i) => {
      const x = toX(m, w);
      if (x < -2 || x > w + 2) return;
      const on = i === selected;
      g.fillStyle = '#000';
      g.fillRect(Math.round(x) - (on ? dpr : 0), 0, on ? 3 * dpr : dpr, h);
      g.fillRect(Math.round(x), 0, 16 * dpr, 14 * dpr);
      g.fillStyle = '#fff';
      g.fillText(String(i + 1), Math.round(x) + 3 * dpr, 11 * dpr);
    });
  }, [samples, markers, selected, zoom, scroll, start, visible]);

  const local = (e: React.PointerEvent) => {
    const c = canvas.current!;
    const r = c.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width };
  };

  /** Le repère sous le pointeur : sa ligne (± GRAB_PX) ou son carré numéroté. Le plus proche gagne. */
  const hitAt = (x: number, y: number, w: number) => {
    let best = -1, d = Infinity;
    markers.forEach((m, i) => {
      const mx = toX(m, w);
      const onFlag = y <= FLAG_H && x >= mx - 2 && x <= mx + FLAG_W;
      const dd = onFlag ? 0 : Math.abs(mx - x);
      if ((onFlag || dd <= GRAB_PX) && dd < d) { d = dd; best = i; }
    });
    return best;
  };

  const set = (next: number[], select: number | null) => {
    const sorted = next.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
    const list = sorted.map(([v]) => v);
    const idx = select === null ? null : sorted.findIndex(([, i]) => i === select);
    onChange(list);
    onSelect(idx);
    return { list, idx };
  };

  return (
    <div className="slicer">
      <canvas ref={canvas} className="slice-wave" tabIndex={0} role="application"
        aria-label={`Éditeur de découpe : ${markers.length} repères. Clic pour ajouter, glisser pour déplacer, Suppr pour retirer, flèches pour ajuster.`}
        style={{ cursor: hover ? 'ew-resize' : 'crosshair' }}
        onPointerDown={(e) => {
          const { x, y, w } = local(e);
          const hit = hitAt(x, y, w);
          e.currentTarget.setPointerCapture(e.pointerId);
          e.currentTarget.focus();
          press.current = { index: hit >= 0 ? hit : null, x0: x, moved: false };
          if (hit >= 0) onSelect(hit);
        }}
        onPointerMove={(e) => {
          const { x, y, w } = local(e);
          const p = press.current;
          if (!p) { setHover(hitAt(x, y, w) >= 0); return; }
          if (p.index === null) return;
          if (!p.moved && Math.abs(x - p.x0) < MOVE_PX) return;
          p.moved = true;
          const pos = Math.max(0, Math.min(samples.length - 1, toPos(x, w)));
          const next = markers.slice();
          next[p.index] = pos;
          p.index = set(next, p.index).idx;
        }}
        onPointerUp={(e) => {
          const p = press.current;
          press.current = null;
          if (!p) return;
          const { x, w } = local(e);
          if (p.index !== null) {
            if (!p.moved) onPick?.(p.index, markers); // simple clic sur un repère : on entend sa tranche
            return;
          }
          // Clic dans le vide (sans glisser) : nouveau repère.
          if (Math.abs(x - p.x0) >= MOVE_PX || markers.length >= max) return;
          const { list, idx } = set([...markers, toPos(p.x0, w)], markers.length);
          if (idx !== null) onPick?.(idx, list);
        }}
        onPointerLeave={() => setHover(false)}
        onPointerCancel={() => { press.current = null; }}
        onKeyDown={(e) => {
          if (selected === null) return;
          if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault();
            onChange(markers.filter((_, i) => i !== selected));
            onSelect(null);
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            const step = Math.round(SAMPLE_RATE * (e.shiftKey ? 0.001 : 0.01)) * (e.key === 'ArrowLeft' ? -1 : 1);
            const next = markers.slice();
            next[selected] = Math.max(0, Math.min(samples.length - 1, next[selected]! + step));
            set(next, selected);
          }
        }} />
      <div className="row wrap">
        <label className="field-inline">zoom
          <input type="range" min={1} max={32} step={1} value={zoom} onChange={(e) => setZoom(Number(e.target.value))} />
        </label>
        {zoom > 1 && (
          <label className="field-inline">position
            <input type="range" min={0} max={1000} value={Math.round(scroll * 1000)} onChange={(e) => setScroll(Number(e.target.value) / 1000)} />
          </label>
        )}
        <span className="label">{markers.length} / {max} repères · {(samples.length / SAMPLE_RATE).toFixed(2).replace('.', ',')} s</span>
      </div>
    </div>
  );
}
