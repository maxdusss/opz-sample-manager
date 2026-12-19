import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { droppedFiles } from '../library/drag';
import {
  type Doc, FakeOpz, Opz, PLUGS, SLOTS, VirtualTransport, defaultFiles, dumps, loads, utf8,
} from '../vendor/opz-core/index.ts';
import { type Step, clearSlot, installSample } from '../live/samples';
import { WebMidiTransport } from '../live/webmidi';
import { PART_SIZE, ProgressTransport, estimateSeconds } from '../live/progress';
import { prepareDrum, prepareSynth } from './audio';
import { IdbBackupStore } from './backups';
import { KIND_LABEL, type SlotView, TRACKS, counts, slotGrid } from './model';
import { KitBuilder, type KitTarget } from './KitBuilder';
import { BackupPanel } from './BackupPanel';
import { Library } from './Library';

type Conn = 'off' | 'connecting' | 'live' | 'demo';

const STEP_LABEL: Record<Step, string> = {
  backup: 'backup des réglages', pack: 'envoi du fichier', probe: 'preuve : l’OP-Z garde le fichier',
  assign: 'assignation du slot', verify: 'relecture et vérification', done: 'terminé',
};

interface Ask { summary: string; warnings: string[]; notes: string[]; resolve: (ok: boolean) => void }

