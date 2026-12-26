// L'onglet « tape » : un magnéto 4 pistes stéréo de 5 minutes, comme la bande de l'OP-1, qui enregistre la sortie
// audio de l'OP-Z. Le moteur est dans tape/engine.ts.
//   espace : lecture / arrêt · R : enregistrer · clic sur la bande : y placer la tête
import { useCallback, useEffect, useRef, useState } from 'react';
import { L } from '../i18n';
import { download } from './backups';
import { PEAKS, SECONDS, TRACKS, TapeEngine } from './tape/engine';

const fmt = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;

function Reel({ angle }: { angle: number }) {
  return (
    <svg className="tape-reel" viewBox="-50 -50 100 100" aria-hidden="true">
      <circle r="46" fill="none" stroke="currentColor" strokeWidth="2" />
      <g transform={`rotate(${angle})`}>
        {[0, 120, 240].map((a) => <rect key={a} x="-4" y="-40" width="8" height="24" transform={`rotate(${a})`} fill="currentColor" />)}
      </g>
      <circle r="9" fill="none" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

/** La forme d'onde d'une piste dans la fenêtre visible [start, start + span] (secondes). */
function Lane({ peaks, version, start, span, onSeek }: { peaks: Float32Array; version: number; start: number; span: number; onSeek: (s: number) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(c.clientWidth * dpr)), h = Math.max(1, Math.round(c.clientHeight * dpr));
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
    const g = c.getContext('2d')!;
    g.clearRect(0, 0, w, h);
    g.fillStyle = getComputedStyle(c).color;
    const a = start * PEAKS, per = (span * PEAKS) / w;
    for (let x = 0; x < w; x++) {
      let m = 0;
      const i0 = Math.floor(a + x * per), i1 = Math.max(i0 + 1, Math.floor(a + (x + 1) * per));
      for (let i = i0; i < i1 && i < peaks.length; i++) if (peaks[i]! > m) m = peaks[i]!;
      if (m > 0.002) { const y = Math.max(1, m * h); g.fillRect(x, (h - y) / 2, 1, y); }
    }
  }, [peaks, version, start, span]);
  return (
    <canvas ref={ref} className="tape-wave"
      onPointerDown={(e) => { const r = e.currentTarget.getBoundingClientRect(); onSeek(start + ((e.clientX - r.left) / r.width) * span); }} />
  );
}

const SPANS = [300, 60, 20] as const;

