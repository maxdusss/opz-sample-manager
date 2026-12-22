import { useEffect, useMemo, useRef, useState } from 'react';
import { Scope } from './Scope';
import { type Doc, project as proj } from '../vendor/opz-core/index.ts';
import { CC_PARAMS, ScreenSession, type ScreenState, type SharedPort, ccToByte } from '../live/screen';
import { type LiveMidi, liveMidi } from '../live/webmidi';
import { PianoRoll, stepLengthLabel, stepMultiplier } from './PianoRoll';
import { describePlug, knobDisplay } from '../core/engines';
import { L } from '../i18n';

interface Props {
  /** L'onglet est affiché : la session ne tourne que dans ce cas. */
  active: boolean;
  port: SharedPort | null;
  plugs: Doc | null;
  /** Mode démo : l'OP-Z simulé répond sans attendre, on laisse respirer la page. */
  demo: boolean;
  /** Horloge en ms (virtuelle en démo). */
  clockMs?: () => number;
}

const TRACK_LABELS = ['kick', 'snare', 'perc', 'sample', 'bass', 'lead', 'arp', 'chord', 'fx 1', 'fx 2', 'tape', 'master', 'perform', 'module', 'lights', 'motion'];
/** Les pages de l'OP-Z : la couleur de la lumière de page (Maj), puis les molettes verte, bleue, jaune et rouge dans
 *  l'ordre (guide de TE, « parameter pages »). « jeu » n'est pas une page des molettes. */
const PAGES: { title: () => string; led: string | null; params: proj.Param[] }[] = [
  { title: () => L('sons', 'sound'), led: 'white', params: ['p1', 'p2', 'filter', 'resonance'] },
  { title: () => L('enveloppe', 'envelope'), led: 'green', params: ['attack', 'decay', 'sustain', 'release'] },
  { title: () => 'LFO', led: 'blue', params: ['lfo_depth', 'lfo_speed', 'lfo_value', 'lfo_shape'] },
  { title: () => 'mix', led: 'yellow', params: ['fx1', 'fx2', 'pan', 'level'] },
  { title: () => L('jeu', 'play'), led: null, params: ['portamento', 'note_style'] },
];
const DIALS = ['green', 'blue', 'yellow', 'red'] as const;
/** Lus à chaque affichage : suivent la langue choisie. */
const DIAL_NAME = {
  get green() { return L('molette verte', 'green dial'); }, get blue() { return L('molette bleue', 'blue dial'); },
  get yellow() { return L('molette jaune', 'yellow dial'); }, get red() { return L('molette rouge', 'red dial'); },
};
const LED_NAME: Record<string, string> = {
  get white() { return L('lumière blanche', 'white light'); }, get green() { return L('lumière verte', 'green light'); },
  get blue() { return L('lumière bleue', 'blue light'); }, get yellow() { return L('lumière jaune', 'yellow light'); },
};
const PARAM_FR: Record<string, string> = {
  p1: 'P1', p2: 'P2', filter: 'filtre', resonance: 'résonance', attack: 'attaque', decay: 'déclin', sustain: 'maintien',
  release: 'relâche', lfo_depth: 'profondeur', lfo_speed: 'vitesse', lfo_value: 'destination', lfo_shape: 'forme',
  fx1: 'envoi FX 1', fx2: 'envoi FX 2', pan: 'pan', level: 'niveau', portamento: 'portamento', note_style: 'style de note',
};
const PARAM_EN: Record<string, string> = {
  p1: 'P1', p2: 'P2', filter: 'filter', resonance: 'resonance', attack: 'attack', decay: 'decay', sustain: 'sustain',
  release: 'release', lfo_depth: 'depth', lfo_speed: 'speed', lfo_value: 'destination', lfo_shape: 'shape',
  fx1: 'FX 1 send', fx2: 'FX 2 send', pan: 'pan', level: 'level', portamento: 'portamento', note_style: 'note style',
};
const PARAM_LABEL = new Proxy({} as Record<string, string>, { get: (_, k: string) => L(PARAM_FR[k] ?? k, PARAM_EN[k] ?? k) });
const NOTE_FR = ['Do', 'Do♯', 'Ré', 'Ré♯', 'Mi', 'Fa', 'Fa♯', 'Sol', 'Sol♯', 'La', 'La♯', 'Si'];
const NOTE_EN = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const noteName = (n: number) => `${L(NOTE_FR[n % 12]!, NOTE_EN[n % 12]!)}${Math.floor(n / 12) - 1}`;

