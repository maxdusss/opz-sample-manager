import { L } from '../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { RPM_33_TO_45, encodeWav, rateOf, toInt16, trimBounds, varispeed } from '../core/varispeed';
import { decodeMono44k } from './audio';
import { droppedFiles } from '../library/drag';
import { onStopAudio } from './stopAudio';
import { download } from './backups';

interface Props {
  /** Ouvrir le son dans l'éditeur de découpe du kit builder. */
  onToKit: (name: string, x: Int16Array) => void;
  /** Ouvrir le son dans l'éditeur synth (note de base, boucle). */
  onToSynth: (name: string, x: Int16Array) => void;
  /** Un son qui arrive d'un autre onglet (le tape), en mono 44,1 kHz. */
  incoming?: { name: string; x: Float32Array; nonce: number } | null;
}

const RATE = 44100;
const MAX_SECONDS = 120;
const SYNTH_TRACKS = [[4, 'bass'], [5, 'lead'], [6, 'arp'], [7, 'chord']] as const;
const RPS = 100 / 3 / 60; // 33 ⅓ tours par minute

// Le processeur qui récupère l'audio (mono) pendant la capture.
const WORKLET = `class R extends AudioWorkletProcessor{process(i){const x=i[0];if(x&&x.length){const n=x[0].length,m=new Float32Array(n);for(const c of x)for(let k=0;k<n;k++)m[k]+=c[k]/x.length;this.port.postMessage(m,[m.buffer]);}return true}}registerProcessor('samplez-rec',R);`
// Lecteur « vinyle » : lit le son à n'importe quelle vitesse, en avant comme en arrière (scratch). La vitesse suit sa
// cible en douceur (~20 ms), comme un disque qui a de l'inertie. Il renvoie sa position pour le disque et la tête.
  + `class V extends AudioWorkletProcessor{constructor(){super();this.b=null;this.p=0;this.r=0;this.t=0;this.loop=true;this.k=0;this.end=false;this.ramp=0;`
  + `this.port.onmessage=(e)=>{const d=e.data;if(d.buf){this.b=d.buf;this.end=false}if(d.pos!==undefined)this.p=d.pos;if(d.rate!==undefined)this.r=d.rate;if(d.target!==undefined){this.t=d.target;this.ramp=d.ramp>0?(this.t-this.r)/(d.ramp*sampleRate):0}if(d.loop!==undefined)this.loop=d.loop;if(d.target>0)this.end=false}}`
  + `process(_,o){const out=o[0][0],b=this.b;if(!b||!out)return true;const L=b.length;`
  + `for(let i=0;i<out.length;i++){if(this.ramp){this.r+=this.ramp;if((this.ramp>0&&this.r>=this.t)||(this.ramp<0&&this.r<=this.t)){this.r=this.t;this.ramp=0}}else this.r+=(this.t-this.r)*0.0012;let p=this.p;`
  + `if(this.loop){p=((p%L)+L)%L}else if(p<0||p>L-1){out[i]=0;if(p>L-1&&this.t>0&&!this.end){this.end=true;this.port.postMessage({end:true})}this.p=Math.max(-1,Math.min(L,p+this.r));continue}`
  + `const k=Math.floor(p),f=p-k,a=b[k],c=b[k+1<L?k+1:(this.loop?0:k)];out[i]=a+(c-a)*f;this.p=p+this.r}`
  + `if(++this.k%4===0)this.port.postMessage({pos:this.p,rate:this.r});return true}}registerProcessor('samplez-vinyl',V);`;

const fmt = (s: number) => `${s.toFixed(2).replace('.', L(',', '.'))} s`;
const semis = (p: number) => `${p > 0 ? '+' : p < 0 ? '−' : ''}${Math.abs(p).toFixed(2).replace('.', L(',', '.'))}`;
const stamp = () => { const d = new Date(); return `sample ${String(d.getHours()).padStart(2, '0')}h${String(d.getMinutes()).padStart(2, '0')}`; };

