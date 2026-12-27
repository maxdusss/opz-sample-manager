import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Tape } from './Tape';
import { SUPPORT_URL } from './support';
import { L, getLang, locale, plural, setLang, subscribeLang } from '../i18n';
import { droppedFiles } from '../library/drag';
import {
  type Doc, FakeOpz, Opz, PLUGS, SLOTS, VirtualTransport, defaultFiles, dumps, loads, project as proj, utf8,
} from '../vendor/opz-core/index.ts';
import { type BatchStep, CANCELLED, type Change, type SentPacks, changeKey, planBatch, pushBatch } from '../live/batch';

/** Empreintes des sons envoyés (chemin → crc32), gardées dans ce navigateur : un son du même nom et du même
 *  contenu est réutilisé au lieu d'être renvoyé. */
const SENT_KEY = 'samplez-sent-packs';
/** Glisser un son de la réserve sur un slot. */
const RESERVE_DRAG = 'application/x-samplez-plug';
const loadSent = (): SentPacks => { try { return new Map(JSON.parse(localStorage.getItem(SENT_KEY) ?? '[]')); } catch { return new Map(); } };
const saveSent = (m: SentPacks) => { try { localStorage.setItem(SENT_KEY, JSON.stringify([...m])); } catch { /* plein */ } };
import { WebMidiTransport } from '../live/webmidi';
import { PART_SIZE, ProgressTransport, estimateSeconds } from '../live/progress';
import { prepareDrum, prepareSynth } from './audio';
import { IdbBackupStore } from './backups';
import { KIND_LABEL, type SlotView, TRACKS, counts, reserve, slotGrid } from './model';
import { KitBuilder, type KitTarget } from './KitBuilder';
import { BackupPanel } from './BackupPanel';
import { Library } from './Library';
import { Sampler } from './Sampler';
import { Synth } from './Synth';
import { Screen } from './Screen';
import { stopAllAudio } from './stopAudio';
import { SetsPanel } from './SetsPanel';
import { listSets, savePack } from './store';
import { oursInSets } from '../live/sets';
import { SharedPort } from '../live/screen';

type Conn = 'off' | 'connecting' | 'live' | 'demo';

const stepText = (s: BatchStep) => s.phase === 'backup' ? L('backup des réglages', 'backing up the settings')
  : s.phase === 'send' ? `${L('envoi', 'sending')} ${s.index} / ${s.total} : ${s.name}`
    : s.phase === 'slots' ? L('écriture de la carte des slots', 'writing the slot map') : s.phase === 'verify' ? L('relecture et vérification', 'reading back and checking')
      : s.phase === 'cleanup' ? L('nettoyage', 'cleaning up') : L('terminé', 'done');

interface Pending { change: Change; label: string; warnings: string[] }

interface Ask { summary: string; warnings: string[]; notes: string[]; resolve: (ok: boolean) => void }