export function Screen({ active, port, plugs, demo, clockMs }: Props) {
  const [state, setState] = useState<ScreenState | null>(null);
  const [paused, setPaused] = useState(false);
  const [sel, setSel] = useState(0);
  const [follow, setFollow] = useState(true);
  const [override, setOverride] = useState<Map<number, number[]>>(new Map());
  const [hits, setHits] = useState<Map<number, number>>(new Map());
  const [transport, setTransport] = useState<{ playing: boolean; clocks: number; bpm: number | null }>({ playing: false, clocks: 0, bpm: null });
  const [now, setNow] = useState(Date.now());
  const session = useRef<ScreenSession | null>(null);
  const playingRef = useRef(false);
  const pending = useRef<Map<number, number[]>>(new Map());
  const sendTimer = useRef<number | null>(null);
  const [view, setView] = useState<'piano' | 'pas'>('pas');
  const [writeOn, setWriteOn] = useState(false);
  const [asking, setAsking] = useState(false);
  const [listen, setListen] = useState(() => localStorage.getItem('samplez-roll-listen') !== '0');
  useEffect(() => { localStorage.setItem('samplez-roll-listen', listen ? '1' : '0'); }, [listen]);

  // -- session : seulement quand l'onglet est affiché et que le port est libre --------------------------------------
  useEffect(() => {
    if (!active || !port) return;
    const s = new ScreenSession(port.base, (st) => setState({ ...st }), () => {}, clockMs ?? (() => performance.now()),
      demo ? () => new Promise((r) => setTimeout(r, 12)) : async () => {});
    session.current = s;
    s.setPlaying(playingRef.current);
    port.attach({ pause: async () => { setPaused(true); await s.stop(); }, resume: () => { setPaused(false); s.start(); } });
    s.start();
    return () => { port.detach(); session.current = null; void s.stop(); };
  }, [active, port, demo, clockMs]);

  // Un nouveau projet sur l'OP-Z : relire la banque.
  useEffect(() => {
    if (state?.project != null && state.address != null && state.project !== state.address >> 4) session.current?.refresh();
  }, [state?.project, state?.address]);

  // Une nouvelle banque remplace les valeurs reçues par les molettes.
  useEffect(() => { setOverride(new Map()); }, [state?.readAt]);

  // -- MIDI en direct : notes (activité), molettes (réglages, piste suivie), horloge (tempo, lecture) ---------------
  // Les compteurs de l'horloge vivent hors du rendu : l'abonnement est refait à chaque rendu (il lit `follow`).
  const clock = useRef({ clocks: 0, last: 0, interval: 0, at: 0, synced: false });
  const [noteAt, setNoteAt] = useState(0);
  /** Une note ou une molette reçue de l'OP-Z : son MIDI sortant est allumé. */
  const [heard, setHeard] = useState(false);
  // Lecture : l'état de l'OP-Z (`$03`) d'abord, l'horloge MIDI sinon.
  const playing = state?.play ? state.play.playing : transport.playing;
  playingRef.current = playing;
  useEffect(() => { if (!state?.play) session.current?.setPlaying(transport.playing); }, [transport.playing, state?.play]);
  // La piste active de l'OP-Z (`$03`) : suivie comme les molettes.
  const activeTrack = state?.play?.track;
  useEffect(() => { if (follow && activeTrack != null) setSel(activeTrack); }, [activeTrack, follow]);
  // `$05` donne le pas de chaque piste ; l'horloge fait avancer entre deux corrections.
  const posClocks = useRef(0);
  useEffect(() => { posClocks.current = clock.current.clocks; }, [state?.positions]);
  const stepOf = (t: number, n: number, m: number) => {
    if (!playing || !m) return -1;
    const pos = state?.positions;
    if (pos) return (pos.steps[t]! + Math.floor(Math.max(0, transport.clocks - posClocks.current) / 6 / m)) % n;
    return Math.floor(transport.clocks / 6 / m) % n;
  };

  useEffect(() => {
    if (!active) return;
    const c = clock.current;
    const on = (e: Event) => {
      const m = (e as CustomEvent<LiveMidi>).detail;
      if (m.kind === 'note' || m.kind === 'cc') setHeard(true);
      if (m.kind === 'note') { setHits((h) => new Map(h).set(m.channel - 1, Date.now())); setNoteAt(Date.now()); }
      else if (m.kind === 'cc' && m.cc === 123) { // l'OP-Z envoie « all notes off » sur les 16 canaux à l'arrêt
        setTransport((x) => (x.playing ? { ...x, playing: false } : x));
      } else if (m.kind === 'cc' && m.cc >= 1 && m.cc <= 16) {
        const t = m.channel - 1;
        const param = CC_PARAMS[m.cc - 1]!;
        if (follow) setSel(t);
        setOverride((o) => {
          const cur = o.get(t) ?? soundOf(t);
          if (!cur) return o;
          const next = cur.slice();
          next[proj.PARAMS.indexOf(param)] = ccToByte(m.value);
          return new Map(o).set(t, next);
        });
      } else if (m.kind === 'start') { c.clocks = 0; c.synced = true; setTransport((x) => ({ ...x, playing: true, clocks: 0 })); }
      else if (m.kind === 'continue') setTransport((x) => ({ ...x, playing: true }));
      else if (m.kind === 'stop') setTransport((x) => ({ ...x, playing: false }));
      else if (m.kind === 'clock') {
        const t = performance.now();
        if (c.last && t - c.last < 500) c.interval = c.interval ? c.interval * 0.9 + (t - c.last) * 0.1 : t - c.last;
        c.last = t;
        c.at = Date.now();
        c.clocks++;
        if (c.clocks % 6 === 0) {
          setTransport((x) => ({ ...x, clocks: c.clocks, bpm: c.interval ? 60000 / (c.interval * 24) : null }));
        }
      }
    };
    liveMidi.addEventListener('midi', on);
    return () => liveMidi.removeEventListener('midi', on);
  });

  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 120);
    return () => clearInterval(id);
  }, [active]);

  // -- le projet lu ------------------------------------------------------------------------------------------------
  const project = useMemo(() => (state?.bank ? new proj.Project(undefined, state.bank) : null), [state?.bank]);
  const pat = (state?.pattern ?? (state?.address != null ? state.address : 0)) & 0x0f;
  const plugView = useMemo(() => {
    const m = new Map<number, ReturnType<typeof describePlug>>();
    return (id: number) => {
      if (!m.has(id)) m.set(id, describePlug(id, plugs));
      return m.get(id)!;
    };
  }, [plugs]);
  const plugName = (id: number) => plugView(id).name;
  const plugTitle = (id: number) => {
    const v = plugView(id);
    return [v.name, v.source ? `${L('moteur', 'engine')} ${v.source}` : null, v.summary, v.custom ? `P1 ${v.labels[0]}, P2 ${v.labels[1]}` : null]
      .filter(Boolean).join(' · ');
  };

  function soundOf(t: number): number[] | null {
    return project ? project.sound(pat, t) : null;
  }
  const sound = (t: number) => override.get(t) ?? soundOf(t);

  /** Modifier un réglage : affiché tout de suite, envoyé à l'OP-Z au plus toutes les 40 ms (comme l'app de TE). */
  const edit = (t: number, param: proj.Param, v: number) => {
    const cur = sound(t);
    if (!cur) return;
    const next = cur.slice();
    next[proj.PARAMS.indexOf(param)] = v;
    setOverride((o) => new Map(o).set(t, next));
    pending.current.set(t, next);
    if (sendTimer.current) return;
    sendTimer.current = window.setTimeout(async () => {
      sendTimer.current = null;
      const items = [...pending.current];
      pending.current.clear();
      for (const [track, values] of items) await session.current?.setSound(track, values);
    }, 40);
  };

  /** Écouter une note sur l'OP-Z (entrée MIDI, canal de la piste) ; pas en démo. */
  const audition = (t: number, note: number) => {
    if (!listen || demo || !port || paused) return;
    try {
      void port.base.send(Uint8Array.of(0x90 | t, note, 100));
      setTimeout(() => { try { void port.base.send(Uint8Array.of(0x80 | t, note, 0)); } catch { /* port fermé */ } }, 180);
    } catch { /* port fermé */ }
  };

  /** Une piste cliquée : choisie ici et sur l'OP-Z. */
  const pick = (t: number) => { setSel(t); void session.current?.selectTrack(t); };

  const askWrite = () => {
    if (writeOn) { setWriteOn(false); return; }
    if (localStorage.getItem('samplez-roll-ok') === '1') setWriteOn(true); else setAsking(true);
  };

  // -- rendu -------------------------------------------------------------------------------------------------------
  if (!port) {
    return (
      <div className="screen">
        <h1>{L('écran', 'screen')}</h1>
        <p className="muted">{L('Connecte l’OP-Z (bouton connecter) ou lance la démo. Ferme l’app OP-Z de TE avant : l’OP-Z ne parle qu’à une app à la fois.', 'Connect the OP-Z (connect button) or start the demo. Close TE’s OP-Z app first: the OP-Z only talks to one app at a time.')}</p>
      </div>
    );
  }

  const track = project?.track(pat, sel);
  const stepCount = track ? Math.max(1, Math.min(16, track.step_count || 16)) : 16;
  // Longueur de pas : ×1 à ×8, ×16 (octet 9), déclenchée par un trig (octet 10, pas de tête de lecture).
  const mult = track ? stepMultiplier(track.step_length) : 1;
  const playStep = stepOf(sel, stepCount, mult);
  const values = sound(sel);
  const readAgo = state?.readAt ? Math.max(0, Math.round((now - state.readAt) / 1000)) : null;
  const status = paused ? L('en pause : un échange de fichiers est en cours', 'paused: a file transfer is running')
    : !state?.connected ? L('connexion à l’OP-Z…', 'connecting to the OP-Z…')
      : state.reading ? L('lecture du projet…', 'reading the project…')
        : state.changed ? (playing ? L('modifié sur l’OP-Z : relu à l’arrêt', 'changed on the OP-Z: read again when stopped') : L('modifications sur l’OP-Z : relecture…', 'changes on the OP-Z: reading again…'))
          : readAgo !== null ? `${L('à jour', 'up to date')}${readAgo > 2 ? L(` (lu il y a ${readAgo} s)`, ` (read ${readAgo} s ago)`) : ''}` : L('en attente du projet…', 'waiting for the project…');
  const editable = !!project && !paused && !!state?.connected;
  const playPos = playStep >= 0 ? playStep : null;
  const writeStatus = state?.writing === 'pending' ? L('notes à envoyer…', 'notes to send…') : state?.writing === 'sending' ? L('envoi des notes…', 'sending the notes…')
    : state?.writing === 'checking' ? L('vérification…', 'checking…') : null;

  return (
    <div className="screen">
      <div className="row wrap screen-head">
        <h1>{L('écran', 'screen')}</h1>
        <span className={`dot ${state?.connected && !paused ? 'on' : ''}`} aria-hidden="true" />
        <span className="label" aria-live="polite">{status}</span>
        <span className="screen-facts">
          {state?.project != null && <span>{L('projet', 'project')} <strong>{state.project + 1}</strong></span>}
          <span>pattern <strong>{pat + 1}</strong></span>
          <span>tempo <strong>{transport.bpm ? Math.round(transport.bpm) : '—'}</strong></span>
          <span>{playing ? L('▶ lecture', '▶ playing') : L('■ arrêt', '■ stopped')}</span>
        </span>
        {!demo && state?.connected && !clock.current.at && Date.now() - noteAt < 4000 && (
          <span className="label screen-hint" title={L('Réglages MIDI de l’OP-Z (manuel p.57) : tiens tempo + écran ; la touche 5 active l’envoi de l’horloge (clock out).', 'The OP-Z’s MIDI settings (manual p.57): hold tempo + screen; key 5 turns on clock out.')}>
            {L('pas d’horloge MIDI reçue : sur l’OP-Z, tiens tempo + écran puis appuie sur 5 (clock out)', 'no MIDI clock received: on the OP-Z, hold tempo + screen, then press 5 (clock out)')}
          </span>
        )}
        <span className="row" style={{ marginLeft: 'auto' }}>
          {!demo && <Scope active={active} />}
          <label className="check"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> {L('suivre la piste de l’OP-Z', 'follow the OP-Z’s track')}</label>
          <button type="button" className="btn small" disabled={paused || !state?.connected} onClick={() => session.current?.refresh()}>{L('relire', 'reload')}</button>
        </span>
      </div>

      {!project ? (
        <p className="muted">{state?.connected ? L('Lecture du projet actif…', 'Reading the active project…') : L('En attente de l’OP-Z. Si rien ne vient, ferme l’app OP-Z de TE : l’OP-Z ne parle qu’à une app à la fois.', 'Waiting for the OP-Z. If nothing comes, close TE’s OP-Z app: the OP-Z only talks to one app at a time.')}</p>
      ) : (
        <div className="screen-grid">
          <ul className="screen-tracks" aria-label={L('Pistes', 'Tracks')}>
            {TRACK_LABELS.map((label, t) => {
              const tr = project.track(pat, t);
              const notes = Array.from({ length: 16 }, (_, s) => project.notes(pat, t, s).length).reduce((a, b) => a + b, 0);
              const lit = now - (hits.get(t) ?? 0) < 160;
              return (
                <li key={t}>
                  <button type="button" className={`screen-track ${t === sel ? 'sel' : ''} ${project.muted(pat, t) ? 'muted' : ''}`}
                    aria-pressed={t === sel} onClick={() => pick(t)}>
                    <span className={`led ${lit ? 'on' : ''}`} aria-hidden="true" />
                    <span className="name">{label}</span>
                    <span className="plug" title={plugTitle(tr.plug)}>{t < 12 ? plugName(tr.plug) : ''}</span>
                    <span className="meta">{project.muted(pat, t) ? L('muet', 'muted') : notes ? `${notes} n.` : ''}</span>
                  </button>
                </li>
              );
            })}
          </ul>

          <section className="screen-main" aria-label={L('Séquence', 'Sequence')}>
            <div className="row seq-head">
              <h2>{TRACK_LABELS[sel]} <span className="label">· {stepCount} {L('pas', 'steps')}{track && track.step_length > 1 ? ` · ${stepLengthLabel(track.step_length)}` : ''}{track && sel < 12 ? ` · ${plugName(track.plug)}` : ''}</span></h2>
              <button type="button" className={`btn small ${view === 'piano' ? 'on' : ''}`} aria-pressed={view === 'piano'}
                onClick={() => setView(view === 'piano' ? 'pas' : 'piano')}>{view === 'piano' ? L('fermer le piano roll', 'close the piano roll') : 'piano roll'}</button>
              {view === 'piano' && (
                <span className="row roll-tools">
                  <label className="check"><input type="checkbox" checked={listen} onChange={(e) => setListen(e.target.checked)} disabled={demo} /> {L('écouter', 'listen')}</label>
                  <button type="button" className={`btn small ${writeOn ? 'on' : ''}`} aria-pressed={writeOn} disabled={!editable} onClick={askWrite}>
                    {writeOn ? L('modification : oui', 'editing: on') : L('modifier les notes', 'edit the notes')}
                  </button>
                  <button type="button" className="btn small" disabled={!state?.canUndo || !editable} onClick={() => session.current?.undo()}>{L('annuler', 'undo')}</button>
                  {writeStatus && <span className="label" aria-live="polite">{writeStatus}</span>}
                </span>
              )}
            </div>
            {state?.writeError && <p className="msg error" role="alert">{state.writeError}</p>}
            {asking && (
              <div className="roll-ask" role="dialog" aria-label={L('Modifier les notes sur l’OP-Z', 'Edit the notes on the OP-Z')}>
                <p>{L('Chaque modification remplace le pattern en cours dans la mémoire de l’OP-Z, comme l’app de TE le fait. Si tu changes la même chose sur l’OP-Z au même moment, la version de l’écran l’emporte. « Annuler » remet le pattern d’avant. Fais un backup avant si ce projet compte.',
                  'Each change replaces the current pattern in the OP-Z’s memory, as TE’s app does. If you change the same thing on the OP-Z at the same moment, the screen’s version wins. “Undo” brings back the pattern from before. Back up first if this project matters.')}</p>
                <span className="row">
                  <button type="button" className="btn small" onClick={() => { localStorage.setItem('samplez-roll-ok', '1'); setAsking(false); setWriteOn(true); }}>{L('activer', 'turn on')}</button>
                  <button type="button" className="btn small ghost" onClick={() => setAsking(false)}>{L('pas maintenant', 'not now')}</button>
                </span>
              </div>
            )}
            {view === 'piano' ? (
              <PianoRoll project={project} pat={pat} track={sel} stepCount={stepCount} playPos={playPos}
                editable={editable && writeOn}
                onEdit={(apply) => session.current?.edit({ pattern: pat, track: sel, apply })}
                onAudition={(n) => audition(sel, n)} onUndo={() => session.current?.undo()}
                paramName={(p) => (p === 'p1' || p === 'p2') && track && sel < 12 ? plugView(track.plug).labels[p === 'p1' ? 0 : 1] : PARAM_LABEL[p] ?? p} />
            ) : (<>
            <div className="steps" role="grid" aria-label={L(`Pas de ${TRACK_LABELS[sel]}`, `Steps of ${TRACK_LABELS[sel]}`)}>
              {Array.from({ length: 16 }, (_, s) => {
                const notes = project.notes(pat, sel, s);
                const step = project.step(pat, sel, s);
                const locks = Object.keys(step.locks);
                return (
                  <div key={s} role="gridcell" className={`step ${s >= stepCount ? 'off' : ''} ${notes.length ? 'on' : ''} ${s === playStep ? 'now' : ''}`}
                    title={locks.length ? `${L('verrous', 'locks')} : ${locks.map((l) => (l === 'p1' || l === 'p2') && track && sel < 12 ? plugView(track.plug).labels[l === 'p1' ? 0 : 1] : PARAM_LABEL[l] ?? l).join(', ')}` : undefined}>
                    <span className="n">{s + 1}</span>
                    <span className="notes">{notes.map((n) => noteName(n.note)).join(' ')}</span>
                    {notes.length > 0 && <span className="vel" style={{ width: `${Math.round((Math.max(...notes.map((n) => n.velocity)) / 127) * 100)}%` }} />}
                    {locks.length > 0 && <span className="lock" aria-label={L('verrou de paramètre', 'parameter lock')}>●</span>}
                  </div>
                );
              })}
            </div>

            <h3>{L(`pattern ${pat + 1} : toutes les pistes`, `pattern ${pat + 1}: all tracks`)}</h3>
            <div className="overview" role="img" aria-label={L('Vue d’ensemble du pattern', 'Pattern overview')}>
              {TRACK_LABELS.slice(0, 11).map((label, t) => {
                const n = Math.max(1, Math.min(16, project.track(pat, t).step_count || 16));
                return (
                  <button key={t} type="button" className={`ov-row ${t === sel ? 'sel' : ''}`} onClick={() => pick(t)} aria-label={label}>
                    <span className="ov-name">{label}</span>
                    {Array.from({ length: 16 }, (_, s) => (
                      <span key={s} className={`ov ${s >= n ? 'off' : ''} ${project.notes(pat, t, s).length ? 'on' : ''} ${s === stepOf(t, n, stepMultiplier(project.track(pat, t).step_length)) ? 'now' : ''}`} />
                    ))}
                  </button>
                );
              })}
            </div>

            </>)}

            <h3>{L('patterns du projet', 'the project’s patterns')}</h3>
            <div className="patterns">
              {Array.from({ length: 16 }, (_, i) => (
                <span key={i} className={`pt ${i === pat ? 'cur' : ''} ${project.patternHasNotes(i) ? 'notes' : project.patternInUse(i) ? 'used' : ''}`}
                  title={i === pat ? L('pattern en cours', 'current pattern') : project.patternHasNotes(i) ? L('des notes', 'has notes') : L('vide', 'empty')}>{i + 1}</span>
              ))}
            </div>
          </section>

          <section className="screen-sound" aria-label={L(`Son de ${TRACK_LABELS[sel]}`, `Sound of ${TRACK_LABELS[sel]}`)}>
            <h2>{L('son', 'sound')} <span className="label">· {TRACK_LABELS[sel]}{sel < 12 && track ? ` · ${plugName(track.plug)}` : ''}</span></h2>
            {sel < 12 && track && plugView(track.plug).summary && <p className="label plug-summary">{plugView(track.plug).summary}</p>}
            {!values ? <p className="label">—</p> : PAGES.map((page, pi) => (
              <fieldset key={pi} className={`page ${pi < 4 && state?.page === pi ? 'page-on' : ''}`}
                title={pi < 4 && state?.page === pi ? L('la page des molettes en ce moment sur l’OP-Z', 'the dial page on the OP-Z right now') : undefined}>
                <legend>
                  {page.led && <span className={`page-led ${page.led}`} title={`page ${LED_NAME[page.led]}`} aria-hidden="true" />}
                  {page.title()}
                </legend>
                {page.params.map((param, i) => {
                  const v = values[proj.PARAMS.indexOf(param)] ?? 0;
                  const dial = page.led ? DIALS[i]! : null;
                  const pv = sel < 12 && track ? plugView(track.plug) : null;
                  const named = pv && (param === 'p1' || param === 'p2') ? pv.labels[param === 'p1' ? 0 : 1] : null;
                  const bipolar = !!pv && ((param === 'p1' && pv.p1Bipolar) || (param === 'p2' && pv.p2Bipolar));
                  const name = named ?? PARAM_LABEL[param];
                  const tip = [dial ? DIAL_NAME[dial] : null, named && pv?.custom ? L(`${param.toUpperCase()} de ${pv.name}`, `${pv.name}’s ${param.toUpperCase()}`) : null,
                    bipolar ? L('repère au centre', 'centre mark') : null].filter(Boolean).join(' · ');
                  return (
                    <label key={param} className={`knob ${dial ? `dial-${dial}` : ''} ${bipolar ? 'bipolar' : ''}`} title={tip || undefined}>
                      <span className="row"><span className={named && pv?.custom ? 'custom-name' : undefined}>{name}</span><span className="label">{knobDisplay(v, bipolar)}</span></span>
                      <input type="range" min={0} max={255} value={v} disabled={!editable} style={{ ['--pct' as string]: `${(v / 255) * 100}%` }}
                        onChange={(e) => edit(sel, param, Number(e.target.value))} />
                    </label>
                  );
                })}
              </fieldset>
            ))}
            <p className="label">{editable ? L('Les réglages changent tout de suite sur l’OP-Z, dans le pattern en cours.', 'Settings change right away on the OP-Z, in the current pattern.') : L('Modification possible une fois le projet lu.', 'Editing becomes possible once the project is read.')}</p>
            {session.current && state?.connected && (
              <details className="screen-diag">
                <summary className="label">{L('diagnostic : messages de l’OP-Z', 'diagnostic: messages from the OP-Z')}</summary>
                <p className="label">{L('Tourne une molette sur l’OP-Z et regarde quelle ligne bouge.', 'Turn a knob on the OP-Z and watch which row changes.')}</p>
                <table>
                  <tbody>
                    {[...session.current.seen].sort((a, b) => a[0] - b[0]).map(([id, m]) => (
                      <tr key={id} className={now - m.at < 600 ? 'hot' : ''}>
                        <td>${id.toString(16).padStart(2, '0')}</td><td>{m.n}</td><td>{m.len} o</td><td><code>{m.hex}</code></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <button type="button" className="btn small" onClick={() => void navigator.clipboard.writeText(
                  [...session.current!.seen].map(([id, m]) => `$${id.toString(16).padStart(2, '0')} n=${m.n} len=${m.len} ${m.hex}`).join('\n'))}>
                  {L('copier', 'copy')}</button>
              </details>
            )}
            {!demo && state?.connected && !heard && (
              <p className="label">{L('Les molettes de l’OP-Z ne bougent pas ici ? Allume son MIDI sortant : maintiens shift, va sur la piste module et appuie sur module, puis shift + 3 (la touche s’allume).',
                'OP-Z knobs not moving here? Turn on its outgoing MIDI: hold shift, go to the module track and press module, then shift + 3 (the key lights up).')}</p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
