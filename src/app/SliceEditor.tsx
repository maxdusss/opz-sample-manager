import { L, locale } from '../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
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
  /** Titre affiché en plein écran. */
  title?: string;
}

const GRAB_PX = 10; // autour de la ligne d'un repère
const FLAG_W = 18; // le carré numéroté, à droite de la ligne
const FLAG_H = 16;
const MOVE_PX = 4; // en deçà, c'est un clic, pas un glissement
const MAX_ZOOM = 1024; // assez pour voir chaque échantillon

/** Touches qui jouent les tranches, par position sur le clavier (même en AZERTY) : 1…0, puis Q…P, puis A…F (24). */
export const SLICE_KEYS = ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0',
  'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP', 'KeyA', 'KeyS', 'KeyD', 'KeyF'];
export const sliceKeyLabel = (i: number) => (i < 10 ? String((i + 1) % 10) : SLICE_KEYS[i]!.slice(3));

const secs = (frames: number) => `${(frames / SAMPLE_RATE).toFixed(3).replace('.', L(',', '.'))} s`;

/**
 * Forme d'onde d'un long son avec des repères de découpe. Clic dans le vide : ajoute un repère ; clic sur un repère
 * (sa ligne ou son numéro) : le choisit et fait entendre sa tranche ; glisser : le déplace ;
 * Suppr / Retour arrière : retire le repère choisi ; flèches : le déplace de 10 ms (Maj : 1 ms) ; [ et ] : repère
 * précédent / suivant. Zoom (molette avec ⌘ ou Ctrl, ou sans touche en plein écran) centré sur le pointeur.
 */
