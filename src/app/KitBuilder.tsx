import { type SavedKit, deleteKit, listKits, saveKit } from './store';
import { TrimWave, trimmed } from './TrimWave';
import { onStopAudio } from './stopAudio';
import { useEffect, useMemo, useRef, useState } from 'react';
import { droppedFiles } from '../library/drag';
import { parseAif, toMono, writeAif } from '../core/aif';
import { buildDrumKit } from '../core/kit';
import { DRUM_MAX_FRAMES, DRUM_SLICES, SAMPLE_RATE, isDrum, markerToFrame, semitonesToPitch } from '../core/op1meta';
import { DEFAULT_ONSETS, type OnsetSettings, autoMarkers, process, slicesFromMarkers, speedDouble, speedHalf, trimTail } from '../core/slice';
import { SliceEditor } from './SliceEditor';
import { trimSilence } from '../core/trim';
import { decodeMono44k } from './audio';
import { L, locale } from '../i18n';
import { MAX_SECONDS, STEMS, STEM_LABEL, type StemName, type StemProgress, separate } from './stems';

/** `start`/`end` : début et fin gardés du son d'origine (images), pour raccourcir un one-shot sans le couper pour de bon. */
interface Cell { name: string; raw: Int16Array; gainDb: number; reverse: boolean; x2: boolean; start?: number; end?: number }

const OCTAVE_DOWN = semitonesToPitch(-12);

export interface KitTarget { track: number; slot: number; label: string }

interface Props {
  connected: boolean;
  busy: boolean;
  targets: (track: number) => KitTarget[];
  onSend: (data: Uint8Array, name: string, notes: string[], track: number, slot: number) => void;
  /** Sons venus de la bibliothèque (bouton « → kit ») : posés sur les touches libres. */
  incoming?: { files: File[]; nonce: number } | null;
  /** Un son du sampler : posé sur la première touche libre, et ouvert dans l'éditeur de découpe. */
  incomingSlice?: { name: string; x: Int16Array; nonce: number } | null;
}

const DRUM_TRACKS = ['kick', 'snare', 'perc', 'sample'];
const stem = (n: string) => n.replace(/\.[^.]+$/, '');
const secs = (frames: number) => (frames / SAMPLE_RATE).toFixed(2).replace('.', L(',', '.')) + ' s';

let ctx: AudioContext | null = null;
let voice: { src: AudioBufferSourceNode; gain: GainNode } | null = null;
const FADE = 0.005;
/** Glisser une touche sur une autre (déplacer, échanger, ou copier avec Option). */
const KEY_DRAG = 'application/x-samplez-key'; // 5 ms : coupe sans clic

/** Arrête le son en cours (fondu très court). */
function stopVoice() {
  if (!voice || !ctx) return;
  const { src, gain } = voice;
  const t = ctx.currentTime;
  gain.gain.cancelScheduledValues(t);
  gain.gain.setValueAtTime(gain.gain.value, t);
  gain.gain.linearRampToValueAtTime(0, t + FADE);
  try { src.stop(t + FADE + 0.001); } catch { /* déjà fini */ }
  voice = null;
}

/** Joue comme l'OP-Z : une seule voix (une nouvelle touche coupe la précédente), et un son stocké à ×2 est
 *  rejoué à demi-vitesse. */
function play(x: Int16Array, x2 = false) {
  if (!x.length) return;
  ctx ??= new AudioContext();
  stopVoice();
  const b = ctx.createBuffer(1, x.length, x2 ? SAMPLE_RATE / 2 : SAMPLE_RATE);
  const ch = b.getChannelData(0);
  for (let i = 0; i < x.length; i++) ch[i] = x[i]! / 32768;
  const src = ctx.createBufferSource();
  const gain = ctx.createGain();
  src.buffer = b;
  src.connect(gain).connect(ctx.destination);
  const v = { src, gain };
  src.onended = () => { if (voice === v) voice = null; };
  src.start();
  voice = v;
}

const stemPct = (p: StemProgress) => p.phase === 'download' ? (p.loaded / p.total) * 100 : p.phase === 'load' ? 100 : p.progress * 100;
const stemText = (p: StemProgress) => p.phase === 'download'
  ? L(`téléchargement du modèle (une seule fois) : ${Math.round(p.loaded / 1e6)} / ${Math.round(p.total / 1e6)} Mo`, `downloading the model (once only): ${Math.round(p.loaded / 1e6)} / ${Math.round(p.total / 1e6)} MB`)
  : p.phase === 'load' ? L('préparation du modèle…', 'preparing the model…') : L(`séparation : ${Math.round(p.progress * 100)} %`, `separating: ${Math.round(p.progress * 100)} %`);

