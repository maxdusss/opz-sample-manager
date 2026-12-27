// L'onglet « tape » : un magnéto 4 pistes stéréo de 5 minutes, comme la bande de l'OP-1, qui enregistre la sortie
// audio de l'OP-Z. Le moteur est dans tape/engine.ts.
//   espace : lecture / arrêt · R : enregistrer · clic sur la bande : y placer la tête
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clearLearnedJog, learnedJog, startJogLearn, stopJogLearn, setOpzJog, setOpzDoubleStop, setOpzNudger, requestOpzPlay, getOpzTempo, isOpzLinked, isOpzPlaying, setWantOpzSession, subscribeOpzLink, subscribeOpzPlay, subscribeOpzTempo } from '../live/optempo';
import { gridOffset, onsets } from '../core/onsets';
import { flatEq, isFlat } from '../core/eq';
import { wav16 } from './tape/engine';
import { L } from '../i18n';
import { download } from './backups';
import { PEAKS, SECONDS, TRACKS, TapeEngine } from './tape/engine';

const fmt = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;

/** Une bobine : sa galette de bande (rayon selon ce qu'elle porte) et son moyeu à trois branches qui tourne. */
function Reel({ cx, cy, pack, angle }: { cx: number; cy: number; pack: number; angle: number }) {
  return (
    <g>
      <circle cx={cx} cy={cy} r={86} className="deck-flange" />
      <circle cx={cx} cy={cy} r={pack} className="deck-pack" />
      <g transform={`rotate(${angle} ${cx} ${cy})`}>
        {[0, 120, 240].map((a) => (
          <line key={a} x1={cx} y1={cy - 30} x2={cx} y2={cy - 74} transform={`rotate(${a} ${cx} ${cy})`} className="deck-spoke" />
        ))}
        {[60, 180, 300].map((a) => <rect key={a} x={cx - 3} y={cy - 27} width={6} height={9} transform={`rotate(${a} ${cx} ${cy})`} className="deck-fill" />)}
      </g>
      <circle cx={cx} cy={cy} r={22} className="deck-line" />
      <circle cx={cx} cy={cy} r={11} className="deck-line" />
      <circle cx={cx} cy={cy} r={3} className="deck-fill" />
    </g>
  );
}

/** Le point où une droite partant de (px, py) touche le cercle (cx, cy, r) ; `side` choisit l'une des deux tangentes. */
function tangent(px: number, py: number, cx: number, cy: number, r: number, side: 1 | -1): [number, number] {
  const dx = cx - px, dy = cy - py, d = Math.hypot(dx, dy);
  const a = Math.atan2(dy, dx), b = Math.asin(Math.min(1, r / d)) * side;
  const t = Math.sqrt(Math.max(0, d * d - r * r));
  return [px + t * Math.cos(a + b), py + t * Math.sin(a + b)];
}

const pad = (n: number) => String(Math.floor(n)).padStart(2, '0');

/** Le magnéto dessiné : deux bobines, la bande qui passe par les galets et la tête, le compteur et le niveau. */
function Deck({ pos, state, level, armed, recorded, cues }: { pos: number; state: string; level: number; armed: number[]; recorded: number; cues: number[] }) {
  const W = 640, H = 330;
  const LR = { x: 165, y: 112 }, RR = { x: 475, y: 112 };
  // la galette : pleine à gauche au début de la bande, pleine à droite à la fin
  const f = pos / SECONDS, rmin = 30, rmax = 80;
  const rl = Math.sqrt(rmin * rmin + (rmax * rmax - rmin * rmin) * (1 - f));
  const rr = Math.sqrt(rmin * rmin + (rmax * rmax - rmin * rmin) * f);
  // une bobine tourne d'autant plus vite que sa galette est petite (la bande défile à vitesse constante)
  const turns = (r: number) => (pos * 38) / r * (180 / Math.PI);
  const g1 = { x: 222, y: 236 }, g2 = { x: 268, y: 248 }, head = { x: 320, y: 252 }, g3 = { x: 372, y: 248 }, g4 = { x: 418, y: 236 };
  const [tlx, tly] = tangent(g1.x - 9, g1.y, LR.x, LR.y, rl, 1);
  const [trx, try_] = tangent(g4.x + 9, g4.y, RR.x, RR.y, rr, -1);
  const cs = Math.floor((pos * 100) % 100);
  const rec = state === 'rec';
  return (
    <svg className="tape-deck" viewBox={`0 0 ${W} ${H}`} role="img"
      aria-label={`tape ${pad(pos / 60)}:${pad(pos % 60)}${rec ? ' ●' : ''}`}>
      {/* le compteur */}
      <text x={W / 2} y={42} className="deck-time" textAnchor="middle">{pad(pos / 60)}:{pad(pos % 60)}:{pad(cs)}</text>
      {/* les pistes armées */}
      <g>
        {[0, 1, 2, 3].map((t) => (
          <g key={t} transform={`translate(${24 + t * 30} 12)`}>
            <rect width={24} height={24} className={armed.includes(t) ? 'deck-box on' : 'deck-box'} />
            <text x={12} y={18} textAnchor="middle" className={armed.includes(t) ? 'deck-num on' : 'deck-num'}>{t + 1}</text>
          </g>
        ))}
      </g>
      {/* le niveau d'entrée, à droite */}
      <g transform={`translate(${W - 26} 20)`}>
        <circle cx={6} cy={0} r={6} className={rec ? 'deck-rec on' : 'deck-rec'} />
        <line x1={6} y1={14} x2={6} y2={246} className="deck-line thin" />
        <rect x={2} y={246 - Math.min(1, level) * 232} width={8} height={Math.min(1, level) * 232} className={level > 0.98 ? 'deck-clip' : 'deck-fill'} />
      </g>
      <g transform="translate(0 24)">
      <Reel cx={LR.x} cy={LR.y} pack={rl} angle={-turns(rl)} />
      <Reel cx={RR.x} cy={RR.y} pack={rr} angle={-turns(rr)} />
      {/* le chemin de la bande */}
      <polyline className="deck-tape" points={`${tlx},${tly} ${g1.x - 9},${g1.y} ${g2.x},${g2.y + 11} ${head.x},${head.y + 12} ${g3.x},${g3.y + 11} ${g4.x + 9},${g4.y} ${trx},${try_}`} />
      {[g1, g4].map((g, i) => <circle key={i} cx={g.x} cy={g.y} r={9} className="deck-roller" />)}
      {[g2, g3].map((g, i) => (
        <g key={i} transform={`rotate(${-turns(11)} ${g.x} ${g.y})`}>
          <circle cx={g.x} cy={g.y} r={11} className="deck-roller" />
          <line x1={g.x - 7} y1={g.y} x2={g.x + 7} y2={g.y} className="deck-line" />
        </g>
      ))}
      {/* la tête */}
      <rect x={head.x - 13} y={head.y - 14} width={26} height={26} className={rec ? 'deck-head rec' : 'deck-head'} />
      <line x1={head.x} y1={head.y - 6} x2={head.x} y2={head.y + 8} className="deck-line" />
      </g>
      {/* toute la bande : 5 minutes, ce qui est enregistré, la position */}
      <g transform="translate(24 314)">
        <line x1={0} y1={0} x2={W - 48} y2={0} className="deck-line thin" />
        <line x1={0} y1={0} x2={((W - 48) * recorded) / SECONDS} y2={0} className="deck-line" />
        {[0, 1, 2, 3, 4, 5].map((m) => <line key={m} x1={((W - 48) * m) / 5} y1={-6} x2={((W - 48) * m) / 5} y2={0} className="deck-line thin" />)}
        {cues.map((c, i) => <g key={i} transform={`translate(${((W - 48) * c) / SECONDS} 0)`}>
          <path d="M -3.5 -12 L 3.5 -12 L 0 -6 Z" className="deck-cue" />
        </g>)}
        <circle cx={((W - 48) * pos) / SECONDS} cy={0} r={4} className={rec ? 'deck-rec on' : 'deck-fill'} />
      </g>
    </svg>
  );
}