export function SliceEditor({ samples, markers, onChange, selected, onSelect, onPick, max = 24, title }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [zoom, setZoom] = useState(1);
  const [scroll, setScroll] = useState(0); // 0..1, début de la fenêtre visible
  const [full, setFull] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  /** Repère attrapé (index), point de départ, et s'il a vraiment bougé ; ou un clic dans le vide (index null). */
  const press = useRef<{ index: number | null; x0: number; moved: boolean } | null>(null);
  const [hover, setHover] = useState(false);

  const len = samples.length;
  /** Affichage seulement : la forme d'onde remplit la hauteur, même pour un son peu fort. */
  const peakAll = useMemo(() => { let m = 1; for (let i = 0; i < samples.length; i += 2) m = Math.max(m, Math.abs(samples[i]!)); return m; }, [samples]);
  const visible = Math.max(8, Math.floor(len / zoom));
  const start = Math.max(0, Math.min(len - visible, Math.floor(scroll * (len - visible))));
  const toX = (pos: number, w: number) => ((pos - start) / visible) * w;
  const toPos = (x: number, w: number) => Math.round(start + (x / w) * visible);

  useEffect(() => { if (zoom === 1) setScroll(0); }, [zoom]);

  // Le dessin suit la taille réelle du cadre (il change avec la fenêtre et en plein écran).
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const ro = new ResizeObserver(() => setSize({ w: c.clientWidth, h: c.clientHeight }));
    ro.observe(c);
    return () => ro.disconnect();
  }, [full]); // le cadre change d'élément en passant en plein écran

  // Échap quitte le plein écran.
  useEffect(() => {
    if (!full) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setFull(false); } };
    window.addEventListener('keydown', k);
    setTimeout(() => canvas.current?.focus(), 0);
    return () => window.removeEventListener('keydown', k);
  }, [full]);

  useEffect(() => {
    const c = canvas.current;
    if (!c || !size.w || !size.h) return;
    const dpr = devicePixelRatio;
    const w = (c.width = Math.round(size.w * dpr));
    const h = (c.height = Math.round(size.h * dpr));
    const g = c.getContext('2d')!;
    g.clearRect(0, 0, w, h);
    // Fond alterné par tranche, pour lire les découpes d'un coup d'œil.
    markers.forEach((m, i) => {
      if (i % 2) return;
      const x0 = Math.max(0, toX(m, w)), x1 = Math.min(w, toX(markers[i + 1] ?? len, w));
      if (x1 > x0) { g.fillStyle = '#efefef'; g.fillRect(x0, 0, x1 - x0, h); }
    });
    const mid = h / 2, amp = (h - 24 * dpr) / 2;
    // Hauteur ajustée à la partie visible (un coup faible remplit le cadre quand on zoome dessus), sans grossir plus
    // de 32 fois : le souffle des silences reste petit.
    let vp = 1;
    const stride = Math.max(1, Math.floor(visible / 20000));
    for (let i = start; i < Math.min(len, start + visible); i += stride) vp = Math.max(vp, Math.abs(samples[i]!));
    const ref = Math.max(vp, peakAll / 32);
    g.fillStyle = '#000';
    const per = visible / w;
    if (per >= 1) {
      for (let x = 0; x < w; x++) {
        const a = start + Math.floor(x * per), b = Math.min(len, start + Math.floor((x + 1) * per));
        let peak = 0;
        for (let i = a; i < b; i++) peak = Math.max(peak, Math.abs(samples[i]!));
        const ph = Math.min(1, peak / ref) * amp * 2;
        if (ph > 0) g.fillRect(x, mid - ph / 2, 1, Math.max(1, ph));
      }
    } else {
      // Très zoomé : on voit chaque échantillon, relié par une ligne.
      g.strokeStyle = '#000';
      g.lineWidth = dpr;
      g.beginPath();
      for (let i = start; i <= Math.min(len - 1, start + visible); i++) {
        const x = toX(i, w), y = mid - (samples[i]! / ref) * amp;
        if (i === start) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
      if (w / visible > 6) for (let i = start; i <= Math.min(len - 1, start + visible); i++) g.fillRect(toX(i, w) - dpr, mid - (samples[i]! / ref) * amp - dpr, 2 * dpr, 2 * dpr);
    }
    g.fillStyle = '#d0d0d0';
    g.fillRect(0, Math.round(mid), w, Math.max(1, dpr / 2));
    g.font = `${11 * dpr}px Barlow, sans-serif`;
    markers.forEach((m, i) => {
      const x = toX(m, w);
      if (x < -2 || x > w + 2) return;
      const on = i === selected;
      g.fillStyle = '#000';
      g.fillRect(Math.round(x) - (on ? dpr : 0), 0, on ? 3 * dpr : dpr, h);
      // le numéro de la tranche, et sa touche quand ce n'est plus son chiffre (10 = 0, 11 = Q…)
      const tag = i < 9 ? String(i + 1) : `${i + 1}·${sliceKeyLabel(i)}`;
      g.fillRect(Math.round(x), 0, (i < 9 ? 16 : 34) * dpr, 14 * dpr);
      g.fillStyle = '#fff';
      g.fillText(tag, Math.round(x) + 3 * dpr, 11 * dpr);
    });
  }, [samples, markers, selected, zoom, scroll, start, visible, size, len, peakAll]); // eslint-disable-line react-hooks/exhaustive-deps

  const local = (e: React.PointerEvent | React.WheelEvent) => {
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

  /** Zoom en gardant sous le pointeur (ou au centre) le même endroit du son. */
  const zoomAt = (z: number, x: number, w: number) => {
    const nz = Math.max(1, Math.min(MAX_ZOOM, z));
    const pos = toPos(x, w);
    const nv = Math.max(8, Math.floor(len / nz));
    const ns = Math.max(0, Math.min(len - nv, Math.round(pos - (x / w) * nv)));
    setZoom(nz);
    setScroll(len - nv > 0 ? ns / (len - nv) : 0);
  };

  /** Amène le repère choisi au centre (après un zoom au curseur ou une sélection au clavier). */
  const center = (i: number | null) => {
    if (i === null || zoom === 1) return;
    const m = markers[i]!;
    const ns = Math.max(0, Math.min(len - visible, m - visible / 2));
    setScroll(len - visible > 0 ? ns / (len - visible) : 0);
  };

  // Les touches 1, 2, 3… jouent les tranches tant que l'éditeur est visible (pas quand on tape dans un champ).
  const latest = useRef({ markers, onPick, onSelect });
  latest.current = { markers, onPick, onSelect };
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const { markers: list, onPick: pick, onSelect: select } = latest.current;
      if (!pick || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (!canvas.current || !canvas.current.getClientRects().length) return; // onglet caché
      const i = SLICE_KEYS.indexOf(e.code);
      if (i < 0 || i >= list.length) return;
      e.preventDefault();
      select?.(i);
      pick(i, list);
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const editor = (
    <canvas ref={canvas} className="slice-wave" tabIndex={0} role="application"
      aria-label={L(`Éditeur de découpe : ${markers.length} repères. Clic pour ajouter, glisser pour déplacer, Suppr pour retirer, flèches pour ajuster.`, `Slice editor: ${markers.length} markers. Click to add, drag to move, Delete to remove, arrows to nudge.`)}
      style={{ cursor: hover ? 'ew-resize' : 'crosshair' }}
      onWheel={(e) => {
        const { x, w } = local(e);
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || (e.shiftKey && zoom > 1)) {
          // Défilement horizontal (pavé tactile, ou Maj + molette).
          const d = (e.shiftKey ? e.deltaY : e.deltaX) / w * visible;
          const ns = Math.max(0, Math.min(len - visible, start + d));
          setScroll(len - visible > 0 ? ns / (len - visible) : 0);
          return;
        }
        if (!full && !e.metaKey && !e.ctrlKey) return; // en page, la molette seule ne zoome pas
        // Un cran de molette ≈ ×1,25 ; un pavé tactile donne des petits pas, donc un zoom doux.
        zoomAt(zoom * Math.exp(-Math.max(-100, Math.min(100, e.deltaY)) * 0.0022), x, w);
      }}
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
        const pos = Math.max(0, Math.min(len - 1, toPos(x, w)));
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
        if (e.key === '[' || e.key === ']') {
          e.preventDefault();
          if (!markers.length) return;
          const i = selected === null ? 0 : Math.max(0, Math.min(markers.length - 1, selected + (e.key === ']' ? 1 : -1)));
          onSelect(i);
          center(i);
          return;
        }
        if (selected === null) return;
        if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault();
          onChange(markers.filter((_, i) => i !== selected));
          onSelect(null);
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          const step = (e.altKey ? 1 : Math.round(SAMPLE_RATE * (e.shiftKey ? 0.001 : 0.01))) * (e.key === 'ArrowLeft' ? -1 : 1);
          const next = markers.slice();
          next[selected] = Math.max(0, Math.min(len - 1, next[selected]! + step));
          set(next, selected);
        } else if (e.key === ' ' && onPick) {
          e.preventDefault();
          onPick(selected, markers);
        }
      }} />
  );

  const info = (
    <span className="label">
      {selected !== null && markers[selected] !== undefined ? `${L('repère', 'marker')} ${selected + 1} : ${secs(markers[selected]!)}${zoom >= 16 ? ` (${L('échantillon', 'sample')} ${markers[selected]!.toLocaleString(locale())})` : ''} · ` : ''}
      {markers.length} / {max} {L('repères', 'markers')} · {(len / SAMPLE_RATE).toLocaleString(locale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} s
      {zoom > 1 ? ` · zoom ×${zoom < 10 ? zoom.toLocaleString(locale(), { maximumFractionDigits: 1 }) : Math.round(zoom)}` : ''}
      {onPick && markers.length > 0 ? ` · ${L('touches', 'keys')} ${markers.length > 10 ? '1…0, Q…' : '1…'}${sliceKeyLabel(Math.min(markers.length, 24) - 1)} : ${L('écouter', 'play')}` : ''}
    </span>
  );

  const zoomControls = (
    <>
      <label className="field-inline">zoom
        <input type="range" min={0} max={1000} value={Math.round((Math.log(zoom) / Math.log(MAX_ZOOM)) * 1000)}
          aria-valuetext={`×${Math.round(zoom)}`}
          onChange={(e) => {
            const z = MAX_ZOOM ** (Number(e.target.value) / 1000);
            const w = canvas.current?.clientWidth ?? 1;
            const x = selected !== null && markers[selected] !== undefined ? Math.max(0, Math.min(w, toX(markers[selected]!, w))) : w / 2;
            zoomAt(z, x, w);
          }} />
      </label>
      {zoom > 1 && (
        <label className="field-inline">position
          <input type="range" min={0} max={1000} value={Math.round(scroll * 1000)} onChange={(e) => setScroll(Number(e.target.value) / 1000)} />
        </label>
      )}
    </>
  );

  if (full) {
    return (
      <div className="slicer slicer-full" role="dialog" aria-modal="true" aria-label={`${L('Découpe en plein écran', 'Full-screen slicing')}${title ? ` : ${title}` : ''}`}>
        <div className="row wrap">
          <h2>{title ?? L('découpe', 'slicing')}</h2>
          {info}
          <span className="row">
            <button type="button" className="btn" disabled={selected === null || !onPick} onClick={() => selected !== null && onPick?.(selected, markers)}>
              {L('écouter la tranche', 'play slice')}{selected !== null ? ` ${selected + 1}` : ''}
            </button>
            <button type="button" className="btn primary" onClick={() => setFull(false)}>{L('terminé (Échap)', 'done (Esc)')}</button>
          </span>
        </div>
        {editor}
        <div className="row wrap">
          {zoomControls}
          <span className="label">{L('Molette : zoom au pointeur · Maj + molette ou pavé : défiler · [ ] : repère précédent / suivant · flèches : 10 ms (Maj : 1 ms, ⌥ : 1 échantillon) · espace : écouter', 'Wheel: zoom at the pointer · Shift + wheel or trackpad: scroll · [ ]: previous / next marker · arrows: 10 ms (Shift: 1 ms, ⌥: 1 sample) · space: play')}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="slicer">
      {editor}
      <div className="row wrap">
        {zoomControls}
        {info}
        <button type="button" className="btn small" onClick={() => setFull(true)} title={L('Ouvrir la forme d’onde en plein écran', 'Open the waveform full screen')}>⤢ {L('plein écran', 'full screen')}</button>
      </div>
    </div>
  );
}