export function Sampler({ onToKit, onToSynth, incoming }: Props) {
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
  /** Effet platine : démarrage et arrêt progressifs (secondes). */
  const [inertia, setInertia] = useState<{ on: boolean; stop: number; start: number }>(() => {
    try { return { on: true, stop: 0.6, start: 0.35, ...JSON.parse(localStorage.getItem('samplez-inertia') ?? '{}') }; } catch { return { on: true, stop: 0.6, start: 0.35 }; }
  });
  useEffect(() => { localStorage.setItem('samplez-inertia', JSON.stringify(inertia)); }, [inertia]);
  const [note, setNote] = useState<string | null>(null);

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
      if ((e as Error).name !== 'NotAllowedError' && (e as Error).name !== 'AbortError') setError(L(`source impossible : ${(e as Error).message}`, `couldn’t open the source: ${(e as Error).message}`));
      return;
    }
    if (!s.getAudioTracks().length) {
      s.getTracks().forEach((t) => t.stop());
      setError(L('Aucun son partagé. Choisis un onglet Chrome et coche « Partager aussi l’audio de l’onglet ».', 'No sound shared. Pick a Chrome tab and tick “Also share tab audio”.'));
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
    if (b - a < RATE / 20) { setNote(L('Rien d’enregistré : le son était silencieux.', 'Nothing recorded: the sound was silent.')); return; }
    load(x.slice(a, b), stamp());
  }

  const load = (x: Float32Array, label: string) => {
    stopPlayback();
    loadedSel.current = '';
    playPos.current = 0;
    setAudio(x);
    setSel([0, x.length]);
    setName(label);
    setNote(L(`${fmt(x.length / RATE)} enregistrées. Glisse sur la forme d’onde pour choisir la partie à garder.`, `${fmt(x.length / RATE)} recorded. Drag on the waveform to pick the part to keep.`));
  };

  useEffect(() => {
    if (incoming) load(incoming.x, incoming.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming?.nonce]);

  const openFile = async (f: File | undefined) => {
    if (!f) return;
    try {
      const i = await decodeMono44k(f);
      load(Float32Array.from(i, (v) => v / 32768), f.name.replace(/\.[^.]+$/, ''));
    } catch { setError(L(`${f.name} : format illisible`, `${f.name}: unreadable format`)); }
  };

  // -- lecture ---------------------------------------------------------------------------------------------------

  /** Le lecteur vinyle, chargé avec la sélection. */
  const vinyl = useRef<AudioWorkletNode | null>(null);
  const loadedSel = useRef<string>('');
  const vinylRate = useRef(0);
  const grab = useRef<{ angle: number; t: number; wasPlaying: boolean; lastMove: number } | null>(null);

  const ensureVinyl = async () => {
    const c = await audioCtx();
    if (!vinyl.current) {
      const n = new AudioWorkletNode(c, 'samplez-vinyl', { numberOfInputs: 0, outputChannelCount: [1] });
      n.connect(c.destination);
      n.port.onmessage = (e: MessageEvent<{ pos?: number; rate?: number; end?: boolean }>) => {
        if (e.data.end) { player.current = null; setPlaying(false); return; }
        if (e.data.pos !== undefined) playPos.current = e.data.pos;
        if (e.data.rate !== undefined) vinylRate.current = e.data.rate;
      };
      vinyl.current = n;
    }
    // Recharger la sélection si elle a changé (la position repart du début).
    const [a, b] = selRef.current;
    const key = `${a}:${b}:${audio?.length}`;
    if (audio && loadedSel.current !== key) {
      vinyl.current.port.postMessage({ buf: audio.slice(a, Math.max(a + 1, b)), pos: 0, rate: 0, target: 0 });
      loadedSel.current = key;
      playPos.current = 0;
    }
    return vinyl.current;
  };

  const send = (m: Record<string, unknown>) => vinyl.current?.port.postMessage(m);

  const stopTimer = useRef<number | null>(null);

  /** Arrêt net (changement d'onglet, envoi vers le kit) : pas d'effet. */
  function stopPlayback() {
    if (stopTimer.current) { clearTimeout(stopTimer.current); stopTimer.current = null; }
    send({ target: 0, rate: 0 });
    player.current = null;
    setPlaying(false);
  }

  /** Le bouton stop : avec l'effet platine, le disque ralentit jusqu'à l'arrêt et le son descend avec lui. */
  const stopButton = () => {
    if (!inertia.on) { stopPlayback(); return; }
    send({ target: 0, ramp: inertia.stop });
    if (stopTimer.current) clearTimeout(stopTimer.current);
    stopTimer.current = window.setTimeout(() => { stopTimer.current = null; player.current = null; setPlaying(false); }, inertia.stop * 1000 + 30);
  };

  const play = async () => {
    if (!audio) return;
    const v = await ensureVinyl();
    const len = selRef.current[1] - selRef.current[0];
    // Au bout (sans boucle) on repart du début ; sinon on repart d'où le disque a été laissé.
    const from = playPos.current >= len - 1 || playPos.current < 0 ? 0 : playPos.current;
    if (stopTimer.current) { clearTimeout(stopTimer.current); stopTimer.current = null; }
    const r = rateOf(pitchRef.current);
    // Effet platine : le disque repart de sa vitesse actuelle (0 s'il était arrêté) jusqu'à la vitesse voulue.
    v.port.postMessage(inertia.on
      ? { loop: loopRef.current, ...(player.current ? {} : { pos: from, rate: 0 }), target: r, ramp: inertia.start }
      : { loop: loopRef.current, pos: from, rate: r, target: r });
    player.current = v as unknown as AudioBufferSourceNode;
    setPlaying(true);
  };

  // -- scratch : glisser sur le disque -----------------------------------------------------------------------------

  const angleAt = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return (Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)) * 180) / Math.PI;
  };

  const onDiscDown = async (e: React.PointerEvent<SVGSVGElement>) => {
    if (!audio || status === 'rec') return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const wasPlaying = playing;
    grab.current = { angle: angleAt(e), t: performance.now(), wasPlaying, lastMove: performance.now() };
    const v = await ensureVinyl();
    // La main sur le disque : il s'arrête sous les doigts.
    v.port.postMessage({ loop: loopRef.current, target: 0, ...(wasPlaying ? {} : { rate: 0 }) });
    setPlaying(true);
  };

  const onDiscMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const g = grab.current;
    if (!g) return;
    const a = angleAt(e), now = performance.now();
    let d = a - g.angle;
    if (d > 180) d -= 360; else if (d < -180) d += 360;
    const dt = Math.max(1, now - g.t) / 1000;
    angle.current = (angle.current + d + 360) % 360;
    // Vitesse du son = vitesse de la main, rapportée à la vitesse normale du disque (33 ⅓ tours).
    send({ target: Math.max(-8, Math.min(8, d / dt / (RPS * 360))) });
    g.angle = a; g.t = now; g.lastMove = now;
  };

  const onDiscUp = () => {
    const g = grab.current;
    grab.current = null;
    if (!g) return;
    if (g.wasPlaying) send({ target: rateOf(pitchRef.current) }); // on lâche : le disque repart
    else { send({ target: 0 }); setPlaying(false); }
  };

  useEffect(() => onStopAudio(() => stopPlayback()), []);
  useEffect(() => { if (player.current && !grab.current) send({ target: rateOf(pitch) }); }, [pitch]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { send({ loop }); }, [loop]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { disconnect(); stopPlayback(); void ctx.current?.close(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // -- animation : disque, vumètre, tête de lecture --------------------------------------------------------------

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let lastLevel = 0;
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      // Le disque tourne à la vitesse réelle du son (pitch, scratch) ; la main le pilote quand elle le tient.
      if (status === 'rec') angle.current = (angle.current + dt * RPS * 360) % 360;
      else if (playing && !grab.current) angle.current = (angle.current + dt * RPS * 360 * vinylRate.current + 360) % 360;
      if (grab.current && now - grab.current.lastMove > 45) send({ target: 0 }); // la main ne bouge plus : silence
      if (disc.current) disc.current.setAttribute('transform', `rotate(${angle.current.toFixed(2)} 130 130)`);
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
      const L = Math.max(1, b - a);
      const pos = loopRef.current ? ((playPos.current % L) + L) % L : Math.max(0, Math.min(L, playPos.current));
      const px = ((a + pos) / audio.length) * w;
      c.dataset.pos = String(Math.round(playPos.current));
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

  const label = `${semis(pitch)} ${L('demi-tons', 'semitones')} · ×${rate.toFixed(2).replace('.', L(',', '.'))}`;

  return (
    <div className="sampler">
      <div className="row wrap">
        <h1>sampler</h1>
        <div className="row wrap">
          <button type="button" className={`btn ${sourceKind === 'tab' ? 'primary' : ''}`} disabled={status === 'rec'} onClick={() => void connect('tab')}>{L('capturer un onglet', 'capture a tab')}</button>
          <span className="row">
            <button type="button" className={`btn ${sourceKind === 'input' ? 'primary' : ''}`} disabled={status === 'rec'} onClick={() => void connect('input')}>{L('entrée audio', 'audio input')}</button>
            {devices.length > 1 && (
              <select aria-label={L('Entrée audio', 'Audio input')} value={deviceId} disabled={status === 'rec'} onChange={(e) => setDeviceId(e.target.value)}>
                <option value="">{L('entrée par défaut', 'default input')}</option>
                {devices.map((d, i) => <option key={d.deviceId || i} value={d.deviceId}>{d.label || `${L('entrée', 'input')} ${i + 1}`}</option>)}
              </select>
            )}
          </span>
          <button type="button" className="btn" onClick={() => fileInput.current?.click()}>{L('ouvrir un fichier', 'open a file')}</button>
          <input ref={fileInput} type="file" hidden accept="audio/*,.aif,.aiff,.wav,.mp3,.flac"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; void openFile(f); }} />
          {status !== 'off' && <button type="button" className="btn dashed" disabled={status === 'rec'} onClick={disconnect}>{L('couper la source', 'stop the source')}</button>}
        </div>
      </div>

      {status === 'off' && !audio && (L('fr', 'en') === 'en' ? (
          <p className="muted">
            <strong>Capture a tab:</strong> start your video in another tab, click here, pick that tab and tick
            “Also share tab audio”. <strong>Audio input:</strong> your sound card, a mic or a turntable.
            You can also drop a sound from the library onto the record.
          </p>
        ) : (
          <p className="muted">
            <strong>Capturer un onglet :</strong> lance ta vidéo dans un autre onglet, clique ici, choisis cet onglet et coche
            « Partager aussi l’audio de l’onglet ». <strong>Entrée audio :</strong> ta carte son, un micro ou une platine.
            Tu peux aussi glisser un son de la bibliothèque sur le disque.
          </p>
        ))}
      {error && <p className="msg error">{error}</p>}

      <div className="sampler-deck"
        onDragOver={(e) => e.preventDefault()}
        onDrop={async (e) => { e.preventDefault(); const f = await droppedFiles(e.dataTransfer); void openFile(f[0]); }}>
        <div className="turntable">
          <svg viewBox="0 0 260 260" className={`disc ${audio && status !== 'rec' ? 'scratch' : ''}`} role="img"
            aria-label={L(`Disque ${status === 'rec' ? 'qui enregistre' : playing ? 'qui joue' : 'à l’arrêt'}, pitch ${label}. Glisse dessus pour le faire tourner (scratch).`, `Record ${status === 'rec' ? 'recording' : playing ? 'playing' : 'stopped'}, pitch ${label}. Drag on it to spin it (scratch).`)}
            onPointerDown={(e) => void onDiscDown(e)} onPointerMove={onDiscMove} onPointerUp={onDiscUp} onPointerCancel={onDiscUp}>
            <circle cx="130" cy="130" r="128" fill="#fff" stroke="#000" strokeWidth="1" />
            <g ref={disc}>
              <circle cx="130" cy="130" r="122" fill="#000" />
              {Array.from({ length: 15 }, (_, i) => (
                <circle key={i} cx="130" cy="130" r={58 + i * 4.2} fill="none" stroke="#2a2a2a" strokeWidth={i % 4 === 3 ? 1.4 : 0.6} />
              ))}
              <path d="M 130 10 A 120 120 0 0 1 220 50" fill="none" stroke="#555" strokeWidth="3" strokeLinecap="round" opacity=".6" />
              <circle cx="130" cy="130" r="46" fill="#fff" />
              <rect x="128.5" y="86" width="3" height="16" fill="#000" />
              <text x="130" y="126" textAnchor="middle" className="disc-brand">chumz</text>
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
              ? <button type="button" className="btn primary rec on" onClick={stopRecording}>■ {L('arrêter', 'stop')} · {fmt(recSeconds)}</button>
              : <button type="button" className="btn primary rec" disabled={status !== 'armed'} onClick={startRecording}>● {L('enregistrer', 'record')}</button>}
            {playing
              ? <button type="button" className="btn" onClick={stopButton}>■ stop</button>
              : <button type="button" className="btn" disabled={!audio || status === 'rec'} onClick={() => void play()}>▶ {L('jouer', 'play')}</button>}
            <label className="check"><input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} /> {L('en boucle', 'loop')}</label>
          </div>
          <div className="inertia">
            <label className="check"><input type="checkbox" checked={inertia.on} onChange={(e) => setInertia({ ...inertia, on: e.target.checked })} /> {L('effet platine (démarrage et arrêt progressifs)', 'turntable effect (gradual start and stop)')}</label>
            {inertia.on && (
              <label className="field-inline">{L('inertie', 'inertia')}
                <input type="range" min={0.1} max={2} step={0.05} value={inertia.stop}
                  aria-valuetext={L(`arrêt en ${inertia.stop.toFixed(2)} s`, `stops in ${inertia.stop.toFixed(2)} s`)}
                  onChange={(e) => { const v = Number(e.target.value); setInertia({ ...inertia, stop: v, start: Math.max(0.08, v * 0.55) }); }} />
                <span className="label">{inertia.stop.toFixed(1).replace('.', L(',', '.'))} s</span>
              </label>
            )}
          </div>
          {status !== 'off' && (
            <div className="meter-in" aria-label={L('Niveau d’entrée', 'Input level')}>
              <div className="bar"><div style={{ width: `${Math.min(100, level * 100)}%` }} /></div>
              <span className="label">{sourceKind === 'tab' ? L('onglet', 'tab') : L('entrée', 'input')} · {level >= 0.99 ? L('sature !', 'clipping!') : level < 0.01 ? L('rien n’arrive', 'nothing coming in') : 'ok'}</span>
            </div>
          )}
        </div>

        <div className="pitch">
          <div className="row"><span className="pitch-title">pitch</span><span className="pitch-value">{label}</span></div>
          <input type="range" min={-12} max={12} step={0.01} value={pitch} aria-label={L('Pitch en demi-tons', 'Pitch in semitones')} aria-valuetext={label}
            onChange={(e) => setPitch(Number(e.target.value))} onDoubleClick={() => setPitch(0)} />
          <div className="row label"><span>{L('plus lent, plus grave', 'slower, lower')}</span><span>{L('plus vite, plus aigu', 'faster, higher')}</span></div>
          <div className="chips" role="group" aria-label={L('Raccourcis', 'Shortcuts')}>
            <button type="button" className="chip" onClick={() => setPitch(-12)}>−12 · ×½</button>
            <button type="button" className="chip" onClick={() => setPitch(-RPM_33_TO_45)}>45 → 33</button>
            <button type="button" className="chip" aria-pressed={pitch === 0} onClick={() => setPitch(0)}>0</button>
            <button type="button" className="chip" onClick={() => setPitch(RPM_33_TO_45)}>33 → 45</button>
            <button type="button" className="chip" onClick={() => setPitch(12)}>+12 · ×2</button>
          </div>
          <div className="chips" role="group" aria-label={L('Réglage fin', 'Fine adjust')}>
            {[-1, -0.1, 0.1, 1].map((d) => (
              <button key={d} type="button" className="chip" onClick={() => setPitch((p) => Math.max(-12, Math.min(12, Math.round((p + d) * 100) / 100)))}>{d > 0 ? '+' : '−'}{Math.abs(d).toString().replace('.', L(',', '.'))}</button>
            ))}
          </div>
          <p className="label">{L('Comme une platine : la vitesse et la hauteur changent ensemble. Double-clic sur le curseur : retour à 0.', 'Like a turntable: speed and pitch change together. Double-click the slider: back to 0.')}</p>
        </div>
      </div>

      <section className="sampler-wave" aria-label={L('Enregistrement', 'Recording')}>
        <canvas ref={wave} className="sampler-canvas" role="img"
          aria-label={audio ? L(`Forme d’onde, ${fmt(audio.length / RATE)} ; sélection de ${fmt(selLen / RATE)}`, `Waveform, ${fmt(audio.length / RATE)}; selection of ${fmt(selLen / RATE)}`) : L('Aucun enregistrement', 'No recording')}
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
            <h2 id="out-title">{L('garder', 'keep')}</h2>
            <label className="field-inline">{L('nom', 'name')} <input value={name} maxLength={32} onChange={(e) => setName(e.target.value)} /></label>
            <span className="label">{L('sélection', 'selection')} {fmt(selLen / RATE)} → {fmt(outSeconds)} {L('après pitch', 'after pitch')}</span>
          </div>
          <div className="out-grid">
            <div className="out">
              <h3>kit</h3>
              <p className="label">{L('Ouvre la sélection dans l’éditeur de découpe du kit builder, sur la première touche libre.', 'Opens the selection in the kit builder’s slice editor, on the first free key.')}</p>
              <button type="button" className="btn primary" onClick={() => { stopPlayback(); onToKit(name || 'sample', result()); }}>→ {L('découper dans le kit', 'slice in the kit')}</button>
            </div>
            <div className="out">
              <h3>synth</h3>
              <p className="label">{L('Ouvre la sélection dans l’éditeur synth : note de base détectée, boucle, clavier pour l’essayer.', 'Opens the selection in the synth editor: detected root note, loop, a keyboard to try it.')}</p>
              <button type="button" className="btn primary" onClick={() => { stopPlayback(); onToSynth(name || 'sample', result()); }}>→ {L('ouvrir dans synth', 'open in synth')}</button>
            </div>
            <div className="out">
              <h3>{L('fichier', 'file')}</h3>
              <p className="label">{L('La sélection avec son pitch, en .wav mono 44,1 kHz.', 'The selection with its pitch, as a mono 44.1 kHz .wav.')}</p>
              <button type="button" className="btn" onClick={() => download(`${name || 'sample'}.wav`, encodeWav(result()), 'audio/wav')}>{L('exporter le .wav', 'export the .wav')}</button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
