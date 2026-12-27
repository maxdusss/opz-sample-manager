// Le transport de l'OP-Z partagé entre onglets : le dernier tempo connu (lu par l'onglet écran : horloge MIDI ou bloc
// global du projet), et les départs et arrêts de lecture datés, pour que le tape s'y synchronise.

import { liveMidi, type LiveMidi } from './webmidi';

let tempo = 0;
const listeners = new Set<() => void>();
export const getOpzTempo = () => tempo;
export function setOpzTempo(bpm: number) {
  const v = Math.round(bpm * 10) / 10;
  if (!(v > 0) || v === tempo) return;
  tempo = v;
  for (const f of listeners) f();
}
export function subscribeOpzTempo(f: () => void) { listeners.add(f); return () => { listeners.delete(f); }; }

// -- lecture -------------------------------------------------------------------------------------------------------

let playing = false;
const playListeners = new Set<(playing: boolean, at: number) => void>();
export const isOpzPlaying = () => playing;
/** L'OP-Z vient de partir ou de s'arrêter ; `at` : performance.now() à la réception du message. */
export function noteOpzPlay(on: boolean, at = performance.now()) {
  if (on === playing) return;
  playing = on;
  for (const f of playListeners) f(on, at);
}
export function subscribeOpzPlay(f: (playing: boolean, at: number) => void) { playListeners.add(f); return () => { playListeners.delete(f); }; }

// L'horloge MIDI (si l'OP-Z l'envoie) donne aussi les départs et arrêts.
liveMidi.addEventListener('midi', (e) => {
  const m = (e as CustomEvent<LiveMidi>).detail;
  if (m.kind === 'start' || m.kind === 'continue') noteOpzPlay(true);
  else if (m.kind === 'stop') noteOpzPlay(false);
});

// -- commande : le tape peut demander à l'OP-Z de partir (expérimental, par la session de l'onglet écran) -------------

let player: ((on: boolean) => Promise<void>) | null = null;
export function setOpzPlayer(f: ((on: boolean) => Promise<void>) | null) { player = f; }
/** Demande à l'OP-Z de partir ou de s'arrêter ; false s'il n'y a pas de session pour l'envoyer. */
export function requestOpzPlay(on: boolean): boolean { if (!player) return false; void player(on).catch(() => {}); return true; }

// -- les touches + et − de l'OP-Z (elles changent l'octave, que la $03 renvoie) -----------------------------------------

let nudger: ((dir: number) => void) | null = null;
/** Le tape prend les + et − de l'OP-Z (null : il les laisse à l'octave). */
export function setOpzNudger(f: ((dir: number) => void) | null) { nudger = f; ping(); }
export const wantsOpzNudge = () => !!nudger;
/** L'OP-Z a changé d'octave de `dir` ; true si le tape s'en est servi (l'octave est alors remise comme avant). */
export function noteOpzNudge(dir: number): boolean { if (!nudger) return false; nudger(dir); return true; }

// Les molettes d'une piste choisie servent de molettes de bande : on tient le bouton de cette piste sur l'OP-Z et on
// tourne. La session donne les crans (molette 0 verte, 1 bleue, 2 jaune, 3 rouge) puis remet le son de la piste.
let jogTrack: number | null = null;
let jogger: ((dial: number, delta: number) => void) | null = null;
export function setOpzJog(track: number | null, f: ((dial: number, delta: number) => void) | null) { jogTrack = f ? track : null; jogger = f; ping(); }
export const opzJogTrack = () => jogTrack;
export function noteOpzJog(dial: number, delta: number) { jogger?.(dial, delta); }

// -- apprendre une molette : on regarde quels octets bougent dans les messages de l'OP-Z pendant qu'on la tourne ------