export function App() {
  const [conn, setConn] = useState<Conn>('off');
  const [tab, setTab] = useState<'appareil' | 'kits' | 'bibliothèque'>('appareil');
  const [browser, setBrowser] = useState(() => localStorage.getItem('samplez-browser') === '1');
  const [incoming, setIncoming] = useState<{ files: File[]; nonce: number } | null>(null);
  useEffect(() => { localStorage.setItem('samplez-browser', browser ? '1' : '0'); }, [browser]);
  const [synthX2, setSynthX2] = useState(false);
  const [showBackup, setShowBackup] = useState(false);
  const [plugs, setPlugs] = useState<Doc | null>(null);
  const [slots, setSlots] = useState<Doc | null>(null);
  const [track, setTrack] = useState(0);
  const [sel, setSel] = useState(1);
  const [busy, setBusy] = useState<string | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string; undo?: string } | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [lastBackup, setLastBackup] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const [progress, setProgress] = useState<{ sent: number; total: number; started: number } | null>(null);
  const counter = useRef<ProgressTransport | null>(null);
  const opz = useRef<Opz | null>(null);
  const midi = useRef<WebMidiTransport | null>(null);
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
        const vt = new VirtualTransport(new FakeOpz(demoFiles()));
        transport = vt;
        clock = vt.clock;
      } else {
        midi.current = await WebMidiTransport.connect();
        transport = midi.current;
      }
      counter.current = new ProgressTransport(transport);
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

  const sendPrepared = async (prepared: { data: Uint8Array; name: string; notes: string[] }, track: number, slot: number) => {
    if (!opz.current || busy || !plugs || !slots) return;
    const target = slotGrid(plugs, slots, track).find((s) => s.slot === slot);
    if (target?.locked) { setMessage({ kind: 'error', text: `Ce slot est verrouillé (${KIND_LABEL[target.kind]}).` }); return; }
    setTab('appareil');
    setTrack(track);
    setSel(slot);
    setMessage(null);
    setSteps([]);
    setBusy('envoi');
    try {
      const total = Math.ceil(prepared.data.length / PART_SIZE);
      const notes = [...prepared.notes, `envoi estimé : environ ${estimateSeconds(prepared.data.length)} s (${(prepared.data.length / 1024).toFixed(0)} Ko)`];
      let sent = 0;
      const warn = target?.kind === 'user'
        ? [`⚠ remplace ton sample perso « ${target.name} » : l’OP-Z l’effacera au prochain content mode`]
        : target && target.kind !== 'empty' ? [`remplace « ${target.name} »${target.kind === 'ours' ? '' : ' (il reste installé sur l’OP-Z)'}`] : [];
      const r = await installSample(opz.current, prepared.data, prepared.name, track, slot, {
        replace: !!target && target.kind !== 'empty',
        replaceUserSample: target?.kind === 'user',
        confirm: confirmWith([...warn, ...notes]),
        onStep: (s) => {
          setSteps((x) => [...x, s]);
          if (counter.current) {
            if (s === 'pack') {
              const started = performance.now();
              sent = 0;
              setProgress({ sent: 0, total, started });
              counter.current.onPart = () => { sent += 1; if (sent % 10 === 0 || sent >= total) setProgress({ sent, total, started }); };
            } else {
              counter.current.onPart = null;
              setProgress(null);
            }
          }
        },
      });
      if (counter.current) counter.current.onPart = null;
      setProgress(null);
      if (r.backupId) setLastBackup(new Date().toISOString());
      await refresh();
      setMessage(r.ok
        ? { kind: 'ok', text: `« ${prepared.name} » joue maintenant sur ${TRACKS[track]!.label} ${slot}. Aucun redémarrage nécessaire.` }
        : { kind: 'error', text: r.errors.join(' ') });
    } catch (e) {
      setMessage({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const kitTargets = (t: number): KitTarget[] => (plugs && slots ? slotGrid(plugs, slots, t) : [])
    .filter((s) => s.kind === 'empty' || s.kind === 'ours')
    .map((s) => ({ track: t, slot: s.slot, label: s.kind === 'empty' ? 'vide' : `remplacer ${s.name}` }));

  const remove = async (s: SlotView) => {
    if (!opz.current || busy || s.kind === 'empty' || s.locked) return;
    setMessage(null);
    setBusy('suppression');
    try {
      const r = await clearSlot(opz.current, track, s.slot, { confirm: (summary) => confirmWith([])(summary, []) });
      await refresh();
      if (r.ok) {
        const text = s.kind === 'user' ? `« ${s.name} » supprimé du slot. L’OP-Z effacera le fichier au prochain content mode : annule avant si tu changes d’avis.`
          : s.kind === 'ours' ? `« ${s.name} » retiré et effacé.` : `Slot vidé. « ${s.name} » reste installé sur l’OP-Z.`;
        setMessage({ kind: 'ok', text, undo: r.undoable ? r.backupId : undefined });
      } else if (r.errors[0] !== 'annulé') setMessage({ kind: 'error', text: r.errors.join(' ') });
    } finally {
      setBusy(null);
    }
  };

  const undo = async (backupId: string) => {
    if (!opz.current || busy) return;
    setBusy('annulation');
    try {
      const ok = await opz.current.restore(backupId, { yes: true });
      await refresh();
      setMessage(ok ? { kind: 'ok', text: 'Annulé : le slot est revenu comme avant.' } : { kind: 'error', text: 'Annulation impossible (voir le journal).' });
    } finally {
      setBusy(null);
    }
  };

  const c = plugs ? counts(plugs) : null;

  return (
    <div className="page">
      <header className="top">
        <div className="wordmark">sample/z</div>
        <nav aria-label="Sections" className="tabs">
          <button type="button" className="tab" aria-current={tab === 'appareil' ? 'page' : undefined} onClick={() => setTab('appareil')}>appareil</button>
          <button type="button" className="tab" aria-current={tab === 'kits' ? 'page' : undefined} onClick={() => setTab('kits')}>kits</button>
          <span className="tab muted" title="bientôt">synth</span>
          <button type="button" className="tab" aria-current={tab === 'bibliothèque' ? 'page' : undefined} onClick={() => setTab('bibliothèque')}>bibliothèque</button>
          {tab !== 'bibliothèque' && (
            <button type="button" className="chip browser-toggle" aria-pressed={browser} onClick={() => setBrowser((b) => !b)}
              title="Afficher la bibliothèque à gauche">navigateur</button>
          )}
        </nav>
        <div className="status">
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
          onAddToKit={(files) => { setIncoming({ files, nonce: Date.now() }); setTab('kits'); }} />
      </div>
      <div className="content">
      {tab === 'kits' && (
        <div className="layout">
          <KitBuilder connected={!!plugs && !!slots} busy={!!busy} targets={kitTargets} incoming={incoming}
            onSend={(data, name, notes, t, slot) => void sendPrepared({ data, name, notes }, t, slot)} />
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
          <main className="main">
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
                {grid.map((s) => (
                  <button key={s.slot} type="button"
                    className={`card k-${s.kind} ${s.slot === sel ? 'sel' : ''} ${dragOver === s.slot ? 'over' : ''}`}
                    aria-label={`slot ${s.slot}, ${KIND_LABEL[s.kind]}, ${s.name}`}
                    onClick={() => setSel(s.slot)}
                    onDragOver={(e) => { if (!s.locked) { e.preventDefault(); setDragOver(s.slot); } }}
                    onDragLeave={() => setDragOver(null)}
                    onDrop={async (e) => { e.preventDefault(); setDragOver(null); void send(await droppedFiles(e.dataTransfer), s.slot); }}>
                    <span className="card-top"><span>{s.slot}</span>{s.locked && <Lock />}</span>
                    <span className="card-bottom">
                      <span className="kind">{KIND_LABEL[s.kind]}</span>
                      <span className="name" title={s.name}>{s.name}</span>
                    </span>
                  </button>
                ))}
              </div>
              <div className="legend">
                <span><i className="sw k-user" />perso</span><span><i className="sw k-ours" />envoyé ici</span>
                <span><i className="sw k-te" />usine / moteur TE</span><span><i className="sw k-custom" />moteur tiers, verrouillé</span>
                <span><i className="sw k-empty" />vide</span>
              </div>
            </section>

            {current && (
              <section className="detail" aria-labelledby="detail-title">
                <div className="detail-main">
                  <div className="label">{TRACKS[track]!.label} {current.slot} · {KIND_LABEL[current.kind]}{current.plugId ? ` · plug ${current.plugId}` : ''}</div>
                  <h2 id="detail-title">{current.name}</h2>
                  {current.samples && <p className="muted mono">{current.samples}</p>}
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
                    <button type="button" className="btn dashed" disabled={!!busy} onClick={() => remove(current)}>
                      {current.kind === 'user' ? 'supprimer' : current.kind === 'ours' ? 'retirer' : 'vider le slot'}
                    </button>
                  )}
                  {progress && (
                    <div className="progress" aria-live="polite">
                      <div className="bar"><div style={{ width: `${Math.min(100, (progress.sent / progress.total) * 100)}%` }} /></div>
                      <div className="label row">
                        <span>{Math.min(100, Math.round((progress.sent / progress.total) * 100))} %</span>
                        <span>{eta(progress)}</span>
                      </div>
                      <p className="hint">L’OP-Z affiche des lignes bleues pendant l’envoi. Ne le débranche pas et ne ferme pas cet onglet.</p>
                    </div>
                  )}
                  {(busy || steps.length > 0) && (
                    <ol className="steps" aria-live="polite">
                      {(['backup', 'pack', 'probe', 'assign', 'verify'] as Step[]).map((st) => (
                        <li key={st} className={steps.includes(st) ? (steps.at(-1) === st && busy ? 'now' : 'done') : ''}>{STEP_LABEL[st]}</li>
                      ))}
                    </ol>
                  )}
                </div>
              </section>
            )}

            {message && (
              <div className={`msg ${message.kind}`} role="status">
                <span>{message.text}</span>
                {message.undo && <button type="button" className="btn undo" disabled={!!busy} onClick={() => undo(message.undo!)}>annuler</button>}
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
  slots.tracks.sort((a: Doc, b: Doc) => a.index - b.index);
  f.set(PLUGS, utf8(dumps(plugs)));
  f.set(SLOTS, utf8(dumps(slots)));
  return f;
}
