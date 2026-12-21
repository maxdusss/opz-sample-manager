// Début et fin d'un son one-shot : deux repères à glisser sur la forme d'onde. Non destructif : le son d'origine reste
// entier, seuls `start` et `end` changent (en images, sur le son d'origine, avant l'envers et le ×2).

import { L, locale } from '../i18n';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SAMPLE_RATE } from '../core/op1meta';

interface Props {
  x: Int16Array;
  start: number;
  end: number;
  /** Appelé au relâché, après l'aimantation au passage par zéro. */
  onChange: (start: number, end: number) => void;
}

const MIN = Math.round(SAMPLE_RATE * 0.005); // 5 ms au moins entre début et fin
const secs = (frames: number) => `${(frames / SAMPLE_RATE).toFixed(3).replace('.', L(',', '.'))} s`;

/** Le passage par zéro le plus proche (à ± 2 ms), pour couper sans clic. */
export function nearestZero(x: Int16Array, pos: number, radius = 88): number {
  let best = pos, d = Infinity;
  for (let i = Math.max(1, pos - radius); i < Math.min(x.length, pos + radius); i++) {
    if ((x[i - 1]! <= 0 && x[i]! >= 0) || (x[i - 1]! >= 0 && x[i]! <= 0)) {
      if (Math.abs(i - pos) < d) { d = Math.abs(i - pos); best = i; }
    }
  }
  return best;
}

/** Le son entre `start` et `end`, avec un fondu de 1,5 ms aux bords coupés. */
export function trimmed(x: Int16Array, start = 0, end = x.length): Int16Array {
  const s = Math.max(0, Math.min(start, x.length)), e = Math.max(s, Math.min(end, x.length));
  if (s === 0 && e === x.length) return x;
  const out = x.slice(s, e);
  const f = Math.min(64, out.length >> 1);
  for (let i = 0; i < f; i++) {
    if (s > 0) out[i] = Math.round(out[i]! * (i / f));
    if (e < x.length) out[out.length - 1 - i] = Math.round(out[out.length - 1 - i]! * (i / f));
  }
  return out;
}

export function TrimWave({ x, start, end, onChange }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [w, setW] = useState(400);
  const [drag, setDrag] = useState<{ which: 'start' | 'end'; pos: number } | null>(null);
  const s = drag?.which === 'start' ? drag.pos : start;
  const e = drag?.which === 'end' ? drag.pos : end;
  const len = x.length;

  const peaks = useMemo(() => {
    const n = Math.max(1, Math.round(w));
    const out = new Float32Array(n);
    let top = 1;
    for (let i = 0; i < len; i += 4) top = Math.max(top, Math.abs(x[i]!));
    for (let p = 0; p < n; p++) {
      let m = 0;
      const a = Math.floor((p / n) * len), b = Math.floor(((p + 1) / n) * len);
      for (let i = a; i < b; i++) m = Math.max(m, Math.abs(x[i]!));
      out[p] = m / top;
    }
    return out;
  }, [x, len, w]);

  useLayoutEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const ro = new ResizeObserver(() => setW(c.clientWidth || 400));
    ro.observe(c);
    setW(c.clientWidth || 400);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const h = c.clientHeight || 80;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const xs = (s / len) * w, xe = (e / len) * w;
    for (let p = 0; p < peaks.length; p++) {
      const a = peaks[p]! * (h / 2 - 2);
      g.fillStyle = p >= xs && p <= xe ? '#000' : '#c8c8c8';
      g.fillRect(p, h / 2 - a, 1, Math.max(1, a * 2));
    }
    g.fillStyle = 'rgba(255,255,255,.55)';
    g.fillRect(0, 0, xs, h);
    g.fillRect(xe, 0, w - xe, h);
    g.fillStyle = '#000';
    g.font = '600 11px Barlow, sans-serif';
    g.fillRect(Math.round(xs), 0, 2, h);
    g.fillRect(Math.round(xs), 0, 36, 14);
    g.fillRect(Math.round(xe) - 2, 0, 2, h);
    g.fillRect(Math.round(xe) - 26, h - 14, 26, 14);
    g.fillStyle = '#fff';
    g.fillText(L('début', 'start'), Math.round(xs) + 4, 11);
    g.fillText(L('fin', 'end'), Math.round(xe) - (L('fin', 'end') === 'end' ? 24 : 21), h - 3);
  }, [peaks, s, e, len, w]);

  const posAt = (ev: React.PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return Math.round(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * len);
  };

  const down = (ev: React.PointerEvent) => {
    if (ev.button !== 0) return;
    const pos = posAt(ev);
    // le repère le plus proche ; un clic ailleurs l'y amène
    const which = Math.abs(pos - start) <= Math.abs(pos - end) ? 'start' : 'end';
    (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
    setDrag({ which, pos: clampPos(which, pos) });
  };
  const clampPos = (which: 'start' | 'end', pos: number) =>
    which === 'start' ? Math.max(0, Math.min(pos, end - MIN)) : Math.min(len, Math.max(pos, start + MIN));
  const move = (ev: React.PointerEvent) => {
    if (!drag) return;
    setDrag({ which: drag.which, pos: clampPos(drag.which, posAt(ev)) });
  };
  const up = (ev: React.PointerEvent) => {
    if (!drag) return;
    let pos = clampPos(drag.which, posAt(ev));
    if (!ev.altKey && pos > 0 && pos < len) pos = clampPos(drag.which, nearestZero(x, pos));
    setDrag(null);
    if (drag.which === 'start') { if (pos !== start) onChange(pos, end); }
    else if (pos !== end) onChange(start, pos);
  };

  const cut = start > 0 || end < len;
  return (
    <div className="trim">
      <canvas ref={canvas} className="trim-wave" role="img"
        aria-label={L(`Début ${secs(start)}, fin ${secs(end)} sur ${secs(len)}`, `Start ${secs(start)}, end ${secs(end)} of ${secs(len)}`)}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDrag(null)}
        onDoubleClick={() => onChange(0, len)} />
      <div className="row trim-info">
        <span className="label">
          {L('début', 'start')} {secs(s)} · {L('fin', 'end')} {secs(e)} · {secs(e - s)}{cut ? ` (${L('sur', 'of')} ${secs(len)})` : ''}
        </span>
        <button type="button" className="btn small" disabled={!cut} onClick={() => onChange(0, len)}>{L('tout le son', 'whole sound')}</button>
      </div>
    </div>
  );
}
