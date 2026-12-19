import { useEffect, useMemo, useRef, useState } from 'react';
import { RPM_33_TO_45, encodeWav, rateOf, toInt16, trimBounds, varispeed } from '../core/varispeed';
import { SYNTH_MAX_FRAMES } from '../core/op1meta';
import { decodeMono44k, prepareSynthSamples } from './audio';
import { droppedFiles } from '../library/drag';
import { download } from './backups';
import type { KitTarget } from './KitBuilder';

interface Props {
  connected: boolean;
  busy: boolean;
  /** Slots où un sample synth peut aller (pistes 4 à 7). */
  synthTargets: (track: number) => KitTarget[];
  /** Ouvrir le son dans l'éditeur de découpe du kit builder. */
  onToKit: (name: string, x: Int16Array) => void;
  /** Ajouter un sample synth aux modifications en attente. */
  onToSynth: (prepared: { data: Uint8Array; name: string; notes: string[] }, track: number, slot: number) => void;
}

const RATE = 44100;
const MAX_SECONDS = 120;
const SYNTH_TRACKS = [[4, 'bass'], [5, 'lead'], [6, 'arp'], [7, 'chord']] as const;
const RPS = 100 / 3 / 60; // 33 ⅓ tours par minute

// Le processeur qui récupère l'audio (mono) pendant la capture.
const WORKLET = `class R extends AudioWorkletProcessor{process(i){const x=i[0];if(x&&x.length){const n=x[0].length,m=new Float32Array(n);for(const c of x)for(let k=0;k<n;k++)m[k]+=c[k]/x.length;this.port.postMessage(m,[m.buffer]);}return true}}registerProcessor('samplez-rec',R);`;

const fmt = (s: number) => `${s.toFixed(2).replace('.', ',')} s`;
const semis = (p: number) => `${p > 0 ? '+' : p < 0 ? '−' : ''}${Math.abs(p).toFixed(2).replace('.', ',')}`;
const stamp = () => { const d = new Date(); return `sample ${String(d.getHours()).padStart(2, '0')}h${String(d.getMinutes()).padStart(2, '0')}`; };

