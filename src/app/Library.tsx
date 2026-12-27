import { L, locale } from '../i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type Entry, type Filter, type Format, type Row, buildTree, entryKey, fileId, folderId, formatDuration, formatOf,
  headerDuration, isFiltering, scanFolder, search, visibleRows,
} from '../library/core';
import {
  type Place, askAccess, fileOf, forgetDirs, hasAccess, listPlaces, loadDurations, loadEntries, loadSetting, loadTags,
  removePlace, saveDurations, saveEntries, savePlace, saveSetting, saveTags,
} from '../library/store';
import { endLibraryDrag, startLibraryDrag } from '../library/drag';
import { aiffToAudioBuffer, isAiff } from '../core/aiffpcm';
import { onStopAudio } from './stopAudio';

interface Props {
  mode: 'full' | 'side';
  /** Ajouter des sons aux touches libres du kit. */
  onAddToKit: (files: File[]) => void;
  /** Ouvrir un son dans l'éditeur synth. */
  onToSynth: (file: File) => void;
}

const ROW = 30;
const COLLECTIONS = 5;
const FORMATS: Format[] = ['wav', 'aif', 'mp3', 'flac', 'autre'];
const AUTO_PREVIEW_MAX = 80 * 1024 * 1024;
const defaultNames = () => [L('favoris', 'favorites'), 'collection 2', 'collection 3', 'collection 4', 'collection 5'];