export interface JogSource { cmd: number; len: number; idx: number; key: number | null }
const LEARN_KEY = 'samplez-tape-jog-learned';
let learned: JogSource | null = (() => { try { return JSON.parse(localStorage.getItem(LEARN_KEY) ?? 'null') as JogSource | null; } catch { return null; } })();
let learning: { prev: Map<string, Uint8Array>; hits: Map<string, { n: number; keys: Set<number> }>; frames: number } | null = null;
const lastBySource = new Map<string, number>();
export const learnedJog = () => learned;
export function clearLearnedJog() { learned = null; localStorage.removeItem(LEARN_KEY); }
export function startJogLearn() { learning = { prev: new Map(), hits: new Map(), frames: 0 }; }
/** Fin de l'écoute : la source la plus active, ou null ; `frames` : combien de messages sont arrivés pendant l'écoute. */
export function stopJogLearn(): { source: JogSource | null; frames: number; seen: string[] } {
  const l = learning; learning = null;
  if (!l) return { source: null, frames: 0, seen: [] };
  let best: [string, { n: number; keys: Set<number> }] | null = null;
  for (const e of l.hits) if (!best || e[1].n > best[1].n) best = e;
  const seen = [...l.hits].sort((a, b) => b[1].n - a[1].n).slice(0, 5).map(([k, v]) => `${k}×${v.n}`);
  if (!best || best[1].n < 3) return { source: null, frames: l.frames, seen };
  const [cmd, len, idx] = best[0].split(':').map(Number) as [number, number, number];
  const keys = [...best[1].keys];
  learned = { cmd, len, idx, key: keys.length === 1 && idx !== 0 ? keys[0]! : null };
  localStorage.setItem(LEARN_KEY, JSON.stringify(learned));
  return { source: learned, frames: l.frames, seen };
}

/** Chaque message reçu de l'OP-Z passe ici (sauf les positions, qui bougent tout le temps en lecture). */
export function noteOpzFrame(cmd: number, payload: Uint8Array) {
  if (cmd === 0x05) return;
  if (learning) {
    learning.frames++;
    const k = `${cmd}:${payload.length}`, prev = learning.prev.get(k);
    if (prev) for (let i = 0; i < payload.length; i++) if (payload[i] !== prev[i]) {
      const h = learning.hits.get(`${k}:${i}`) ?? { n: 0, keys: new Set<number>() };
      h.n++; h.keys.add(payload[0]!);
      learning.hits.set(`${k}:${i}`, h);
    }
    learning.prev.set(k, payload.slice());
    return;
  }
  const s = learned;
  if (!s || !jogger || cmd !== s.cmd || payload.length !== s.len || (s.key !== null && payload[0] !== s.key)) return;
  if (s.cmd === 0x0e && s.key === jogTrack) return; // déjà pris par la piste « molettes du tape »
  const id = `${cmd}:${s.key}`, v = payload[s.idx]!, was = lastBySource.get(id);
  lastBySource.set(id, v);
  if (was === undefined) return;
  let d = v - was;
  if (d > 127) d -= 256; else if (d < -128) d += 256;
  if (d) jogger(0, d);
}

// Double appui sur stop : l'OP-Z renvoie une $03 « arrêté » au second appui, peu après l'arrêt.
let stopAt = -1e9;
let doubleStop: (() => void) | null = null;
export function setOpzDoubleStop(f: (() => void) | null) { doubleStop = f; }
/** Une $03 sans le bit de lecture est arrivée (`changed` : c'était l'arrêt lui-même). */
export function noteOpzStopFrame(changed: boolean, at = performance.now()) {
  if (changed) { stopAt = at; return; }
  if (at - stopAt < 900) { stopAt = -1e9; doubleStop?.(); }
}

// -- lien : l'onglet écran garde sa session ouverte tant que le tape en a besoin -------------------------------------

let want = false, linked = false;
const linkListeners = new Set<() => void>();
const ping = () => { for (const f of linkListeners) f(); };
export const wantsOpzSession = () => want || !!nudger || jogTrack !== null || !!jogger;
export function setWantOpzSession(on: boolean) { if (on !== want) { want = on; ping(); } }
export const isOpzLinked = () => linked;
export function setOpzLinked(on: boolean) { if (on !== linked) { linked = on; if (!on) noteOpzPlay(false); ping(); } }
export function subscribeOpzLink(f: () => void) { linkListeners.add(f); return () => { linkListeners.delete(f); }; }