/** La forme d'onde d'une piste dans la fenêtre visible [start, start + span] (secondes). */
function Lane({ peaks, version, start, span, grid }: { peaks: Float32Array; version: number; start: number; span: number; grid: Grid | null }) {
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
    if (grid) {
      // Lignes de grille : les temps en pâle, les mesures plus foncées ; on saute les lignes trop serrées.
      const px = (sec: number) => ((sec - start) / span) * w;
      const pxStep = (grid.step / span) * w, pxBar = (grid.bar / span) * w;
      for (const [step, color, min] of [[grid.step, '#ececec', 5 * dpr], [grid.bar, '#c4c4c4', 3 * dpr]] as const) {
        if ((step === grid.step ? pxStep : pxBar) < min) continue;
        g.fillStyle = color;
        for (let k = Math.ceil((start - grid.origin) / step); grid.origin + k * step <= start + span; k++) g.fillRect(Math.round(px(grid.origin + k * step)), 0, 1, h);
      }
    }
    g.fillStyle = getComputedStyle(c).color;
    const a = start * PEAKS, per = (span * PEAKS) / w;
    for (let x = 0; x < w; x++) {
      let m = 0;
      const i0 = Math.floor(a + x * per), i1 = Math.max(i0 + 1, Math.floor(a + (x + 1) * per));
      for (let i = i0; i < i1 && i < peaks.length; i++) if (peaks[i]! > m) m = peaks[i]!;
      if (m > 0.002) { const y = Math.max(1, m * h); g.fillRect(x, (h - y) / 2, 1, y); }
    }
  }, [peaks, version, start, span, grid?.step, grid?.bar, grid?.origin]);
  return <canvas ref={ref} className="tape-wave" />;
}

/** La grille de calage : un pas et une mesure, en secondes. */
interface Grid { step: number; bar: number; origin: number }
const GRIDS = ['off', 'bar', '1/4', '1/8', '1/16'] as const;
type GridName = (typeof GRIDS)[number];
const BEATS = { off: 0, bar: 4, '1/4': 1, '1/8': 0.5, '1/16': 0.25 } as const;

/** Une sélection : des pistes (t0 à t1) sur un intervalle de temps (s0 à s1, en secondes). */
interface Sel { t0: number; t1: number; s0: number; s1: number }
interface Clip { from: number; data: Int16Array[]; frames: number }
type Drag =
  | { kind: 'select'; t: number; s: number; x: number; y: number; moved: boolean }
  | { kind: 'move'; base: Sel; t: number; s: number; raw?: number; x: number; y: number; moved: boolean; dupe: boolean; dt: number; ds: number };