export function KitBuilder({ connected, busy, targets, onSend, incoming, incomingSlice }: Props) {
  const [cells, setCells] = useState<(Cell | null)[]>(() => Array(DRUM_SLICES).fill(null));
  const [sel, setSel] = useState(0);
  const [name, setName] = useState(() => L('nouveau kit', 'new kit'));
  // -- kits sauvegardés --
  const [savedId, setSavedId] = useState<string | null>(null);
  const [savedSig, setSavedSig] = useState('');
  const [kits, setKits] = useState<SavedKit[]>([]);
  const [kitsOpen, setKitsOpen] = useState(false);
  const [kitAsk, setKitAsk] = useState<{ id: string; what: 'open' | 'delete' } | null>(null);
  const reloadKits = () => listKits().then(setKits).catch(() => setKits([]));
  useEffect(() => { void reloadKits(); }, []);
  const [normalize, setNormalize] = useState(true);
  const [mode, setMode] = useState<'onsets' | '8' | '16' | '24'>('onsets');
  const [track, setTrack] = useState(0);
  const [slot, setSlot] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [stems, setStems] = useState<{ name: string; stems: Record<StemName, Int16Array> } | null>(null);
  const [stemWork, setStemWork] = useState<StemProgress | null>(null);
  const [stemError, setStemError] = useState<string | null>(null);
  const stemInput = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState<{ name: string; x: Int16Array; pad?: { index: number; gainDb: number; x2: boolean } } | null>(null);
  const slicePanel = useRef<HTMLElement>(null);
  const [removed, setRemoved] = useState<{ index: number; cell: Cell } | null>(null);
  /** Touche « from » glissée sur « to » : déplacée (vers une touche vide), échangée (vers une pleine), ou copiée. */
  const moveKey = (from: number, to: number, copy: boolean) => {
    if (from === to || !cells[from]) return;
    const a = cells[from]!, b = cells[to];
    setCells((x) => x.map((v, k) => (k === to ? (copy ? { ...a } : a) : k === from && !copy ? b : v)));
    setSel(to);
    setRemoved(null);
    if (source?.pad && (source.pad.index === from || source.pad.index === to)) setSource(null);
    setNote(copy ? L(`touche ${from + 1} copiée sur la ${to + 1}`, `key ${from + 1} copied to ${to + 1}`) : b ? L(`touches ${from + 1} et ${to + 1} échangées`, `keys ${from + 1} and ${to + 1} swapped`) : L(`touche ${from + 1} déplacée sur la ${to + 1}`, `key ${from + 1} moved to ${to + 1}`));
  };

  const clearKey = (i: number) => {
    const cell = cells[i];
    if (!cell) return;
    setCells((x) => x.map((v, k) => (k === i ? null : v)));
    setRemoved({ index: i, cell });
    if (source?.pad?.index === i) setSource(null);
  };
  useEffect(() => onStopAudio(stopVoice), []);
  const [onsets, setOnsets] = useState<OnsetSettings>(() => {
    try { return { ...DEFAULT_ONSETS, ...JSON.parse(localStorage.getItem('samplez-onsets') ?? '{}') }; } catch { return DEFAULT_ONSETS; }
  });
  useEffect(() => { localStorage.setItem('samplez-onsets', JSON.stringify(onsets)); }, [onsets]);
  /** Nouveaux réglages : les repères se recalculent tout de suite sur le son en cours de découpe. */
  const tune = (patch: Partial<OnsetSettings>) => {
    const next = { ...onsets, ...patch };
    setOnsets(next);
    if (source) { setMarkers(autoMarkers(source.x, 'onsets', next)); setSelMarker(null); }
  };
  const [markers, setMarkers] = useState<number[]>([]);
  const [selMarker, setSelMarker] = useState<number | null>(null);
  const longInput = useRef<HTMLInputElement>(null);
  const cellInput = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  const processed = useMemo(() => cells.map((c) => {
    if (!c) return null;
    const p = process(trimmed(c.raw, c.start, c.end), { gainDb: c.gainDb, reverse: c.reverse, normalize });
    return c.x2 ? speedDouble(p) : p;
  }), [cells, normalize]);
  const pitch = cells.map((c) => (c?.x2 ? OCTAVE_DOWN : 0));
  const allX2 = cells.some(Boolean) && cells.every((c) => !c || c.x2);
  const last = processed.reduce((n, p, i) => (p ? i : n), -1);
  const slices = processed.slice(0, last + 1).map((p) => p ?? new Int16Array(0));
  const total = slices.reduce((n, s) => n + s.length, 0);
  const over12 = total > DRUM_MAX_FRAMES;
  const filled = cells.filter(Boolean).length;
  const options = targets(track);
  useEffect(() => { if (slot !== null && !options.some((o) => o.slot === slot)) setSlot(null); }, [options, slot]);

  // Forme d'onde du kit entier, avec les limites des touches.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const w = (c.width = c.clientWidth * devicePixelRatio);
    const h = (c.height = 96 * devicePixelRatio);
    const g = c.getContext('2d')!;
    g.clearRect(0, 0, w, h);
    const span = Math.max(total, DRUM_MAX_FRAMES);
    const all = new Int16Array(total);
    let o = 0;
    const bounds: number[] = [];
    for (const s of slices) { all.set(s, o); o += s.length; bounds.push(o); }
    g.fillStyle = '#000';
    const per = span / w;
    for (let x = 0; x < w; x++) {
      const a = Math.floor(x * per), b = Math.min(total, Math.floor((x + 1) * per));
      let peak = 0;
      for (let i = a; i < b; i++) peak = Math.max(peak, Math.abs(all[i]!));
      const ph = (peak / 32768) * (h - 4);
      if (ph > 0) g.fillRect(x, (h - ph) / 2, 1, Math.max(1, ph));
    }
    g.fillStyle = '#fff';
    for (const b of bounds.slice(0, -1)) g.fillRect(Math.round(b / per), 0, Math.max(1, devicePixelRatio), h);
    g.fillStyle = '#000';
    g.fillRect(Math.round(DRUM_MAX_FRAMES / per) - 1, 0, 2 * devicePixelRatio, h); // la limite des 12 s
  }, [slices, total]);

  const fillFrom = async (start: number, files: File[]) => {
    setNote(null);
    const next = [...cells];
    let i = start;
    for (const f of files) {
      if (i >= DRUM_SLICES) { setNote(L('les fichiers en trop ont été ignorés (24 touches)', 'the extra files were skipped (24 keys)')); break; }
      try {
        next[i] = { name: stem(f.name), raw: trimSilence(await decodeMono44k(f)).samples, gainDb: 0, reverse: false, x2: false };
        i++;
      } catch { setNote(`${f.name} : format illisible`); }
    }
    setCells(next);
    setSel(start);
  };

  const signature = (n: string, cs: (Cell | null)[]) => n + '§' + cs.map((c) => (c ? `${c.name}|${c.raw.length}|${c.gainDb}|${c.reverse}|${c.x2}|${c.start ?? 0}|${c.end ?? c.raw.length}` : '-')).join(',');
  const filledCount = cells.filter(Boolean).length;
  const dirty = filledCount > 0 && signature(name, cells) !== savedSig;

  const saveKitNow = async (asNew = false) => {
    const now = new Date().toISOString();
    const id = !asNew && savedId ? savedId : crypto.randomUUID();
    const prev = kits.find((k) => k.id === id);
    const kitName = asNew && prev ? `${name} (copie)` : name;
    await saveKit({ id, name: kitName.trim() || 'kit', created: prev?.created ?? now, updated: now, cells, seconds: total / SAMPLE_RATE });
    if (kitName !== name) setName(kitName);
    setSavedId(id);
    setSavedSig(signature(kitName, cells));
    await reloadKits();
    setNote(L(`« ${kitName} » sauvegardé dans mes kits`, `“${kitName}” saved in my kits`));
  };

  const openKit = (k: SavedKit) => {
    stopVoice();
    const cs = Array.from({ length: DRUM_SLICES }, (_, i) => k.cells[i] ?? null);
    setCells(cs);
    setName(k.name);
    setSavedId(k.id);
    setSavedSig(signature(k.name, cs));
    setSource(null);
    setRemoved(null);
    setSel(Math.max(0, cs.findIndex(Boolean)));
    setKitAsk(null);
    setKitsOpen(false);
    setNote(L(`« ${k.name} » ouvert`, `“${k.name}” opened`));
  };

  const newKit = () => {
    setCells(Array(DRUM_SLICES).fill(null));
    setName(L('nouveau kit', 'new kit'));
    setSavedId(null);
    setSavedSig('');
    setSource(null);
    setKitAsk(null);
  };

  const cellsRef = useRef(cells);
  cellsRef.current = cells;
  useEffect(() => {
    if (!incoming?.files.length) return;
    void (async () => {
      setNote(null);
      const next = [...cellsRef.current];
      const free = next.map((c, i) => (c ? -1 : i)).filter((i) => i >= 0);
      let k = 0;
      for (const f of incoming.files) {
        if (k >= free.length) { setNote(L('plus de touche libre : les sons en trop ont été ignorés', 'no free key left: the extra sounds were skipped')); break; }
        try {
          next[free[k]!] = { name: stem(f.name), raw: trimSilence(await decodeMono44k(f)).samples, gainDb: 0, reverse: false, x2: false };
          k++;
        } catch { setNote(`${f.name} : format illisible`); }
      }
      setCells(next);
      if (free[0] !== undefined && k) setSel(free[0]);
    })();
  }, [incoming?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!incomingSlice) return;
    const next = [...cellsRef.current];
    let index = next.findIndex((c) => !c);
    if (index < 0) { setNote(L('plus de touche libre : vide une touche pour découper ce son', 'no free key left: clear a key to slice this sound')); return; }
    next[index] = { name: incomingSlice.name, raw: incomingSlice.x, gainDb: 0, reverse: false, x2: false };
    setCells(next);
    setSel(index);
    const m = autoMarkers(incomingSlice.x, mode === 'onsets' ? 'onsets' : Number(mode), onsets);
    setSource({ name: incomingSlice.name, x: incomingSlice.x, pad: { index, gainDb: 0, x2: false } });
    setMarkers(m);
    setSelMarker(null);
    setNote(L(`« ${incomingSlice.name} » sur la touche ${index + 1} : ${m.length} repère${m.length > 1 ? 's' : ''} posé${m.length > 1 ? 's' : ''}, ajuste-les puis « appliquer aux touches »`, `“${incomingSlice.name}” on key ${index + 1}: ${m.length} marker${m.length > 1 ? 's' : ''} placed, adjust them, then “apply to keys”`));
    setTimeout(() => slicePanel.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
  }, [incomingSlice?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  const importLong = async (f: File) => {
    setNote(null);
    // Un kit OP-1 existant : on reprend ses 24 tranches telles quelles.
    if (/\.aiff?$/i.test(f.name)) {
      try {
        const a = parseAif(new Uint8Array(await f.arrayBuffer()));
        if (a.meta && isDrum(a.meta)) {
          const x = toMono(a);
          const m = a.meta;
          const next: (Cell | null)[] = Array.from({ length: DRUM_SLICES }, (_, i) => {
            const s = markerToFrame(m.start[i] ?? 0), e = markerToFrame(m.end[i] ?? 0);
            // Une touche déjà réglée une octave plus bas est reprise comme un son ×2.
            if (e <= s) return null;
            const part = x.slice(s, Math.min(e, x.length));
            const x2 = m.pitch[i] === OCTAVE_DOWN;
            return { name: `touche ${i + 1}`, raw: x2 ? speedHalf(part) : part, gainDb: 0, reverse: false, x2 };
          });
          setCells(next);
          setName(stem(f.name));
          setNote('kit OP-1 ouvert : ses 24 touches sont reprises');
          return;
        }
      } catch { /* pas un kit OP-1 : on le découpe comme un fichier audio */ }
    }
    const x = await decodeMono44k(f);
    loadSource(stem(f.name), x);
  };

  /** Un long son à découper : repères automatiques, appliqués tout de suite, puis ajustables à la main. */
  const loadSource = (label: string, x: Int16Array) => {
    const m = autoMarkers(x, mode === 'onsets' ? 'onsets' : Number(mode), onsets);
    setSource({ name: label, x });
    setMarkers(m);
    setSelMarker(null);
    applyMarkers(label, x, m);
    setName(label);
    setNote(L(`${m.length} tranche${m.length > 1 ? 's' : ''} ${mode === 'onsets' ? 'trouvées sur les attaques' : 'égales'} : ajuste les repères sur la forme d’onde si besoin`, `${m.length} ${mode === 'onsets' ? `slice${m.length > 1 ? 's' : ''} found on the attacks` : `equal slice${m.length > 1 ? 's' : ''}`}: adjust the markers on the waveform if needed`));
  };

  const applyMarkers = (label: string, x: Int16Array, m: number[]) => {
    const parts = slicesFromMarkers(x, m).map((p) => trimTail(p));
    setCells(Array.from({ length: DRUM_SLICES }, (_, i) =>
      parts[i] ? { name: `${label} ${i + 1}`, raw: parts[i]!, gainDb: 0, reverse: false, x2: false } : null));
  };

  /** Découper le son d'une touche : les repères se posent sur ses attaques, rien ne bouge avant « appliquer ». */
  const slicePad = (index: number) => {
    const cell = cells[index];
    if (!cell) return;
    const m = autoMarkers(cell.raw, mode === 'onsets' ? 'onsets' : Number(mode), onsets);
    setSource({ name: cell.name, x: cell.raw, pad: { index, gainDb: cell.gainDb, x2: cell.x2 } });
    setMarkers(m);
    setSelMarker(null);
    setNote(L(`${m.length} repère${m.length > 1 ? 's' : ''} sur la touche ${index + 1} : ajuste-les, puis « appliquer aux touches »`, `${m.length} marker${m.length > 1 ? 's' : ''} on key ${index + 1}: adjust them, then “apply to keys”`));
    setTimeout(() => slicePanel.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };

  /** Les tranches d'une touche : sur cette touche, puis sur les touches libres qui suivent. Les autres ne bougent pas. */
  const applyToPad = (label: string, x: Int16Array, m: number[], pad: { index: number; gainDb: number; x2: boolean }) => {
    const parts = slicesFromMarkers(x, m).map((p) => trimTail(p));
    const next = [...cells];
    const targets = [pad.index, ...next.map((c, i) => (i > pad.index && !c ? i : -1)).filter((i) => i >= 0)];
    parts.forEach((raw, k) => {
      const at = targets[k];
      if (at !== undefined) next[at] = { name: `${label} ${k + 1}`, raw, gainDb: pad.gainDb, reverse: false, x2: pad.x2 };
    });
    setCells(next);
    setSource(null);
    const placed = Math.min(parts.length, targets.length);
    const left = parts.length - placed;
    setNote(L(`${placed} tranche${placed > 1 ? 's' : ''} : touche${placed > 1 ? 's' : ''} ${targets.slice(0, placed).map((i) => i + 1).join(', ')}`, `${placed} slice${placed > 1 ? 's' : ''}: key${placed > 1 ? 's' : ''} ${targets.slice(0, placed).map((i) => i + 1).join(', ')}`)
      + (left ? L(` · ${left} tranche${left > 1 ? 's' : ''} en trop (plus de touche libre après la ${pad.index + 1})`, ` · ${left} extra slice${left > 1 ? 's' : ''} (no free key after ${pad.index + 1})`) : ''));
  };

  const playMarker = (i: number) => {
    if (!source) return;
    const parts = slicesFromMarkers(source.x, markers);
    if (parts[i]) play(parts[i]!);
  };

  const runSeparation = async (f: File) => {
    setStemError(null);
    setStems(null);
    setStemWork({ phase: 'separate', progress: 0 });
    try {
      const r = await separate(f, (p) => setStemWork(p));
      setStems({ name: stem(f.name), stems: r.stems });
      setNote(L(`séparé en 4 pistes (${r.backend})${r.cut ? ` : seules les ${MAX_SECONDS} premières secondes` : ''}`, `split into 4 stems (${r.backend})${r.cut ? `: the first ${MAX_SECONDS} seconds only` : ''}`));
    } catch (e) {
      setStemError(L(`séparation impossible : ${(e as Error).message}`, `couldn’t separate: ${(e as Error).message}`));
    } finally {
      setStemWork(null);
    }
  };

  const stemToKeys = (s: StemName) => loadSource(`${stems!.name} ${STEM_LABEL[s]}`, stems!.stems[s]);

  const stemToKey = (s: StemName) => {
    const raw = trimSilence(stems!.stems[s]).samples;
    setCells((x) => x.map((v, i) => (i === sel ? { name: `${stems!.name} ${STEM_LABEL[s]}`, raw, gainDb: 0, reverse: false, x2: false } : v)));
  };

  const build = () => writeAif(buildDrumKit(slices, name, { pitch: pitch.slice(0, slices.length) }));

  const exportAif = () => {
    const blob = new Blob([build() as Uint8Array<ArrayBuffer>], { type: 'audio/aiff' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'kit'}.aif`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const c = cells[sel];
  const update = (patch: Partial<Cell>) => setCells((x) => x.map((v, i) => (i === sel && v ? { ...v, ...patch } : v)));

  return (
    <div className="kits">
      <section className="stack" aria-labelledby="kit-title">
        <div className="row wrap">
          <h1 id="kit-title">kit builder</h1>
          <div className="row wrap">
            <label className="field-inline">mode
              <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
                <option value="onsets">{L('sur les attaques', 'on the attacks')}</option>
                <option value="8">{L('8 parts égales', '8 equal parts')}</option>
                <option value="16">{L('16 parts égales', '16 equal parts')}</option>
                <option value="24">{L('24 parts égales', '24 equal parts')}</option>
              </select>
            </label>
            <button type="button" className="btn" onClick={() => longInput.current?.click()}>{L('découper un long fichier / ouvrir un kit', 'slice a long file / open a kit')}</button>
            <input ref={longInput} type="file" hidden accept="audio/*,.aif,.aiff,.wav,.mp3,.flac"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void importLong(f); }} />
            <button type="button" className="btn" disabled={!!stemWork} onClick={() => stemInput.current?.click()}>{L('séparer (IA)', 'separate (AI)')}</button>
            <input ref={stemInput} type="file" hidden accept="audio/*,.aif,.aiff,.wav,.mp3,.flac"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void runSeparation(f); }} />
            <button type="button" className="btn" aria-pressed={allX2} disabled={!filled}
              onClick={() => setCells((x) => x.map((v) => (v ? { ...v, x2: !allX2 } : v)))}>{allX2 ? L('tout en ×1', 'all at ×1') : L('tout en ×2', 'all at ×2')}</button>
            <button type="button" className="btn dashed" disabled={!filled} onClick={() => setCells(Array(DRUM_SLICES).fill(null))}>{L('vider', 'clear')}</button>
          </div>
        </div>

        <div className="kit-saved row wrap">
          <span>
            <strong>{name || 'kit'}</strong>
            <span className="label">{savedId ? (dirty ? L(' · changements non sauvegardés', ' · unsaved changes') : L(' · sauvegardé', ' · saved')) : filledCount ? L(' · pas encore sauvegardé', ' · not saved yet') : ''}</span>
          </span>
          <span className="row wrap">
            <button type="button" className="btn small primary" disabled={!filledCount || (!!savedId && !dirty)} onClick={() => void saveKitNow()}>{L('sauvegarder', 'save')}</button>
            {savedId && <button type="button" className="btn small" disabled={!filledCount} onClick={() => void saveKitNow(true)}>{L('sauvegarder comme nouveau', 'save as new')}</button>}
            <button type="button" className="btn small" disabled={!filledCount && !savedId} onClick={() => (dirty ? setKitAsk({ id: '', what: 'open' }) : newKit())}>{L('nouveau kit', 'new kit')}</button>
            <button type="button" className="btn small" aria-expanded={kitsOpen} onClick={() => setKitsOpen((o) => !o)}>{L('mes kits', 'my kits')} ({kits.length})</button>
          </span>
        </div>
        {kitAsk?.id === '' && (
          <div className="confirm-inline">
            <p>{L('Le kit en cours a des changements non sauvegardés. Commencer un nouveau kit quand même ?', 'The current kit has unsaved changes. Start a new kit anyway?')}</p>
            <div className="row" style={{ justifyContent: 'flex-start' }}>
              <button type="button" className="btn small" onClick={newKit}>{L('oui, nouveau kit', 'yes, new kit')}</button>
              <button type="button" className="btn small primary" onClick={() => { void saveKitNow().then(newKit); }}>{L('sauvegarder d’abord', 'save first')}</button>
              <button type="button" className="btn small" onClick={() => setKitAsk(null)}>{L('annuler', 'cancel')}</button>
            </div>
          </div>
        )}
        {kitsOpen && (
          <section className="option" aria-label={L('Mes kits', 'My kits')}>
            {kits.length === 0 ? <p className="label">{L('Aucun kit sauvegardé. « sauvegarder » garde le kit en cours, avec ses touches et leurs réglages.', 'No saved kits. “save” keeps the current kit, with its keys and their settings.')}</p> : (
              <ul className="archives">
                {kits.map((k) => (
                  <li key={k.id}>
                    <span>
                      <strong>{k.name}</strong> · {k.cells.filter(Boolean).length} {L('touches', 'keys')} · {secs(k.seconds * SAMPLE_RATE)} · {new Date(k.updated).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' })}
                      {k.id === savedId && <span className="label"> · {L('ouvert', 'open')}</span>}
                    </span>
                    {kitAsk?.id === k.id ? (
                      <span className="row">
                        <span className="label">{kitAsk.what === 'open' ? L('Changements non sauvegardés : ouvrir quand même ?', 'Unsaved changes: open anyway?') : L('Supprimer ce kit ?', 'Delete this kit?')}</span>
                        <button type="button" className="btn small" onClick={() => {
                          if (kitAsk.what === 'open') openKit(k);
                          else void deleteKit(k.id).then(() => { if (savedId === k.id) setSavedId(null); setKitAsk(null); return reloadKits(); });
                        }}>{L('oui', 'yes')}</button>
                        <button type="button" className="btn small" onClick={() => setKitAsk(null)}>{L('non', 'no')}</button>
                      </span>
                    ) : (
                      <span className="row">
                        <button type="button" className="btn small primary" onClick={() => (dirty && k.id !== savedId ? setKitAsk({ id: k.id, what: 'open' }) : openKit(k))}>{L('ouvrir', 'open')}</button>
                        <button type="button" className="btn small" onClick={async () => {
                          const v = window.prompt(L('Nom du kit', 'Kit name'), k.name);
                          if (!v?.trim()) return;
                          await saveKit({ ...k, name: v.trim().slice(0, 32) });
                          if (k.id === savedId) { setName(v.trim().slice(0, 32)); setSavedSig(signature(v.trim().slice(0, 32), cells)); }
                          await reloadKits();
                        }}>{L('renommer', 'rename')}</button>
                        <button type="button" className="btn small dashed" onClick={() => setKitAsk({ id: k.id, what: 'delete' })}>{L('supprimer', 'delete')}</button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <p className="label">{L('Les kits sont gardés dans ce navigateur, avec le son de chaque touche.', 'Kits are kept in this browser, with each key’s sound.')}</p>
          </section>
        )}

        <div className="budget">
          <div className="label row"><span>budget</span><span className={over12 ? 'bad' : ''}>{secs(total)} / 12 s · {filled} / 24 {L('touches', 'keys')}</span></div>
          <canvas ref={canvas} className="wave" hidden={!!source} aria-label={L(`Forme d’onde du kit, ${secs(total)}`, `The kit’s waveform, ${secs(total)}`)} role="img" />
        </div>

        <div className="keys" role="group" aria-label="24 touches">
          {cells.map((cell, i) => (
            <div key={i} className="key-wrap">
            <button type="button" className={`key ${cell ? 'full' : ''} ${i === sel ? 'sel' : ''} ${over === i ? 'over' : ''}`}
              aria-label={`touche ${i + 1}${cell ? `, ${cell.name}` : ', vide'}`}
              onClick={() => { setSel(i); if (processed[i]) play(processed[i]!, cell?.x2); }}
              draggable={!!cell}
              onDragStart={(e) => {
                e.dataTransfer.setData(KEY_DRAG, String(i));
                e.dataTransfer.setData('text/plain', cell?.name ?? '');
                e.dataTransfer.effectAllowed = 'copyMove';
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (e.dataTransfer.types.includes(KEY_DRAG)) e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move';
                setOver(i);
              }}
              onDragLeave={() => setOver(null)}
              onDrop={async (e) => {
                e.preventDefault();
                setOver(null);
                const from = e.dataTransfer.getData(KEY_DRAG);
                if (from !== '') { moveKey(Number(from), i, e.altKey); return; }
                void fillFrom(i, await droppedFiles(e.dataTransfer));
              }}>
              <span className="key-n">{i + 1}</span>
              <span className="key-name">{cell ? cell.name : '—'}</span>
              {cell && <span className="key-len">{secs(processed[i]!.length)}{cell.x2 ? ' · ×2' : ''}</span>}
            </button>
            {cell && (
              <button type="button" className="key-x" aria-label={`Vider la touche ${i + 1} (${cell.name})`} title="Vider la touche"
                onClick={() => clearKey(i)}>×</button>
            )}
            </div>
          ))}
        </div>
        {filled > 0 && !removed && !note && !source && <p className="label">{L('Glisse une touche sur une autre pour la déplacer ou les échanger ; avec ⌥ Option, pour la copier.', 'Drag a key onto another to move it or swap them; with ⌥ Option, to copy it.')}</p>}
        {removed && (
          <p className="label row" style={{ justifyContent: 'flex-start' }}>
            <span>{L(`Touche ${removed.index + 1} vidée (${removed.cell.name}).`, `Key ${removed.index + 1} cleared (${removed.cell.name}).`)}</span>
            <button type="button" className="btn small" onClick={() => {
              setCells((x) => x.map((v, k) => (k === removed.index ? removed.cell : v)));
              setSel(removed.index);
              setRemoved(null);
            }}>{L('annuler', 'undo')}</button>
          </p>
        )}
        {note && <p className="label">{note}</p>}
        {source && (
          <section ref={slicePanel} className="slice-panel" aria-labelledby="slicer-title">
            <div className="row wrap">
              <h2 id="slicer-title">{L(`découpe${source.pad ? ` de la touche ${source.pad.index + 1}` : ''}`, `slicing${source.pad ? ` key ${source.pad.index + 1}` : ''}`)}{L(' : ', ': ')}{source.name}</h2>
              <div className="row wrap">
                <button type="button" className="btn" onClick={() => { const m = autoMarkers(source.x, mode === 'onsets' ? 'onsets' : Number(mode), onsets); setMarkers(m); setSelMarker(null); }}>{L('repères auto', 'auto markers')}</button>
                <button type="button" className="btn dashed" disabled={!markers.length} onClick={() => { setMarkers([]); setSelMarker(null); }}>{L('effacer les repères', 'clear the markers')}</button>
                <button type="button" className="btn" disabled={selMarker === null} onClick={() => selMarker !== null && playMarker(selMarker)}>{L('écouter la tranche', 'play slice')} {selMarker !== null ? selMarker + 1 : ''}</button>
                <button type="button" className="btn primary" disabled={!markers.length}
                  onClick={() => {
                    if (source.pad) { applyToPad(source.name, source.x, markers, source.pad); return; }
                    applyMarkers(source.name, source.x, markers);
                    setNote(L(`${markers.length} tranche${markers.length > 1 ? 's' : ''} posée${markers.length > 1 ? 's' : ''} sur les touches`, `${markers.length} slice${markers.length > 1 ? 's' : ''} placed on the keys`));
                  }}>{L('appliquer aux touches', 'apply to keys')}</button>
                <button type="button" className="btn" aria-label={L('Fermer l’éditeur de découpe', 'Close the slice editor')} onClick={() => setSource(null)}>{L('fermer', 'close')}</button>
              </div>
            </div>
            <div className="onset-controls" role="group" aria-label={L('Détection des attaques', 'Attack detection')}>
              <label className="field">
                <span className="row"><span>{L('seuil', 'threshold')}</span><span className="label">{onsets.sensitivity < 35 ? L('attaques franches seulement', 'clear attacks only') : onsets.sensitivity > 75 ? L('la moindre montée', 'the slightest rise') : L('moyen', 'medium')}</span></span>
                <input type="range" min={0} max={100} step={1} value={onsets.sensitivity}
                  aria-valuetext={L(`sensibilité ${onsets.sensitivity} sur 100`, `sensitivity ${onsets.sensitivity} of 100`)}
                  onChange={(e) => tune({ sensitivity: Number(e.target.value) })} />

              </label>
              <label className="field">
                <span className="row"><span>{L('écart minimum', 'minimum gap')}</span><span className="label">{onsets.minGapMs} ms</span></span>
                <input type="range" min={10} max={500} step={5} value={onsets.minGapMs}
                  onChange={(e) => tune({ minGapMs: Number(e.target.value) })} />

              </label>
              <label className="field count" title={L('Garde les attaques qui montent le plus fort', 'Keeps the attacks that rise the most')}>
                <span>{L('nombre voulu', 'wanted count')}</span>
                <span className="row">
                  <input type="number" min={1} max={24} placeholder="auto" value={onsets.count ?? ''}
                    onChange={(e) => tune({ count: e.target.value === '' ? null : Math.min(24, Math.max(1, Number(e.target.value))) })} />
                  {onsets.count !== null && <button type="button" className="btn small" onClick={() => tune({ count: null })}>auto</button>}
                </span>

              </label>
              {mode !== 'onsets' && <p className="label">{L(`Ces réglages servent en mode « sur les attaques » ; « repères auto » coupe ici en ${mode} parts égales.`, `These settings apply in “on the attacks” mode; “auto markers” cuts into ${mode} equal parts here.`)}</p>}
            </div>
            <p className="label">{source.pad ? L(`Les tranches remplacent la touche ${source.pad.index + 1}, puis remplissent les touches libres qui suivent. `, `The slices replace key ${source.pad.index + 1}, then fill the free keys that follow. `) : ''}{L('Clic dans le vide : ajouter un repère · clic sur un repère (sa ligne ou son numéro) : le choisir et l’écouter · glisser : le déplacer · Suppr : le retirer · flèches : l’ajuster (Maj : au millième).', 'Click in empty space: add a marker · click a marker (its line or number): pick it and hear it · drag: move it · Delete: remove it · arrows: nudge it (Shift: finer).')}</p>
            <SliceEditor samples={source.x} markers={markers} onChange={setMarkers} selected={selMarker}
              onSelect={setSelMarker} title={`${L(`découpe${source.pad ? ` de la touche ${source.pad.index + 1}` : ''}`, `slicing${source.pad ? ` key ${source.pad.index + 1}` : ''}`)}${L(' : ', ': ')}${source.name}`}
              onPick={(i, list) => { const p = slicesFromMarkers(source.x, list)[i]; if (p) play(p); }} />
          </section>
        )}
        {stemWork && (
          <div className="progress" aria-live="polite">
            <div className="bar"><div style={{ width: `${stemPct(stemWork)}%` }} /></div>
            <div className="label">{stemText(stemWork)}</div>
          </div>
        )}
        {stemError && <p className="msg error">{stemError}</p>}
        {stems && (
          <div className="stems" role="group" aria-label={L('Pistes séparées', 'Separated stems')}>
            {STEMS.map((s) => (
              <div key={s} className="stem">
                <div><strong>{STEM_LABEL[s]}</strong> <span className="label">{secs(stems.stems[s].length)}</span></div>
                <div className="row wrap">
                  <button type="button" className="btn" onClick={() => play(stems.stems[s])}>{L('écouter', 'play')}</button>
                  <button type="button" className="btn" onClick={() => stemToKeys(s)}>{L('découper en touches', 'slice into keys')}</button>
                  <button type="button" className="btn" onClick={() => stemToKey(s)}>{L('sur la touche', 'onto key')} {sel + 1}</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="detail" aria-labelledby="key-title" hidden={!!source}>
        <div className="detail-main">
          <div className="label">{L('touche', 'key')} {sel + 1}</div>
          <h2 id="key-title">{c ? c.name : L('vide', 'empty')}</h2>
          {c && (
            <TrimWave key={`${sel}:${c.raw.length}`} x={c.raw} start={c.start ?? 0} end={c.end ?? c.raw.length}
              onChange={(start, end) => {
                const next = { ...c, start: start > 0 ? start : undefined, end: end < c.raw.length ? end : undefined };
                update({ start: next.start, end: next.end });
                play(process(trimmed(c.raw, start, end), { gainDb: c.gainDb, reverse: c.reverse, normalize }));
              }} />
          )}
          {c ? (
            <div className="controls">
              <label className="field">gain : {c.gainDb > 0 ? '+' : ''}{c.gainDb} dB
                <input type="range" min={-18} max={12} step={1} value={c.gainDb} onChange={(e) => update({ gainDb: Number(e.target.value) })} />
              </label>
              <div className="row wrap" style={{ justifyContent: 'flex-start', gap: '6px 20px' }}>
                <label className="check"><input type="checkbox" checked={c.reverse} onChange={(e) => update({ reverse: e.target.checked })} /> {L('à l’envers', 'reversed')}</label>
                <label className="check" title={L('Moitié de place ; l’OP-Z la rejoue 12 demi-tons plus bas', 'Half the space; the OP-Z plays it 12 semitones lower')}><input type="checkbox" checked={c.x2} onChange={(e) => update({ x2: e.target.checked })} /> {L('vitesse ×2 (moitié de place)', 'speed ×2 (half the space)')}</label>
              </div>
              <div className="row wrap" style={{ justifyContent: 'flex-start' }}>
                <button type="button" className="btn primary" onClick={() => play(processed[sel]!, c.x2)}>{L('écouter', 'play')}</button>
                <button type="button" className="btn" onClick={() => slicePad(sel)}>{L('découper cette touche', 'slice this key')}</button>
                <button type="button" className="btn" onClick={() => cellInput.current?.click()}>{L('remplacer', 'replace')}</button>
                <button type="button" className="btn dashed" onClick={() => clearKey(sel)}>{L('retirer', 'remove')}</button>
              </div>
            </div>
          ) : (
            <div className="drop">
              <p>{L('Glisse un ou plusieurs sons sur les touches : ils se placent à partir de celle-ci.', 'Drop one or more sounds on the keys: they’re placed starting from this one.')}</p>
              <button type="button" className="btn primary" onClick={() => cellInput.current?.click()}>{L('choisir des fichiers', 'choose files')}</button>
            </div>
          )}
          <input ref={cellInput} type="file" hidden multiple accept="audio/*,.aif,.aiff,.wav,.mp3,.flac"
            onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; void fillFrom(sel, f); }} />
        </div>

        <div className="detail-side">
          <label className="field">{L('nom du kit', 'kit name')}
            <input type="text" value={name} maxLength={32} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="check"><input type="checkbox" checked={normalize} onChange={(e) => setNormalize(e.target.checked)} /> {L('normaliser chaque touche (−1 dBFS)', 'normalize each key (−1 dBFS)')}</label>
          <button type="button" className="btn" disabled={!filled || over12} onClick={exportAif}>{L('exporter le .aif', 'export the .aif')}</button>
          {connected ? (
            <div className="send">
              <div className="row wrap">
                <label className="field-inline">{L('piste', 'track')}
                  <select value={track} onChange={(e) => setTrack(Number(e.target.value))}>
                    {DRUM_TRACKS.map((t, i) => <option key={t} value={i}>{t}</option>)}
                  </select>
                </label>
                <label className="field-inline">slot
                  <select value={slot ?? ''} onChange={(e) => setSlot(e.target.value ? Number(e.target.value) : null)}>
                    <option value="">{L('choisir…', 'choose…')}</option>
                    {options.map((o) => <option key={o.slot} value={o.slot}>{o.slot} · {o.label}</option>)}
                  </select>
                </label>
              </div>
              <button type="button" className="btn primary" disabled={!filled || over12 || slot === null || busy}
                onClick={() => onSend(build(), name, [L(`${filled} touches, ${secs(total)}`, `${filled} keys, ${secs(total)}`), ...(cells.some((x) => x?.x2) ? [L(`${cells.filter((x) => x?.x2).length} touche(s) en ×2, rejouées 12 demi-tons plus bas`, `${cells.filter((x) => x?.x2).length} key(s) at ×2, played 12 semitones lower`)] : [])], track, slot!)}>{L('ajouter au push', 'add to the push')}</button>
              {!options.length && <p className="label">{L(`Aucun slot libre sur ${DRUM_TRACKS[track]}.`, `No free slot on ${DRUM_TRACKS[track]}.`)}</p>}
            </div>
          ) : <p className="label">{L('Connecte l’OP-Z (onglet appareil) pour l’envoyer directement.', 'Connect the OP-Z (device tab) to send it directly.')}</p>}
          {over12 && <p className="msg error">{L('Le kit dépasse 12 s : retire ou raccourcis des touches.', 'The kit is over 12 s: remove or shorten some keys.')}</p>}
        </div>
      </section>
    </div>
  );
}