const size = (n: number) => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} Ko` : `${(n / 1024 / 1024).toFixed(1).replace('.', L(',', '.'))} Mo`;
const folderOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

// -- préécoute -----------------------------------------------------------------------------------------------------

let ctx: AudioContext | null = null;
let playing: AudioBufferSourceNode | null = null;

function stopPreview() {
  try { playing?.stop(); } catch { /* déjà fini */ }
  playing = null;
}

function peaksOf(b: AudioBuffer, n = 800): Float32Array {
  const out = new Float32Array(n);
  const per = Math.max(1, Math.floor(b.length / n));
  for (let c = 0; c < b.numberOfChannels; c++) {
    const d = b.getChannelData(c);
    for (let i = 0; i < n; i++) {
      let m = out[i]!;
      const end = Math.min(d.length, (i + 1) * per);
      for (let j = i * per; j < end; j += 4) { const v = Math.abs(d[j]!); if (v > m) m = v; }
      out[i] = m;
    }
  }
  return out;
}

interface Preview { key: string; peaks: Float32Array | null; duration: number | null; error: string | null; started: number | null }

export function Library({ mode, onAddToKit, onToSynth }: Props) {
  const [places, setPlaces] = useState<Place[]>([]);
  const [access, setAccess] = useState<Record<string, boolean>>({});
  const [entries, setEntries] = useState<Map<string, Entry[]>>(new Map());
  const [durations, setDurations] = useState<Map<string, number>>(new Map());
  const [tags, setTags] = useState<Map<string, number[]>>(new Map());
  const [names, setNames] = useState<string[]>(defaultNames());
  const [open, setOpen] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem('samplez-open') ?? '[]') as string[]); } catch { return new Set(); }
  });
  const [filter, setFilter] = useState<Filter>({ query: '', formats: new Set(), maxSeconds: null, collection: null });
  const [sel, setSel] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [autoPreview, setAutoPreview] = useState(true);
  const [scanning, setScanning] = useState<Record<string, number>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(480);
  const list = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const previewToken = useRef(0);
  const canPick = 'showDirectoryPicker' in window;

  const placeById = useMemo(() => new Map(places.map((p) => [p.id, p])), [places]);

  // -- chargement ------------------------------------------------------------------------------------------------

  useEffect(() => {
    void (async () => {
      const ps = await listPlaces();
      const acc: Record<string, boolean> = {};
      const ents = new Map<string, Entry[]>();
      for (const p of ps) {
        acc[p.id] = await hasAccess(p).catch(() => false);
        ents.set(p.id, await loadEntries(p.id));
      }
      setPlaces(ps);
      setAccess(acc);
      setEntries(ents);
      setDurations(await loadDurations());
      setTags(await loadTags());
      setNames((await loadSetting<string[]>('collections')) ?? defaultNames());
      setAutoPreview((await loadSetting<boolean>('autoPreview')) ?? true);
      // Relire en arrière-plan les dossiers déjà autorisés, pour voir les nouveaux sons.
      for (const p of ps) if (acc[p.id]) void rescan(p, true);
    })();
    return () => stopPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { localStorage.setItem('samplez-open', JSON.stringify([...open])); }, [open]);
  useEffect(() => onStopAudio(() => { previewToken.current++; stopPreview(); setPreview((p) => (p ? { ...p, started: null } : p)); }), []);

  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rescan = useCallback(async (p: Place, quiet = false) => {
    setScanning((s) => ({ ...s, [p.id]: 0 }));
    try {
      forgetDirs(p.id);
      const found = await scanFolder(p.id, p.handle as unknown as Parameters<typeof scanFolder>[1], (n) => setScanning((s) => ({ ...s, [p.id]: n })));
      await saveEntries(p.id, found);
      const updated = { ...p, scanned: new Date().toISOString(), count: found.length };
      await savePlace(updated);
      setEntries((m) => new Map(m).set(p.id, found));
      setPlaces((ps) => ps.map((x) => (x.id === p.id ? updated : x)));
    } catch (e) {
      if (!quiet) setNote(L(`« ${p.name} » n’a pas pu être lu : ${(e as Error).message}`, `“${p.name}” couldn’t be read: ${(e as Error).message}`));
    } finally {
      setScanning((s) => { const { [p.id]: _, ...rest } = s; return rest; });
    }
  }, []);

  // Un son envoyé par le tape : écrit en .wav dans un dossier « chumz tape » du premier dossier de la bibliothèque
  // (Chrome demande la permission d'écrire), puis relu. Sans dossier : téléchargé.
  useEffect(() => {
    const on = (e: Event) => {
      const { name, data, done } = (e as CustomEvent<{ name: string; data: Uint8Array<ArrayBuffer>; done: (msg: string) => void }>).detail;
      const p = places.find((x) => access[x.id]) ?? places[0];
      const download = () => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([data], { type: 'audio/wav' }));
        a.download = name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      };
      if (!p) { download(); done(L('Aucun dossier dans la bibliothèque : le .wav est téléchargé (ajoute ton dossier de sons pour qu’il y aille directement).', 'No folder in the library: the .wav was downloaded (add your sounds folder so it goes there directly).')); return; }
      // la demande de permission doit partir tout de suite, pendant le clic
      const h = p.handle as FileSystemDirectoryHandle & { requestPermission(o: { mode: string }): Promise<PermissionState> };
      void h.requestPermission({ mode: 'readwrite' }).then(async (perm) => {
        if (perm !== 'granted') { download(); done(L(`Pas le droit d’écrire dans « ${p.name} » : le .wav est téléchargé.`, `No permission to write in “${p.name}”: the .wav was downloaded.`)); return; }
        const dir = await h.getDirectoryHandle('chumz tape', { create: true });
        const f = await dir.getFileHandle(name, { create: true });
        const w = await f.createWritable();
        await w.write(data); await w.close();
        setAccess((a) => ({ ...a, [p.id]: true }));
        void rescan(p, true);
        done(L(`Enregistré dans « ${p.name}/chumz tape/${name} ».`, `Saved to “${p.name}/chumz tape/${name}”.`));
      }).catch((err: Error) => { download(); done(L(`Écriture impossible (${err.message}) : le .wav est téléchargé.`, `Couldn’t write (${err.message}): the .wav was downloaded.`)); });
    };
    window.addEventListener('chumz:to-library', on);
    return () => window.removeEventListener('chumz:to-library', on);
  }, [places, access, rescan]);

  const addFolder = async () => {
    setNote(null);
    let handle: FileSystemDirectoryHandle;
    try {
      // @ts-expect-error : showDirectoryPicker existe dans Chrome et Edge.
      handle = await window.showDirectoryPicker({ id: 'samplez-library', mode: 'read' });
    } catch { return; }
    for (const p of places) {
      if (await p.handle.isSameEntry(handle)) { setNote(L(`« ${handle.name} » est déjà dans la bibliothèque.`, `“${handle.name}” is already in the library.`)); return; }
    }
    const place: Place = { id: crypto.randomUUID(), name: handle.name, handle, added: new Date().toISOString(), scanned: null, count: 0 };
    await savePlace(place);
    setPlaces((ps) => [...ps, place]);
    setAccess((a) => ({ ...a, [place.id]: true }));
    setOpen((o) => new Set(o).add(folderId(place.id, '')));
    await rescan(place);
  };

  const allow = async (p: Place) => {
    const ok = await askAccess(p).catch(() => false);
    setAccess((a) => ({ ...a, [p.id]: ok }));
    if (ok) void rescan(p, true);
    return ok;
  };

  const forget = async (p: Place) => {
    await removePlace(p.id);
    setPlaces((ps) => ps.filter((x) => x.id !== p.id));
    setEntries((m) => { const n = new Map(m); n.delete(p.id); return n; });
    setConfirmRemove(null);
  };

  // -- durées en arrière-plan (en-têtes wav et aif) ------------------------------------------------------------------

  useEffect(() => {
    let cancelled = false;
    const todo: Entry[] = [];
    for (const [pid, list] of entries) {
      if (!access[pid]) continue;
      for (const e of list) if ((e.ext === 'wav' || e.ext === 'aif' || e.ext === 'aiff') && !durations.has(entryKey(e))) todo.push(e);
    }
    if (!todo.length) return;
    void (async () => {
      let batch: [string, number][] = [];
      const flush = async () => {
        if (!batch.length) return;
        const b = batch;
        batch = [];
        await saveDurations(b).catch(() => {});
        if (!cancelled) setDurations((m) => { const n = new Map(m); for (const [k, v] of b) n.set(k, v); return n; });
      };
      let i = 0;
      const worker = async () => {
        while (!cancelled && i < todo.length) {
          const e = todo[i++]!;
          const place = placeById.get(e.place);
          if (!place) continue;
          try {
            const head = new Uint8Array(await (await fileOf(place, e.path)).slice(0, 65536).arrayBuffer());
            const d = headerDuration(head);
            if (d !== null && Number.isFinite(d)) batch.push([entryKey(e), d]);
          } catch { /* fichier déplacé : la prochaine relecture le retirera */ }
          if (batch.length >= 200) await flush();
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      await flush();
    })();
    return () => { cancelled = true; };
    // Les durées trouvées ne relancent pas la passe : on ne dépend que des entrées et des accès.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, access, placeById]);

  // -- lignes ------------------------------------------------------------------------------------------------------

  const filtering = isFiltering(filter);
  const allEntries = useMemo(() => places.flatMap((p) => entries.get(p.id) ?? []), [places, entries]);
  const results = useMemo(() => (filtering ? search(allEntries, filter, durations, tags) : null), [filtering, allEntries, filter, durations, tags]);
  const trees = useMemo(() => new Map(places.map((p) => [p.id, buildTree(entries.get(p.id) ?? [])])), [places, entries]);

  const rows: Row[] = useMemo(() => {
    if (results) return results.items.map((e) => ({ kind: 'file', id: fileId(e), depth: 0, entry: e }) as Row);
    return places.flatMap((p) => visibleRows(p.id, p.name, trees.get(p.id)!, open));
  }, [results, places, trees, open]);

  const index = useMemo(() => new Map(rows.map((r, i) => [r.id, i])), [rows]);
  const selRow = sel ? rows[index.get(sel) ?? -1] : undefined;
  const selEntry = selRow?.kind === 'file' ? selRow.entry : null;

  const pickedEntries = (): Entry[] => {
    const ids = picked.size ? picked : selEntry ? new Set([fileId(selEntry)]) : new Set<string>();
    return rows.filter((r): r is Extract<Row, { kind: 'file' }> => r.kind === 'file' && ids.has(r.id)).map((r) => r.entry);
  };

  const readFiles = async (list: Entry[]): Promise<File[]> => {
    const out: File[] = [];
    for (const e of list) {
      const p = placeById.get(e.place);
      if (!p) continue;
      if (!access[p.id] && !(await allow(p))) throw new Error(L(`accès à « ${p.name} » refusé`, `access to “${p.name}” denied`));
      out.push(await fileOf(p, e.path));
    }
    return out;
  };

  // -- préécoute ---------------------------------------------------------------------------------------------------

  const play = useCallback(async (e: Entry) => {
    const token = ++previewToken.current;
    stopPreview();
    const key = entryKey(e);
    setPreview({ key, peaks: null, duration: durations.get(key) ?? null, error: null, started: null });
    try {
      const [file] = await readFiles([e]);
      ctx ??= new AudioContext();
      if (ctx.state === 'suspended') await ctx.resume();
      const bytes = await file!.arrayBuffer();
      let buf: AudioBuffer;
      try {
        buf = await ctx.decodeAudioData(bytes.slice(0));
      } catch (err) {
        // Chrome ne décode pas l'AIFF : notre propre lecteur prend le relais.
        const raw = new Uint8Array(bytes);
        if (!isAiff(raw)) throw err;
        buf = aiffToAudioBuffer(ctx, raw);
      }
      if (token !== previewToken.current) return;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.onended = () => { if (playing === src) { playing = null; setPreview((p) => (p && p.key === key ? { ...p, started: null } : p)); } };
      src.start();
      playing = src;
      setPreview({ key, peaks: peaksOf(buf), duration: buf.duration, error: null, started: ctx.currentTime });
      if (!durations.has(key)) {
        setDurations((m) => new Map(m).set(key, buf.duration));
        void saveDurations([[key, buf.duration]]).catch(() => {});
      }
    } catch (err) {
      if (token !== previewToken.current) return;
      setPreview({ key, peaks: null, duration: null, error: /decode/i.test((err as Error).message) || (err as Error).name === 'EncodingError' ? L('format illisible', 'unreadable format') : (err as Error).message, started: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [durations, placeById, access]);

  const stop = () => {
    previewToken.current++;
    stopPreview();
    setPreview((p) => (p ? { ...p, started: null } : p));
  };

  // Préécoute automatique à la sélection (un peu après, pour défiler vite au clavier sans tout jouer).
  useEffect(() => {
    if (!autoPreview || !selEntry || selEntry.size > AUTO_PREVIEW_MAX) return;
    const t = setTimeout(() => void play(selEntry), 90);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, autoPreview]);

  // Forme d'onde et tête de lecture.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    let raf = 0;
    const draw = () => {
      const w = (c.width = c.clientWidth * devicePixelRatio);
      const h = (c.height = c.clientHeight * devicePixelRatio);
      const g = c.getContext('2d')!;
      g.clearRect(0, 0, w, h);
      const p = preview && selEntry && preview.key === entryKey(selEntry) ? preview : null;
      if (p?.peaks) {
        g.fillStyle = '#000';
        const n = p.peaks.length;
        for (let x = 0; x < w; x++) {
          const v = p.peaks[Math.floor((x / w) * n)]!;
          const ph = Math.max(1, v * (h - 4));
          g.fillRect(x, (h - ph) / 2, 1, ph);
        }
        if (p.started !== null && ctx && p.duration) {
          const t = (ctx.currentTime - p.started) / p.duration;
          if (t <= 1) {
            g.fillStyle = '#fff';
            g.fillRect(Math.round(t * w) - devicePixelRatio, 0, 3 * devicePixelRatio, h);
            g.fillStyle = '#000';
            g.fillRect(Math.round(t * w), 0, devicePixelRatio, h);
            raf = requestAnimationFrame(draw);
          }
        }
      } else {
        g.fillStyle = '#d0d0d0';
        g.fillRect(0, h / 2, w, devicePixelRatio);
      }
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [preview, selEntry]);

  // -- collections -------------------------------------------------------------------------------------------------

  const toggleTag = (n: number) => {
    const list = pickedEntries();
    if (!list.length) return;
    const allHave = list.every((e) => (tags.get(entryKey(e)) ?? []).includes(n));
    const next = new Map(tags);
    for (const e of list) {
      const k = entryKey(e);
      const cur = next.get(k) ?? [];
      const upd = allHave ? cur.filter((x) => x !== n) : [...new Set([...cur, n])].sort();
      if (upd.length) next.set(k, upd); else next.delete(k);
      void saveTags(k, upd).catch(() => {});
    }
    setTags(next);
  };

  const rename = (n: number) => {
    const v = window.prompt('Nom de la collection', names[n - 1]);
    if (!v?.trim()) return;
    const next = names.map((x, i) => (i === n - 1 ? v.trim().slice(0, 40) : x));
    setNames(next);
    void saveSetting('collections', next);
  };

  const counts = useMemo(() => {
    const c = Array(COLLECTIONS + 1).fill(0) as number[];
    for (const t of tags.values()) for (const n of t) c[n] = (c[n] ?? 0) + 1;
    return c;
  }, [tags]);

  // -- sélection et clavier ----------------------------------------------------------------------------------------

  const select = (id: string, ev?: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }) => {
    const row = rows[index.get(id) ?? -1];
    if (ev?.metaKey || ev?.ctrlKey) {
      if (row?.kind !== 'file') return;
      setPicked((p) => { const n = new Set(p.size ? p : sel && rows[index.get(sel) ?? -1]?.kind === 'file' ? [sel] : []); if (n.has(id)) n.delete(id); else n.add(id); return n; });
      setSel(id);
      return;
    }
    if (ev?.shiftKey && sel && index.has(sel)) {
      const [a, b] = [index.get(sel)!, index.get(id)!].sort((x, y) => x - y);
      setPicked(new Set(rows.slice(a, b + 1).filter((r) => r.kind === 'file').map((r) => r.id)));
      setSel(id);
      return;
    }
    setPicked(new Set());
    setSel(id);
  };

  const toggleFolder = (id: string, to?: boolean) => setOpen((o) => {
    const n = new Set(o);
    if (to ?? !n.has(id)) n.add(id); else n.delete(id);
    return n;
  });

  const scrollIntoView = (i: number) => {
    const el = list.current;
    if (!el) return;
    if (i * ROW < el.scrollTop) el.scrollTop = i * ROW;
    else if ((i + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (i + 1) * ROW - el.clientHeight;
  };

  const onKey = (e: React.KeyboardEvent) => {
    const i = sel ? index.get(sel) ?? -1 : -1;
    const go = (j: number, shift = false) => {
      if (!rows.length) return;
      const k = Math.max(0, Math.min(rows.length - 1, j));
      select(rows[k]!.id, { shiftKey: shift });
      scrollIntoView(k);
    };
    const row = rows[i];
    if (e.key === 'ArrowDown') { e.preventDefault(); go(i + 1, e.shiftKey); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); go(i - 1, e.shiftKey); }
    else if (e.key === 'Home') { e.preventDefault(); go(0); }
    else if (e.key === 'End') { e.preventDefault(); go(rows.length - 1); }
    else if (e.key === 'PageDown') { e.preventDefault(); go(i + Math.floor(height / ROW)); }
    else if (e.key === 'PageUp') { e.preventDefault(); go(i - Math.floor(height / ROW)); }
    else if (e.key === 'ArrowRight' && row?.kind === 'folder') {
      e.preventDefault();
      if (!row.open) toggleFolder(row.id, true); else go(i + 1);
    } else if (e.key === 'ArrowLeft' && row) {
      e.preventDefault();
      if (row.kind === 'folder' && row.open) toggleFolder(row.id, false);
      else for (let j = i - 1; j >= 0; j--) if (rows[j]!.kind === 'folder' && rows[j]!.depth < row.depth) { go(j); break; }
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (row?.kind === 'folder') toggleFolder(row.id);
      else if (row?.kind === 'file') {
        if (e.key === ' ' && playing) stop(); else void play(row.entry);
      }
    } else if (/^[1-5]$/.test(e.key) && !e.metaKey && !e.ctrlKey) { e.preventDefault(); toggleTag(Number(e.key)); }
    else if (e.key === 'Escape') { stop(); setPicked(new Set()); }
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); searchBox.current?.focus(); }
  };

  // -- rendu -------------------------------------------------------------------------------------------------------

  const first = Math.max(0, Math.floor(scrollTop / ROW) - 10);
  const last = Math.min(rows.length, Math.ceil((scrollTop + height) / ROW) + 10);
  const scanLabel = Object.values(scanning);
  const total = allEntries.length;
  const selKey = selEntry ? entryKey(selEntry) : null;
  const selTags = selKey ? tags.get(selKey) ?? [] : [];
  const nPicked = picked.size;

  const setF = (f: Partial<Filter>) => { setFilter((x) => ({ ...x, ...f })); setScrollTop(0); if (list.current) list.current.scrollTop = 0; };

  return (
    <section className={`library ${mode}`} aria-label={L('Bibliothèque', 'Library')}>
      <aside className="lib-sources">
        <div className="lib-group">
          <div className="row"><h3>{L('dossiers', 'folders')}</h3>
            <button type="button" className="btn small" disabled={!canPick} onClick={addFolder}>+ {L('ajouter', 'add')}</button></div>
          {!canPick && <p className="label">{L('Ouvre chumz dans Chrome pour lire tes dossiers.', 'Open chumz in Chrome to read your folders.')}</p>}
          <ul className="lib-places">
            {places.map((p) => (
              <li key={p.id}>
                <button type="button" className="link" onClick={() => {
                  setF({ query: '', collection: null });
                  setOpen((o) => new Set(o).add(folderId(p.id, '')));
                  setSel(folderId(p.id, '')); list.current?.focus();
                }}>{p.name}</button>
                <span className="label">
                  {p.id in scanning ? `lecture… ${scanning[p.id]}` : `${p.count.toLocaleString('fr-CA')}`}
                </span>
                {!access[p.id] && <button type="button" className="btn small" onClick={() => void allow(p)}>{L('autoriser', 'allow')}</button>}
                {access[p.id] && !(p.id in scanning) && <button type="button" className="icon" title={L('Relire le dossier', 'Read the folder again')} aria-label={`${L('Relire', 'Reload')} ${p.name}`} onClick={() => void rescan(p)}>↻</button>}
                {confirmRemove === p.id ? (
                  <span className="confirm-mini">
                    {L('retirer ? (rien n’est effacé du disque)', 'remove? (nothing is erased from the disk)')}
                    <button type="button" className="btn small" onClick={() => void forget(p)}>{L('oui', 'yes')}</button>
                    <button type="button" className="btn small" onClick={() => setConfirmRemove(null)}>{L('non', 'no')}</button>
                  </span>
                ) : <button type="button" className="icon" title={L('Retirer de la bibliothèque', 'Remove from the library')} aria-label={`${L('Retirer', 'Remove')} ${p.name}`} onClick={() => setConfirmRemove(p.id)}>×</button>}
              </li>
            ))}
          </ul>
          {places.length === 0 && canPick && (
            <p className="label">{L('Ajoute ton dossier de samples. chumz le lit sans jamais rien y modifier.', 'Add your samples folder. chumz reads it and never changes anything in it.')}</p>
          )}
        </div>
        <div className="lib-group">
          <h3>collections</h3>
          <ul className="lib-cols">
            {names.map((n, i) => (
              <li key={i}>
                <button type="button" className={`link ${filter.collection === i + 1 ? 'on' : ''}`}
                  aria-pressed={filter.collection === i + 1}
                  onClick={() => setF({ collection: filter.collection === i + 1 ? null : i + 1 })}
                  onDoubleClick={() => rename(i + 1)} title={L('Double-clic : renommer', 'Double-click: rename')}>
                  <span className="tag">{i + 1}</span>{n}
                </button>
                <span className="label">{counts[i + 1] || ''}</span>
              </li>
            ))}
          </ul>
          <p className="label">{L('Touches 1 à 5 : ranger le son sélectionné.', 'Keys 1 to 5: file the selected sound.')}</p>
        </div>
      </aside>

      <div className="lib-main">
        <div className="lib-search">
          <input ref={searchBox} type="search" placeholder={L(`chercher dans ${total.toLocaleString(locale())} son${total > 1 ? 's' : ''}`, `search ${total.toLocaleString(locale())} sound${total > 1 ? 's' : ''}`)} aria-label={L('Chercher', 'Search')}
            value={filter.query}
            onChange={(e) => setF({ query: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); list.current?.focus(); if (rows[0]) select(rows[0].id); }
              if (e.key === 'Escape') setF({ query: '' });
            }} />
          <div className="chips" role="group" aria-label="Formats">
            {FORMATS.map((f) => (
              <button key={f} type="button" className="chip" aria-pressed={filter.formats.has(f)}
                onClick={() => { const s = new Set(filter.formats); if (s.has(f)) s.delete(f); else s.add(f); setF({ formats: s }); }}>{f === 'autre' ? L('autre', 'other') : f}</button>
            ))}
          </div>
          <div className="chips" role="group" aria-label={L('Durée', 'Length')}>
            {([[null, L('toutes durées', 'any length')], [12, '≤ 12 s · kit'], [6, '≤ 6 s · synth']] as const).map(([v, l]) => (
              <button key={l} type="button" className="chip" aria-pressed={filter.maxSeconds === v} onClick={() => setF({ maxSeconds: v })}>{l}</button>
            ))}
          </div>
        </div>

        <div className="row lib-status">
          <span className="label" aria-live="polite">
            {results ? L(`${results.total.toLocaleString(locale())} résultat${results.total > 1 ? 's' : ''}${results.total > results.items.length ? ` (les ${results.items.length} premiers)` : ''}`, `${results.total.toLocaleString(locale())} result${results.total > 1 ? 's' : ''}${results.total > results.items.length ? ` (the first ${results.items.length})` : ''}`)
              : scanLabel.length ? L(`lecture des dossiers… ${scanLabel.reduce((a, b) => a + b, 0).toLocaleString(locale())} sons`, `reading the folders… ${scanLabel.reduce((a, b) => a + b, 0).toLocaleString(locale())} sounds`) : nPicked > 1 ? L(`${nPicked} sons sélectionnés`, `${nPicked} sounds selected`) : ''}
          </span>
          <label className="check">
            <input type="checkbox" checked={autoPreview} onChange={(e) => { setAutoPreview(e.target.checked); void saveSetting('autoPreview', e.target.checked); if (!e.target.checked) stop(); }} />
            {L('préécoute auto', 'auto preview')}
          </label>
        </div>

        <div ref={list} className="lib-list" role="tree" aria-label={L('Sons', 'Sounds')} aria-multiselectable="true" tabIndex={0}
          aria-activedescendant={sel ? `lib-${index.get(sel)}` : undefined}
          onKeyDown={onKey} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
          <div style={{ height: rows.length * ROW, position: 'relative' }}>
            {rows.slice(first, last).map((r, k) => {
              const i = first + k;
              const isSel = r.id === sel;
              const isPicked = picked.has(r.id);
              const style = { top: i * ROW, paddingLeft: 10 + r.depth * 18 };
              if (r.kind === 'folder') {
                return (
                  <div key={r.id} id={`lib-${i}`} role="treeitem" aria-expanded={r.open} aria-selected={isSel} aria-level={r.depth + 1}
                    className={`lib-row folder ${isSel ? 'sel' : ''}`} style={style}
                    onClick={() => { select(r.id); toggleFolder(r.id); }}>
                    <span className="caret" aria-hidden="true">{r.open ? '▾' : '▸'}</span>
                    <span className="name">{r.name}</span>
                    <span className="meta">{r.count.toLocaleString('fr-CA')}</span>
                  </div>
                );
              }
              const e = r.entry;
              const key = entryKey(e);
              const t = tags.get(key);
              const d = durations.get(key);
              return (
                <div key={r.id} id={`lib-${i}`} role="treeitem" aria-selected={isSel || isPicked} aria-level={r.depth + 1}
                  className={`lib-row file ${isSel ? 'sel' : ''} ${isPicked ? 'picked' : ''}`} style={style}
                  draggable onDragStart={(ev) => {
                    const list = isPicked || (isSel && nPicked) ? pickedEntries() : [e];
                    startLibraryDrag(ev.dataTransfer, list.map((x) => x.name), () => readFiles(list));
                  }} onDragEnd={endLibraryDrag}
                  onClick={(ev) => select(r.id, ev)} onDoubleClick={() => void play(e)}>
                  <span className="name">{e.name}</span>
                  {results && <span className="where">{placeById.get(e.place)?.name}/{folderOf(e.path)}</span>}
                  {t && <span className="tags">{t.map((n) => <span key={n} className="tag">{n}</span>)}</span>}
                  <span className="meta">{formatDuration(d)}</span>
                  <span className="meta ext">{formatOf(e.ext) === 'autre' ? e.ext : formatOf(e.ext)}</span>
                </div>
              );
            })}
          </div>
          {rows.length === 0 && places.length > 0 && (
            <p className="label lib-empty">{filtering ? 'Aucun son ne correspond.' : 'Aucun son dans ces dossiers.'}</p>
          )}
        </div>

        <div className="lib-preview">
          <canvas ref={canvas} className="lib-wave" aria-hidden="true"
            onClick={() => selEntry && (playing && preview?.key === selKey ? stop() : void play(selEntry))} />
          {selEntry ? (
            <div className="row lib-info">
              <div className="lib-what">
                <strong>{selEntry.name}</strong>
                <span className="label">
                  {[formatDuration(preview?.key === selKey ? preview.duration ?? durations.get(selKey!) : durations.get(selKey!)), formatOf(selEntry.ext) === 'autre' ? selEntry.ext : formatOf(selEntry.ext), size(selEntry.size)].filter(Boolean).join(' · ')}
                  {preview?.key === selKey && preview.error ? ` · ${preview.error}` : ''}
                </span>
              </div>
              <div className="row lib-actions">
                {playing && preview?.key === selKey
                  ? <button type="button" className="btn small" onClick={stop}>■ {L('arrêter', 'stop')}</button>
                  : <button type="button" className="btn small" onClick={() => void play(selEntry)}>▶ {L('écouter', 'play')}</button>}
                <span className="chips" role="group" aria-label="Collections">
                  {names.map((n, i) => (
                    <button key={i} type="button" className="chip tagchip" title={n} aria-label={n} aria-pressed={selTags.includes(i + 1)} onClick={() => toggleTag(i + 1)}>{i + 1}</button>
                  ))}
                </span>
                <button type="button" className="btn small primary" onClick={async () => {
                  try { onAddToKit(await readFiles(pickedEntries())); } catch (err) { setNote((err as Error).message); }
                }}>{nPicked > 1 ? `${nPicked} → kit` : '→ kit'}</button>
                <button type="button" className="btn small primary" title={L('Ouvrir ce son dans l’onglet synth', 'Open this sound in the synth tab')} onClick={async () => {
                  try { const [f] = await readFiles([selEntry]); if (f) onToSynth(f); } catch (err) { setNote((err as Error).message); }
                }}>→ synth</button>
              </div>
            </div>
          ) : <p className="label">{L('Choisis un son : flèches pour naviguer, espace pour écouter, glisse-le sur une touche du kit ou un slot.', 'Pick a sound: arrows to move, space to play, drag it onto a kit key or a slot.')}</p>}
          {note && <p className="msg error">{note}</p>}
        </div>
      </div>
    </section>
  );
}
