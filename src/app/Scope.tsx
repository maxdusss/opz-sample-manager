// Un petit oscilloscope : la sortie audio de l'OP-Z, qui est aussi une carte son USB (une entrée audio pour Chrome).
// Chrome demande l'accès au micro la première fois ; on choisit alors l'entrée dont le nom contient « OP-Z » (sinon
// l'entrée par défaut, signalée). Sans traitement (pas d'annulation d'écho, de réduction de bruit ni de gain auto).
// Le trait se cale sur un passage par zéro montant, comme le déclenchement d'un vrai oscilloscope.
import { useEffect, useRef, useState } from 'react';
import { L } from '../i18n';

const KEY = 'samplez-scope';
type State = 'off' | 'starting' | 'on' | 'error';

async function openOpz(): Promise<{ stream: MediaStream; label: string; opz: boolean }> {
  const raw = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  let stream = await navigator.mediaDevices.getUserMedia({ audio: raw });
  const devices = await navigator.mediaDevices.enumerateDevices();
  const opz = devices.find((d) => d.kind === 'audioinput' && /op-?z/i.test(d.label));
  const current = stream.getAudioTracks()[0];
  if (opz && current?.getSettings().deviceId !== opz.deviceId) {
    stream.getTracks().forEach((t) => t.stop());
    stream = await navigator.mediaDevices.getUserMedia({ audio: { ...raw, deviceId: { exact: opz.deviceId } } });
  }
  return { stream, label: stream.getAudioTracks()[0]?.label ?? '', opz: !!opz };
}

export function Scope({ active }: { active: boolean }) {
  const [want, setWant] = useState(() => localStorage.getItem(KEY) === '1');
  const [state, setState] = useState<State>('off');
  const [note, setNote] = useState<string | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => { localStorage.setItem(KEY, want ? '1' : '0'); }, [want]);

  useEffect(() => {
    if (!want || !active) { setState('off'); return; }
    let stop = false, raf = 0;
    let stream: MediaStream | null = null, ctx: AudioContext | null = null;
    setState('starting');
    (async () => {
      try {
        const o = await openOpz();
        if (stop) { o.stream.getTracks().forEach((t) => t.stop()); return; }
        stream = o.stream;
        setNote(o.opz ? null : L(`OP-Z introuvable dans les entrées audio : « ${o.label} »`, `OP-Z not found among the audio inputs: “${o.label}”`));
        ctx = new AudioContext();
        const an = ctx.createAnalyser();
        an.fftSize = 2048;
        an.smoothingTimeConstant = 0;
        ctx.createMediaStreamSource(stream).connect(an);
        const buf = new Float32Array(an.fftSize);
        setState('on');
        const draw = () => {
          raf = requestAnimationFrame(draw);
          const c = canvas.current;
          if (!c) return;
          const g = c.getContext('2d')!;
          const w = c.width, h = c.height;
          an.getFloatTimeDomainData(buf);
          // déclenchement : le premier passage par zéro montant dans la première moitié
          let start = 0;
          for (let i = 1; i < buf.length / 2; i++) if (buf[i - 1]! < 0 && buf[i]! >= 0) { start = i; break; }
          const span = Math.min(buf.length - start, 1024);
          g.clearRect(0, 0, w, h);
          g.strokeStyle = getComputedStyle(c).color;
          g.globalAlpha = 0.25;
          g.beginPath(); g.moveTo(0, h / 2); g.lineTo(w, h / 2); g.stroke();
          g.globalAlpha = 1;
          g.lineWidth = 1.5 * (window.devicePixelRatio || 1);
          g.beginPath();
          for (let x = 0; x < w; x++) {
            const v = buf[start + Math.floor((x / w) * span)]!;
            const y = h / 2 - Math.max(-1, Math.min(1, v)) * (h / 2 - 2);
            if (x) g.lineTo(x, y); else g.moveTo(x, y);
          }
          g.stroke();
        };
        draw();
      } catch (e) {
        if (stop) return;
        setState('error');
        setNote((e as Error).name === 'NotAllowedError'
          ? L('Accès au micro refusé : autorise-le dans Chrome (icône à gauche de l’adresse) pour voir le son de l’OP-Z.', 'Microphone access denied: allow it in Chrome (icon left of the address) to see the OP-Z’s sound.')
          : (e as Error).message);
      }
    })();
    return () => {
      stop = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
      void ctx?.close();
    };
  }, [want, active]);

  // la taille réelle du canevas suit l'écran (net sur les écrans Retina)
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(c.clientWidth * dpr);
    c.height = Math.round(c.clientHeight * dpr);
  }, [state]);

  return (
    <span className="scope" title={note ?? (want ? L('La sortie audio de l’OP-Z, en direct. Clic : arrêter.', 'The OP-Z’s audio output, live. Click: stop.') : L('Voir la sortie audio de l’OP-Z (Chrome demande l’accès au micro la première fois).', 'Show the OP-Z’s audio output (Chrome asks for the microphone the first time).'))}>
      {want && state !== 'error'
        ? <canvas ref={canvas} className={`scope-canvas ${note ? 'warn' : ''}`} onClick={() => setWant(false)} aria-label={L('Oscilloscope de l’OP-Z', 'OP-Z oscilloscope')} />
        : <button type="button" className="btn small" onClick={() => { setNote(null); setWant(true); }}>{state === 'error' ? L('oscilloscope : réessayer', 'scope: retry') : 'oscilloscope'}</button>}
    </span>
  );
}
