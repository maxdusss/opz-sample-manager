import { useEffect, useMemo, useRef, useState } from 'react';
import { type Doc, project as proj } from '../vendor/opz-core/index.ts';
import { CC_PARAMS, ScreenSession, type ScreenState, type SharedPort, ccToByte } from '../live/screen';
import { type LiveMidi, liveMidi } from '../live/webmidi';
import { PianoRoll, stepLengthLabel, stepMultiplier } from './PianoRoll';
import { describePlug, knobDisplay } from '../core/engines';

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
const PAGES: { title: string; led: string | null; params: proj.Param[] }[] = [
  { title: 'sons', led: 'white', params: ['p1', 'p2', 'filter', 'resonance'] },
  { title: 'enveloppe', led: 'green', params: ['attack', 'decay', 'sustain', 'release'] },
  { title: 'LFO', led: 'blue', params: ['lfo_depth', 'lfo_speed', 'lfo_value', 'lfo_shape'] },
  { title: 'mix', led: 'yellow', params: ['fx1', 'fx2', 'pan', 'level'] },
  { title: 'jeu', led: null, params: ['portamento', 'note_style'] },
];
const DIALS = ['green', 'blue', 'yellow', 'red'] as const;
const DIAL_NAME = { green: 'molette verte', blue: 'molette bleue', yellow: 'molette jaune', red: 'molette rouge' };
const LED_NAME: Record<string, string> = { white: 'lumière blanche', green: 'lumière verte', blue: 'lumière bleue', yellow: 'lumière jaune' };
const PARAM_LABEL: Record<string, string> = {
  p1: 'P1', p2: 'P2', filter: 'filtre', resonance: 'résonance', attack: 'attaque', decay: 'déclin', sustain: 'maintien',
  release: 'relâche', lfo_depth: 'profondeur', lfo_speed: 'vitesse', lfo_value: 'destination', lfo_shape: 'forme',
  fx1: 'envoi FX 1', fx2: 'envoi FX 2', pan: 'pan', level: 'niveau', portamento: 'portamento', note_style: 'style de note',
};
const NOTE = ['Do', 'Do♯', 'Ré', 'Ré♯', 'Mi', 'Fa', 'Fa♯', 'Sol', 'Sol♯', 'La', 'La♯', 'Si'];
const noteName = (n: number) => `${NOTE[n % 12]}${Math.floor(n / 12) - 1}`;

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
    return [v.name, v.source ? `moteur ${v.source}` : null, v.summary, v.custom ? `P1 ${v.labels[0]}, P2 ${v.labels[1]}` : null]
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

  const askWrite = () => {
    if (writeOn) { setWriteOn(false); return; }
    if (localStorage.getItem('samplez-roll-ok') === '1') setWriteOn(true); else setAsking(true);
  };

  // -- rendu -------------------------------------------------------------------------------------------------------
  if (!port) {
    return (
      <div className="screen">
        <h1>écran</h1>
        <p className="muted">Connecte l’OP-Z (bouton connecter) ou lance la démo. Ferme l’app OP-Z de TE avant : l’OP-Z ne parle qu’à une app à la fois.</p>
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
  const status = paused ? 'en pause : un échange de fichiers est en cours'
    : !state?.connected ? 'connexion à l’OP-Z…'
      : state.reading ? 'lecture du projet…'
        : state.changed ? (playing ? 'modifié sur l’OP-Z : relu à l’arrêt' : 'modifications sur l’OP-Z : relecture…')
          : readAgo !== null ? `à jour${readAgo > 2 ? ` (lu il y a ${readAgo} s)` : ''}` : 'en attente du projet…';
  const editable = !!project && !paused && !!state?.connected;
  const playPos = playStep >= 0 ? playStep : null;
  const writeStatus = state?.writing === 'pending' ? 'notes à envoyer…' : state?.writing === 'sending' ? 'envoi des notes…'
    : state?.writing === 'checking' ? 'vérification…' : null;

  return (
    <div className="screen">
      <div className="row wrap screen-head">
        <h1>écran</h1>
        <span className={`dot ${state?.connected && !paused ? 'on' : ''}`} aria-hidden="true" />
        <span className="label" aria-live="polite">{status}</span>
        <span className="screen-facts">
          {state?.project != null && <span>projet <strong>{state.project + 1}</strong></span>}
          <span>pattern <strong>{pat + 1}</strong></span>
          <span>tempo <strong>{transport.bpm ? Math.round(transport.bpm) : '—'}</strong></span>
          <span>{playing ? '▶ lecture' : '■ arrêt'}</span>
        </span>
        {!demo && state?.connected && !clock.current.at && Date.now() - noteAt < 4000 && (
          <span className="label screen-hint" title="Réglages MIDI de l’OP-Z (manuel p.57) : tiens tempo + écran ; la touche 5 active l’envoi de l’horloge (clock out).">
            pas d’horloge MIDI reçue : sur l’OP-Z, tiens tempo + écran puis appuie sur 5 (clock out)
          </span>
        )}
        <span className="row" style={{ marginLeft: 'auto' }}>
          <label className="check"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> suivre la piste de l’OP-Z</label>
          <button type="button" className="btn small" disabled={paused || !state?.connected} onClick={() => session.current?.refresh()}>relire</button>
        </span>
      </div>

      {!project ? (
        <p className="muted">{state?.connected ? 'Lecture du projet actif…' : 'En attente de l’OP-Z. Si rien ne vient, ferme l’app OP-Z de TE : l’OP-Z ne parle qu’à une app à la fois.'}</p>
      ) : (
        <div className="screen-grid">
          <ul className="screen-tracks" aria-label="Pistes">
            {TRACK_LABELS.map((label, t) => {
              const tr = project.track(pat, t);
              const notes = Array.from({ length: 16 }, (_, s) => project.notes(pat, t, s).length).reduce((a, b) => a + b, 0);
              const lit = now - (hits.get(t) ?? 0) < 160;
              return (
                <li key={t}>
                  <button type="button" className={`screen-track ${t === sel ? 'sel' : ''} ${project.muted(pat, t) ? 'muted' : ''}`}
                    aria-pressed={t === sel} onClick={() => setSel(t)}>
                    <span className={`led ${lit ? 'on' : ''}`} aria-hidden="true" />
                    <span className="name">{label}</span>
                    <span className="plug" title={plugTitle(tr.plug)}>{t < 12 ? plugName(tr.plug) : ''}</span>
                    <span className="meta">{project.muted(pat, t) ? 'muet' : notes ? `${notes} n.` : ''}</span>
                  </button>
                </li>
              );
            })}
          </ul>

          <section className="screen-main" aria-label="Séquence">
            <div className="row seq-head">
              <h2>{TRACK_LABELS[sel]} <span className="label">· {stepCount} pas{track && track.step_length > 1 ? ` · ${stepLengthLabel(track.step_length)}` : ''}{track && sel < 12 ? ` · ${plugName(track.plug)}` : ''}</span></h2>
              <button type="button" className={`btn small ${view === 'piano' ? 'on' : ''}`} aria-pressed={view === 'piano'}
                onClick={() => setView(view === 'piano' ? 'pas' : 'piano')}>{view === 'piano' ? 'fermer le piano roll' : 'piano roll'}</button>
              {view === 'piano' && (
                <span className="row roll-tools">
                  <label className="check"><input type="checkbox" checked={listen} onChange={(e) => setListen(e.target.checked)} disabled={demo} /> écouter</label>
                  <button type="button" className={`btn small ${writeOn ? 'on' : ''}`} aria-pressed={writeOn} disabled={!editable} onClick={askWrite}>
                    {writeOn ? 'modification : oui' : 'modifier les notes'}
                  </button>
                  <button type="button" className="btn small" disabled={!state?.canUndo || !editable} onClick={() => session.current?.undo()}>annuler</button>
                  {writeStatus && <span className="label" aria-live="polite">{writeStatus}</span>}
                </span>
              )}
            </div>
            {state?.writeError && <p className="msg error" role="alert">{state.writeError}</p>}
            {asking && (
              <div className="roll-ask" role="dialog" aria-label="Modifier les notes sur l’OP-Z">
                <p>Chaque modification remplace le pattern en cours dans la mémoire de l’OP-Z, comme l’app de TE le fait. Si tu changes
                  la même chose sur l’OP-Z au même moment, la version de l’écran l’emporte. « Annuler » remet le pattern d’avant.
                  Fais un backup avant si ce projet compte.</p>
                <span className="row">
                  <button type="button" className="btn small" onClick={() => { localStorage.setItem('samplez-roll-ok', '1'); setAsking(false); setWriteOn(true); }}>activer</button>
                  <button type="button" className="btn small ghost" onClick={() => setAsking(false)}>pas maintenant</button>
                </span>
              </div>
            )}
            {view === 'piano' ? (
              <PianoRoll project={project} pat={pat} track={sel} stepCount={stepCount} playPos={playPos}
                editable={editable && writeOn}
                onEdit={(apply) => session.current?.edit({ pattern: pat, track: sel, apply })}
                onAudition={(n) => audition(sel, n)} onUndo={() => session.current?.undo()} />
            ) : (<>
            <div className="steps" role="grid" aria-label={`Pas de ${TRACK_LABELS[sel]}`}>
              {Array.from({ length: 16 }, (_, s) => {
                const notes = project.notes(pat, sel, s);
                const step = project.step(pat, sel, s);
                const locks = Object.keys(step.locks);
                return (
                  <div key={s} role="gridcell" className={`step ${s >= stepCount ? 'off' : ''} ${notes.length ? 'on' : ''} ${s === playStep ? 'now' : ''}`}
                    title={locks.length ? `verrous : ${locks.map((l) => (l === 'p1' || l === 'p2') && track && sel < 12 ? plugView(track.plug).labels[l === 'p1' ? 0 : 1] : PARAM_LABEL[l] ?? l).join(', ')}` : undefined}>
                    <span className="n">{s + 1}</span>
                    <span className="notes">{notes.map((n) => noteName(n.note)).join(' ')}</span>
                    {notes.length > 0 && <span className="vel" style={{ width: `${Math.round((Math.max(...notes.map((n) => n.velocity)) / 127) * 100)}%` }} />}
                    {locks.length > 0 && <span className="lock" aria-label="verrou de paramètre">●</span>}
                  </div>
                );
              })}
            </div>

            <h3>pattern {pat + 1} : toutes les pistes</h3>
            <div className="overview" role="img" aria-label="Vue d’ensemble du pattern">
              {TRACK_LABELS.slice(0, 11).map((label, t) => {
                const n = Math.max(1, Math.min(16, project.track(pat, t).step_count || 16));
                return (
                  <button key={t} type="button" className={`ov-row ${t === sel ? 'sel' : ''}`} onClick={() => setSel(t)} aria-label={label}>
                    <span className="ov-name">{label}</span>
                    {Array.from({ length: 16 }, (_, s) => (
                      <span key={s} className={`ov ${s >= n ? 'off' : ''} ${project.notes(pat, t, s).length ? 'on' : ''} ${s === stepOf(t, n, stepMultiplier(project.track(pat, t).step_length)) ? 'now' : ''}`} />
                    ))}
                  </button>
                );
              })}
            </div>

            </>)}

            <h3>patterns du projet</h3>
            <div className="patterns">
              {Array.from({ length: 16 }, (_, i) => (
                <span key={i} className={`pt ${i === pat ? 'cur' : ''} ${project.patternHasNotes(i) ? 'notes' : project.patternInUse(i) ? 'used' : ''}`}
                  title={i === pat ? 'pattern en cours' : project.patternHasNotes(i) ? 'des notes' : 'vide'}>{i + 1}</span>
              ))}
            </div>
          </section>

          <section className="screen-sound" aria-label={`Son de ${TRACK_LABELS[sel]}`}>
            <h2>son <span className="label">· {TRACK_LABELS[sel]}{sel < 12 && track ? ` · ${plugName(track.plug)}` : ''}</span></h2>
            {sel < 12 && track && plugView(track.plug).summary && <p className="label plug-summary">{plugView(track.plug).summary}</p>}
            {!values ? <p className="label">—</p> : PAGES.map((page, pi) => (
              <fieldset key={page.title} className={`page ${pi < 4 && state?.page === pi ? 'page-on' : ''}`}
                title={pi < 4 && state?.page === pi ? 'la page des molettes en ce moment sur l’OP-Z' : undefined}>
                <legend>
                  {page.led && <span className={`page-led ${page.led}`} title={`page ${LED_NAME[page.led]}`} aria-hidden="true" />}
                  {page.title}
                </legend>
                {page.params.map((param, i) => {
                  const v = values[proj.PARAMS.indexOf(param)] ?? 0;
                  const dial = page.led ? DIALS[i]! : null;
                  const pv = sel < 12 && track ? plugView(track.plug) : null;
                  const named = pv && (param === 'p1' || param === 'p2') ? pv.labels[param === 'p1' ? 0 : 1] : null;
                  const bipolar = !!pv && ((param === 'p1' && pv.p1Bipolar) || (param === 'p2' && pv.p2Bipolar));
                  const name = named ?? PARAM_LABEL[param];
                  const tip = [dial ? DIAL_NAME[dial] : null, named && pv?.custom ? `${param.toUpperCase()} de ${pv.name}` : null,
                    bipolar ? 'repère au centre' : null].filter(Boolean).join(' · ');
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
            <p className="label">{editable ? 'Les réglages changent tout de suite sur l’OP-Z, dans le pattern en cours.' : 'Modification possible une fois le projet lu.'}</p>
          </section>
        </div>
      )}
    </div>
  );
}
