import { L } from '../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { parseAif, writeAif } from '../core/aif';
import { buildSynthSample } from '../core/kit';
import { SYNTH_MAX_FRAMES } from '../core/op1meta';
import { speedDouble } from '../core/slice';
import {
  noteNames, crossfadeLoop, detectPitch, freqOfMidi, midiOfFreq, nearestNote, noteName, readSynthKnobs, snapToZero,
} from '../core/synth';
import { toInt16, trimBounds } from '../core/varispeed';
import { decodeMono44k } from './audio';
import { droppedFiles } from '../library/drag';
import { onStopAudio } from './stopAudio';
import { download } from './backups';
import type { KitTarget } from './KitBuilder';

interface Props {
  /** L'onglet est affiché : le clavier de l'ordinateur joue le son. */
  active: boolean;
  connected: boolean;
  busy: boolean;
  targets: (track: number) => KitTarget[];
  onStage: (prepared: { data: Uint8Array; name: string; notes: string[] }, track: number, slot: number) => void;
  /** Un son venu du sampler. */
  incoming?: { name: string; x: Int16Array; nonce: number } | null;
  /** Un fichier venu de la bibliothèque (un sample synth OP-1 garde ses réglages). */
  incomingFile?: { file: File; nonce: number } | null;
}

const RATE = 44100;
const TRACKS = [[4, 'bass'], [5, 'lead'], [6, 'arp'], [7, 'chord']] as const;
const KEYS = ['a', 'w', 's', 'e', 'd', 'f', 't', 'g', 'y', 'h', 'u', 'j', 'k', 'o', 'l', 'p', ';'];
const BLACK = new Set([1, 3, 6, 8, 10]);
type Handle = 'start' | 'end' | 'ls' | 'le';

const fmt = (frames: number) => `${(frames / RATE).toFixed(2).replace('.', L(',', '.'))} s`;

let ctx: AudioContext | null = null;

