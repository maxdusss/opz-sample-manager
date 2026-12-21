import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { droppedFiles } from '../library/drag';
import {
  type Doc, FakeOpz, Opz, PLUGS, SLOTS, VirtualTransport, defaultFiles, dumps, loads, project as proj, utf8,
} from '../vendor/opz-core/index.ts';
import { type BatchStep, type Change, type SentPacks, changeKey, planBatch, pushBatch } from '../live/batch';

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

const stepText = (s: BatchStep) => s.phase === 'backup' ? 'backup des réglages'
  : s.phase === 'send' ? `envoi ${s.index} / ${s.total} : ${s.name}`
    : s.phase === 'slots' ? 'écriture de la carte des slots' : s.phase === 'verify' ? 'relecture et vérification'
      : s.phase === 'cleanup' ? 'nettoyage' : 'terminé';

interface Pending { change: Change; label: string; warnings: string[] }

interface Ask { summary: string; warnings: string[]; notes: string[]; resolve: (ok: boolean) => void }

export function App() {
  const [conn, setConn] = useState<Conn>('off');
  const [tab, setTab] = useState<'appareil' | 'écran' | 'kits' | 'sampler' | 'synth' | 'bibliothèque'>('appareil');
  const [kitSlice, setKitSlice] = useState<{ name: string; x: Int16Array; nonce: number } | null>(null);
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
    if (target?.locked) { setMessage({ kind: 'error', text: `Ce slot est verrouillé (${KIND_LABEL[target.kind]}).` }); return; }
    setBusy('préparation du son');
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
    if (target?.locked) { setMessage({ kind: 'error', text: `Ce slot est verrouillé (${KIND_LABEL[target.kind]}).` }); return; }
    setTab('appareil');
    setTrack(track);
    setSel(slot);
    if (stage({ kind: 'put', track, slot, data: prepared.data, name: prepared.name, notes: prepared.notes }, `« ${prepared.name} »`)) {
      setMessage({ kind: 'ok', text: `« ${prepared.name} » → ${TRACKS[track]!.label} ${slot} : en attente. Rien n’est écrit avant « push to OP-Z ».` });
    }
  };

  const kitTargets = (t: number): KitTarget[] => (plugs && slots ? slotGrid(plugs, slots, t) : [])
    .filter((s) => s.kind !== 'custom')
    .map((s) => ({ track: t, slot: s.slot, label: s.kind === 'empty' ? 'vide' : `remplacer ${s.name}` }));

  const remove = (s: SlotView) => {
    if (s.kind === 'empty' || s.locked) return;
    if (stage({ kind: 'clear', track, slot: s.slot }, `${TRACKS[track]!.label} ${s.slot}`)) setMessage(null);
  };

  const fromReserve = (plugId: number, name: string, slot: number) => {
    if (!plugs || !slots) return;
    const target = slotGrid(plugs, slots, track).find((s) => s.slot === slot);
    if (target?.locked) { setMessage({ kind: 'error', text: `Ce slot est verrouillé (${KIND_LABEL[target.kind]}).` }); return; }
    setSel(slot);
    if (stage({ kind: 'assign', track, slot, plugId, name }, `« ${name} »`)) {
      setMessage({ kind: 'ok', text: `« ${name} » → ${TRACKS[track]!.label} ${slot} : en attente, rien à envoyer. Il sera remis au prochain « push to OP-Z ».` });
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
      ? { kind: 'error', text: `Set « ${label} » : ${next.size} modification${next.size > 1 ? 's' : ''} en attente. Laissé${refused.length > 1 ? 's' : ''} tel${refused.length > 1 ? 's' : ''} quel${refused.length > 1 ? 's' : ''} : ${refused.join(' · ')}.` }
      : { kind: 'ok', text: `Set « ${label} » : ${next.size} modification${next.size > 1 ? 's' : ''} en attente. Vérifie, puis « push to OP-Z ».` });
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
            ...puts.map((i) => `${TRACKS[i.change.track]!.label} ${i.change.slot} ← ${i.name}${i.before ? ' (remplace)' : ''}`),
            ...reused.map((i) => `${TRACKS[i.change.track]!.label} ${i.change.slot} ← ${i.name} (${i.change.kind === 'assign' ? 'depuis la réserve' : 'déjà sur l’OP-Z'}, rien à envoyer)`),
            ...clears.map((i) => `${TRACKS[i.change.track]!.label} ${i.change.slot} : vidé`),
            ...(bytes ? [`envoi estimé : environ ${estimateSeconds(bytes)} s (${Math.round(bytes / 1024)} Ko)`] : []),
          ];
          const warn = [
            ...plan.items.filter((i) => i.errors.length && i.change.track >= 0).map((i) => `ignoré, ${TRACKS[i.change.track]!.label} ${i.change.slot} : ${i.errors.join(' ; ')}`),
            ...plan.userLosses.map((id) => `⚠ le sample perso ${id} perd son slot : l’OP-Z l’effacera au prochain content mode`),
            ...plan.items.flatMap((i) => i.warnings.filter((w) => /renommé/.test(w)).map((w) => `${TRACKS[i.change.track]!.label} ${i.change.slot} : ${w}`)),
          ];
          const n = puts.length + reused.length + clears.length;
          return confirmWith(lines)(`Push vers l’OP-Z : ${n} modification${n > 1 ? 's' : ''}`, warn);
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
      if (r.errors[0] === 'annulé') return;
      const failed = r.failed.map((f) => { const [t, sl] = f.key.split(':').map(Number); return `${TRACKS[t!]!.label} ${sl} : ${f.error}`; });
      if (r.ok) setMessage({ kind: 'ok', text: `Push terminé : ${r.applied.length} modification${r.applied.length > 1 ? 's' : ''} sur l’OP-Z, vérifiée${r.applied.length > 1 ? 's' : ''}. Aucun redémarrage nécessaire.` });
      else setMessage({ kind: 'error', text: [r.applied.length ? `${r.applied.length} appliquée${r.applied.length > 1 ? 's' : ''}.` : '', ...failed.map((f) => `Restée en attente — ${f}.`), ...r.errors].filter(Boolean).join(' ') });
    } catch (e) {
      setMessage({ kind: 'error', text: `push interrompu : ${(e as Error).message}. Rien n’a changé dans les slots si l’erreur est arrivée avant leur écriture ; « relire » pour voir l’état.` });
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
        <div className="wordmark">sample/z</div>
        <nav aria-label="Sections" className="tabs">
          <button type="button" className="tab" aria-current={tab === 'appareil' ? 'page' : undefined} onClick={() => setTab('appareil')}>appareil</button>
          <button type="button" className="tab" aria-current={tab === 'écran' ? 'page' : undefined} onClick={() => setTab('écran')}>écran</button>
          <button type="button" className="tab" aria-current={tab === 'kits' ? 'page' : undefined} onClick={() => setTab('kits')}>kits</button>
          <button type="button" className="tab" aria-current={tab === 'synth' ? 'page' : undefined} onClick={() => setTab('synth')}>synth</button>
          <button type="button" className="tab" aria-current={tab === 'bibliothèque' ? 'page' : undefined} onClick={() => setTab('bibliothèque')}>bibliothèque</button>
          <button type="button" className="tab" aria-current={tab === 'sampler' ? 'page' : undefined} onClick={() => setTab('sampler')}>sampler</button>
          {tab !== 'bibliothèque' && (
            <button type="button" className="chip browser-toggle" aria-pressed={browser} onClick={() => setBrowser((b) => !b)}
              title="Afficher la bibliothèque à gauche">navigateur</button>
          )}
        </nav>
        <div className="status">
          <button type="button" className="btn" onClick={() => setShowSets(true)}>sets</button>
          <button type="button" className="btn" onClick={() => setShowBackup(true)}>backup</button>
          <span className={`dot ${conn === 'live' || conn === 'demo' ? 'on' : ''}`} aria-hidden="true" />
          <span>{conn === 'live' ? 'OP-Z connecté · direct USB' : conn === 'demo' ? 'mode démo (OP-Z simulé)' : conn === 'connecting' ? 'connexion…' : 'non connecté'}</span>
          {conn === 'off' || conn === 'connecting'
            ? <>
              <button type="button" className="btn primary" disabled={conn === 'connecting'} onClick={() => start(false)}>connecter</button>
              <button type="button" className="btn" disabled={conn === 'connecting'} onClick={() => start(true)}>démo</button>
            </>
            : <button type="button" className="btn" onClick={stop}>déconnecter</button>}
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
          <Sampler
            onToKit={(name, x) => { setKitSlice({ name, x, nonce: Date.now() }); setTab('kits'); }}
            onToSynth={(name, x) => { setSynthIn({ name, x, nonce: Date.now() }); setTab('synth'); }} />
        </div>
      )}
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
              .map((s) => ({ track: t, slot: s.slot, label: s.kind === 'empty' ? 'vide' : `remplacer ${s.name}` }))}
            onStage={(p, t, slot) => void sendPrepared(p, t, slot)} />
        </div>
      )}

      {tab === 'appareil' && conn === 'off' && (
        <section className="intro">
          <h1>appareil</h1>
          <p>Branche l’OP-Z en USB, <strong>en mode normal</strong> (pas en content mode), puis clique sur <strong>connecter</strong>. Chrome te demandera l’accès aux appareils MIDI.</p>
          <p className="muted">Ferme d’abord l’app OP-Z de TE et zoon : deux outils connectés en même temps se marchent dessus.</p>
          {message && <p className={`msg ${message.kind}`}>{message.text}</p>}
        </section>
      )}

      {tab === 'appareil' && plugs && slots && (
        <div className="layout">
          <main className="main appareil">
            <section className="band" aria-label="État">
              <div>
                <div className="label">dernier backup</div>
                <div className="big">{lastBackup ? new Date(lastBackup).toLocaleString('fr-CA', { dateStyle: 'short', timeStyle: 'short' }) : 'aucun'}</div>
              </div>
              <div className="meter">
                <div className="label row"><span>plugs sur l’appareil</span><span>{c!.plugs} / 200</span></div>
                <div className="bar"><div style={{ width: `${Math.min(100, (c!.plugs / 200) * 100)}%` }} /></div>
                <div className="label">{c!.user} samples perso · {c!.ours} envoyés ici</div>
              </div>
              <button type="button" className="btn" disabled={!!busy} onClick={() => refresh()}>relire</button>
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
                    aria-label={`slot ${s.slot}, ${KIND_LABEL[s.kind]}, ${s.name}${pend ? `, en attente : ${pend.change.kind === 'clear' ? 'vider' : pend.change.name}` : ''}`}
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
                        <span className="kind">en attente</span>
                        <span className="name" title={pend.change.kind === 'clear' ? 'vider' : pend.change.name}>{pend.change.kind === 'clear' ? 'à vider' : `← ${pend.change.name}`}</span>
                        <span className="was" title={s.name}>{s.kind === 'empty' ? 'vide' : s.name}</span>
                      </> : <>
                        <span className="kind">{KIND_LABEL[s.kind]}</span>
                        <span className="name" title={s.name}>{s.name}</span>
                      </>}
                    </span>
                  </button>
                ); })}
              </div>
              <div className="legend">
                <span><i className="sw k-user" />perso</span><span><i className="sw k-ours" />envoyé ici</span>
                <span><i className="sw k-te" />usine / moteur TE</span><span><i className="sw k-custom" />moteur tiers, verrouillé</span>
                <span><i className="sw k-empty" />vide</span><span><i className="sw pending" />en attente du push</span>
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
                    <h2 id="reserve-title">réserve</h2>
                    <span className="label">
                      {items.length
                        ? `${items.length} son${items.length > 1 ? 's' : ''} ${group === 'drums' ? 'de kit' : 'synth'} installé${items.length > 1 ? 's' : ''} sur l’OP-Z, dans aucun slot. Clique pour le mettre dans le slot ${sel}, ou glisse-le sur un slot.`
                        : `Aucun son ${group === 'drums' ? 'de kit' : 'synth'} hors slot : tout ce qui est installé est dans un slot.`}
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
                            aria-label={`${r.name}, ${KIND_LABEL[r.kind]} : mettre dans ${TRACKS[track]!.label} ${sel}`}>
                            <span className="kind">{KIND_LABEL[r.kind]}{waiting.has(r.plugId) ? ' · en attente' : ''}</span>
                            <span className="name">{r.name}</span>
                            <span className="go">→ slot {sel}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {items.some((r) => r.kind === 'user') && (
                    <p className="label">⚠ Un sample perso hors slot est effacé par l’OP-Z au prochain content mode. Remets-le dans un slot pour le garder.</p>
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
                      <p><strong>En attente :</strong> {pd.change.kind === 'clear' ? 'ce slot sera vidé' : `« ${pd.change.name} » ${pd.change.kind === 'assign' ? 'revient de la réserve dans' : 'remplacera'} ce slot`} au prochain push.</p>
                      {pd.warnings.filter((w) => !/^mise à jour/.test(w)).map((w) => <p key={w} className="label">{w}</p>)}
                      <button type="button" className="btn small" disabled={!!busy} onClick={() => unstage(changeKey(pd.change))}>retirer de la liste</button>
                    </div>
                  ); })()}
                  {current.kind === 'user' && <p>Un de tes samples perso. Le remplacer ou le supprimer vide son slot : l’OP-Z effacera le fichier au prochain content mode, et il ne peut pas être relu par USB. Garde une copie si tu y tiens.</p>}
                  {current.kind === 'custom' && <p>Un moteur tiers (zoon). Verrouillé : il se gère depuis zoon.</p>}
                  {(current.kind === 'te' || current.kind === 'factory') && <p>Son d’usine. Le remplacer ou vider le slot ne l’efface pas : il reste installé sur l’OP-Z.</p>}
                  {!current.locked && (
                    <div
                      className={`drop ${dragOver === -1 ? 'over' : ''}`}
                      onDragOver={(e) => { e.preventDefault(); setDragOver(-1); }}
                      onDragLeave={() => setDragOver(null)}
                      onDrop={async (e) => { e.preventDefault(); setDragOver(null); void send(await droppedFiles(e.dataTransfer), current.slot); }}>
                      {current.kind !== 'empty' && <p className="label">Remplacer « {current.name} » :</p>}
                      <p><strong>Glisse {isDrumTrack ? 'un ou plusieurs sons (un par touche, 24 au plus, 12 s en tout)' : `un son (${synthX2 ? '12' : '6'} s au plus)`}</strong>, ou un .aif OP-1 tout prêt.</p>
                      {!isDrumTrack && (
                        <label className="check"><input type="checkbox" checked={synthX2} onChange={(e) => setSynthX2(e.target.checked)} /> vitesse ×2 : jusqu’à 12 s, l’OP-Z le rejoue une octave plus bas, grain lo-fi</label>
                      )}
                      <button type="button" className="btn primary" disabled={!!busy} onClick={() => fileInput.current?.click()}>choisir des fichiers</button>
                      <input ref={fileInput} type="file" hidden multiple={isDrumTrack} accept="audio/*,.aif,.aiff,.wav,.mp3,.flac"
                        onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; void send(f, current.slot); }} />
                    </div>
                  )}
                </div>
                <div className="detail-side">
                  {!current.locked && current.kind !== 'empty' && (
                    <button type="button" className="btn dashed" disabled={!!busy || pendingAt(track, current.slot)?.change.kind === 'clear'} onClick={() => remove(current)}>
                      {current.kind === 'user' ? 'supprimer' : current.kind === 'ours' ? 'retirer' : 'vider le slot'}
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
              <summary>journal ({log.length})</summary>
              <pre>{log.join('\n')}</pre>
            </details>
          </main>
        </div>
      )}
      </div>
      </div>

      {(pending.size > 0 || pushStep) && (
        <div className="pushbar" role="region" aria-label="Modifications en attente">
          <div className="pushbar-in">
            <div className="pushbar-what">
              <strong>{pending.size} modification{pending.size > 1 ? 's' : ''} en attente</strong>
              <span className="label">
                {pushStep ? stepText(pushStep) : (() => {
                  const bytes = [...pending.values()].reduce((n, p) => n + (p.change.kind === 'put' ? p.change.data.length : 0), 0);
                  return `${[...pending.values()].map((p) => `${TRACKS[p.change.track]!.label} ${p.change.slot}`).join(', ')}${bytes ? ` · envoi d’environ ${estimateSeconds(bytes)} s` : ''}`;
                })()}
              </span>
              {progress && (
                <div className="progress" aria-live="polite">
                  <div className="bar"><div style={{ width: `${Math.min(100, (progress.sent / progress.total) * 100)}%` }} /></div>
                  <div className="label row"><span>{Math.min(100, Math.round((progress.sent / progress.total) * 100))} %</span><span>{eta(progress)}</span></div>
                </div>
              )}
              {busy === 'push' && <span className="label">L’OP-Z affiche des lignes bleues pendant l’envoi. Ne le débranche pas et ne ferme pas cet onglet.</span>}
            </div>
            <div className="row">
              <button type="button" className="btn dashed" disabled={!!busy} onClick={() => setPending(new Map())}>tout annuler</button>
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
            <h2 id="ask-title">confirmer</h2>
            <p>{ask.summary}</p>
            {ask.notes.length > 0 && <ul>{ask.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
            {ask.warnings.length > 0 && <ul className="warn">{ask.warnings.map((n) => <li key={n}>{n}</li>)}</ul>}
            <p className="muted">Un backup des réglages vient d’être pris. Rien n’est écrit avant ton accord.</p>
            <div className="row">
              <button type="button" className="btn" onClick={() => { ask.resolve(false); setAsk(null); }}>annuler</button>
              <button type="button" className="btn primary" onClick={() => { ask.resolve(true); setAsk(null); }}>écrire sur l’OP-Z</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function eta(p: { sent: number; total: number; started: number }) {
  const elapsed = (performance.now() - p.started) / 1000;
  if (p.sent < 20) return 'calcul…';
  const left = Math.max(0, Math.round((elapsed / p.sent) * (p.total - p.sent)));
  return left > 0 ? `environ ${left} s restantes` : 'enregistrement…';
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