export function Sampler({ connected, busy, synthTargets, onToKit, onToSynth }: Props) {
  const [status, setStatus] = useState<'off' | 'armed' | 'rec'>('off');
  const [sourceKind, setSourceKind] = useState<'tab' | 'input' | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState('');
  const [level, setLevel] = useState(0);
  const [recSeconds, setRecSeconds] = useState(0);
  const [audio, setAudio] = useState<Float32Array | null>(null);
  const [name, setName] = useState('sample');
  const [sel, setSel] = useState<[number, number]>([0, 0]);
  const [pitch, setPitch] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [synthTrack, setSynthTrack] = useState(5);
  const [synthSlot, setSynthSlot] = useState<number | null>(null);
  const [x2, setX2] = useState(false);

  const ctx = useRef<AudioContext | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const nodes = useRef<AudioNode[]>([]);
  const chunks = useRef<Float32Array[]>([]);
  const recording = useRef(false);
  const peak = useRef(0);
  const player = useRef<AudioBufferSourceNode | null>(null);
  const playPos = useRef(0); // position de lecture, en échantillons de la sélection
  const angle = useRef(0);
  const disc = useRef<SVGGElement>(null);
  const wave = useRef<HTMLCanvasElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pitchRef = useRef(0);
  pitchRef.current = pitch;
  const selRef = useRef(sel);
  selRef.current = sel;
  const loopRef = useRef(loop);
  loopRef.current = loop;

  const audioCtx = async () => {
    if (!ctx.current) {
      ctx.current = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
      await ctx.current.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
    }
    if (ctx.current.state === 'suspended') await ctx.current.resume();
    return ctx.current;
  };

  // -- sources ---------------------------------------------------------------------------------------------------

  const listDevices = async () => {
    try { setDevices((await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput')); } catch { /* rien */ }
  };
  useEffect(() => { void listDevices(); }, []);

  const disconnect = () => {
    if (recording.current) stopRecording();
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    nodes.current.forEach((n) => n.disconnect());
    nodes.current = [];
    setStatus('off');
    setSourceKind(null);
    setLevel(0);
  };

  const connect = async (kind: 'tab' | 'input') => {
    setError(null);
    disconnect();
    let s: MediaStream;
    const raw = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    try {
      if (kind === 'tab') {
        s = await navigator.mediaDevices.getDisplayMedia({
          video: true, audio: raw, selfBrowserSurface: 'exclude', systemAudio: 'include', preferCurrentTab: false,
        } as DisplayMediaStreamOptions);
      } else {
        s = await navigator.mediaDevices.getUserMedia({ audio: { ...raw, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) } });
        void listDevices(); // les noms des entrées n'apparaissent qu'une fois l'accès donné
      }
    } catch (e) {
      if ((e as Error).name !== 'NotAllowedError' && (e as Error).name !== 'AbortError') setError(`source impossible : ${(e as Error).message}`);
      return;
    }
    if (!s.getAudioTracks().length) {
      s.getTracks().forEach((t) => t.stop());
      setError('Aucun son partagé. Choisis un onglet Chrome et coche « Partager aussi l’audio de l’onglet ».');
      return;
    }
    const c = await audioCtx();
    const src = c.createMediaStreamSource(s);
    const rec = new AudioWorkletNode(c, 'samplez-rec');
    const mute = c.createGain();
    mute.gain.value = 0;
    src.connect(rec).connect(mute).connect(c.destination);
    rec.port.onmessage = (e: MessageEvent<Float32Array>) => {
      const m = e.data;
      let p = 0;
      for (let i = 0; i < m.length; i++) { const v = Math.abs(m[i]!); if (v > p) p = v; }
      peak.current = Math.max(peak.current * 0.92, p);
      if (recording.current) {
        chunks.current.push(m);
        const n = chunks.current.length * m.length;
        if (n >= MAX_SECONDS * RATE) stopRecording();
      }
    };
    s.getAudioTracks()[0]!.onended = () => disconnect();
    stream.current = s;
    nodes.current = [src, rec, mute];
    setSourceKind(kind);
    setStatus('armed');
  };

  // -- enregistrement --------------------------------------------------------------------------------------------

  const startRecording = () => {
    stopPlayback();
    chunks.current = [];
    recording.current = true;
    setStatus('rec');
    setNote(null);
  };

  function stopRecording() {
    recording.current = false;
    const all = chunks.current;
    chunks.current = [];
    const n = all.reduce((k, c) => k + c.length, 0);
    const x = new Float32Array(n);
    let o = 0;
    for (const c of all) { x.set(c, o); o += c.length; }
    setStatus(stream.current ? 'armed' : 'off');
    const [a, b] = trimBounds(x);
    if (b - a < RATE / 20) { setNote('Rien d’enregistré : le son était silencieux.'); return; }
    load(x.slice(a, b), stamp());
  }

  const load = (x: Float32Array, label: string) => {
    stopPlayback();
    setAudio(x);
    setSel([0, x.length]);
    setName(label);
    setNote(`${fmt(x.length / RATE)} enregistrées. Glisse sur la forme d’onde pour choisir la partie à garder.`);
  };

  const openFile = async (f: File | undefined) => {
    if (!f) return;
    try {
      const i = await decodeMono44k(f);
      load(Float32Array.from(i, (v) => v / 32768), f.name.replace(/\.[^.]+$/, ''));
    } catch { setError(`${f.name} : format illisible`); }
  };

  // -- lecture ---------------------------------------------------------------------------------------------------

  function stopPlayback() {
    try { player.current?.stop(); } catch { /* fini */ }
    player.current = null;
    setPlaying(false);
  }

  const play = async () => {
    if (!audio) return;
    stopPlayback();
    const c = await audioCtx();
    const [a, b] = selRef.current;
    const part = audio.subarray(a, Math.max(a + 1, b));
    const buf = c.createBuffer(1, part.length, RATE);
    buf.copyToChannel(part as Float32Array<ArrayBuffer>, 0);
    const src = c.createBufferSource();
    src.buffer = buf;
    src.loop = loopRef.current;
    src.playbackRate.value = rateOf(pitchRef.current);
    src.connect(c.destination);
    src.onended = () => { if (player.current === src) { player.current = null; setPlaying(false); } };
    playPos.current = 0;
    src.start();
    player.current = src;
    setPlaying(true);
  };

  useEffect(() => { if (player.current) player.current.playbackRate.value = rateOf(pitch); }, [pitch]);
  useEffect(() => { if (player.current) player.current.loop = loop; }, [loop]);
  useEffect(() => () => { disconnect(); stopPlayback(); void ctx.current?.close(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // -- animation : disque, vumètre, tête de lecture --------------------------------------------------------------

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let lastLevel = 0;
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      const spinning = status === 'rec' || playing;
      const r = status === 'rec' ? 1 : rateOf(pitchRef.current);
      if (spinning) angle.current = (angle.current + dt * RPS * 360 * r) % 360;
      if (disc.current) disc.current.setAttribute('transform', `rotate(${angle.current.toFixed(2)} 130 130)`);
      if (playing) {
        const len = selRef.current[1] - selRef.current[0];
        playPos.current += dt * r * RATE;
        if (loopRef.current && len > 0) playPos.current %= len;
      }
      if (status !== 'off' && now - lastLevel > 60) { lastLevel = now; setLevel(peak.current); peak.current *= 0.9; }
      if (status === 'rec') setRecSeconds(chunks.current.reduce((k, c) => k + c.length, 0) / RATE);
      drawWave();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  });

  const peaks = useMemo(() => {
    if (!audio) return null;
    const n = 1200;
    const out = new Float32Array(n);
    const per = audio.length / n;
    for (let i = 0; i < n; i++) {
      let m = 0;
      const end = Math.min(audio.length, Math.floor((i + 1) * per));
      for (let j = Math.floor(i * per); j < end; j += 2) { const v = Math.abs(audio[j]!); if (v > m) m = v; }
      out[i] = m;
    }
    return out;
  }, [audio]);

  function drawWave() {
    const c = wave.current;
    if (!c) return;
    const dpr = devicePixelRatio;
    const w = c.clientWidth * dpr, h = c.clientHeight * dpr;
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
    const g = c.getContext('2d')!;
    g.clearRect(0, 0, w, h);
    if (!audio || !peaks) {
      g.fillStyle = '#d0d0d0';
      g.fillRect(0, h / 2, w, dpr);
      return;
    }
    const [a, b] = selRef.current;
    const xa = (a / audio.length) * w, xb = (b / audio.length) * w;
    g.fillStyle = '#ececec';
    g.fillRect(xa, 0, xb - xa, h);
    for (let x = 0; x < w; x++) {
      const v = peaks[Math.floor((x / w) * peaks.length)]!;
      const ph = Math.max(dpr, v * (h - 8 * dpr));
      g.fillStyle = x >= xa && x <= xb ? '#000' : '#9a9a9a';
      g.fillRect(x, (h - ph) / 2, 1, ph);
    }
    g.fillStyle = '#000';
    g.fillRect(xa, 0, 2 * dpr, h);
    g.fillRect(xb - 2 * dpr, 0, 2 * dpr, h);
    if (playing) {
      const px = ((a + Math.min(playPos.current, b - a)) / audio.length) * w;
      g.fillStyle = '#fff';
      g.fillRect(px - dpr, 0, 3 * dpr, h);
      g.fillStyle = '#000';
      g.fillRect(px, 0, dpr, h);
    }
  }

  // Sélection à la souris : glisser pour choisir, double-clic pour tout reprendre.
  const dragFrom = useRef<number | null>(null);
  const posAt = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (audio?.length ?? 0));
  };

  // -- sorties ---------------------------------------------------------------------------------------------------

  const rate = rateOf(pitch);
  const selLen = Math.max(0, sel[1] - sel[0]);
  const outSeconds = selLen / rate / RATE;
  const result = () => toInt16(varispeed(audio!.subarray(sel[0], sel[1]), rate));
  const synthMax = (x2 ? 2 : 1) * SYNTH_MAX_FRAMES / RATE;
  const targets = connected ? synthTargets(synthTrack) : [];
  useEffect(() => { setSynthSlot(null); }, [synthTrack]);

  const toSynth = () => {
    if (!audio || synthSlot === null) return;
    onToSynth(prepareSynthSamples(result(), name || 'sample', { x2 }), synthTrack, synthSlot);
  };

  const label = `${semis(pitch)} demi-tons · ×${rate.toFixed(2).replace('.', ',')}`;

  return (
    <div className="sampler">
      <div className="row wrap">
        <h1>sampler</h1>
        <div className="row wrap">
          <button type="button" className={`btn ${sourceKind === 'tab' ? 'primary' : ''}`} disabled={status === 'rec'} onClick={() => void connect('tab')}>capturer un onglet</button>
          <span className="row">
            <button type="button" className={`btn ${sourceKind === 'input' ? 'primary' : ''}`} disabled={status === 'rec'} onClick={() => void connect('input')}>entrée audio</button>
            {devices.length > 1 && (
              <select aria-label="Entrée audio" value={deviceId} disabled={status === 'rec'} onChange={(e) => setDeviceId(e.target.value)}>
                <option value="">entrée par défaut</option>
                {devices.map((d, i) => <option key={d.deviceId || i} value={d.deviceId}>{d.label || `entrée ${i + 1}`}</option>)}
              </select>
            )}
          </span>
          <button type="button" className="btn" onClick={() => fileInput.current?.click()}>ouvrir un fichier</button>
          <input ref={fileInput} type="file" hidden accept="audio/*,.aif,.aiff,.wav,.mp3,.flac"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; void openFile(f); }} />
          {status !== 'off' && <button type="button" className="btn dashed" disabled={status === 'rec'} onClick={disconnect}>couper la source</button>}
        </div>
      </div>

      {status === 'off' && !audio && (
        <p className="muted">
          <strong>Capturer un onglet :</strong> lance ta vidéo dans un autre onglet, clique ici, choisis cet onglet et coche
          « Partager aussi l’audio de l’onglet ». <strong>Entrée audio :</strong> ta carte son, un micro ou une platine.
          Tu peux aussi glisser un son de la bibliothèque sur le disque.
        </p>
      )}
      {error && <p className="msg error">{error}</p>}

      <div className="sampler-deck"
        onDragOver={(e) => e.preventDefault()}
        onDrop={async (e) => { e.preventDefault(); const f = await droppedFiles(e.dataTransfer); void openFile(f[0]); }}>
        <div className="turntable">
          <svg viewBox="0 0 260 260" className="disc" role="img"
            aria-label={`Disque ${status === 'rec' ? 'qui enregistre' : playing ? 'qui joue' : 'à l’arrêt'}, pitch ${label}`}>
            <circle cx="130" cy="130" r="128" fill="#fff" stroke="#000" strokeWidth="1" />
            <g ref={disc}>
              <circle cx="130" cy="130" r="122" fill="#000" />
              {Array.from({ length: 15 }, (_, i) => (
                <circle key={i} cx="130" cy="130" r={58 + i * 4.2} fill="none" stroke="#2a2a2a" strokeWidth={i % 4 === 3 ? 1.4 : 0.6} />
              ))}
              <path d="M 130 10 A 120 120 0 0 1 220 50" fill="none" stroke="#555" strokeWidth="3" strokeLinecap="round" opacity=".6" />
              <circle cx="130" cy="130" r="46" fill="#fff" />
              <rect x="128.5" y="86" width="3" height="16" fill="#000" />
              <text x="130" y="126" textAnchor="middle" className="disc-brand">sample/z</text>
              <text x="130" y="144" textAnchor="middle" className="disc-sub">{status === 'rec' ? '● rec' : '33 ⅓'}</text>
              <circle cx="130" cy="130" r="3.5" fill="#000" />
            </g>
            <g className={`arm ${status === 'rec' || playing ? 'on' : ''}`}>
              <circle cx="238" cy="26" r="9" fill="#fff" stroke="#000" strokeWidth="1.5" />
              <line x1="238" y1="26" x2="196" y2="150" stroke="#000" strokeWidth="3" strokeLinecap="round" />
              <rect x="188" y="146" width="14" height="20" rx="2" fill="#000" transform="rotate(18 195 156)" />
            </g>
          </svg>
          <div className="deck-buttons">
            {status === 'rec'
              ? <button type="button" className="btn primary rec on" onClick={stopRecording}>■ arrêter · {fmt(recSeconds)}</button>
              : <button type="button" className="btn primary rec" disabled={status !== 'armed'} onClick={startRecording}>● enregistrer</button>}
            {playing
              ? <button type="button" className="btn" onClick={stopPlayback}>■ stop</button>
              : <button type="button" className="btn" disabled={!audio || status === 'rec'} onClick={() => void play()}>▶ jouer</button>}
            <label className="check"><input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} /> en boucle</label>
          </div>
          {status !== 'off' && (
            <div className="meter-in" aria-label="Niveau d’entrée">
              <div className="bar"><div style={{ width: `${Math.min(100, level * 100)}%` }} /></div>
              <span className="label">{sourceKind === 'tab' ? 'onglet' : 'entrée'} · {level >= 0.99 ? 'sature !' : level < 0.01 ? 'rien n’arrive' : 'ok'}</span>
            </div>
          )}
        </div>

        <div className="pitch">
          <div className="row"><span className="pitch-title">pitch</span><span className="pitch-value">{label}</span></div>
          <input type="range" min={-12} max={12} step={0.01} value={pitch} aria-label="Pitch en demi-tons" aria-valuetext={label}
            onChange={(e) => setPitch(Number(e.target.value))} onDoubleClick={() => setPitch(0)} />
          <div className="row label"><span>plus lent, plus grave</span><span>plus vite, plus aigu</span></div>
          <div className="chips" role="group" aria-label="Raccourcis">
            <button type="button" className="chip" onClick={() => setPitch(-12)}>−12 · ×½</button>
            <button type="button" className="chip" onClick={() => setPitch(-RPM_33_TO_45)}>45 → 33</button>
            <button type="button" className="chip" aria-pressed={pitch === 0} onClick={() => setPitch(0)}>0</button>
            <button type="button" className="chip" onClick={() => setPitch(RPM_33_TO_45)}>33 → 45</button>
            <button type="button" className="chip" onClick={() => setPitch(12)}>+12 · ×2</button>
          </div>
          <div className="chips" role="group" aria-label="Réglage fin">
            {[-1, -0.1, 0.1, 1].map((d) => (
              <button key={d} type="button" className="chip" onClick={() => setPitch((p) => Math.max(-12, Math.min(12, Math.round((p + d) * 100) / 100)))}>{d > 0 ? '+' : '−'}{Math.abs(d).toString().replace('.', ',')}</button>
            ))}
          </div>
          <p className="label">Comme une platine : la vitesse et la hauteur changent ensemble. Double-clic sur le curseur : retour à 0.</p>
        </div>
      </div>

      <section className="sampler-wave" aria-label="Enregistrement">
        <canvas ref={wave} className="sampler-canvas" role="img"
          aria-label={audio ? `Forme d’onde, ${fmt(audio.length / RATE)} ; sélection de ${fmt(selLen / RATE)}` : 'Aucun enregistrement'}
          onPointerDown={(e) => { if (!audio) return; e.currentTarget.setPointerCapture(e.pointerId); dragFrom.current = posAt(e); }}
          onPointerMove={(e) => {
            if (dragFrom.current === null) return;
            const p = posAt(e);
            if (Math.abs(p - dragFrom.current) < audio!.length / 400) return;
            setSel([Math.min(dragFrom.current, p), Math.max(dragFrom.current, p)]);
          }}
          onPointerUp={() => { const was = playing; dragFrom.current = null; if (was) void play(); }}
          onDoubleClick={() => audio && setSel([0, audio.length])} />
        {note && <p className="label">{note}</p>}
      </section>

      {audio && (
        <section className="sampler-out" aria-labelledby="out-title">
          <div className="row wrap">
            <h2 id="out-title">garder</h2>
            <label className="field-inline">nom <input value={name} maxLength={32} onChange={(e) => setName(e.target.value)} /></label>
            <span className="label">sélection {fmt(selLen / RATE)} → {fmt(outSeconds)} après pitch</span>
          </div>
          <div className="out-grid">
            <div className="out">
              <h3>kit</h3>
              <p className="label">Ouvre la sélection dans l’éditeur de découpe du kit builder, sur la première touche libre.</p>
              <button type="button" className="btn primary" onClick={() => onToKit(name || 'sample', result())}>→ découper dans le kit</button>
            </div>
            <div className="out">
              <h3>synth</h3>
              <div className="row wrap" style={{ justifyContent: 'flex-start' }}>
                <select aria-label="Piste synth" value={synthTrack} onChange={(e) => setSynthTrack(Number(e.target.value))}>
                  {SYNTH_TRACKS.map(([t, l]) => <option key={t} value={t}>{l}</option>)}
                </select>
                <select aria-label="Slot" value={synthSlot ?? ''} disabled={!connected} onChange={(e) => setSynthSlot(e.target.value ? Number(e.target.value) : null)}>
                  <option value="">slot…</option>
                  {targets.map((t) => <option key={t.slot} value={t.slot}>{t.slot} · {t.label}</option>)}
                </select>
              </div>
              <label className="check"><input type="checkbox" checked={x2} onChange={(e) => setX2(e.target.checked)} /> vitesse ×2 : jusqu’à 12 s, rejoué une octave plus bas</label>
              {outSeconds > synthMax && <p className="label">⚠ {fmt(outSeconds)} : seules les {synthMax} premières secondes seront gardées.</p>}
              <button type="button" className="btn primary" disabled={!connected || synthSlot === null || busy} onClick={toSynth}>ajouter au push</button>
              {!connected && <p className="label">Connecte l’OP-Z (onglet appareil) pour choisir un slot.</p>}
            </div>
            <div className="out">
              <h3>fichier</h3>
              <p className="label">La sélection avec son pitch, en .wav mono 44,1 kHz.</p>
              <button type="button" className="btn" onClick={() => download(`${name || 'sample'}.wav`, encodeWav(result()), 'audio/wav')}>exporter le .wav</button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