export function Tape({ active }: { active: boolean }) {
  const [engine, setEngine] = useState<TapeEngine | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const [version, setVersion] = useState(0);
  const lastPeaks = useRef(0);
  /** La fenêtre visible : sa durée (5 min, 1 min, 20 s) et son début, qui suit la tête. */
  const [span, setSpan] = useState<number>(60);
  const viewStart = useRef(0);
  const [format, setFormat] = useState<'flac' | 'wav'>(() => (localStorage.getItem('samplez-tape-format') === 'wav' ? 'wav' : 'flac'));
  useEffect(() => { localStorage.setItem('samplez-tape-format', format); }, [format]);

  // le moteur s'ouvre à la première visite de l'onglet (la bande revient d'IndexedDB)
  useEffect(() => {
    if (!active || engine) return;
    let gone = false;
    TapeEngine.open().then((e) => { if (gone) void e.dispose(); else setEngine(e); }).catch((e: Error) => setError(e.message));
    return () => { gone = true; };
  }, [active, engine]);

  useEffect(() => () => { void engine?.dispose(); }, [engine]);

  // rafraîchir : la tête à chaque image pendant la lecture, la forme d'onde au plus 8 fois par seconde
  useEffect(() => {
    if (!engine) return;
    let raf = 0;
    const loop = () => {
      setTick((t) => t + 1);
      const now = performance.now();
      if (engine.state === 'rec' && now - lastPeaks.current > 120) { lastPeaks.current = now; setVersion((v) => v + 1); }
      if (engine.state !== 'stop' || engine.inputOpen) raf = requestAnimationFrame(loop);
    };
    const off = engine.subscribe(() => {
      setVersion((v) => v + 1);
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(loop);
    });
    return () => { off(); cancelAnimationFrame(raf); };
  }, [engine]);

  // en quittant l'onglet : on arrête la bande
  useEffect(() => { if (!active) engine?.stop(); }, [active, engine]);

  const guard = useCallback(async (fn: () => unknown) => {
    setError(null);
    try { await fn(); } catch (e) {
      const err = e as Error;
      setError(err.name === 'NotAllowedError'
        ? L('Accès au micro refusé : autorise-le dans Chrome (icône à gauche de l’adresse) pour enregistrer l’OP-Z.', 'Microphone access denied: allow it in Chrome (icon left of the address) to record the OP-Z.')
        : err.message === 'arm a track first' ? L('Arme d’abord une piste (bouton ● de la piste).', 'Arm a track first (its ● button).') : err.message);
    }
  }, []);

  const playStop = useCallback(() => { if (!engine) return; if (engine.state === 'stop') void guard(() => engine.play()); else engine.stop(); }, [engine, guard]);
  const record = useCallback(() => { if (!engine) return; if (engine.state === 'rec') engine.stop(); else void guard(() => engine.record()); }, [engine, guard]);

  useEffect(() => {
    if (!active || !engine) return;
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('input, select, textarea, [contenteditable="true"]') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.code === 'Space') { e.preventDefault(); playStop(); }
      else if (e.key === 'r' || e.key === 'R') { e.preventDefault(); record(); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [active, engine, playStop, record]);

  if (!engine) {
    return (
      <section className="tape">
        <h2>tape</h2>
        <p className="label">{error ?? L('ouverture de la bande…', 'opening the tape…')}</p>
      </section>
    );
  }

  const pos = engine.position();
  if (pos < viewStart.current || pos > viewStart.current + span) viewStart.current = Math.max(0, Math.min(SECONDS - span, Math.floor(pos / span) * span));
  if (viewStart.current > SECONDS - span) viewStart.current = Math.max(0, SECONDS - span);
  const v0 = viewStart.current;
  const tick = span >= 300 ? 30 : span >= 60 ? 5 : 1;
  const angle = (pos * 120) % 360;
  const used = engine.end();
  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');

  return (
    <section className="tape" aria-label="tape">
      <div className="tape-head">
        <h2>tape</h2>
        <div className="tape-deck">
          <Reel angle={angle} />
          <div className="tape-time" aria-live="off">
            <strong>{fmt(pos)}</strong>
            <span className="label"> / {fmt(SECONDS)}</span>
          </div>
          <Reel angle={angle * 0.8} />
        </div>
        <div className="row tape-transport">
          <button type="button" className="btn" onClick={() => engine.rewind()} aria-label={L('Rembobiner', 'Rewind')} title={L('rembobiner', 'rewind')}>⏮</button>
          <button type="button" className={`btn ${engine.state === 'play' ? 'primary' : ''}`} onClick={playStop}
            aria-label={engine.state === 'stop' ? L('Lecture', 'Play') : L('Arrêt', 'Stop')} title={L('espace', 'space')}>
            {engine.state === 'stop' ? '▶' : '■'}</button>
          <button type="button" className={`btn tape-rec ${engine.state === 'rec' ? 'on' : ''}`} onClick={record} disabled={!engine.armed.size && engine.state !== 'rec'}
            aria-label={L('Enregistrer', 'Record')} title={L('R : enregistrer sur les pistes armées', 'R: record on the armed tracks')}>●</button>
          <button type="button" className="btn small ghost" disabled={!engine.canUndo} onClick={() => engine.undo()}>{L('annuler la prise', 'undo take')}</button>
        </div>
        <div className="tape-input">
          {engine.inputOpen
            ? <>
              <span className={`label ${engine.inputIsOpz ? '' : 'warn'}`} title={engine.inputLabel}>
                {engine.inputIsOpz ? L('entrée : OP-Z', 'input: OP-Z') : L(`entrée : ${engine.inputLabel} (OP-Z introuvable)`, `input: ${engine.inputLabel} (OP-Z not found)`)}
              </span>
              <span className="tape-meter" aria-label={L('Niveau d’entrée', 'Input level')}><span style={{ width: `${Math.min(100, Math.round(engine.level * 100))}%` }} className={engine.level > 0.98 ? 'clip' : ''} /></span>
              <button type="button" className="btn small ghost" onClick={() => engine.closeInput()}>{L('fermer l’entrée', 'close input')}</button>
            </>
            : <button type="button" className="btn small" onClick={() => void guard(() => engine.openInput())}>{L('écouter l’OP-Z', 'listen to the OP-Z')}</button>}
        </div>
      </div>

      {error && <p className="msg err" role="alert">{error}</p>}

      <div className="tape-lanes">
        <div className="tape-ruler" aria-hidden="true">
          {Array.from({ length: Math.floor(span / tick) + 1 }, (_, i) => {
            const sec = v0 + i * tick;
            const label = span >= 300 ? (sec % 60 === 0 ? `${sec / 60}:00` : '') : span >= 60 ? (sec % 15 === 0 ? fmt(sec).replace(/\.0$/, '') : '') : (sec % 5 === 0 ? fmt(sec).replace(/\.0$/, '') : '');
            return <span key={sec} className={label ? 'major' : ''} style={{ left: `${(i * tick / span) * 100}%` }}>{label}</span>;
          })}
        </div>
        {Array.from({ length: TRACKS }, (_, t) => {
          const m = engine.mix[t]!;
          const has = engine.blocks[t]!.size > 0;
          return (
            <div key={t} className={`tape-lane ${engine.armed.has(t) ? 'armed' : ''}`}>
              <div className="tape-ctl">
                <span className="tape-num">{t + 1}</span>
                <button type="button" className={`chip tape-arm ${engine.armed.has(t) ? 'on' : ''}`} aria-pressed={engine.armed.has(t)}
                  disabled={engine.state === 'rec'} onClick={() => engine.setArmed(t, !engine.armed.has(t))}
                  title={L('armer : enregistrer sur cette piste', 'arm: record on this track')} aria-label={L(`Armer la piste ${t + 1}`, `Arm track ${t + 1}`)}>●</button>
                <button type="button" className={`chip ${m.mute ? 'on' : ''}`} aria-pressed={m.mute} onClick={() => engine.setMix(t, { mute: !m.mute })}
                  aria-label={L(`Couper la piste ${t + 1}`, `Mute track ${t + 1}`)}>M</button>
                <button type="button" className={`chip ${m.solo ? 'on' : ''}`} aria-pressed={m.solo} onClick={() => engine.setMix(t, { solo: !m.solo })}
                  aria-label={L(`Piste ${t + 1} en solo`, `Solo track ${t + 1}`)}>S</button>
                <input type="range" min={0} max={1.2} step={0.01} value={m.gain} onChange={(e) => engine.setMix(t, { gain: Number(e.target.value) })}
                  aria-label={L(`Volume de la piste ${t + 1}`, `Track ${t + 1} volume`)} title={`${Math.round(m.gain * 100)} %`} />
                <input type="range" min={-1} max={1} step={0.01} value={m.pan} className="tape-pan" onChange={(e) => engine.setMix(t, { pan: Number(e.target.value) })}
                  onDoubleClick={() => engine.setMix(t, { pan: 0 })}
                  aria-label={L(`Panoramique de la piste ${t + 1}`, `Track ${t + 1} pan`)} title={L('pan (double-clic : centre)', 'pan (double-click: centre)')} />
                <button type="button" className="chip" disabled={!has} onClick={() => void guard(async () => download(`chumz tape ${t + 1} ${stamp()}.${format}`, await engine.exportTrack(t, format), `audio/${format}`))}
                  aria-label={L(`Exporter la piste ${t + 1}`, `Export track ${t + 1}`)} title={L(`exporter en .${format}`, `export as .${format}`)}>⤓</button>
                <button type="button" className="chip" disabled={!has} onClick={() => { if (confirm(L(`Effacer la piste ${t + 1} ?`, `Erase track ${t + 1}?`))) engine.clearTrack(t); }}
                  aria-label={L(`Effacer la piste ${t + 1}`, `Erase track ${t + 1}`)}>✕</button>
              </div>
              <Lane peaks={engine.peaks[t]!} version={version} start={v0} span={span} onSeek={(s) => engine.seek(s)} />
            </div>
          );
        })}
        <div className="tape-playhead" style={{ left: `calc(var(--tape-ctl) + (100% - var(--tape-ctl)) * ${(pos - v0) / span})` }} aria-hidden="true" />
      </div>

      <div className="row tape-foot">
        <span className="row tape-zoom" role="group" aria-label={L('Zoom', 'Zoom')}>
          {SPANS.map((z) => <button key={z} type="button" className={`chip ${span === z ? 'on' : ''}`} aria-pressed={span === z} onClick={() => setSpan(z)}>{z >= 60 ? `${z / 60} min` : `${z} s`}</button>)}
        </span>
        <span className="label">
          {used ? L(`enregistré jusqu’à ${fmt(used)} · ${engine.megabytes().toFixed(1)} Mo (FLAC : ${Math.round(engine.ratio() * 100)} % du brut)`,
            `recorded up to ${fmt(used)} · ${engine.megabytes().toFixed(1)} MB (FLAC: ${Math.round(engine.ratio() * 100)} % of raw)`) : L('bande vierge', 'blank tape')}
          {` · ${engine.rate / 1000} kHz · ${L('stéréo', 'stereo')}`}
        </span>
        <button type="button" className="btn small" disabled={!used} onClick={() => void guard(async () => download(`chumz tape mix ${stamp()}.${format}`, await engine.exportMix(format), `audio/${format}`))}>{L(`exporter le mix (.${format})`, `export the mix (.${format})`)}</button>
        <span className="row tape-zoom" role="group" aria-label={L('Format d’export', 'Export format')}>
          {(['flac', 'wav'] as const).map((f) => <button key={f} type="button" className={`chip ${format === f ? 'on' : ''}`} aria-pressed={format === f} onClick={() => setFormat(f)}>.{f}</button>)}
        </span>
        <button type="button" className="btn small ghost" disabled={!used} onClick={() => { if (confirm(L('Effacer toute la bande ? (4 pistes)', 'Erase the whole tape? (4 tracks)'))) void engine.clearTape(); }}>{L('effacer la bande', 'erase the tape')}</button>
        <span className="label tape-help">{L('espace : lecture · R : enregistrer · clic sur la bande : placer la tête · les pistes armées (●) reçoivent la sortie de l’OP-Z, les autres jouent',
          'space: play · R: record · click the tape: move the head · armed tracks (●) get the OP-Z’s output, the others play')}</span>
      </div>
    </section>
  );
}