export function Synth({ active, connected, busy, targets, onStage, incoming, incomingFile }: Props) {
  const [audio, setAudio] = useState<Float32Array | null>(null);
  const [name, setName] = useState('synth');
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [loopOn, setLoopOn] = useState(false);
  const [loop, setLoop] = useState<[number, number]>([0, 0]);
  const [xfadeMs, setXfadeMs] = useState(20);
  const [snap, setSnap] = useState(true);
  const [gainDb, setGainDb] = useState(0);
  const [normalize, setNormalize] = useState(true);
  const [x2, setX2] = useState(false);
  const [rootMidi, setRootMidi] = useState(60);
  const [rootCents, setRootCents] = useState(0);
  const [detected, setDetected] = useState<string | null>(null);
  const [octave, setOctave] = useState(4);
  const [held, setHeld] = useState<Set<number>>(new Set());
  const [zoom, setZoom] = useState(1);
  const [scroll, setScroll] = useState(0);
  const [track, setTrack] = useState(5);
  const [slot, setSlot] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const voices = useRef(new Map<number, AudioBufferSourceNode>());
  const drag = useRef<Handle | null>(null);

  const limit = (x2 ? 2 : 1) * SYNTH_MAX_FRAMES;
  const baseFreq = freqOfMidi(rootMidi + rootCents / 100);

  // -- chargement ------------------------------------------------------------------------------------------------

  const detect = (x: Float32Array, a: number, b: number) => {
    const p = detectPitch(x.subarray(a, Math.min(b, a + 4 * RATE)));
    if (!p) {
      setRootMidi(60); setRootCents(0);
      setDetected(L('pas de hauteur nette : joué à sa hauteur d’origine sur Do 4', 'no clear pitch: played at its original pitch on C 4'));
      return;
    }
    const n = nearestNote(p.freq);
    setRootMidi(n.midi); setRootCents(n.cents);
    setOctave(Math.max(1, Math.min(7, Math.floor(n.midi / 12) - 1)));
    setDetected(`${L('détecté', 'detected')} : ${noteName(n.midi)} ${n.cents >= 0 ? '+' : '−'}${Math.abs(n.cents)} cents (${p.freq.toFixed(1).replace('.', L(',', '.'))} Hz)`);
  };

  const load = (x: Float32Array, label: string, from?: { start: number; end: number; loop: [number, number] | null; gainDb: number; baseFreq: number }) => {
    stopAll();
    setAudio(x);
    setName(label.slice(0, 32));
    setZoom(1); setScroll(0);
    setError(null);
    if (from) {
      setStart(from.start); setEnd(from.end);
      setLoopOn(!!from.loop); if (from.loop) setLoop(from.loop);
      setGainDb(from.gainDb);
      const m = midiOfFreq(from.baseFreq);
      setRootMidi(Math.round(m)); setRootCents(Math.round((m - Math.round(m)) * 100));
      setOctave(Math.max(1, Math.min(7, Math.floor(Math.round(m) / 12) - 1)));
      setDetected('note de base reprise du fichier OP-1');
      setNote(L('Sample synth OP-1 ouvert avec ses réglages.', 'OP-1 synth sample opened with its settings.'));
      return;
    }
    const [a, b0] = trimBounds(x);
    const b = Math.min(b0, a + 2 * SYNTH_MAX_FRAMES);
    setStart(a); setEnd(Math.min(b, a + SYNTH_MAX_FRAMES));
    setLoopOn(false);
    setGainDb(0);
    if (b - a > SYNTH_MAX_FRAMES) setX2(true);
    detect(x, a, b);
    setNote(b - a > SYNTH_MAX_FRAMES ? L('Plus de 6 s : vitesse ×2 activée (jusqu’à 12 s).', 'Over 6 s: speed ×2 turned on (up to 12 s).') : null);
  };

  const openFile = async (f: File | undefined) => {
    if (!f) return;
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      if (/\.aiff?$/i.test(f.name)) {
        try {
          const a = parseAif(bytes);
          if (a.meta && a.meta.type === 'sampler' && Array.isArray(a.meta.knobs)) {
            const x = Float32Array.from({ length: a.frames }, (_, i) => a.samples[i * a.channels]! / 32768);
            const k = readSynthKnobs(a.meta.knobs as number[], a.frames);
            load(x, f.name.replace(/\.[^.]+$/, ''), { ...k, baseFreq: Number(a.meta.base_freq) || 261.626 });
            return;
          }
        } catch { /* pas un sample OP-1 : on le décode comme un son */ }
      }
      const i16 = await decodeMono44k(f);
      load(Float32Array.from(i16, (v) => v / 32768), f.name.replace(/\.[^.]+$/, ''));
    } catch { setError(`${f.name} : format illisible`); }
  };

  useEffect(() => {
    if (incomingFile) void openFile(incomingFile.file);
  }, [incomingFile?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (incoming) load(Float32Array.from(incoming.x, (v) => v / 32768), incoming.name);
  }, [incoming?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // -- le son tel qu'il partira ----------------------------------------------------------------------------------

  /** Le son coupé, normalisé et bouclé (fondu cuit dedans), avec la boucle relative au début. */
  const rendered = useMemo(() => {
    if (!audio || end <= start) return null;
    let x = audio.slice(start, end);
    if (normalize) {
      let peak = 0;
      for (const v of x) peak = Math.max(peak, Math.abs(v));
      if (peak > 0) { const g = 10 ** (-1 / 20) / peak; x = x.map((v) => v * g); }
    }
    let lp: [number, number] | null = null;
    if (loopOn) {
      const a = Math.max(1, loop[0] - start), b = Math.min(x.length - 1, loop[1] - start);
      if (b > a + 32) {
        lp = [a, b];
        const n = Math.round((xfadeMs / 1000) * RATE);
        if (n > 0) x = crossfadeLoop(x, a, b, n) as Float32Array<ArrayBuffer>;
      }
    }
    return { x, loop: lp };
  }, [audio, start, end, normalize, loopOn, loop, xfadeMs]);

  const tooLong = !!rendered && rendered.x.length > limit;

  const build = () => {
    const r = rendered!;
    let s = toInt16(r.x.length > limit ? r.x.subarray(0, limit) : r.x);
    let lp = r.loop;
    const notes: string[] = [];
    if (x2) {
      s = speedDouble(s);
      lp = lp && [Math.floor(lp[0] / 2), Math.floor(lp[1] / 2)];
      notes.push(L('vitesse ×2 : moitié de place, rejoué à sa hauteur', 'speed ×2: half the space, played at its pitch'));
    }
    notes.push(`${L('note de base', 'root note')} ${noteName(rootMidi)}${rootCents ? ` ${rootCents > 0 ? '+' : '−'}${Math.abs(rootCents)} cents` : ''}`);
    if (lp) notes.push(`boucle ${fmt(r.loop![0])} → ${fmt(r.loop![1])} tant que la note est tenue`);
    const built = buildSynthSample(s, name || 'synth', (x2 ? 2 : 1) * baseFreq, { loop: lp, gainDb });
    return { data: writeAif(built), name: name || 'synth', notes };
  };

  // -- clavier de préécoute ----------------------------------------------------------------------------------------

  const buffer = useMemo(() => {
    if (!rendered) return null;
    ctx ??= new AudioContext({ sampleRate: RATE });
    const b = ctx.createBuffer(1, rendered.x.length, RATE);
    b.copyToChannel(rendered.x as Float32Array<ArrayBuffer>, 0);
    return b;
  }, [rendered]);

  const noteOn = (midi: number) => {
    if (!buffer || !rendered || voices.current.has(midi)) return;
    ctx ??= new AudioContext({ sampleRate: RATE });
    void ctx.resume();
    const src = ctx.createBufferSource();
    const g = ctx.createGain();
    g.gain.value = 10 ** (gainDb / 20);
    src.buffer = buffer;
    src.playbackRate.value = freqOfMidi(midi) / baseFreq;
    if (rendered.loop) {
      src.loop = true;
      src.loopStart = rendered.loop[0] / RATE;
      src.loopEnd = rendered.loop[1] / RATE;
    }
    src.connect(g).connect(ctx.destination);
    src.onended = () => { if (voices.current.get(midi) === src) voices.current.delete(midi); };
    src.start();
    voices.current.set(midi, src);
    setHeld((h) => new Set(h).add(midi));
  };

  /** Comme l'OP-Z : relâcher la note arrête la boucle, le son joue jusqu'au bout. */
  const noteOff = (midi: number) => {
    const src = voices.current.get(midi);
    if (src) src.loop = false;
    voices.current.delete(midi);
    setHeld((h) => { const n = new Set(h); n.delete(midi); return n; });
  };

  function stopAll() {
    for (const s of voices.current.values()) { try { s.stop(); } catch { /* fini */ } }
    voices.current.clear();
    setHeld((h) => (h.size ? new Set() : h)); // pas de rendu pour rien (sinon une boucle quand l’onglet est caché)
  }

  useEffect(() => onStopAudio(() => stopAll()), []);

  useEffect(() => {
    if (!active) { stopAll(); return; }
    const typing = (e: KeyboardEvent) => e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement || e.metaKey || e.ctrlKey;
    const down = (e: KeyboardEvent) => {
      if (typing(e) || e.repeat) return;
      const k = e.key.toLowerCase();
      if (k === 'z') { setOctave((o) => Math.max(1, o - 1)); return; }
      if (k === 'x') { setOctave((o) => Math.min(7, o + 1)); return; }
      const i = KEYS.indexOf(k);
      if (i >= 0) { e.preventDefault(); noteOn(12 * (octave + 1) + i); }
    };
    const up = (e: KeyboardEvent) => {
      const i = KEYS.indexOf(e.key.toLowerCase());
      if (i >= 0) noteOff(12 * (octave + 1) + i);
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); };
  });

  // -- éditeur de forme d'onde -------------------------------------------------------------------------------------

  const total = audio?.length ?? 1;
  const visible = Math.max(1, Math.floor(total / zoom));
  const view0 = Math.floor(scroll * (total - visible));
  const toX = (f: number, w: number) => ((f - view0) / visible) * w;
  const toF = (x: number, w: number) => Math.round(view0 + (x / w) * visible);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = devicePixelRatio;
    const w = (c.width = c.clientWidth * dpr), h = (c.height = c.clientHeight * dpr);
    const g = c.getContext('2d')!;
    g.clearRect(0, 0, w, h);
    if (!audio) { g.fillStyle = '#d0d0d0'; g.fillRect(0, h / 2, w, dpr); return; }
    const xs = toX(start, w), xe = toX(end, w);
    if (loopOn) { g.fillStyle = '#e8e8e8'; g.fillRect(toX(loop[0], w), 0, toX(loop[1], w) - toX(loop[0], w), h); }
    const per = visible / w;
    for (let x = 0; x < w; x++) {
      const a = view0 + Math.floor(x * per), b = Math.min(total, view0 + Math.floor((x + 1) * per));
      let p = 0;
      for (let i = a; i < b; i += per > 64 ? 4 : 1) { const v = Math.abs(audio[i]!); if (v > p) p = v; }
      const ph = Math.max(dpr, p * (h - 30 * dpr));
      g.fillStyle = x < xs || x > xe ? '#bdbdbd' : '#000';
      g.fillRect(x, (h - ph) / 2, 1, ph);
    }
    // Limite de 6 s (12 s en ×2) depuis le début.
    const xl = toX(start + limit, w);
    if (xl < w) { g.fillStyle = '#000'; for (let y = 0; y < h; y += 8 * dpr) g.fillRect(xl, y, dpr, 4 * dpr); }
    const flag = (x: number, label: string, top: boolean, right = false) => {
      g.fillStyle = '#000';
      g.fillRect(Math.round(x) - dpr, 0, 2 * dpr, h);
      g.font = `600 ${11 * dpr}px Barlow, sans-serif`;
      const tw = g.measureText(label).width + 8 * dpr;
      const y = top ? 0 : h - 15 * dpr;
      g.fillRect(Math.round(x) - (right ? tw : 0), y, tw, 15 * dpr);
      g.fillStyle = '#fff';
      g.fillText(label, Math.round(x) - (right ? tw : 0) + 4 * dpr, y + 11 * dpr);
    };
    flag(xs, L('début', 'start'), true);
    flag(xe, L('fin', 'end'), true, true);
    if (loopOn) { flag(toX(loop[0], w), L('[ boucle', '[ loop'), false); flag(toX(loop[1], w), L('boucle ]', 'loop ]'), false, true); }
  }, [audio, start, end, loopOn, loop, zoom, scroll, limit, view0, visible, total]); // eslint-disable-line react-hooks/exhaustive-deps

  const hit = (x: number, y: number, w: number, h: number): Handle | null => {
    const near: [Handle, number][] = [['start', start], ['end', end]];
    if (loopOn) near.push(['ls', loop[0]], ['le', loop[1]]);
    let best: Handle | null = null, d = 12;
    for (const [k, f] of near) {
      const dd = Math.abs(toX(f, w) - x) + ((k === 'ls' || k === 'le') === y < h / 2 ? 6 : 0);
      if (dd < d) { d = dd; best = k; }
    }
    return best;
  };

  const moveHandle = (k: Handle, f: number) => {
    const x = Math.max(0, Math.min(total, f));
    if (k === 'start') setStart(Math.min(x, (loopOn ? loop[0] : end) - 64));
    if (k === 'end') setEnd(Math.max(x, (loopOn ? loop[1] : start) + 64));
    if (k === 'ls') setLoop([Math.max(start + 1, Math.min(x, loop[1] - 64)), loop[1]]);
    if (k === 'le') setLoop([loop[0], Math.min(end - 1, Math.max(x, loop[0] + 64))]);
  };

  const toggleLoop = (on: boolean) => {
    setLoopOn(on);
    if (on && audio) {
      const len = end - start;
      let a = start + Math.floor(len * 0.4), b = start + Math.floor(len * 0.9);
      if (snap) { a = snapToZero(audio, a); b = snapToZero(audio, b); }
      setLoop([a, Math.max(a + 64, Math.min(end - 1, b))]);
    }
  };

  const reverse = () => {
    if (!audio) return;
    const n = audio.length;
    setAudio(audio.slice().reverse());
    setStart(n - end); setEnd(n - start);
    if (loopOn) setLoop([n - loop[1], n - loop[0]]);
  };

  // -- rendu -------------------------------------------------------------------------------------------------------

  const keyList = Array.from({ length: 25 }, (_, i) => 12 * (octave + 1) + i);
  const slotTargets = connected ? targets(track) : [];
  useEffect(() => { setSlot(null); }, [track]);

  return (
    <div className="synth"
      onDragOver={(e) => e.preventDefault()}
      onDrop={async (e) => { e.preventDefault(); const f = await droppedFiles(e.dataTransfer); void openFile(f[0]); }}>
      <div className="row wrap synth-head">
        <h1>synth</h1>
        {audio && <label className="field-inline">{L('nom', 'name')} <input value={name} maxLength={32} onChange={(e) => setName(e.target.value)} /></label>}
        {audio && (
          <span className="label" style={{ marginRight: 'auto' }}>
            {fmt(end - start)}{tooLong ? L(` · plus de ${x2 ? 12 : 6} s : la fin sera coupée`, ` · over ${x2 ? 12 : 6} s: the end will be cut`) : ''}
            {loopOn ? ` · boucle ${fmt(loop[1] - loop[0])}` : ''}
          </span>
        )}
        <div className="row wrap">
          <button type="button" className={`btn ${audio ? '' : 'primary'}`} onClick={() => fileInput.current?.click()}>{L('ouvrir un son', 'open a sound')}</button>
          <input ref={fileInput} type="file" hidden accept="audio/*,.aif,.aiff,.wav,.mp3,.flac"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; void openFile(f); }} />
        </div>
      </div>
      {!audio && (
        <div className="drop">
          {L('fr', 'en') === 'en'
            ? <p><strong>Drop a sound here</strong> (Finder, library), open an OP-1 synth sample to edit it, or send a take from the sampler.</p>
            : <p><strong>Glisse un son ici</strong> (Finder, bibliothèque), ouvre un sample synth OP-1 pour le modifier, ou envoie une prise du sampler.</p>}
          <p className="label">{L('Un sample synth se joue sur bass, lead, arp ou chord : une note par touche, accordé sur sa note de base. 6 s au plus (12 s en ×2).', 'A synth sample plays on bass, lead, arp or chord: one note per key, tuned to its root note. 6 s at most (12 s at ×2).')}</p>
        </div>
      )}
      {error && <p className="msg error">{error}</p>}

      {audio && (
        <>
          <section className="synth-editor" aria-label={L('Début, fin et boucle', 'Start, end and loop')}>
            <canvas ref={canvas} className="synth-canvas" role="img" tabIndex={0}
              aria-label={L(`Forme d’onde : début ${fmt(start)}, fin ${fmt(end)}${loopOn ? `, boucle de ${fmt(loop[0])} à ${fmt(loop[1])}` : ''}`, `Waveform: start ${fmt(start)}, end ${fmt(end)}${loopOn ? `, loop from ${fmt(loop[0])} to ${fmt(loop[1])}` : ''}`)}
              onPointerDown={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                drag.current = hit(e.clientX - r.left, e.clientY - r.top, r.width, r.height);
                if (drag.current) e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                const x = e.clientX - r.left;
                if (!drag.current) { e.currentTarget.style.cursor = hit(x, e.clientY - r.top, r.width, r.height) ? 'ew-resize' : 'default'; return; }
                moveHandle(drag.current, toF(x, r.width));
              }}
              onPointerUp={() => {
                const k = drag.current;
                drag.current = null;
                if (snap && audio && (k === 'ls' || k === 'le')) setLoop(([a, b]) => [k === 'ls' ? snapToZero(audio, a) : a, k === 'le' ? snapToZero(audio, b) : b]);
              }} />
            <div className="row wrap">
              <label className="field-inline">zoom
                <input type="range" min={1} max={64} value={zoom} onChange={(e) => setZoom(Number(e.target.value))} />
              </label>
              {zoom > 1 && (
                <label className="field-inline">position
                  <input type="range" min={0} max={1000} value={Math.round(scroll * 1000)} onChange={(e) => setScroll(Number(e.target.value) / 1000)} />
                </label>
              )}
              {loopOn && <button type="button" className="btn small" onClick={() => { setZoom(16); setScroll(Math.max(0, Math.min(1, (loop[1] - total / 32) / (total - total / 16)))); }}>{L('zoom sur la fin de boucle', 'zoom on the loop end')}</button>}
              <span className="label">{L(`Glisse les poignées « début », « fin » et « boucle ». La ligne pointillée marque la limite de ${x2 ? 12 : 6} s.`, `Drag the “start”, “end” and “loop” handles. The dotted line marks the ${x2 ? 12 : 6} s limit.`)}</span>
            </div>
          </section>

          <div className="synth-grid">
            <section className="out" aria-labelledby="loop-title">
              <h3 id="loop-title">{L('boucle', 'loop')}</h3>
              <label className="check"><input type="checkbox" checked={loopOn} onChange={(e) => toggleLoop(e.target.checked)} /> {L('boucler tant que la note est tenue', 'loop while the note is held')}</label>
              {loopOn && <>
                <label className="field">fondu de boucle : {xfadeMs} ms
                  <input type="range" min={0} max={250} step={5} value={xfadeMs} onChange={(e) => setXfadeMs(Number(e.target.value))} />
                </label>
                <label className="check"><input type="checkbox" checked={snap} onChange={(e) => setSnap(e.target.checked)} /> {L('caler sur les passages par zéro (pas de clic)', 'snap to zero crossings (no click)')}</label>
              </>}
              <p className="label">{L('Sans boucle, la note joue une fois jusqu’à la fin.', 'Without a loop, the note plays once to the end.')}</p>
            </section>

            <section className="out" aria-labelledby="root-title">
              <h3 id="root-title">{L('note de base', 'root note')}</h3>
              <div className="row wrap" style={{ justifyContent: 'flex-start' }}>
                <select aria-label="Note" value={((rootMidi % 12) + 12) % 12} onChange={(e) => setRootMidi(12 * Math.floor(rootMidi / 12) + Number(e.target.value))}>
                  {noteNames().map((n, i) => <option key={i} value={i}>{n}</option>)}
                </select>
                <select aria-label="Octave" value={Math.floor(rootMidi / 12) - 1} onChange={(e) => setRootMidi((Number(e.target.value) + 1) * 12 + (((rootMidi % 12) + 12) % 12))}>
                  {[0, 1, 2, 3, 4, 5, 6, 7].map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
              </div>
              <label className="field">{L('accord fin', 'fine tune')} : {rootCents > 0 ? '+' : rootCents < 0 ? '−' : ''}{Math.abs(rootCents)} cents
                <input type="range" min={-50} max={50} value={rootCents} onChange={(e) => setRootCents(Number(e.target.value))} />
              </label>
              <div className="row wrap" style={{ justifyContent: 'flex-start' }}>
                <button type="button" className="btn small" onClick={() => audio && detect(audio, start, end)}>{L('détecter', 'detect')}</button>
                <button type="button" className="btn small" onClick={() => { setRootMidi(60); setRootCents(0); setDetected(L('hauteur d’origine sur Do 4', 'original pitch on C 4')); }}>{L('Do 4', 'C 4')}</button>
              </div>
              {detected && <p className="label">{detected}</p>}
            </section>

            <section className="out" aria-labelledby="sound-title">
              <h3 id="sound-title">{L('son', 'sound')}</h3>
              <label className="field">volume : {gainDb > 0 ? '+' : ''}{gainDb} dB
                <input type="range" min={-24} max={12} step={0.5} value={gainDb} onChange={(e) => setGainDb(Number(e.target.value))} />
              </label>
              <label className="check"><input type="checkbox" checked={normalize} onChange={(e) => setNormalize(e.target.checked)} /> {L('normaliser (−1 dBFS)', 'normalize (−1 dBFS)')}</label>
              <label className="check"><input type="checkbox" checked={x2} onChange={(e) => setX2(e.target.checked)} /> {L('vitesse ×2 : jusqu’à 12 s, même hauteur, grain lo-fi', 'speed ×2: up to 12 s, same pitch, lo-fi grain')}</label>
              <button type="button" className="btn small" onClick={reverse}>{L('inverser le son', 'reverse the sound')}</button>
            </section>

            <section className="out" aria-labelledby="synth-out">
              <h3 id="synth-out">{L('garder', 'keep')}</h3>
              <div className="row wrap" style={{ justifyContent: 'flex-start' }}>
                <select aria-label={L('Piste', 'Track')} value={track} onChange={(e) => setTrack(Number(e.target.value))}>
                  {TRACKS.map(([t, l]) => <option key={t} value={t}>{l}</option>)}
                </select>
                <select aria-label="Slot" value={slot ?? ''} disabled={!connected} onChange={(e) => setSlot(e.target.value ? Number(e.target.value) : null)}>
                  <option value="">slot…</option>
                  {slotTargets.map((t) => <option key={t.slot} value={t.slot}>{t.slot} · {t.label}</option>)}
                </select>
              </div>
              <button type="button" className="btn primary" disabled={!connected || slot === null || busy || !rendered}
                onClick={() => { onStage(build(), track, slot!); setNote(L(`« ${name} » ajouté au push.`, `“${name}” added to the push.`)); }}>{L('ajouter au push', 'add to the push')}</button>
              {!connected && <p className="label">{L('Connecte l’OP-Z pour choisir un slot.', 'Connect the OP-Z to pick a slot.')}</p>}
              <button type="button" className="btn small" disabled={!rendered} onClick={() => download(`${name || 'synth'}.aif`, build().data, 'audio/aiff')}>{L('exporter le .aif', 'export the .aif')}</button>
              {note && <p className="label">{note}</p>}
            </section>
          </div>

          <section className="synth-keys" aria-labelledby="keys-title">
            <div className="row wrap">
              <h3 id="keys-title">{L('jouer', 'play')}</h3>
              <div className="row">
                <button type="button" className="btn small" aria-label={L('Octave plus bas', 'Octave down')} onClick={() => setOctave((o) => Math.max(1, o - 1))}>Z −</button>
                <span className="label">octave {octave}</span>
                <button type="button" className="btn small" aria-label={L('Octave plus haut', 'Octave up')} onClick={() => setOctave((o) => Math.min(7, o + 1))}>X +</button>
              </div>
            </div>
            <div className="piano" role="group" aria-label={L('Clavier', 'Keyboard')}>
              {keyList.map((m, i) => {
                const black = BLACK.has(m % 12);
                return (
                  <button key={m} type="button" className={`pk ${black ? 'black' : 'white'} ${held.has(m) ? 'on' : ''} ${m === rootMidi ? 'root' : ''}`}
                    aria-label={`${noteName(m)}${m === rootMidi ? `, ${L('note de base', 'root note')}` : ''}`}
                    onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); noteOn(m); }}
                    onPointerUp={() => noteOff(m)} onPointerCancel={() => noteOff(m)}>
                    {!black && <span>{i < KEYS.length ? KEYS[i]!.toUpperCase() : ''}{m % 12 === 0 ? <em>{noteName(m)}</em> : null}</span>}
                    {black && i < KEYS.length && <span>{KEYS[i]!.toUpperCase()}</span>}
                  </button>
                );
              })}
            </div>
            <p className="label">{L('Clavier de l’ordinateur : A W S E D F T G Y H U J K… · Z / X : octave. Relâcher la note arrête la boucle, comme sur l’OP-Z.', 'Computer keyboard: A W S E D F T G Y H U J K… · Z / X: octave. Releasing the note stops the loop, as on the OP-Z.')}</p>
          </section>

        </>
      )}
    </div>
  );
}