export function App() {
  const lang = useSyncExternalStore(subscribeLang, getLang);
  const [conn, setConn] = useState<Conn>('off');
  const [tab, setTab] = useState<'appareil' | 'écran' | 'kits' | 'sampler' | 'synth' | 'bibliothèque' | 'tape'>('appareil');
  const [kitSlice, setKitSlice] = useState<{ name: string; x: Int16Array; nonce: number } | null>(null);
  const [samplerIn, setSamplerIn] = useState<{ name: string; x: Float32Array; nonce: number } | null>(null);
  const [synthIn, setSynthIn] = useState<{ name: string; x: Int16Array; nonce: number } | null>(null);
  const [synthFile, setSynthFile] = useState<{ file: File; nonce: number } | null>(null);
  const [browser, setBrowser] = useState(() => localStorage.getItem('samplez-browser') === '1');
  const [incoming, setIncoming] = useState<{ files: File[]; nonce: number } | null>(null);
  useEffect(() => { localStorage.setItem('samplez-browser', browser ? '1' : '0'); }, [browser]);
  useEffect(() => { stopAllAudio(); }, [tab]);
  const [synthX2, setSynthX2] = useState(false);
  const [showBackup, setShowBackup] = useState(false);
  const [showSets, setShowSets] = useState(false);
  const [plugs, setPlugs] = useState<Doc | null>(null);
  const [slots, setSlots] = useState<Doc | null>(null);
  const [track, setTrack] = useState(0);
  const [sel, setSel] = useState(1);
  const [busy, setBusy] = useState<string | null>(null);
  const [pending, setPending] = useState<Map<string, Pending>>(new Map());
  const [pushStep, setPushStep] = useState<BatchStep | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string; undo?: string } | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [lastBackup, setLastBackup] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const [progress, setProgress] = useState<{ sent: number; total: number; started: number } | null>(null);
  const counter = useRef<ProgressTransport | null>(null);
  const opz = useRef<Opz | null>(null);
  const midi = useRef<WebMidiTransport | null>(null);
  /** Le port MIDI partagé entre le service de fichiers et l'écran. */
  const port = useRef<SharedPort | null>(null);
  const demoClock = useRef<(() => number) | undefined>(undefined);
  const store = useMemo(() => new IdbBackupStore(), []);
  const fileInput = useRef<HTMLInputElement>(null);

  const addLog = useCallback((l: string) => setLog((x) => [...x.slice(-300), l]), []);

  const refresh = useCallback(async () => {
    if (!opz.current) return;
    const [p, s] = await opz.current.readSettings();
    setPlugs(loads(p));
    setSlots(loads(s));
  }, []);

  const start = async (demo: boolean) => {
    setConn('connecting');
    setMessage(null);
    try {
      let transport;
      let clock: (() => number) | undefined;
      if (demo) {
        const fake = new FakeOpz(demoFiles());
        (window as unknown as { samplezDemo?: FakeOpz }).samplezDemo = fake; // pour essayer l'écran depuis la console
        const vt = new VirtualTransport(fake);
        transport = vt;
        clock = vt.clock;
      } else {
        midi.current = await WebMidiTransport.connect();
        transport = midi.current;
      }
      demoClock.current = clock ? () => clock() * 1000 : undefined;
      port.current = new SharedPort(transport); // pause et reprise à l’heure réelle, même en démo
      counter.current = new ProgressTransport(port.current.files);
      opz.current = new Opz(counter.current, { log: addLog, backups: store, confirm: () => true, ...(clock ? { clock } : {}) });
      await refresh();
      setConn(demo ? 'demo' : 'live');
      const lb = await store.latest().catch(() => null);
      if (lb) setLastBackup(lb.at);
    } catch (e) {
      setConn('off');
      setMessage({ kind: 'error', text: (e as Error).message });
    }
  };

  const stop = () => {
    port.current?.detach();
    port.current = null;
    midi.current?.close();
    midi.current = null;
    opz.current = null;
    setConn('off');
    setPlugs(null);
    setSlots(null);
  };

  const grid: SlotView[] = plugs && slots ? slotGrid(plugs, slots, track) : [];
  const current = grid.find((s) => s.slot === sel) ?? null;
  const isDrumTrack = track < 4;

  const confirmWith = (notes: string[]) => (summary: string, warnings: string[]) =>
    new Promise<boolean>((resolve) => setAsk({ summary, warnings, notes, resolve }));

  const send = async (files: File[], slot: number) => {
    if (!opz.current || busy || !files.length) return;
    const target = grid.find((s) => s.slot === slot);
    if (target?.locked) { setMessage({ kind: 'error', text: `${L('Ce slot est verrouillé', 'This slot is locked')} (${KIND_LABEL[target.kind]}).` }); return; }
    setBusy(L('préparation du son', 'preparing the sound'));
    try {
      const prepared = isDrumTrack ? await prepareDrum(files) : await prepareSynth(files[0]!, { x2: synthX2 });
      setBusy(null);
      await sendPrepared(prepared, track, slot);
    } catch (e) {
      setBusy(null);
      setMessage({ kind: 'error', text: (e as Error).message });
    }
  };

  // -- modifications en attente : rien n'est écrit avant « push to OP-Z » ----------------------------------------

  const stage = (change: Change, label: string) => {
    if (!plugs || !slots) return false;
    const key = changeKey(change);
    const others = [...pending.values()].filter((p) => changeKey(p.change) !== key).map((p) => p.change);
    const item = planBatch(plugs, slots, [...others, change], loadSent()).items.find((i) => changeKey(i.change) === key);
    if (item?.errors.length) { setMessage({ kind: 'error', text: `${label} : ${item.errors.join(' ; ')}` }); return false; }
    setPending((m) => new Map(m).set(key, { change, label, warnings: item?.warnings ?? [] }));
    return true;
  };

  const sendPrepared = async (prepared: { data: Uint8Array; name: string; notes: string[] }, track: number, slot: number) => {
    if (!plugs || !slots) return;
    const target = slotGrid(plugs, slots, track).find((s) => s.slot === slot);
    if (target?.locked) { setMessage({ kind: 'error', text: `${L('Ce slot est verrouillé', 'This slot is locked')} (${KIND_LABEL[target.kind]}).` }); return; }
    setTab('appareil');
    setTrack(track);
    setSel(slot);
    if (stage({ kind: 'put', track, slot, data: prepared.data, name: prepared.name, notes: prepared.notes }, `« ${prepared.name} »`)) {
      setMessage({ kind: 'ok', text: L(`« ${prepared.name} » → ${TRACKS[track]!.label} ${slot} : en attente. Rien n’est écrit avant « push to OP-Z ».`, `“${prepared.name}” → ${TRACKS[track]!.label} ${slot}: pending. Nothing is written before “push to OP-Z”.`) });
    }
  };

  const kitTargets = (t: number): KitTarget[] => (plugs && slots ? slotGrid(plugs, slots, t) : [])
    .filter((s) => s.kind !== 'custom')
    .map((s) => ({ track: t, slot: s.slot, label: s.kind === 'empty' ? L('vide', 'empty') : `${L('remplacer', 'replace')} ${s.name}` }));

  const remove = (s: SlotView) => {
    if (s.kind === 'empty' || s.locked) return;
    if (stage({ kind: 'clear', track, slot: s.slot }, `${TRACKS[track]!.label} ${s.slot}`)) setMessage(null);
  };

  const fromReserve = (plugId: number, name: string, slot: number) => {
    if (!plugs || !slots) return;
    const target = slotGrid(plugs, slots, track).find((s) => s.slot === slot);
    if (target?.locked) { setMessage({ kind: 'error', text: `${L('Ce slot est verrouillé', 'This slot is locked')} (${KIND_LABEL[target.kind]}).` }); return; }
    setSel(slot);
    if (stage({ kind: 'assign', track, slot, plugId, name }, `« ${name} »`)) {
      setMessage({ kind: 'ok', text: L(`« ${name} » → ${TRACKS[track]!.label} ${slot} : en attente, rien à envoyer. Il sera remis au prochain « push to OP-Z ».`, `“${name}” → ${TRACKS[track]!.label} ${slot}: pending, nothing to send. It goes back in on the next “push to OP-Z”.`) });
    }
  };

  /** Les modifications d'un set : elles remplacent celles en attente. Une modification refusée est signalée. */
  const loadChanges = (changes: Change[], label: string) => {
    if (!plugs || !slots) return;
    const plan = planBatch(plugs, slots, changes, loadSent());
    const next = new Map<string, Pending>();
    const refused: string[] = [];
    for (const i of plan.items) {
      if (i.change.track < 0) continue;
      if (i.errors.length) { refused.push(`${TRACKS[i.change.track]!.label} ${i.change.slot} : ${i.errors.join(' ; ')}`); continue; }
      next.set(changeKey(i.change), { change: i.change, label: i.name ?? label, warnings: i.warnings });
    }
    setPending(next);
    setTab('appareil');
    setMessage(refused.length
      ? { kind: 'error', text: L(`Set « ${label} » : ${next.size} modification${next.size > 1 ? 's' : ''} en attente. Laissé${refused.length > 1 ? 's' : ''} tel${refused.length > 1 ? 's' : ''} quel${refused.length > 1 ? 's' : ''} : ${refused.join(' · ')}.`, `Set “${label}”: ${plural(next.size, 'change', 'change')} pending. Left as they are: ${refused.join(' · ')}.`) }
      : { kind: 'ok', text: L(`Set « ${label} » : ${next.size} modification${next.size > 1 ? 's' : ''} en attente. Vérifie, puis « push to OP-Z ».`, `Set “${label}”: ${plural(next.size, 'change', 'change')} pending. Check, then “push to OP-Z”.`) });
  };

  const unstage = (key: string) => setPending((m) => { const n = new Map(m); n.delete(key); return n; });

  const push = async () => {
    if (!opz.current || busy || !pending.size) return;
    setMessage(null);
    setBusy('push');
    const changes = [...pending.values()].map((p) => p.change);
    const sentPacks = loadSent();
    let totalParts = 0;
    const started = performance.now();
    let sent = 0;
    try {
      const keep = oursInSets(await listSets().catch(() => []));
      const r = await pushBatch(opz.current, changes, {
        sent: sentPacks,
        keep,
        onLanded: (path, crc, data) => { void savePack({ path, crc, data }).catch(() => {}); },
        confirm: (plan) => {
          const puts = plan.items.filter((i) => i.plan);
          const reused = plan.items.filter((i) => i.reuse !== undefined && !i.errors.length);
          totalParts = puts.reduce((n, i) => n + Math.ceil((i.change as Extract<Change, { kind: 'put' }>).data.length / PART_SIZE), 0);
          const clears = plan.items.filter((i) => i.change.kind === 'clear' && !i.errors.length && i.before);
          const bytes = puts.reduce((n, i) => n + (i.change as Extract<Change, { kind: 'put' }>).data.length, 0);
          const lines = [
            ...puts.map((i) => `${TRACKS[i.change.track]!.label} ${i.change.slot} ← ${i.name}${i.before ? L(' (remplace)', ' (replaces)') : ''}`),
            ...reused.map((i) => `${TRACKS[i.change.track]!.label} ${i.change.slot} ← ${i.name} (${i.change.kind === 'assign' ? L('depuis la réserve', 'from the reserve') : L('déjà sur l’OP-Z', 'already on the OP-Z')}, ${L('rien à envoyer', 'nothing to send')})`),
            ...clears.map((i) => `${TRACKS[i.change.track]!.label} ${i.change.slot} : ${L('vidé', 'cleared')}`),
            ...(bytes ? [L(`envoi estimé : environ ${estimateSeconds(bytes)} s (${Math.round(bytes / 1024)} Ko)`, `estimated send: about ${estimateSeconds(bytes)} s (${Math.round(bytes / 1024)} KB)`)] : []),
          ];
          const warn = [
            ...plan.items.filter((i) => i.errors.length && i.change.track >= 0).map((i) => `${L('ignoré', 'skipped')}, ${TRACKS[i.change.track]!.label} ${i.change.slot} : ${i.errors.join(' ; ')}`),
            ...plan.userLosses.map((id) => L(`⚠ le sample perso ${id} perd son slot : l’OP-Z l’effacera au prochain content mode`, `⚠ your sample ${id} loses its slot: the OP-Z will erase it at the next content mode`)),
            ...plan.items.flatMap((i) => i.warnings.filter((w) => /renommé|renamed/.test(w)).map((w) => `${TRACKS[i.change.track]!.label} ${i.change.slot} : ${w}`)),
          ];
          const n = puts.length + reused.length + clears.length;
          return confirmWith(lines)(L(`Push vers l’OP-Z : ${n} modification${n > 1 ? 's' : ''}`, `Push to the OP-Z: ${plural(n, 'change', 'change')}`), warn);
        },
        onStep: (st) => {
          setPushStep(st);
          if (!counter.current) return;
          if (st.phase === 'send') {
            if (sent === 0) setProgress({ sent: 0, total: Math.max(1, totalParts), started });
            counter.current.onPart = () => { sent += 1; if (sent % 10 === 0) setProgress({ sent, total: Math.max(1, totalParts), started }); };
          } else if (st.phase !== 'backup') {
            counter.current.onPart = null;
          }
        },
      });
      saveSent(sentPacks);
      if (r.backupId) setLastBackup(new Date().toISOString());
      setPending((m) => {
        const n = new Map(m);
        for (const k of r.applied) n.delete(k);
        return n;
      });
      await refresh();
      if (r.errors[0] === CANCELLED()) return;
      const failed = r.failed.map((f) => { const [t, sl] = f.key.split(':').map(Number); return `${TRACKS[t!]!.label} ${sl} : ${f.error}`; });
      if (r.ok) setMessage({ kind: 'ok', text: L(`Push terminé : ${r.applied.length} modification${r.applied.length > 1 ? 's' : ''} sur l’OP-Z, vérifiée${r.applied.length > 1 ? 's' : ''}. Aucun redémarrage nécessaire.`, `Push done: ${plural(r.applied.length, 'change', 'change')} on the OP-Z, checked. No restart needed.`) });
      else setMessage({ kind: 'error', text: [r.applied.length ? L(`${r.applied.length} appliquée${r.applied.length > 1 ? 's' : ''}.`, `${r.applied.length} applied.`) : '', ...failed.map((f) => L(`Restée en attente — ${f}.`, `Still pending — ${f}.`)), ...r.errors].filter(Boolean).join(' ') });
    } catch (e) {
      setMessage({ kind: 'error', text: L(`push interrompu : ${(e as Error).message}. Rien n’a changé dans les slots si l’erreur est arrivée avant leur écriture ; « relire » pour voir l’état.`, `push stopped: ${(e as Error).message}. The slots didn’t change if the error came before they were written; “reload” to see where things stand.`) });
      await refresh().catch(() => {});
    } finally {
      saveSent(sentPacks);
      if (counter.current) counter.current.onPart = null;
      setProgress(null);
      setPushStep(null);
      setBusy(null);
    }
  };

  useEffect(() => {
    if (!pending.size) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [pending.size]);

  const pendingAt = (t: number, sl: number) => pending.get(`${t}:${sl}`);

  const c = plugs ? counts(plugs) : null;

  return (
    <div className="page">
      <header className="top">
        <div className="wordmark">chumz</div>
        <nav aria-label="Sections" className="tabs">
          <button type="button" className="tab" aria-current={tab === 'appareil' ? 'page' : undefined} onClick={() => setTab('appareil')}>{L('appareil', 'device')}</button>
          <button type="button" className="tab" aria-current={tab === 'écran' ? 'page' : undefined} onClick={() => setTab('écran')}>{L('écran', 'screen')}</button>
          <button type="button" className="tab" aria-current={tab === 'kits' ? 'page' : undefined} onClick={() => setTab('kits')}>kits</button>
          <button type="button" className="tab" aria-current={tab === 'synth' ? 'page' : undefined} onClick={() => setTab('synth')}>synth</button>
          <button type="button" className="tab" aria-current={tab === 'bibliothèque' ? 'page' : undefined} onClick={() => setTab('bibliothèque')}>{L('bibliothèque', 'library')}</button>
          <button type="button" className="tab" aria-current={tab === 'sampler' ? 'page' : undefined} onClick={() => setTab('sampler')}>sampler</button>
          <button type="button" className="tab" aria-current={tab === 'tape' ? 'page' : undefined} onClick={() => setTab('tape')}>tape</button>
          {tab !== 'bibliothèque' && (
            <button type="button" className="chip browser-toggle" aria-pressed={browser} onClick={() => setBrowser((b) => !b)}
              title={L('Afficher la bibliothèque à gauche', 'Show the library on the left')}>{L('navigateur', 'browser')}</button>
          )}
        </nav>
        <div className="status">
          <button type="button" className="btn" onClick={() => setShowSets(true)}>sets</button>
          <button type="button" className="btn" onClick={() => setShowBackup(true)}>backup</button>
          <span className={`dot ${conn === 'live' || conn === 'demo' ? 'on' : ''}`} aria-hidden="true" />
          <span>{conn === 'live' ? L('OP-Z connecté · direct USB', 'OP-Z connected · direct USB') : conn === 'demo' ? L('mode démo (OP-Z simulé)', 'demo mode (simulated OP-Z)') : conn === 'connecting' ? L('connexion…', 'connecting…') : L('non connecté', 'not connected')}</span>
          {conn === 'off' || conn === 'connecting'
            ? <>
              <button type="button" className="btn primary" disabled={conn === 'connecting'} onClick={() => start(false)}>{L('connecter', 'connect')}</button>
              <button type="button" className="btn" disabled={conn === 'connecting'} onClick={() => start(true)}>{L('démo', 'demo')}</button>
            </>
            : <button type="button" className="btn" onClick={stop}>{L('déconnecter', 'disconnect')}</button>}
          {SUPPORT_URL && <a className="support-link" href={SUPPORT_URL} target="_blank" rel="noopener noreferrer"
            title={L('Soutenir chumz', 'Support chumz')}>☕ {L('soutenir sur Ko-fi', 'support on Ko-fi')}</a>}
          <span className="lang-switch" role="group" aria-label={L('Langue', 'Language')}>
            <button type="button" className={`chip ${lang === 'fr' ? 'on' : ''}`} aria-pressed={lang === 'fr'} onClick={() => setLang('fr')} lang="fr">FR</button>
            <button type="button" className={`chip ${lang === 'en' ? 'on' : ''}`} aria-pressed={lang === 'en'} onClick={() => setLang('en')} lang="en">EN</button>
          </span>
        </div>
      </header>

      <div className={`workspace ${tab === 'bibliothèque' ? 'lib-full' : browser ? 'lib-side' : 'lib-hidden'}`}>
      <div className="lib-pane">
        <Library mode={tab === 'bibliothèque' ? 'full' : 'side'}
          onAddToKit={(files) => { setIncoming({ files, nonce: Date.now() }); setTab('kits'); }}
          onToSynth={(file) => { setSynthFile({ file, nonce: Date.now() }); setTab('synth'); }} />
      </div>
      <div className="content">
      {(
        <div className="layout" hidden={tab !== 'kits'}>
          <KitBuilder connected={!!plugs && !!slots} busy={!!busy} targets={kitTargets} incoming={incoming} incomingSlice={kitSlice}
            onSend={(data, name, notes, t, slot) => void sendPrepared({ data, name, notes }, t, slot)} />
        </div>
      )}

      {(
        <div className="layout" hidden={tab !== 'sampler'}>
          <Sampler incoming={samplerIn}
            onToKit={(name, x) => { setKitSlice({ name, x, nonce: Date.now() }); setTab('kits'); }}
            onToSynth={(name, x) => { setSynthIn({ name, x, nonce: Date.now() }); setTab('synth'); }} />
        </div>
      )}
      <div className="layout" hidden={tab !== 'tape'}>
        <Tape active={tab === 'tape'}
          onToSampler={(name, x) => { setSamplerIn({ name, x, nonce: Date.now() }); setTab('sampler'); }}
          onToKit={(name, x) => { setKitSlice({ name, x, nonce: Date.now() }); setTab('kits'); }}
          onToSynth={(name, x) => { setSynthIn({ name, x, nonce: Date.now() }); setTab('synth'); }} />
      </div>
      {tab === 'écran' && (
        <div className="layout">
          <Screen active={tab === 'écran'} port={conn === 'live' || conn === 'demo' ? port.current : null} plugs={plugs}
            demo={conn === 'demo'} clockMs={demoClock.current} />
        </div>
      )}
      {(
        <div className="layout" hidden={tab !== 'synth'}>
          <Synth active={tab === 'synth'} connected={!!plugs && !!slots} busy={!!busy} incoming={synthIn} incomingFile={synthFile}
            targets={(t) => (plugs && slots ? slotGrid(plugs, slots, t) : []).filter((s) => s.kind !== 'custom')
              .map((s) => ({ track: t, slot: s.slot, label: s.kind === 'empty' ? L('vide', 'empty') : `${L('remplacer', 'replace')} ${s.name}` }))}
            onStage={(p, t, slot) => void sendPrepared(p, t, slot)} />
        </div>
      )}

      {tab === 'appareil' && conn === 'off' && (
        <section className="intro">
          <h1>{L('appareil', 'device')}</h1>
          {lang === 'en'
            ? <p>Plug the OP-Z in over USB, <strong>in normal mode</strong> (not content mode), then click <strong>connect</strong>. Chrome will ask for access to MIDI devices.</p>
            : <p>Branche l’OP-Z en USB, <strong>en mode normal</strong> (pas en content mode), puis clique sur <strong>connecter</strong>. Chrome te demandera l’accès aux appareils MIDI.</p>}
          <p className="muted">{L('Ferme d’abord l’app OP-Z de TE et zoon : deux outils connectés en même temps se marchent dessus.', 'Close TE’s OP-Z app and zoon first: two tools connected at once trip over each other.')}</p>
          {message && <p className={`msg ${message.kind}`}>{message.text}</p>}
        </section>
      )}

      {tab === 'appareil' && plugs && slots && (
        <div className="layout">
          <main className="main appareil">
            <section className="band" aria-label={L('État', 'Status')}>
              <div>
                <div className="label">{L('dernier backup', 'last backup')}</div>
                <div className="big">{lastBackup ? new Date(lastBackup).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : L('aucun', 'none')}</div>
              </div>
              <div className="meter">
                <div className="label row"><span>{L('plugs sur l’appareil', 'plugs on the device')}</span><span>{c!.plugs} / 200</span></div>
                <div className="bar"><div style={{ width: `${Math.min(100, (c!.plugs / 200) * 100)}%` }} /></div>
                <div className="label">{L(`${c!.user} samples perso · ${c!.ours} envoyés ici`, `${c!.user} of your samples · ${c!.ours} sent from here`)}</div>
              </div>
              <button type="button" className="btn" disabled={!!busy} onClick={() => refresh()}>{L('relire', 'reload')}</button>
            </section>

            <section aria-labelledby="slots-title" className="stack">
              <h1 id="slots-title">slots</h1>
              <div className="groups">
                {(['drums', 'synths'] as const).map((g) => (
                  <div key={g} className="group">
                    <span className="label">{g}</span>
                    <div className="pills">
                      {TRACKS.filter((t) => t.group === g).map((t) => (
                        <button key={t.index} type="button" aria-pressed={t.index === track}
                          className={`pill ${t.index === track ? 'on' : ''}`} onClick={() => { setTrack(t.index); setSel(1); }}>{t.label}</button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid">
                {grid.map((s) => { const pend = pendingAt(track, s.slot); return (
                  <button key={s.slot} type="button"
                    className={`card k-${s.kind} ${s.slot === sel ? 'sel' : ''} ${dragOver === s.slot ? 'over' : ''} ${pend ? 'pending' : ''}`}
                    aria-label={`slot ${s.slot}, ${KIND_LABEL[s.kind]}, ${s.name}${pend ? `, ${L('en attente', 'pending')} : ${pend.change.kind === 'clear' ? L('vider', 'clear') : pend.change.name}` : ''}`}
                    onClick={() => setSel(s.slot)}
                    onDragOver={(e) => { if (!s.locked) { e.preventDefault(); setDragOver(s.slot); } }}
                    onDragLeave={() => setDragOver(null)}
                    onDrop={async (e) => {
                      e.preventDefault();
                      setDragOver(null);
                      const r = e.dataTransfer.getData(RESERVE_DRAG);
                      if (r) { const it = JSON.parse(r) as { plugId: number; name: string }; fromReserve(it.plugId, it.name, s.slot); return; }
                      void send(await droppedFiles(e.dataTransfer), s.slot);
                    }}>
                    <span className="card-top"><span>{s.slot}</span>{s.locked && <Lock />}</span>
                    <span className="card-bottom">
                      {pend ? <>
                        <span className="kind">{L('en attente', 'pending')}</span>
                        <span className="name" title={pend.change.kind === 'clear' ? L('vider', 'clear') : pend.change.name}>{pend.change.kind === 'clear' ? L('à vider', 'to clear') : `← ${pend.change.name}`}</span>
                        <span className="was" title={s.name}>{s.kind === 'empty' ? L('vide', 'empty') : s.name}</span>
                      </> : <>
                        <span className="kind">{KIND_LABEL[s.kind]}</span>
                        <span className="name" title={s.name}>{s.name}</span>
                      </>}
                    </span>
                  </button>
                ); })}
              </div>
              <div className="legend">
                <span><i className="sw k-user" />{L('perso', 'yours')}</span><span><i className="sw k-ours" />{L('envoyé ici', 'sent from here')}</span>
                <span><i className="sw k-te" />{L('usine / moteur TE', 'factory / TE engine')}</span><span><i className="sw k-custom" />{L('moteur tiers, verrouillé', 'third-party engine, locked')}</span>
                <span><i className="sw k-empty" />{L('vide', 'empty')}</span><span><i className="sw pending" />{L('en attente du push', 'waiting for the push')}</span>
              </div>
            </section>

            <section aria-labelledby="reserve-title" className="stack reserve">
              {(() => {
                const group = TRACKS[track]!.group;
                const waiting = new Set([...pending.values()].flatMap((p) => (p.change.kind === 'assign' ? [p.change.plugId] : [])));
                const items = reserve(plugs, slots).filter((r) => r.group === group);
                const cur = grid.find((g) => g.slot === sel);
                return <>
                  <div className="row wrap">
                    <h2 id="reserve-title">{L('réserve', 'reserve')}</h2>
                    <span className="label">
                      {items.length
                        ? L(`${items.length} son${items.length > 1 ? 's' : ''} ${group === 'drums' ? 'de kit' : 'synth'} installé${items.length > 1 ? 's' : ''} sur l’OP-Z, dans aucun slot. Clique pour le mettre dans le slot ${sel}, ou glisse-le sur un slot.`,
                          `${items.length} ${group === 'drums' ? 'kit' : 'synth'} sound${items.length > 1 ? 's' : ''} installed on the OP-Z, in no slot. Click one to put it in slot ${sel}, or drag it onto a slot.`)
                        : L(`Aucun son ${group === 'drums' ? 'de kit' : 'synth'} hors slot : tout ce qui est installé est dans un slot.`, `No ${group === 'drums' ? 'kit' : 'synth'} sound outside the slots: everything installed is in a slot.`)}
                    </span>
                  </div>
                  {items.length > 0 && (
                    <ul className="reserve-list">
                      {items.map((r) => (
                        <li key={r.plugId}>
                          <button type="button" className={`reserve-item k-${r.kind} ${waiting.has(r.plugId) ? 'pending' : ''}`}
                            draggable disabled={!!busy || !!cur?.locked}
                            onDragStart={(e) => { e.dataTransfer.setData(RESERVE_DRAG, JSON.stringify({ plugId: r.plugId, name: r.name })); e.dataTransfer.effectAllowed = 'copy'; }}
                            onClick={() => fromReserve(r.plugId, r.name, sel)}
                            title={r.samples}
                            aria-label={`${r.name}, ${KIND_LABEL[r.kind]} : ${L('mettre dans', 'put in')} ${TRACKS[track]!.label} ${sel}`}>
                            <span className="kind">{KIND_LABEL[r.kind]}{waiting.has(r.plugId) ? ` · ${L('en attente', 'pending')}` : ''}</span>
                            <span className="name">{r.name}</span>
                            <span className="go">→ slot {sel}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {items.some((r) => r.kind === 'user') && (
                    <p className="label">{L('⚠ Un sample perso hors slot est effacé par l’OP-Z au prochain content mode. Remets-le dans un slot pour le garder.', '⚠ One of your samples outside the slots is erased by the OP-Z at the next content mode. Put it back in a slot to keep it.')}</p>
                  )}
                </>;
              })()}
            </section>

            {current && (
              <section className="detail" aria-labelledby="detail-title">
                <div className="detail-main">
                  <div className="label">{TRACKS[track]!.label} {current.slot} · {KIND_LABEL[current.kind]}{current.plugId ? ` · plug ${current.plugId}` : ''}</div>
                  <h2 id="detail-title">{current.name}</h2>
                  {current.samples && <p className="muted mono">{current.samples}</p>}
                  {pendingAt(track, current.slot) && (() => { const pd = pendingAt(track, current.slot)!; return (
                    <div className="pending-box">
                      {lang === 'en'
                        ? <p><strong>Pending:</strong> {pd.change.kind === 'clear' ? 'this slot will be cleared' : `“${pd.change.name}” ${pd.change.kind === 'assign' ? 'comes back from the reserve into' : 'will replace'} this slot`} at the next push.</p>
                        : <p><strong>En attente :</strong> {pd.change.kind === 'clear' ? 'ce slot sera vidé' : `« ${pd.change.name} » ${pd.change.kind === 'assign' ? 'revient de la réserve dans' : 'remplacera'} ce slot`} au prochain push.</p>}
                      {pd.warnings.filter((w) => !/^(mise à jour|updating)/.test(w)).map((w) => <p key={w} className="label">{w}</p>)}
                      <button type="button" className="btn small" disabled={!!busy} onClick={() => unstage(changeKey(pd.change))}>{L('retirer de la liste', 'remove from the list')}</button>
                    </div>
                  ); })()}
                  {current.kind === 'user' && <p>{L('Un de tes samples perso. Le remplacer ou le supprimer vide son slot : l’OP-Z effacera le fichier au prochain content mode, et il ne peut pas être relu par USB. Garde une copie si tu y tiens.', 'One of your own samples. Replacing or deleting it empties its slot: the OP-Z will erase the file at the next content mode, and it can’t be read back over USB. Keep a copy if it matters to you.')}</p>}
                  {current.kind === 'custom' && <p>{L('Un moteur tiers (zoon). Verrouillé : il se gère depuis zoon.', 'A third-party engine (zoon). Locked: it’s managed from zoon.')}</p>}
                  {(current.kind === 'te' || current.kind === 'factory') && <p>{L('Son d’usine. Le remplacer ou vider le slot ne l’efface pas : il reste installé sur l’OP-Z.', 'A factory sound. Replacing it or clearing the slot doesn’t erase it: it stays installed on the OP-Z.')}</p>}
                  {!current.locked && (
                    <div
                      className={`drop ${dragOver === -1 ? 'over' : ''}`}
                      onDragOver={(e) => { e.preventDefault(); setDragOver(-1); }}
                      onDragLeave={() => setDragOver(null)}
                      onDrop={async (e) => { e.preventDefault(); setDragOver(null); void send(await droppedFiles(e.dataTransfer), current.slot); }}>
                      {current.kind !== 'empty' && <p className="label">{L(`Remplacer « ${current.name} » :`, `Replace “${current.name}”:`)}</p>}
                      {lang === 'en'
                        ? <p><strong>Drop {isDrumTrack ? 'one or more sounds (one per key, 24 at most, 12 s in all)' : `a sound (${synthX2 ? '12' : '6'} s at most)`}</strong>, or a ready-made OP-1 .aif.</p>
                        : <p><strong>Glisse {isDrumTrack ? 'un ou plusieurs sons (un par touche, 24 au plus, 12 s en tout)' : `un son (${synthX2 ? '12' : '6'} s au plus)`}</strong>, ou un .aif OP-1 tout prêt.</p>}
                      {!isDrumTrack && (
                        <label className="check"><input type="checkbox" checked={synthX2} onChange={(e) => setSynthX2(e.target.checked)} /> {L('vitesse ×2 : jusqu’à 12 s, l’OP-Z le rejoue une octave plus bas, grain lo-fi', 'speed ×2: up to 12 s, the OP-Z plays it back an octave lower, lo-fi grain')}</label>
                      )}
                      <button type="button" className="btn primary" disabled={!!busy} onClick={() => fileInput.current?.click()}>{L('choisir des fichiers', 'choose files')}</button>
                      <input ref={fileInput} type="file" hidden multiple={isDrumTrack} accept="audio/*,.aif,.aiff,.wav,.mp3,.flac"
                        onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; void send(f, current.slot); }} />
                    </div>
                  )}
                </div>
                <div className="detail-side">
                  {!current.locked && current.kind !== 'empty' && (
                    <button type="button" className="btn dashed" disabled={!!busy || pendingAt(track, current.slot)?.change.kind === 'clear'} onClick={() => remove(current)}>
                      {current.kind === 'user' ? L('supprimer', 'delete') : current.kind === 'ours' ? L('retirer', 'remove') : L('vider le slot', 'clear the slot')}
                    </button>
                  )}
                </div>
              </section>
            )}

            {message && (
              <div className={`msg ${message.kind}`} role="status">
                <span>{message.text}</span>
              </div>
            )}

            <details className="log">
              <summary>{L('journal', 'log')} ({log.length})</summary>
              <pre>{log.join('\n')}</pre>
            </details>
          </main>
        </div>
      )}
      </div>
      </div>

      {(pending.size > 0 || pushStep) && (
        <div className="pushbar" role="region" aria-label={L('Modifications en attente', 'Pending changes')}>
          <div className="pushbar-in">
            <div className="pushbar-what">
              <strong>{L(`${pending.size} modification${pending.size > 1 ? 's' : ''} en attente`, `${plural(pending.size, 'change', 'change')} pending`)}</strong>
              <span className="label">
                {pushStep ? stepText(pushStep) : (() => {
                  const bytes = [...pending.values()].reduce((n, p) => n + (p.change.kind === 'put' ? p.change.data.length : 0), 0);
                  return `${[...pending.values()].map((p) => `${TRACKS[p.change.track]!.label} ${p.change.slot}`).join(', ')}${bytes ? ` · ${L('envoi d’environ', 'sending takes about')} ${estimateSeconds(bytes)} s` : ''}`;
                })()}
              </span>
              {progress && (
                <div className="progress" aria-live="polite">
                  <div className="bar"><div style={{ width: `${Math.min(100, (progress.sent / progress.total) * 100)}%` }} /></div>
                  <div className="label row"><span>{Math.min(100, Math.round((progress.sent / progress.total) * 100))} %</span><span>{eta(progress)}</span></div>
                </div>
              )}
              {busy === 'push' && <span className="label">{L('L’OP-Z affiche des lignes bleues pendant l’envoi. Ne le débranche pas et ne ferme pas cet onglet.', 'The OP-Z shows blue lines while sending. Don’t unplug it and don’t close this tab.')}</span>}
            </div>
            <div className="row">
              <button type="button" className="btn dashed" disabled={!!busy} onClick={() => setPending(new Map())}>{L('tout annuler', 'cancel all')}</button>
              <button type="button" className="btn primary" disabled={!!busy || !plugs} onClick={push}>push to OP-Z</button>
            </div>
          </div>
        </div>
      )}

      {showSets && (
        <SetsPanel plugs={plugs} slots={slots} sent={loadSent} pendingCount={pending.size} busy={!!busy}
          onClose={() => setShowSets(false)} onLoad={loadChanges} />
      )}

      {showBackup && (
        <BackupPanel opz={plugs ? opz.current : null} busy={!!busy} setBusy={setBusy} onClose={() => setShowBackup(false)}
          onChanged={refresh} onResend={(p, t, slot) => void sendPrepared(p, t, slot)} />
      )}

      {ask && (
        <div className="modal" role="dialog" aria-modal="true" aria-labelledby="ask-title">
          <div className="sheet">
            <h2 id="ask-title">{L('confirmer', 'confirm')}</h2>
            <p>{ask.summary}</p>
            {ask.notes.length > 0 && <ul>{ask.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
            {ask.warnings.length > 0 && <ul className="warn">{ask.warnings.map((n) => <li key={n}>{n}</li>)}</ul>}
            <p className="muted">{L('Un backup des réglages vient d’être pris. Rien n’est écrit avant ton accord.', 'The settings were just backed up. Nothing is written until you agree.')}</p>
            <div className="row">
              <button type="button" className="btn" onClick={() => { ask.resolve(false); setAsk(null); }}>{L('annuler', 'cancel')}</button>
              <button type="button" className="btn primary" onClick={() => { ask.resolve(true); setAsk(null); }}>{L('écrire sur l’OP-Z', 'write to the OP-Z')}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function eta(p: { sent: number; total: number; started: number }) {
  const elapsed = (performance.now() - p.started) / 1000;
  if (p.sent < 20) return L('calcul…', 'estimating…');
  const left = Math.max(0, Math.round((elapsed / p.sent) * (p.total - p.sent)));
  return left > 0 ? L(`environ ${left} s restantes`, `about ${left} s left`) : L('enregistrement…', 'saving…');
}

function Lock() {
  return (
    <svg aria-hidden="true" width="16" height="18" viewBox="0 0 16 18" fill="none" stroke="currentColor" strokeWidth="1.6">
      <rect x="2" y="8" width="12" height="9" /><path d="M5 8V5a3 3 0 0 1 6 0v3" />
    </svg>
  );
}

/** OP-Z simulé pour la démo : la disposition de l'OP-Z de Max, en abrégé. */
function demoFiles() {
  const f = defaultFiles();
  const plugs = loads(f.get(PLUGS)!);
  const slots = loads(f.get(SLOTS)!);
  const user = (path: string, id: number, track: number, slot: number) => {
    plugs.plugs.push({ engine: 'engines/sampleplayergain.engine', flags: 2, id, samples: path, version: 1 });
    f.set(path, utf8('FORM-user'));
    slots.tracks.find((t: Doc) => t.index === track)?.packs.push({ id, slot })
      ?? slots.tracks.push({ index: track, packs: [{ id, slot }] });
  };
  user('samplepacks/user/kick_modular.aif', 1645084134, 0, 6);
  user('samplepacks/user/kicks.aif', 2193839079, 0, 7);
  plugs.engines.push({ memoryslot: 70, path: 'engines/otoh.engine', version: 16 });
  if (!plugs.engines.some((e: Doc) => e.path === 'engines/synthsampler.engine')) {
    plugs.engines.push({ memoryslot: 11, path: 'engines/synthsampler.engine', version: 1 }); // présent sur un vrai OP-Z
  }
  plugs.plugs.push({ engine: 'engines/otoh.engine', flags: 1, id: 62909, samples: '', version: 16 });
  slots.tracks[0].packs.push({ id: 62909, slot: 8 });
  // deux moteurs d'opz-synths, pour voir les noms de leurs molettes à l'écran
  plugs.engines.push({ memoryslot: 240, path: 'engines/mini.engine', version: 2 }, { memoryslot: 239, path: 'engines/droit.engine', version: 1 });
  plugs.plugs.push({ engine: 'engines/mini.engine', flags: 4, id: 62879, samples: '', version: 1 },
    { engine: 'engines/droit.engine', flags: 0, id: 62878, samples: '', version: 1 });
  slots.tracks.find((t: Doc) => t.index === 4)?.packs.push({ id: 62879, slot: 9 });
  slots.tracks.find((t: Doc) => t.index === 7)?.packs.push({ id: 62878, slot: 9 });
  slots.tracks.sort((a: Doc, b: Doc) => a.index - b.index);
  f.set(PLUGS, utf8(dumps(plugs)));
  f.set(SLOTS, utf8(dumps(slots)));
  f.set(proj.projectPath(9), demoProject().toBytes());
  return f;
}

/** Le projet 9 de la démo : un pattern 3 avec un beat, une basse et une mélodie, pour l'écran. */
function demoProject() {
  const p = new proj.Project();
  const pat = 2, U = proj.STEP_UNITS;
  proj.writeRhythm(p, pat, 0, proj.euclid(4, 16), 53, 110);
  proj.writeRhythm(p, pat, 1, proj.euclid(2, 16, 4), 53, 100);
  for (let s = 0; s < 16; s += 2) p.setNotes(pat, 2, s, [{ note: 58, velocity: s % 4 ? 60 : 90, duration: U / 2 }]);
  const bass = [[0, 36, 2], [3, 36, 1], [6, 39, 2], [10, 43, 1], [12, 41, 3]] as const;
  for (const [s, n, d] of bass) p.setNotes(pat, 4, s, [{ note: n, velocity: 100, duration: d * U }]);
  const lead = [[0, 72, 1], [2, 75, 1], [4, 79, 2], [7, 77, 1], [8, 75, 2], [11, 74, 1], [12, 72, 4]] as const;
  for (const [s, n, d] of lead) p.setNotes(pat, 5, s, [{ note: n, velocity: 70 + s * 3, duration: d * U, micro: s === 7 ? 4 : 0 }]);
  p.setNotes(pat, 7, 0, [60, 63, 67, 70].map((note) => ({ note, velocity: 80, duration: 8 * U })));
  p.setNotes(pat, 7, 8, [58, 62, 65, 69].map((note) => ({ note, velocity: 80, duration: 8 * U })));
  p.setTrack(pat, 0, { plug: 62909 });   // otoh (zoon)
  p.setTrack(pat, 4, { plug: 62879 });   // mini (opz-synths)
  p.setTrack(pat, 7, { plug: 62878 });   // droit (opz-synths)
  return p;
}