/** La courbe de l'égaliseur d'une piste, de 20 Hz à 20 kHz, ±12 dB. */
function EqCurve({ engine, track, version }: { engine: TapeEngine; track: number; version: number }) {
  const W = 220, H = 64, N = 110;
  const freqs = useMemo(() => Float32Array.from({ length: N }, (_, i) => 20 * 1000 ** (i / (N - 1))), []);
  const db = useMemo(() => engine.eqResponse(track, freqs), [engine, track, version, freqs]);
  const y = (v: number) => H / 2 - (Math.max(-15, Math.min(15, v)) / 15) * (H / 2 - 3);
  const d = Array.from(db, (v, i) => `${i ? 'L' : 'M'} ${((i / (N - 1)) * W).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="tape-eqcurve" aria-hidden="true">
      {[100, 1000, 10000].map((f) => { const x = (Math.log10(f / 20) / 3) * W; return <line key={f} x1={x} x2={x} y1={0} y2={H} />; })}
      <line x1={0} x2={W} y1={H / 2} y2={H / 2} />
      <path d={d} />
    </svg>
  );
}

const SPANS = [300, 60, 20] as const;

interface TapeProps {
  active: boolean;
  onToSampler?: (name: string, x: Float32Array) => void;
  onToKit?: (name: string, x: Int16Array) => void;
  onToSynth?: (name: string, x: Int16Array) => void;
}

/** Float [-1, 1] → 16 bits. */
const toI16 = (x: Float32Array) => { const o = new Int16Array(x.length); for (let i = 0; i < x.length; i++) o[i] = Math.round(Math.max(-1, Math.min(1, x[i]!)) * 32767); return o; };

export function Tape({ active, onToSampler, onToKit, onToSynth }: TapeProps) {
  const [engine, setEngine] = useState<TapeEngine | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const [version, setVersion] = useState(0);
  const lastPeaks = useRef(0);
  /** La fenêtre visible : sa durée (5 min, 1 min, 20 s) et son début, qui suit la tête. */
  const [span, setSpan] = useState<number>(60);
  const viewStart = useRef(0);
  const [bpm, setBpm] = useState(() => Number(localStorage.getItem('samplez-tape-bpm')) || getOpzTempo() || 120);
  const [followOpz, setFollowOpz] = useState(() => localStorage.getItem('samplez-tape-bpm-manual') !== '1');
  const [opzTempo, setOpzTempoState] = useState(getOpzTempo);
  useEffect(() => subscribeOpzTempo(() => setOpzTempoState(getOpzTempo())), []);
  useEffect(() => { if (followOpz && opzTempo) setBpm(opzTempo); }, [followOpz, opzTempo]);
  useEffect(() => { localStorage.setItem('samplez-tape-bpm', String(bpm)); }, [bpm]);
  useEffect(() => { localStorage.setItem('samplez-tape-bpm-manual', followOpz ? '0' : '1'); }, [followOpz]);
  const [gridName, setGridName] = useState<GridName>(() => (GRIDS as readonly string[]).includes(localStorage.getItem('samplez-tape-grid') ?? '') ? localStorage.getItem('samplez-tape-grid') as GridName : '1/4');
  useEffect(() => { localStorage.setItem('samplez-tape-grid', gridName); }, [gridName]);
  const beat = 60 / bpm;
  const origin = engine?.origin ?? 0;
  const grid: Grid | null = gridName === 'off' ? null : { step: beat * BEATS[gridName], bar: beat * 4, origin };
  /** Cale un temps (secondes) sur la grille ; Maj enfoncée ou grille éteinte : pas de calage. */
  const snap = (sec: number, free?: boolean) =>
    (grid && !free ? Math.max(0, Math.min(SECONDS, origin + Math.round((sec - origin) / grid.step) * grid.step)) : sec);
  /** Mesure.temps (comptés depuis 1, depuis la mesure 1 de la grille) d'un temps en secondes. */
  const bars = (sec: number) => { const b = Math.round(((sec - origin) / beat) * 1000) / 1000; const m = Math.floor(b / 4); return `${m + 1}.${Math.floor(b - m * 4) + 1}`; };

  // -- synchro : le tape suit le play et le stop de l'OP-Z -------------------------------------------------------
  const [sync, setSync] = useState(() => localStorage.getItem('samplez-tape-sync') === '1');
  useEffect(() => { localStorage.setItem('samplez-tape-sync', sync ? '1' : '0'); setWantOpzSession(sync); }, [sync]);
  useEffect(() => () => setWantOpzSession(false), []);
  const [linked, setLinked] = useState(isOpzLinked);
  const [opzPlaying, setOpzPlaying] = useState(isOpzPlaying);
  useEffect(() => subscribeOpzLink(() => setLinked(isOpzLinked())), []);
  const [calib, setCalib] = useState<string | null>(null);
  const [sel, setSel] = useState<Sel | null>(null);
  const [tool, setTool] = useState<'arrow' | 'scissors'>('arrow');
  const [clip, setClip] = useState<Clip | null>(null);
  const [focus, setFocus] = useState(0);
  const drag = useRef<Drag | null>(null);
  const [ghost, setGhost] = useState<{ dt: number; ds: number; dupe: boolean } | null>(null);
  const lanesRef = useRef<HTMLDivElement>(null);
  const [format, setFormat] = useState<'flac' | 'wav'>(() => (localStorage.getItem('samplez-tape-format') === 'wav' ? 'wav' : 'flac'));
  useEffect(() => { localStorage.setItem('samplez-tape-format', format); }, [format]);

  // le moteur s'ouvre à la première visite de l'onglet (la bande revient d'IndexedDB)
  useEffect(() => {
    if (!active || engine) return;
    let gone = false;
    TapeEngine.open().then((e) => { if (gone) void e.dispose(); else { setEngine(e); if (location.hostname === 'localhost') (window as unknown as { __tape: unknown }).__tape = e; } }).catch((e: Error) => setError(e.message));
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

  const [launch, setLaunch] = useState(() => localStorage.getItem('samplez-tape-launch') === '1');
  useEffect(() => { localStorage.setItem('samplez-tape-launch', launch ? '1' : '0'); }, [launch]);
  /** Avec la synchro et « lancer l'OP-Z » : le transport du tape commande l'OP-Z, qui fait partir la bande en retour. */
  const askOpz = useCallback((on: boolean) => {
    if (!requestOpzPlay(on)) { setError(L('Pas de session avec l’OP-Z : connecte-le pour qu’il parte avec le tape.', 'No session with the OP-Z: connect it so it starts with the tape.')); return false; }
    if (on) window.setTimeout(() => { if (!isOpzPlaying()) setError(L('L’OP-Z n’a pas répondu à la demande de lecture : appuie sur son play (la synchro suit).', 'The OP-Z didn’t answer the play request: press its play (sync follows).')); }, 700);
    return true;
  }, []);
  const playStop = useCallback(() => {
    if (!engine) return;
    const viaOpz = sync && launch;
    if (engine.state === 'stop') { if (!viaOpz || !askOpz(true)) void guard(() => engine.play()); }
    else { engine.stop(); if (viaOpz) askOpz(false); }
  }, [engine, guard, sync, launch, askOpz]);
  const record = useCallback(() => {
    if (!engine) return;
    if (engine.state === 'rec') engine.stop();
    else if (sync && engine.state === 'stop') void guard(async () => { const on = !engine.waiting; await engine.armWait(on); if (on && launch) askOpz(true); });
    else void guard(() => engine.record());
  }, [engine, guard, sync, launch, askOpz]);

  // Le play de l'OP-Z part la bande à la prochaine mesure (grille allumée) ou là où est la tête ; son stop l'arrête.
  const arrow = useRef<{ key: string; dir: number; timer: number } | null>(null);
  const gridRef = useRef(grid);
  const snapRef = useRef(snap);
  snapRef.current = snap;
  gridRef.current = grid;
  useEffect(() => {
    if (!engine) return;
    return subscribeOpzPlay((on, at) => {
      setOpzPlaying(on);
      if (!sync) return;
      if (on) {
        const g = gridRef.current, head = engine.position();
        let pos = head;
        if (g) pos = Math.max(0, g.origin + Math.ceil((head - g.origin) / g.bar - 0.01) * g.bar);
        const rec = engine.waiting;
        engine.startAt(pos, at - engine.syncMs, rec);
        if (!g) engine.setOrigin(pos); // sans grille : la mesure 1 se pose au départ de l'OP-Z
      } else if (engine.state !== 'stop') engine.stop();
    });
  }, [engine, sync]);

  // -- boucle --------------------------------------------------------------------------------------------------------
  const toggleLoop = useCallback(() => {
    if (!engine) return;
    if (sel && sel.s1 - sel.s0 >= 0.05) { engine.setLoop([sel.s0, sel.s1], true); return; }
    if (engine.loopOn) { engine.setLoopOn(false); return; }
    if (engine.loop) { engine.setLoopOn(true); return; }
    const head = engine.position();
    const before = [...engine.cues].reverse().find((c) => c <= head + 0.01), after = engine.cues.find((c) => c > head + 0.01);
    if (before !== undefined && after !== undefined) engine.setLoop([before, after], true);
    else if (engine.end()) engine.setLoop([0, engine.end()], true);
  }, [engine, sel]);

  // -- bounce et envoi ------------------------------------------------------------------------------------------------
  const [panel, setPanel] = useState<'bounce' | 'send' | 'eq' | null>(null);
  const [eqTrack, setEqTrack] = useState(0);
  const [bFrom, setBFrom] = useState<number[]>([0, 1]);
  const [bTo, setBTo] = useState(3);
  const [bClear, setBClear] = useState(true);
  const [note, setNote] = useState<string | null>(null);
  /** Ce qui part : la sélection, sinon la boucle (toutes les pistes), sinon toute la bande. */
  const scope = () => {
    if (!engine) return null;
    if (sel && sel.s1 - sel.s0 > 0.02) return { tracks: Array.from({ length: sel.t1 - sel.t0 + 1 }, (_, i) => sel.t0 + i), s0: sel.s0, s1: sel.s1, what: L('la sélection', 'the selection') };
    const all = Array.from({ length: TRACKS }, (_, t) => t).filter((t) => engine.blocks[t]!.size > 0);
    if (engine.loop) return { tracks: all, s0: engine.loop[0], s1: engine.loop[1], what: L('la boucle', 'the loop') };
    if (engine.end()) return { tracks: all, s0: 0, s1: engine.end(), what: L('toute la bande', 'the whole tape') };
    return null;
  };
  const sendTo = (where: 'sampler' | 'kit' | 'synth' | 'library') => {
    const sc = scope();
    if (!engine || !sc) return;
    const name = `tape ${fmt(sc.s0).replace(/[:.]/g, '-')}`;
    if (where === 'library') {
      const wav = wav16(engine.stereoRange(sc.tracks, sc.s0, sc.s1), engine.rate);
      window.dispatchEvent(new CustomEvent('chumz:to-library', { detail: { name: `chumz ${name}.wav`, data: wav, done: (msg: string) => setNote(msg) } }));
      return;
    }
    if (sc.s1 - sc.s0 > 120 && where !== 'sampler') { setNote(L('Trop long pour l’OP-Z : 12 s au plus pour un kit, garde une sélection plus courte.', 'Too long for the OP-Z: keep a shorter selection.')); return; }
    engine.stop();
    const x = engine.monoRange(sc.tracks, sc.s0, sc.s1);
    if (where === 'sampler') onToSampler?.(name, x);
    else if (where === 'kit') onToKit?.(name, toI16(x));
    else onToSynth?.(name, toI16(x));
    setPanel(null);
  };

  // Les + et − de l'OP-Z bobinent la bande comme les flèches, avec le son. L'OP-Z ne dit pas quand la touche est
  // lâchée : un appui lance le bobinage, un autre appui l'arrête (l'autre touche change de sens). Si l'OP-Z répète
  // les appuis quand on tient la touche, on bobine tant qu'ils arrivent et on s'arrête quand ils cessent.
  const [nudge, setNudge] = useState(() => localStorage.getItem('samplez-tape-nudge') === '1');
  useEffect(() => { localStorage.setItem('samplez-tape-nudge', nudge ? '1' : '0'); }, [nudge]);
  useEffect(() => {
    if (!engine || !nudge) return;
    let last = 0, held = false, release = 0;
    setOpzNudger((dir) => {
      if (engine.state === 'rec') return;
      const now = performance.now(), gap = now - last;
      last = now;
      clearTimeout(release);
      if (engine.windDir === dir) {
        if (gap < 350) { held = true; release = window.setTimeout(() => { engine.windRelease(); held = false; }, 400); return; }
        engine.windRelease(); held = false; return;           // deuxième appui : stop
      }
      if (engine.windDir) {
        // demi-tour : la bande ralentit, puis repart dans l'autre sens
        engine.windRelease();
        const again = () => { if (engine.windDir) window.setTimeout(again, 30); else engine.windStart(dir > 0 ? 1 : -1); };
        window.setTimeout(again, 30);
      }
      else engine.windStart(dir > 0 ? 1 : -1);
      held = false;
    });
    // double stop sur l'OP-Z : retour au cue d'où on est parti (le dernier avant la tête), sinon au plus proche
    setOpzDoubleStop(() => {
      if (!engine.cues.length || engine.state === 'rec') return;
      const head = engine.position();
      const before = [...engine.cues].reverse().find((c) => c <= head + 0.01);
      const to = before ?? engine.cues.reduce((a, c) => (Math.abs(c - head) < Math.abs(a - head) ? c : a));
      if (engine.state !== 'stop') engine.stop();
      engine.seek(to);
    });
    return () => { clearTimeout(release); setOpzNudger(null); setOpzDoubleStop(null); if (held) engine.windRelease(); };
  }, [engine, nudge]);

  // Molettes de bande : tenir le bouton de la piste choisie sur l'OP-Z et tourner. Verte : mesures, bleue : temps (fin),
  // jaune : cues, rouge : vitesse. On entend un petit bout de son à chaque cran.
  const [learnt, setLearnt] = useState(() => learnedJog());
  const [learnMsg, setLearnMsg] = useState<string | null>(null);
  const [learningNow, setLearningNow] = useState(false);
  /** Apprendre la molette : 4 s pour la tourner, puis chumz garde l'octet qui a bougé le plus. */
  const learn = () => {
    setLearnMsg(null); setLearningNow(true);
    startJogLearn();
    window.setTimeout(() => {
      const r = stopJogLearn();
      setLearningNow(false);
      setLearnt(r.source);
      if (r.source) setLearnMsg(L(`Molette trouvée (message $${r.source.cmd.toString(16).padStart(2, '0')}, octet ${r.source.idx}) : elle fait tourner la bande à la main.`,
        `Dial found (message $${r.source.cmd.toString(16).padStart(2, '0')}, byte ${r.source.idx}): it turns the tape by hand.`));
      else if (!r.frames) setLearnMsg(L('Rien reçu de l’OP-Z pendant que tu tournais : sur cette piste, l’OP-Z n’envoie pas ses molettes à chumz. Essaie la piste motion ou une piste d’instrument vide.',
        'Nothing came from the OP-Z while you turned: on this track the OP-Z doesn’t send its dials to chumz. Try the motion track or an empty instrument track.'));
      else setLearnMsg(L(`Pas trouvé (${r.frames} messages, rien qui bouge assez) : réessaie en tournant plus longtemps, OP-Z à l’arrêt. ${r.seen.join(' · ')}`,
        `Not found (${r.frames} messages, nothing moved enough): try again turning longer, OP-Z stopped. ${r.seen.join(' · ')}`));
    }, 4000);
  };
  const [jogTrack, setJogTrack] = useState<number>(() => Number(localStorage.getItem('samplez-tape-jog') ?? 14));
  useEffect(() => { localStorage.setItem('samplez-tape-jog', String(jogTrack)); }, [jogTrack]);
  useEffect(() => {
    if (!engine || !nudge || (jogTrack < 0 && !learnt)) return;
    let acc = [0, 0, 0, 0];
    setOpzJog(jogTrack >= 0 ? jogTrack : null, (dial, d) => {
      if (engine.state === 'rec') return;
      const g = gridRef.current, beatS = g ? g.bar / 4 : 0.25;
      if (dial === 0) {
        // verte : la bande tournée à la main, fluide, le son suit la vitesse
        engine.scrubBy(d * (g ? g.bar : 1) / 12);
      } else if (dial === 1) {
        const unit = beatS / 8;
        const head = engine.position(), to = Math.max(0, Math.min(SECONDS, head + d * unit));
        engine.seek(to);
        engine.grain(to, Math.sign(d));
      } else if (dial === 2) {
        acc[2] += d;
        while (Math.abs(acc[2]) >= 6) {
          const dir = Math.sign(acc[2]); acc[2] -= dir * 6;
          const c = engine.nextCue(engine.position(), dir);
          if (c !== null) { engine.seek(c); engine.grain(c); }
        }
      } else {
        acc[3] += d;
        while (Math.abs(acc[3]) >= 4) {
          const dir = Math.sign(acc[3]); acc[3] -= dir * 4;
          const st = Math.round(12 * Math.log2(engine.speed)) + dir;
          engine.setSpeed(2 ** (Math.max(-12, Math.min(12, st)) / 12));
        }
      }
    });
    return () => setOpzJog(null, null);
  }, [engine, nudge, jogTrack, learnt]);

  /** Calibre la synchro sur un kick joué à chaque temps : la sélection, sinon la piste choisie, depuis la mesure 1. */
  const calibrate = useCallback(() => {
    if (!engine) return;
    const t = sel?.t0 ?? focus;
    const s0 = sel ? sel.s0 : Math.max(0, engine.origin), s1 = sel ? sel.s1 : Math.min(SECONDS, s0 + 30, engine.end());
    const f0 = Math.round(s0 * engine.rate), n = Math.round(s1 * engine.rate) - f0;
    const hits = n > 0 ? onsets(engine.readRange(t, f0, n), engine.rate).map((x) => x + s0) : [];
    const off = gridOffset(hits, engine.origin, beat);
    if (off === null) { setCalib(L(`pas assez de coups sur la piste ${t + 1} : enregistre un kick à chaque temps, synchro allumée`, `not enough hits on track ${t + 1}: record a kick on every beat with sync on`)); return; }
    engine.setOrigin(engine.origin + off);
    engine.setSyncMs(engine.syncMs - off * 1000);
    setCalib(L(`${hits.length} coups : grille décalée de ${Math.round(off * 1000)} ms, retard de l’OP-Z réglé à ${engine.syncMs} ms`,
      `${hits.length} hits: grid moved ${Math.round(off * 1000)} ms, OP-Z delay set to ${engine.syncMs} ms`));
  }, [engine, sel, focus, beat]);

  // -- montage : copier, couper, coller, dupliquer, effacer, déplacer ----------------------------------------------
  const frames = (sec: number) => Math.round(sec * (engine?.rate ?? 44100));
  const copy = useCallback((): Clip | null => {
    if (!engine || !sel) return null;
    const f0 = frames(sel.s0), n = frames(sel.s1) - f0;
    if (n <= 0) return null;
    const c: Clip = { from: sel.t0, frames: n, data: [] };
    for (let t = sel.t0; t <= sel.t1; t++) c.data.push(engine.readRange(t, f0, n));
    setClip(c);
    return c;
  }, [engine, sel]);
  const erase = useCallback(() => {
    if (!engine || !sel) return;
    const f0 = frames(sel.s0), n = frames(sel.s1) - f0;
    engine.edit((write) => { for (let t = sel.t0; t <= sel.t1; t++) write(t, f0, null, n); });
  }, [engine, sel]);
  /** Pose un clip à `at` secondes, sa première piste sur `track` ; sélectionne ce qui est posé. */
  const place = useCallback((c: Clip, track: number, at: number, eraseFirst?: Sel) => {
    if (!engine) return;
    const f = frames(at);
    engine.edit((write) => {
      if (eraseFirst) { const e0 = frames(eraseFirst.s0); for (let t = eraseFirst.t0; t <= eraseFirst.t1; t++) write(t, e0, null, frames(eraseFirst.s1) - e0); }
      c.data.forEach((d, i) => { if (track + i < TRACKS) write(track + i, f, d, c.frames); });
    });
    const last = Math.min(TRACKS - 1, track + c.data.length - 1);
    setSel({ t0: track, t1: last, s0: at, s1: Math.min(SECONDS, at + c.frames / engine.rate) });
  }, [engine]);
  const paste = useCallback(() => {
    if (!engine || !clip) return;
    const at = snap(engine.position());
    place(clip, sel?.t0 ?? focus, at);
    engine.seek(Math.min(SECONDS, at + clip.frames / engine.rate));
  }, [engine, clip, sel, focus, place, snap]);
  const duplicate = useCallback(() => {
    const c = copy();
    if (c && sel) place(c, sel.t0, sel.s1);
  }, [copy, sel, place]);

  useEffect(() => {
    if (!active || !engine) return;
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('input, select, textarea, [contenteditable="true"]')) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (mod && k === 'c') { e.preventDefault(); copy(); }
      else if (mod && k === 'x') { e.preventDefault(); if (copy()) erase(); }
      else if (mod && k === 'v') { e.preventDefault(); paste(); }
      else if (mod && k === 'd') { e.preventDefault(); duplicate(); }
      else if (mod && k === 'z') { e.preventDefault(); engine.undo(); setSel(null); }
      else if (mod || e.altKey) return;
      else if (e.key === 'Backspace' || e.key === 'Delete') { if (sel) { e.preventDefault(); erase(); } }
      else if (e.key === 'Escape') setSel(null);
      else if (k === 'g') { e.preventDefault(); setGridName((g) => (g === 'off' ? (localStorage.getItem('samplez-tape-grid-last') as GridName) || '1/4' : (localStorage.setItem('samplez-tape-grid-last', g), 'off'))); }
      else if (k === 'l') { e.preventDefault(); toggleLoop(); }
      else if (k === 'v') { e.preventDefault(); setTool('arrow'); }
      else if (k === 'c') { e.preventDefault(); setTool('scissors'); }
      else if (k === 'm') { e.preventDefault(); engine.toggleCue(snapRef.current(engine.position())); }
      else if (/^[1-9]$/.test(e.key)) {
        const c = engine.cues[Number(e.key) - 1];
        if (c !== undefined && engine.state !== 'rec') { e.preventDefault(); engine.seek(c); }
      }
      else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && e.shiftKey) {
        e.preventDefault();
        const c = engine.nextCue(engine.position(), e.key === 'ArrowRight' ? 1 : -1);
        if (c !== null && engine.state !== 'rec') engine.seek(c);
      }
      else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && engine.state !== 'rec') {
        e.preventDefault();
        if (e.repeat || arrow.current) return;
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        // tenir : bobinage ; taper : saut d'une mesure (grille) ou d'une seconde
        arrow.current = { key: e.key, dir, timer: window.setTimeout(() => { engine.windStart(dir); if (arrow.current) arrow.current.timer = 0; }, 180) };
      }
      else if (e.code === 'Space') { e.preventDefault(); playStop(); }
      else if (k === 'r') { e.preventDefault(); record(); }
    };
    window.addEventListener('keydown', key);
    const keyUp = (e: KeyboardEvent) => {
      const a = arrow.current;
      if (!a || e.key !== a.key) return;
      arrow.current = null;
      if (a.timer) {
        clearTimeout(a.timer);
        const g = gridRef.current, head = engine.position();
        const to = g ? g.origin + (a.dir > 0 ? Math.floor((head - g.origin) / g.bar + 1e-3) + 1 : Math.ceil((head - g.origin) / g.bar - 1e-3) - 1) * g.bar
          : head + a.dir;
        engine.seek(Math.max(0, Math.min(SECONDS, to)));
      } else engine.windRelease();
    };
    window.addEventListener('keyup', keyUp);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('keyup', keyUp); };
  }, [active, engine, playStop, record, copy, erase, paste, duplicate, sel, toggleLoop]);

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
  const used = engine.end();
  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');

  /** La piste et le temps (secondes) sous le pointeur. */
  const where = (e: React.PointerEvent) => {
    const waves = [...(lanesRef.current?.querySelectorAll<HTMLElement>('.tape-wave') ?? [])];
    const r0 = waves[0]!.getBoundingClientRect();
    let t = waves.findIndex((w) => { const r = w.getBoundingClientRect(); return e.clientY >= r.top - 2 && e.clientY <= r.bottom + 2; });
    if (t < 0) t = e.clientY < r0.top ? 0 : TRACKS - 1;
    const raw = Math.max(0, Math.min(SECONDS, v0 + ((e.clientX - r0.left) / r0.width) * span));
    return { t, s: snap(raw, e.shiftKey), raw };
  };
  const inSel = (t: number, s: number) => !!sel && t >= sel.t0 && t <= sel.t1 && s >= sel.s0 && s <= sel.s1;
  const down = (e: React.PointerEvent) => {
    if (e.button !== 0 || !(e.target as HTMLElement).closest('.tape-wave')) return;
    e.preventDefault();
    const { t, s, raw } = where(e);
    if (tool === 'scissors') {
      // ciseaux : un coup sur la piste (Maj : sur toutes) ; un coup sur un coup existant l'enlève
      if (engine.state === 'rec') return;
      for (let k = e.shiftKey ? 0 : t; k <= (e.shiftKey ? TRACKS - 1 : t); k++) engine.toggleCut(k, s);
      setSel(null); setFocus(t);
      return;
    }
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const base = sel && inSel(t, raw) ? sel : null;
    const clip = base ? null : engine.clipAt(t, raw);
    const target = base ?? (clip ? { t0: t, t1: t, s0: clip.s0, s1: clip.s1 } : null);
    if (target && engine.state !== 'rec') {
      // flèche sur un clip : il est sélectionné, et le glisser le déplace (Alt : le duplique)
      if (!base) setSel(target);
      drag.current = { kind: 'move', base: target, t, s, raw, x: e.clientX, y: e.clientY, moved: false, dupe: e.altKey, dt: 0, ds: 0 };
    } else drag.current = { kind: 'select', t, s, x: e.clientX, y: e.clientY, moved: false };
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return;
    d.moved = true;
    const { t, s } = where(e);
    if (d.kind === 'select') {
      setSel({ t0: Math.min(d.t, t), t1: Math.max(d.t, t), s0: Math.min(d.s, s), s1: Math.max(d.s, s) });
    } else {
      const sel = d.base;
      d.dupe = e.altKey;
      d.dt = Math.max(-sel.t0, Math.min(TRACKS - 1 - sel.t0, t - d.t));
      const { raw } = where(e);
      const rawDs = raw - (d.raw ?? d.s);
      d.ds = Math.max(-sel.s0, Math.min(SECONDS - sel.s1, snap(sel.s0 + rawDs, e.shiftKey) - sel.s0));
      setGhost({ dt: d.dt, ds: d.ds, dupe: d.dupe });
    }
  };
  const up = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    setGhost(null);
    if (!d) return;
    if (!d.moved) {
      const { t, s } = where(e);
      setFocus(t);
      if (d.kind === 'select') { setSel(null); engine.seek(s); }   // clic dans le vide : désélectionne et place la tête
      return;
    }
    if (d.kind === 'move' && (d.dt || d.ds)) {
      const sel = d.base;
      const f0 = frames(sel.s0), n = frames(sel.s1) - f0;
      const c: Clip = { from: sel.t0, frames: n, data: [] };
      for (let t = sel.t0; t <= sel.t1; t++) c.data.push(engine.readRange(t, f0, n));
      place(c, sel.t0 + d.dt, sel.s0 + d.ds, d.dupe ? undefined : sel);
    }
  };
  const box = (t0: number, t1: number, s0: number, s1: number) => (t: number) =>
    t >= t0 && t <= t1 ? { left: `${((s0 - v0) / span) * 100}%`, width: `${Math.max(0.2, ((s1 - s0) / span) * 100)}%` } : null;
  const selBox = sel ? box(sel.t0, sel.t1, sel.s0, sel.s1) : () => null;
  const ghostBox = sel && ghost ? box(sel.t0 + ghost.dt, sel.t1 + ghost.dt, sel.s0 + ghost.ds, sel.s1 + ghost.ds) : () => null;

  return (
    <section className="tape" aria-label="tape">
      <div className="tape-head">
        <Deck pos={pos} state={engine.state} level={engine.inputOpen ? engine.level : 0} armed={[...engine.armed]} recorded={used} cues={engine.cues} />
        <div className="row tape-transport">
          <button type="button" className="btn" onClick={() => engine.rewind()} aria-label={L('Rembobiner', 'Rewind')} title={L('rembobiner', 'rewind')}>⏮</button>
          <button type="button" className={`btn ${engine.state === 'play' ? 'primary' : ''}`} onClick={playStop}
            aria-label={engine.state === 'stop' ? L('Lecture', 'Play') : L('Arrêt', 'Stop')} title={L('espace', 'space')}>
            {engine.state === 'stop' ? '▶' : '■'}</button>
          <button type="button" className={`btn tape-rec ${engine.state === 'rec' ? 'on' : engine.waiting ? 'wait' : ''}`} onClick={record} disabled={!engine.armed.size && engine.state !== 'rec' && !engine.waiting}
            aria-label={L('Enregistrer', 'Record')} title={L('R : enregistrer sur les pistes armées', 'R: record on the armed tracks')}>●</button>
          <button type="button" className="btn small ghost" disabled={!engine.canUndo} onClick={() => { engine.undo(); setSel(null); }} title="⌘Z">{L('annuler', 'undo')}</button>
        </div>
        <div className="row tape-motion">
          <button type="button" className={`chip ${engine.loopOn ? 'on' : ''}`} aria-pressed={engine.loopOn} onClick={toggleLoop}
            title={L('L : boucle sur la sélection, entre les cues autour de la tête, ou sur toute la bande', 'L: loop the selection, between the cues around the head, or the whole tape')}>⟲ {L('boucle', 'loop')}</button>
          <button type="button" className={`chip ${engine.reverse ? 'on' : ''}`} aria-pressed={engine.reverse} onClick={() => engine.setReverse(!engine.reverse)}
            title={L('la bande à l’envers (lecture et enregistrement)', 'tape backwards (play and record)')}>⇄ {L('reverse', 'reverse')}</button>
          <span className="label">{L('vitesse', 'speed')}</span>
          <input type="range" className="tape-speed" min={-12} max={12} step={0.1} value={+(12 * Math.log2(engine.speed)).toFixed(1)}
            onChange={(e) => { const st = Number(e.target.value); engine.setSpeed(2 ** ((Math.abs(st) < 0.25 ? 0 : st) / 12)); }}
            onDoubleClick={() => engine.setSpeed(1)} aria-label={L('Vitesse de la bande (demi-tons)', 'Tape speed (semitones)')}
            title={L('varispeed : vitesse et hauteur ensemble, ±1 octave (double-clic : normal)', 'varispeed: speed and pitch together, ±1 octave (double-click: normal)')} />
          <span className="label tape-st">{(() => { const st = 12 * Math.log2(engine.speed); return `${st > 0.05 ? '+' : st < -0.05 ? '−' : ''}${Math.abs(st).toFixed(1)} st · ×${engine.speed.toFixed(2)}`; })()}</span>
        </div>
        <div className="row tape-sync">
          <button type="button" className={`chip ${nudge ? 'on' : ''}`} aria-pressed={nudge} onClick={() => setNudge(!nudge)}
            title={L('molettes : tiens le bouton de la piste choisie et tourne (verte : la bande à la main, bleue : temps, jaune : cues, rouge : vitesse) · + et − de l’OP-Z : un appui bobine en avant ou en arrière avec le son de la bande, un autre appui arrête (l’octave ne bouge pas) · double stop : retour au cue · OP-Z connecté', 'dials: hold the chosen track’s button and turn (green: turn the tape by hand, blue: beats, yellow: cues, red: speed) · the OP-Z’s + and −: one press winds forward or back with the tape sound, another press stops (the octave stays) · double stop: back to the cue · OP-Z connected')}>{L('contrôle depuis l’OP-Z', 'control from the OP-Z')}</button>
          {nudge && <>
            <span className="label">{L('molettes du tape : piste', 'tape dials: track')}</span>
            <select value={jogTrack} onChange={(e) => setJogTrack(Number(e.target.value))} aria-label={L('Piste dont les molettes promènent le tape', 'Track whose dials move the tape')}
              title={L('sur cette piste, les molettes de l’OP-Z promènent la bande ; la piste lumières est idéale : elle ne fait aucun son', 'on this track, the OP-Z’s dials move the tape; the lights track is ideal: it makes no sound')}>
              <option value={-1}>{L('aucune', 'none')}</option>
              <option value={14}>15 · {L('lumières (conseillé : aucun son)', 'lights (recommended: no sound)')}</option>
              <option value={15}>16 · motion</option>
              {['kick', 'snare', 'perc', 'sample', 'bass', 'lead', 'arp', 'chord', 'fx 1', 'fx 2'].map((n, i) => <option key={i} value={i}>{i + 1} · {n}</option>)}
            </select>
            <button type="button" className={`btn small ${learningNow ? 'primary' : 'ghost'}`} disabled={learningNow || !linked} onClick={learn}
              title={L('si les molettes ne font rien sur ta piste : clique, puis tourne la molette 4 secondes ; chumz apprend le message qu’elle envoie', 'if the dials do nothing on your track: click, then turn the dial for 4 seconds; chumz learns the message it sends')}>
              {learningNow ? L('tourne la molette…', 'turn the dial…') : L('apprendre la molette', 'learn the dial')}</button>
            {learnt && <button type="button" className="btn small ghost" onClick={() => { clearLearnedJog(); setLearnt(null); setLearnMsg(null); }}>{L('oublier', 'forget')}</button>}
          </>}
          <button type="button" className={`chip ${sync ? 'on' : ''}`} aria-pressed={sync} onClick={() => { if (sync) void engine.armWait(false); setSync(!sync); }}
            title={L('le tape part et s’arrête avec l’OP-Z', 'the tape starts and stops with the OP-Z')}>{L('synchro OP-Z', 'OP-Z sync')}</button>
          {sync && <span className={`label ${linked ? '' : 'warn'}`}>
            {!linked ? L('connecte l’OP-Z (bouton connecter) pour la synchro', 'connect the OP-Z (connect button) for sync')
              : engine.waiting ? L('● prêt : l’enregistrement part au play de l’OP-Z', '● ready: recording starts on the OP-Z’s play')
              : opzPlaying ? L('▶ OP-Z en lecture', '▶ OP-Z playing')
              : L('■ OP-Z à l’arrêt · R : enregistrer au prochain play', '■ OP-Z stopped · R: record on the next play')}
          </span>}
          {sync && <>
            <input type="number" className="tape-bpm" step={1} value={engine.syncMs} onChange={(e) => engine.setSyncMs(Number(e.target.value))}
              aria-label={L('Retard de l’OP-Z (ms)', 'OP-Z delay (ms)')} title={L('retard du message de lecture de l’OP-Z sur son son', 'delay of the OP-Z’s play message behind its sound')} />
            <span className="label">ms</span>
            <button type="button" className={`chip ${launch ? 'on' : ''}`} aria-pressed={launch} onClick={() => setLaunch(!launch)}
              title={L('expérimental : le play et le R du tape font partir l’OP-Z', 'experimental: the tape’s play and R start the OP-Z')}>{L('le tape lance l’OP-Z', 'tape starts the OP-Z')}</button>
            <button type="button" className="btn small ghost" onClick={calibrate}
              title={L('enregistre un kick à chaque temps avec la synchro, puis clique : la grille se cale sur les coups', 'record a kick on every beat with sync, then click: the grid snaps to the hits')}>{L('calibrer', 'calibrate')}</button>
          </>}
        </div>
        {calib && <p className="label tape-calib">{calib}</p>}
        {learnMsg && <p className="label tape-calib">{learnMsg}</p>}
        <div className="tape-input">
          {engine.inputOpen
            ? <>
              <span className={`label ${engine.inputIsOpz ? '' : 'warn'}`} title={engine.inputLabel}>
                {engine.inputIsOpz ? L('entrée : OP-Z', 'input: OP-Z') : L(`entrée : ${engine.inputLabel} (OP-Z introuvable)`, `input: ${engine.inputLabel} (OP-Z not found)`)}
              </span>
              <span className="tape-meter" aria-label={L('Niveau d’entrée', 'Input level')}><span style={{ width: `${Math.min(100, Math.round(engine.level * 100))}%` }} className={engine.level > 0.98 ? 'clip' : ''} /></span>
              <button type="button" className="btn small ghost" onClick={() => engine.closeInput()}>{L('fermer l’entrée', 'close input')}</button>
            </>
            : <button type="button" className="btn small" onClick={() => void guard(() => engine.openInput())}>{L('brancher l’entrée', 'open the input')}</button>}
          <button type="button" className={`chip ${engine.monitorOn ? 'on' : ''}`} aria-pressed={engine.monitorOn} onClick={() => void guard(() => engine.setMonitor(!engine.monitorOn))}
            title={L('entendre l’OP-Z dans les haut-parleurs ou le casque de l’ordi (même depuis les autres onglets)', 'hear the OP-Z through the computer’s speakers or headphones (from the other tabs too)')}>
            🔊 {L('entendre l’OP-Z', 'hear the OP-Z')}</button>
          {engine.monitorOn && <input type="range" min={0} max={1.5} step={0.01} value={engine.monitorLevel} className="tape-monvol"
            onChange={(e) => engine.setMonitorLevel(Number(e.target.value))} aria-label={L('Volume de l’OP-Z', 'OP-Z volume')} />}
        </div>
      </div>

      {error && <p className="msg err" role="alert">{error}</p>}

      <div className="row tape-edit">
        <span className="row tape-tools" role="group" aria-label={L('Outils', 'Tools')}>
          <button type="button" className={`chip ${tool === 'arrow' ? 'on' : ''}`} aria-pressed={tool === 'arrow'} onClick={() => setTool('arrow')}
            title={L('V : flèche · clic sur un clip : le sélectionner · glisser : le déplacer (Alt : dupliquer) · glisser dans le vide : sélectionner une zone', 'V: arrow · click a clip: select it · drag: move it (Alt: duplicate) · drag in empty space: select a range')}>↖ {L('flèche', 'arrow')}</button>
          <button type="button" className={`chip ${tool === 'scissors' ? 'on' : ''}`} aria-pressed={tool === 'scissors'} onClick={() => setTool('scissors')}
            title={L('C : ciseaux · clic : couper la piste là (Maj : toutes les pistes) · clic sur une coupe : l’enlever', 'C: scissors · click: cut the track there (Shift: all tracks) · click a cut: remove it')}>✂ {L('ciseaux', 'scissors')}</button>
        </span>
        <button type="button" className="btn small" disabled={!sel} onClick={() => copy()} title="⌘C">{L('copier', 'copy')}</button>
        <button type="button" className="btn small" disabled={!sel} onClick={() => { if (copy()) erase(); }} title="⌘X">{L('couper', 'cut')}</button>
        <button type="button" className="btn small" disabled={!clip} onClick={paste} title="⌘V">{L('coller', 'paste')}</button>
        <button type="button" className="btn small" disabled={!sel} onClick={duplicate} title="⌘D">{L('dupliquer', 'duplicate')}</button>
        <button type="button" className="btn small ghost" disabled={!sel} onClick={erase} title="⌫">{L('effacer', 'delete')}</button>
        <span className="row tape-cuebar" role="group" aria-label="cues">
          <button type="button" className="btn small" onClick={() => engine.toggleCue(snap(engine.position()))} disabled={engine.cues.length >= 9 && !engine.cues.some((c) => Math.abs(c - snap(engine.position())) < 0.05)}
            title={L('M : poser ou enlever un cue à la tête', 'M: add or remove a cue at the head')}>{L('+ cue', '+ cue')}</button>
          {engine.cues.length > 0 && <button type="button" className="btn small ghost" onClick={() => { if (confirm(L('Enlever tous les cues ?', 'Remove all cues?'))) engine.clearCues(); }}>{L('enlever les cues', 'clear cues')}</button>}
        </span>
        <span className="row tape-cuebar">
          <button type="button" className={`btn small ${panel === 'bounce' ? 'primary' : ''}`} disabled={!engine.end()} onClick={() => setPanel(panel === 'bounce' ? null : 'bounce')}>bounce</button>
          <button type="button" className={`btn small ${panel === 'send' ? 'primary' : ''}`} disabled={!engine.end()} onClick={() => setPanel(panel === 'send' ? null : 'send')}>{L('envoyer →', 'send →')}</button>
        </span>
        <span className="row tape-grid" role="group" aria-label={L('Grille', 'Grid')}>
          <span className="label">{L('grille', 'grid')}</span>
          {GRIDS.map((g) => <button key={g} type="button" className={`chip ${gridName === g ? 'on' : ''}`} aria-pressed={gridName === g} onClick={() => setGridName(g)}
            title={g === 'off' ? L('G : grille on/off · Maj : glisser sans calage', 'G: grid on/off · Shift: drag without snapping') : undefined}>
            {g === 'off' ? L('libre', 'off') : g === 'bar' ? L('mesure', 'bar') : g}</button>)}
          <input type="number" className="tape-bpm" min={40} max={240} step={0.1} value={bpm} aria-label="BPM"
            onChange={(e) => { const v = Number(e.target.value); if (v >= 20 && v <= 300) { setBpm(v); setFollowOpz(false); } }} />
          <span className="label">bpm</span>
          <button type="button" className={`chip ${followOpz ? 'on' : ''}`} aria-pressed={followOpz} disabled={!opzTempo && !followOpz}
            onClick={() => setFollowOpz(!followOpz)} title={opzTempo ? L(`tempo de l’OP-Z : ${opzTempo}`, `OP-Z tempo: ${opzTempo}`) : L('branche l’OP-Z pour lire son tempo', 'connect the OP-Z to read its tempo')}>
            {L('= OP-Z', '= OP-Z')}</button>
        </span>
      </div>
      <p className="label tape-status">
          {sel ? (() => {
            const tr = sel.t1 > sel.t0 ? `s ${sel.t0 + 1}–${sel.t1 + 1}` : ` ${sel.t0 + 1}`;
            const at = grid ? `${bars(sel.s0)} → ${bars(sel.s1)} (${+((sel.s1 - sel.s0) / beat).toFixed(2)} ${L('temps', 'beats')})` : `${fmt(sel.s0)} → ${fmt(sel.s1)} (${(sel.s1 - sel.s0).toFixed(2)} s)`;
            return L(`sélection : piste${tr}, ${at}`, `selection: track${tr}, ${at}`);
          })()
            : tool === 'scissors' ? L('ciseaux : clique sur une piste pour la couper (Maj : toutes les pistes)', 'scissors: click a track to cut it (Shift: all tracks)')
            : L('clique un clip pour le sélectionner, glisse dans le vide pour sélectionner une zone', 'click a clip to select it, drag in empty space to select a range')}
          {clip ? L(` · presse-papiers : ${(clip.frames / engine.rate).toFixed(2)} s`, ` · clipboard: ${(clip.frames / engine.rate).toFixed(2)} s`) : ''}
      </p>
      {panel === 'bounce' && (() => {
        const sc = scope();
        return (
          <div className="row tape-panel">
            <span className="label">{L('mixer les pistes', 'mix tracks')}</span>
            {Array.from({ length: TRACKS }, (_, t) => (
              <button key={t} type="button" className={`chip ${bFrom.includes(t) ? 'on' : ''}`} aria-pressed={bFrom.includes(t)}
                onClick={() => setBFrom(bFrom.includes(t) ? bFrom.filter((x) => x !== t) : [...bFrom, t].sort())}>{t + 1}</button>
            ))}
            <span className="label">{L('sur la piste', 'onto track')}</span>
            <select value={bTo} onChange={(e) => setBTo(Number(e.target.value))} aria-label={L('Piste de destination', 'Destination track')}>
              {Array.from({ length: TRACKS }, (_, t) => <option key={t} value={t}>{t + 1}</option>)}
            </select>
            <label className="label"><input type="checkbox" checked={bClear} onChange={(e) => setBClear(e.target.checked)} /> {L('vider les pistes d’origine', 'empty the source tracks')}</label>
            <span className="label">{sc ? `· ${sc.what} (${fmt(sc.s0)} → ${fmt(sc.s1)})` : ''}</span>
            <button type="button" className="btn small primary" disabled={!bFrom.length || !sc} onClick={() => {
              if (!sc) return;
              engine.bounce(bFrom, bTo, sc.s0, sc.s1, bClear);
              setNote(L(`Pistes ${bFrom.map((t) => t + 1).join(' + ')} mixées sur la piste ${bTo + 1} (⌘Z pour annuler).`, `Tracks ${bFrom.map((t) => t + 1).join(' + ')} mixed onto track ${bTo + 1} (⌘Z to undo).`));
              setPanel(null); setSel(null);
            }}>bounce</button>
          </div>
        );
      })()}
      {panel === 'eq' && (() => {
        const e = engine.mix[eqTrack]!.eq ?? flatEq();
        const knob = (label: string, key: 'low' | 'mid' | 'high', hint: string) => (
          <label className="tape-eqk" title={hint}>
            <span className="label">{label} <b>{e[key] > 0 ? '+' : ''}{e[key].toFixed(1)} dB</b></span>
            <input type="range" min={-12} max={12} step={0.1} value={e[key]} onChange={(ev) => engine.setEq(eqTrack, { [key]: Number(ev.target.value) })}
              onDoubleClick={() => engine.setEq(eqTrack, { [key]: 0 })} aria-label={L(`${label} de la piste ${eqTrack + 1}`, `Track ${eqTrack + 1} ${label}`)} />
          </label>
        );
        return (
          <div className="row tape-panel tape-eq">
            <span className="label"><b>EQ {L('piste', 'track')} {eqTrack + 1}</b></span>
            <EqCurve engine={engine} track={eqTrack} version={version} />
            {knob(L('grave', 'low'), 'low', L('plateau sous 200 Hz (double-clic : 0)', 'shelf below 200 Hz (double-click: 0)'))}
            {knob(L('médium', 'mid'), 'mid', L('cloche autour de la fréquence choisie (double-clic : 0)', 'bell around the chosen frequency (double-click: 0)'))}
            <label className="tape-eqk">
              <span className="label">{L('fréquence', 'frequency')} <b>{e.midF >= 1000 ? `${(e.midF / 1000).toFixed(1)} kHz` : `${Math.round(e.midF)} Hz`}</b></span>
              <input type="range" min={Math.log10(100)} max={Math.log10(8000)} step={0.005} value={Math.log10(e.midF)}
                onChange={(ev) => engine.setEq(eqTrack, { midF: 10 ** Number(ev.target.value) })} aria-label={L(`Fréquence du médium de la piste ${eqTrack + 1}`, `Track ${eqTrack + 1} mid frequency`)} />
            </label>
            {knob(L('aigu', 'high'), 'high', L('plateau au-dessus de 4 kHz (double-clic : 0)', 'shelf above 4 kHz (double-click: 0)'))}
            <button type="button" className="btn small ghost" disabled={isFlat(e)} onClick={() => engine.setEq(eqTrack, flatEq())}>{L('à plat', 'flat')}</button>
          </div>
        );
      })()}
      {panel === 'send' && (() => {
        const sc = scope();
        return (
          <div className="row tape-panel">
            <span className="label">{sc ? L(`envoyer ${sc.what} (pistes ${sc.tracks.map((t) => t + 1).join(', ')}, ${(sc.s1 - sc.s0).toFixed(2)} s) :`, `send ${sc.what} (tracks ${sc.tracks.map((t) => t + 1).join(', ')}, ${(sc.s1 - sc.s0).toFixed(2)} s):`) : ''}</span>
            <button type="button" className="btn small" disabled={!sc} onClick={() => sendTo('sampler')}>→ sampler</button>
            <button type="button" className="btn small" disabled={!sc} onClick={() => sendTo('kit')}>→ {L('découper dans le kit', 'slice in the kit')}</button>
            <button type="button" className="btn small" disabled={!sc} onClick={() => sendTo('synth')}>→ synth</button>
            <button type="button" className="btn small" disabled={!sc} onClick={() => sendTo('library')}>→ {L('bibliothèque (.wav)', 'library (.wav)')}</button>
          </div>
        );
      })()}
      {note && <p className="label tape-calib">{note} <button type="button" className="icon" onClick={() => setNote(null)} aria-label={L('Fermer', 'Close')}>×</button></p>}
      <div className={`tape-lanes ${tool === 'scissors' ? 'scissors' : ''}`} ref={lanesRef} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; setGhost(null); }}>
        <div className="tape-cues" onPointerDown={(e) => e.stopPropagation()}>
          {engine.loop && engine.loop[1] > v0 && engine.loop[0] < v0 + span && (
            <span className={`tape-loop ${engine.loopOn ? 'on' : ''}`} onClick={() => engine.setLoopOn(!engine.loopOn)}
              title={L(`boucle ${fmt(engine.loop[0])} → ${fmt(engine.loop[1])} (clic : on/off)`, `loop ${fmt(engine.loop[0])} → ${fmt(engine.loop[1])} (click: on/off)`)}
              style={{ left: `${Math.max(0, (engine.loop[0] - v0) / span) * 100}%`, right: `${Math.max(0, 1 - (engine.loop[1] - v0) / span) * 100}%` }} />
          )}
          {engine.cues.map((c, i) => c >= v0 && c <= v0 + span && (
            <button key={i} type="button" className="tape-cue" style={{ left: `${((c - v0) / span) * 100}%` }}
              aria-label={L(`Cue ${i + 1} à ${fmt(c)} (glisser : déplacer, Alt-clic : enlever)`, `Cue ${i + 1} at ${fmt(c)} (drag: move, Alt-click: remove)`)}
              title={L(`cue ${i + 1}${engine.cueName(i) ? ` « ${engine.cueName(i)} »` : ''} · ${fmt(c)} · touche ${i + 1} · glisser : déplacer · double-clic : nommer · Alt-clic ou clic droit : enlever`, `cue ${i + 1}${engine.cueName(i) ? ` “${engine.cueName(i)}”` : ''} · ${fmt(c)} · key ${i + 1} · drag: move · double-click: name · Alt-click or right-click: remove`)}
              onContextMenu={(e) => { e.preventDefault(); engine.removeCue(i); }}
              onDoubleClick={() => { const n = prompt(L(`Nom du cue ${i + 1}`, `Name of cue ${i + 1}`), engine.cueName(i)); if (n !== null) engine.nameCue(i, n); }}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                if (e.altKey) { engine.removeCue(i); return; }
                const el = e.currentTarget, row = el.parentElement!.getBoundingClientRect();
                el.setPointerCapture(e.pointerId);
                let idx = i, moved = false;
                const x0 = e.clientX;
                const mv = (ev: PointerEvent) => {
                  if (!moved && Math.abs(ev.clientX - x0) < 3) return;
                  moved = true;
                  const sec = v0 + ((ev.clientX - row.left) / row.width) * span;
                  idx = engine.moveCue(idx, snapRef.current(sec, ev.shiftKey), false);
                };
                const done = () => {
                  el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', done); el.removeEventListener('pointercancel', done);
                  if (moved) engine.moveCue(idx, engine.cues[idx]!); else engine.seek(engine.cues[idx]!);
                };
                el.addEventListener('pointermove', mv); el.addEventListener('pointerup', done); el.addEventListener('pointercancel', done);
              }}>{i + 1}</button>
          ))}
          {engine.cues.map((c, i) => c >= v0 && c <= v0 + span && engine.cueName(i) && (
            <span key={`n${i}`} className="tape-cue-name" style={{ left: `calc(${((c - v0) / span) * 100}% + 10px)` }}>{engine.cueName(i)}</span>
          ))}
        </div>
        <div className="tape-ruler" aria-hidden="true" title={L('clic : placer la tête · glisser : promener la tête · Maj : sans calage', 'click: move the head · drag: scrub the head · Shift: no snapping')}
          onPointerDown={(e) => {
            if (e.button !== 0 || engine.state === 'rec') return;
            e.preventDefault(); e.stopPropagation();
            const el = e.currentTarget, r = el.getBoundingClientRect();
            el.setPointerCapture(e.pointerId);
            const at = (ev: { clientX: number; shiftKey: boolean }) =>
              snap(Math.max(0, Math.min(SECONDS, v0 + ((ev.clientX - r.left) / r.width) * span)), ev.shiftKey);
            engine.seek(at(e));
            const mv = (ev: PointerEvent) => engine.seek(at(ev));
            const done = () => { el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', done); el.removeEventListener('pointercancel', done); };
            el.addEventListener('pointermove', mv); el.addEventListener('pointerup', done); el.addEventListener('pointercancel', done);
          }}>
          {grid ? (() => {
            // Numéros de mesure : une étiquette sur 1, 2, 4, 8… mesures selon la place.
            const barPx = (grid.bar / span) * 1000;
            const every = [1, 2, 4, 8, 16, 32, 64].find((n) => n * barPx >= 40) ?? 128;
            const out = [];
            for (let k = Math.ceil((v0 - grid.origin) / grid.bar / every) * every; grid.origin + k * grid.bar <= v0 + span; k += every)
              if (k >= 0) out.push(<span key={k} className="major" style={{ left: `${((grid.origin + k * grid.bar - v0) / span) * 100}%` }}>{k + 1}</span>);
            return out;
          })() : Array.from({ length: Math.floor(span / tick) + 1 }, (_, i) => {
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
                <button type="button" className={`chip tape-eqbtn ${!isFlat(m.eq) ? 'on' : ''} ${panel === 'eq' && eqTrack === t ? 'open' : ''}`}
                  aria-pressed={panel === 'eq' && eqTrack === t} onClick={() => { if (panel === 'eq' && eqTrack === t) setPanel(null); else { setEqTrack(t); setPanel('eq'); } }}
                  aria-label={L(`Égaliseur de la piste ${t + 1}`, `Track ${t + 1} EQ`)} title={L('égaliseur (grave, médium, aigu)', 'EQ (low, mid, high)')}>EQ</button>
                <button type="button" className="chip" disabled={!has} onClick={() => void guard(async () => download(`chumz tape ${t + 1} ${stamp()}.${format}`, await engine.exportTrack(t, format), `audio/${format}`))}
                  aria-label={L(`Exporter la piste ${t + 1}`, `Export track ${t + 1}`)} title={L(`exporter en .${format}`, `export as .${format}`)}>⤓</button>
                <button type="button" className="chip" disabled={!has} onClick={() => { if (confirm(L(`Effacer la piste ${t + 1} ?`, `Erase track ${t + 1}?`))) engine.clearTrack(t); }}
                  aria-label={L(`Effacer la piste ${t + 1}`, `Erase track ${t + 1}`)}>✕</button>
              </div>
              <div className={`tape-track ${focus === t ? 'focus' : ''}`}>
                <Lane peaks={engine.peaks[t]!} version={version} start={v0} span={span} grid={grid} />
                {engine.cues.map((c, i) => c >= v0 && c <= v0 + span && <span key={`c${i}`} className="tape-cue-line" style={{ left: `${((c - v0) / span) * 100}%` }} />)}
                {engine.cuts[t]!.map((c, i) => c >= v0 && c <= v0 + span && <span key={`x${i}`} className="tape-cut" style={{ left: `${((c - v0) / span) * 100}%` }} />)}
                {selBox(t) && <span className="tape-sel" style={selBox(t)!} />}
                {ghostBox(t) && <span className={`tape-ghost ${ghost?.dupe ? 'dupe' : ''}`} style={ghostBox(t)!} />}
              </div>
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
        <span className="label tape-help">{L('espace : lecture · R : enregistrer · ← → : tenir pour bobiner, taper pour sauter une mesure · L : boucle · M : cue · 1–9 : aller à un cue · Maj ← → : cue précédent / suivant · V / C : flèche / ciseaux · clic sur la règle : placer la tête · G : grille · Maj : sans calage · glisser : sélectionner · glisser la sélection : déplacer (⌥ dupliquer) · ⌘C ⌘X ⌘V ⌘D ⌫ · ⌘Z annuler · les pistes armées (●) reçoivent la sortie de l’OP-Z',
          'space: play · R: record · ← →: hold to wind, tap to jump a bar · L: loop · M: cue · 1–9: go to a cue · Shift ← →: previous / next cue · V / C: arrow / scissors · click the ruler: move the head · G: grid · Shift: no snapping · drag: select · drag the selection: move (⌥ duplicate) · ⌘C ⌘X ⌘V ⌘D ⌫ · ⌘Z undo · armed tracks (●) get the OP-Z’s output')}</span>
      </div>
    </section>
  );
}
