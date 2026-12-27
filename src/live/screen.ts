// L'écran de l'OP-Z : la session « app » (StateSync) que l'app de TE utilise, en lecture, plus l'écriture du son d'une
// piste. Recherche : OP-FREE research/patterns.md §5, presets.md.
//
//   hello `$00` chaque seconde  ->  `$01` ; au premier : `$07` (pattern et projet en cours) et la partie 0 de la banque
//   du projet actif (16 patterns, 342 272 octets compressés) ; chaque partie suivante arrive après notre `$0B`.
//   `$08` : l'OP-Z renvoie toute la banque (lecture seule).
//   `$02` : les modifications de pattern, en petits morceaux numérotés (`u16 numéro, u16 décalage, u8 adresse du
//   pattern, u8 longueur, u8 type` + les octets) : type 0 = écrire ces octets ; on les applique à notre copie, sans
//   relire tout le projet. Un numéro manquant ou un autre type (effacer une piste, copier un pattern…) : relecture.
//   `$03` lecture et piste active · `$05` le pas de chaque piste · `$06` la page des molettes · `$0E` de l'OP-Z : le
//   son d'une piste dont une molette a tourné. (Notes de zoon, dev/docs/protocol.md, d'après le code de l'app de TE.)
//   `$0E` (piste + 18 octets) : change le son de la piste dans le pattern actif (prouvé sur l'appareil, notes d'OP-FREE).
//   `$09`/`$0A` envoyés par nous : remplacent les patterns 1…N du projet actif, en mémoire (prouvé, notes d'OP-FREE) ;
//   l'OP-Z accuse chaque partie avec `$0B`, refuse une partie fautive avec `$08 FF FF FF FF`. Règles (patterns.md §7.8) :
//   patterns entiers, au plus 65 504 octets compressés, le projet pris à l'adresse de l'OP-Z, relu ensuite par `$08`.
//   Cet envoi ne marque pas le projet à enregistrer (notes de zoon) : il reste en mémoire ; à vérifier sur l'appareil.
//
// La session partage le port MIDI avec le service de fichiers : elle doit être arrêtée pendant un push ou un backup.

import { zlibSync } from 'fflate';
import { noteOpzFrame, noteOpzJog, noteOpzNudge, noteOpzPlay, noteOpzStopFrame, opzJogTrack } from './optempo';

/** La molette (0 verte, 1 bleue, 2 jaune, 3 rouge) de chaque octet du son, sur les pages de l'OP-Z. */
const DIAL_OF: Record<number, number> = { 0: 0, 1: 1, 8: 2, 9: 3, 2: 0, 3: 1, 4: 2, 5: 3, 13: 0, 14: 1, 15: 2, 16: 3, 6: 0, 7: 1, 10: 2, 11: 3 };
import {
  BANK_CHUNK, type Transport, project as proj, bankAckFrame, bankRequestFrame, concat, decodeFrame, decompress, frame,
  readU16le, soundFrame, stateSyncClientHello, u16le,
} from '../vendor/opz-core/index.ts';
import { L } from '../i18n';

/** Le son des 16 pistes dans un pattern : 18 octets par piste, à partir de cet octet. */
const SOUND_AT = 21_056;

/** Au-delà, le décalage 16 bits des parties reçues par l'OP-Z reboucle sur le début (patterns.md §5). */
export const MAX_UPLOAD = 65_504;

/** Les trames `$09`/`$0A` qui remplacent les patterns 1…N du projet `project` (0-9) par `prefix` (N patterns entiers). */
export function bankUploadFrames(prefix: Uint8Array, project: number, transfer: number): Uint8Array[] {
  if (!Number.isInteger(project) || project < 0 || project > 9) throw new Error(L('projet hors de 1 à 10', 'project outside 1 to 10'));
  if (!prefix.length || prefix.length % proj.PATTERN_SIZE || prefix.length > proj.BANK_SIZE) throw new Error(L('patterns entiers seulement', 'whole patterns only'));
  const z = zlibSync(prefix, { level: 9 });
  if (z.length > MAX_UPLOAD) throw new Error(L('projet trop chargé pour un envoi en direct', 'project too full to send live'));
  const out: Uint8Array[] = [];
  for (let i = 0, n = 0; i < z.length; i += BANK_CHUNK, n++) {
    const last = i + BANK_CHUNK >= z.length;
    out.push(frame(last ? 0x0a : 0x09, concat(Uint8Array.of(project << 4, 0), u16le(transfer), u16le(n), z.subarray(i, i + BANK_CHUNK))));
  }
  return out;
}

/** Une modification de notes : appliquée à une copie du projet, sur la piste `track` du pattern `pattern`. */
export interface NoteEdit { pattern: number; track: number; apply: (p: proj.Project) => void; undo?: boolean }

/** Les notes d'une piste, pour vérifier que l'OP-Z a bien pris l'envoi. */
const signature = (p: proj.Project, pattern: number, track: number) => JSON.stringify([
  p.track(pattern, track).step_count, p.track(pattern, track).step_length,
  Array.from({ length: proj.STEPS }, (_, s) => p.notes(pattern, track, s).map((n) => [n.note, n.velocity, n.duration, n.micro])),
  Array.from({ length: proj.STEPS }, (_, s) => p.step(pattern, track, s).locks)]);

interface Snapshot { patterns: Map<number, Uint8Array>; tracks: [number, number][] }

export type WriteState = 'idle' | 'pending' | 'sending' | 'checking';

export const CLIENT_ID = 0x4242;

export interface ScreenState {
  connected: boolean;
  /** Banque du projet actif (16 patterns) et son adresse : projet × 16 + pattern. */
  bank: Uint8Array | null;
  address: number | null;
  /** Dernière `$07` : pattern et projet en cours. */
  pattern: number | null;
  /** Le tempo du projet actif (son bloc global, `$0C`), en BPM. */
  tempo?: number;
  project: number | null;
  /** Heure (ms) de la dernière banque reçue. */
  readAt: number | null;
  /** Une relecture est en cours. */
  reading: boolean;
  /** L'OP-Z a signalé des modifications depuis la dernière lecture. */
  changed: boolean;
  /** Écriture des notes : en attente, en cours d'envoi, en vérification. */
  writing: WriteState;
  writeError: string | null;
  canUndo: boolean;
  /** `$03` : la lecture et la piste active de l'OP-Z. */
  play: { playing: boolean; track: number } | null;
  /** `$05` : le pas en cours de chaque piste (0-15), reçu à `at` (performance.now). */
  positions: { steps: number[]; at: number } | null;
  /** `$06` : la page des molettes (0 sons, 1 enveloppe, 2 LFO, 3 mix). */
  page: number | null;
  /** Modifications appliquées sans relire le projet. */
  deltas: number;
}

/** Un morceau de `$02`. */
export interface Delta { stamp: number; offset: number; address: number; type: number; data: Uint8Array }

/** Les morceaux d'un `$02`, ou null s'il est mal formé. */
export function decodeDeltas(p: Uint8Array): Delta[] | null {
  const out: Delta[] = [];
  for (let at = 0; at < p.length;) {
    if (at + 7 > p.length) return null;
    const n = p[at + 5]!;
    if (at + 7 + n > p.length) return null;
    out.push({ stamp: readU16le(p, at), offset: readU16le(p, at + 2), address: p[at + 4]!, type: p[at + 6]!, data: p.slice(at + 7, at + 7 + n) });
    at += 7 + n;
  }
  return out;
}

/** Un morceau de `$02`, tel que l'OP-Z l'écrit (pour l'OP-Z simulé et les tests). */
export function encodeDelta(d: Delta): Uint8Array {
  return concat(u16le(d.stamp & 0xffff), u16le(d.offset), Uint8Array.of(d.address, d.data.length, d.type), d.data);
}

export class ScreenSession {
  state: ScreenState = { connected: false, bank: null, address: null, pattern: null, project: null, readAt: null, reading: false,
    changed: false, writing: 'idle', writeError: null, canUndo: false,
    play: null, positions: null, page: null, deltas: 0 };
  private running = false;
  private loopDone: Promise<void> | null = null;
  private lastHello = 0;
  private lastAck = 0;
  private rx: { address: number; transfer: number; chunks: Uint8Array[] } | null = null;
  private lastChange = 0;
  private wantRefresh = false;
  /** L'OP-Z joue (horloge MIDI) : pas de relecture automatique, chaque relecture lui fait recompresser tout le projet
   *  et peut pousser un moteur gourmand (zoon) au-delà du processeur. Les relectures demandées restent permises. */
  playing = false;
  /** Calme demandé après la dernière modification signalée par l'OP-Z avant de relire. */
  calmMs = 2000;
  private asked = false;
  /** La dernière banque lue sur l'OP-Z ; `state.bank` y ajoute les modifications pas encore envoyées. */
  private device: Uint8Array | null = null;
  /** Le numéro de la dernière modification contenue dans `device` (celui du transfert, puis des `$02`). */
  private stamp: number | null = null;
  /** Les `$02` reçus pendant qu'une banque arrive : plus récents qu'elle, appliqués par-dessus. */
  private pending: Delta[] = [];
  private bankProject = -1;
  private queue: NoteEdit[] = [];
  private lastEdit = 0;
  private undos: Snapshot[] = [];
  private check: { expect: { pattern: number; track: number; sig: string }[]; tries: number; at: number } | null = null;
  /** L'OP-Z accuse-t-il les parties ? (null : pas encore su) */
  private acks: boolean | null = null;
  private partsSent = 0;
  /** Attente minimale entre deux envois après la dernière modification (les glisser-déposer en font plusieurs). */
  debounceMs = 250;

  /** `clock` en millisecondes (l'horloge virtuelle du simulateur dans les tests) ; `idle` laisse respirer la page
   *  entre deux tours quand le transport répond sans attendre. */
  constructor(
    private t: Transport, private onChange: (s: ScreenState) => void, private log: (m: string) => void = () => {},
    private clock: () => number = () => performance.now(), private idle: () => Promise<void> = async () => {},
  ) {}

  private emit(patch: Partial<ScreenState>) {
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }

  start() {
    if (this.running) return;
    this.asked = false;
    this.running = true;
    this.loopDone = this.loop();
  }

  /** Arrête la session et attend que la boucle ait rendu le port (avant un push ou un backup). */
  async stop() {
    this.running = false;
    await this.loopDone;
    this.loopDone = null;
    this.emit({ connected: false, reading: false });
  }

  /** Relire tout le projet actif. */
  refresh() {
    this.wantRefresh = true;
  }

  /** L'OP-Z joue ou s'arrête (d'après l'horloge MIDI). À l'arrêt, une relecture en attente part après le calme. */
  setPlaying(on: boolean) {
    this.playing = on;
    if (!on && this.state.changed) this.lastChange = Math.max(this.lastChange, this.clock() - this.calmMs + 500);
  }

  /** Modifier des notes : affiché tout de suite, envoyé à l'OP-Z après 250 ms sans autre modification. */
  edit(e: NoteEdit) {
    if (!this.device) return;
    this.queue.push(e);
    this.lastEdit = this.clock();
    this.emit({ bank: this.withQueue(this.device), writing: 'pending', writeError: null });
  }

  /** Remettre les patterns d'avant le dernier envoi. */
  undo() {
    const snap = this.undos.pop();
    if (!snap || !this.device) return;
    this.edit({ pattern: Math.max(...snap.patterns.keys()), track: snap.tracks[0]?.[1] ?? 0, undo: true, apply: (p) => {
      for (const [n, bytes] of snap.patterns) p.bank.set(bytes, n * proj.PATTERN_SIZE);
    } });
    // `edit` a ajouté une modification ; elle porte aussi les pistes à vérifier.
    const last = this.queue[this.queue.length - 1]!;
    (last as NoteEdit & { tracks?: [number, number][] }).tracks = snap.tracks;
    this.emit({ canUndo: this.undos.length > 0 });
  }

  private withQueue(base: Uint8Array): Uint8Array {
    if (!this.queue.length) return base;
    const p = new proj.Project(undefined, base);
    for (const e of this.queue) {
      try { e.apply(p); } catch (err) { this.log(`modification ignorée : ${(err as Error).message}`); }
    }
    return p.bank;
  }

  private jogLast: Uint8Array | null = null;
  private jogTimer = 0;
  /** Une molette de la piste « molette de bande » : les crans partent au tape, puis le son revient comme avant. */
  private jog(track: number, values: Uint8Array, at: number) {
    const base = this.device!.subarray(at, at + 18);
    const last = this.jogLast ?? base;
    for (let i = 0; i < 18; i++) {
      const d = values[i]! - last[i]!;
      if (d && DIAL_OF[i] !== undefined) noteOpzJog(DIAL_OF[i]!, d);
    }
    this.jogLast = values.slice();
    clearTimeout(this.jogTimer);
    // une fois la molette au repos, le son de la piste reprend ses valeurs (et la molette retrouve de la course)
    this.jogTimer = setTimeout(() => { this.jogLast = null; void this.t.send(soundFrame(track, [...base])); }, 300) as unknown as number;
  }

  /** Change le son d'une piste dans le pattern actif. */
  /** La dernière `$03` reçue (octave de la piste active, piste et lecture), renvoyée avec une autre piste. */
  private playRaw: Uint8Array | null = null;

  /** Rend `track` active sur l'OP-Z, comme l'app de TE : une `$03` de la réplique (son octave et la lecture gardés). */
  async selectTrack(track: number) {
    if (track < 0 || track > 15 || !this.state.connected) return;
    const raw = this.playRaw ?? Uint8Array.of(0, this.playing ? 0x10 : 0);
    if ((raw[1]! & 0x0f) === track) return;
    const next = Uint8Array.of(raw[0]!, (raw[1]! & 0xf0) | track);
    this.playRaw = next;
    await this.t.send(frame(0x03, next));
    this.emit({ play: { playing: (next[1]! & 0x10) !== 0, track } });
  }

  /**
   * Expérimental : demande à l'OP-Z de partir ou de s'arrêter, avec la même `$03` (bit de lecture changé). Pas sûr que
   * l'OP-Z l'accepte : on le saura à sa réponse (une `$03` qui revient avec la lecture changée).
   */
  async requestPlay(on: boolean) {
    if (!this.state.connected) return;
    const raw = this.playRaw ?? Uint8Array.of(0, this.playing ? 0x10 : 0);
    const next = Uint8Array.of(raw[0]!, on ? raw[1]! | 0x10 : raw[1]! & ~0x10);
    await this.t.send(frame(0x03, next));
  }

  async setSound(track: number, values: readonly number[]) {
    await this.t.send(soundFrame(track, values));
  }

  private async loop() {
    while (this.running) {
      const now = this.clock();
      if (now - this.lastHello >= 1000) {
        await this.t.send(stateSyncClientHello(CLIENT_ID));
        this.lastHello = now;
      }
      if (now - this.lastAck > 3500 && this.state.connected) this.emit({ connected: false });
      // Des modifications signalées, puis 2 s de calme, à l'arrêt seulement : on relit la banque.
      if (!this.rx && ((this.wantRefresh) || (this.state.changed && !this.playing && now - this.lastChange > this.calmMs))) {
        this.wantRefresh = false;
        await this.t.send(bankRequestFrame());
        this.emit({ reading: true });
      }
      // Vérification lente : une deuxième lecture.
      if (this.check && this.check.tries > 0 && !this.rx && !this.state.reading && now - this.check.at > 2000) {
        this.check.at = Infinity;
        await this.t.send(bankRequestFrame());
        this.emit({ reading: true });
      }
      // Des modifications de notes à envoyer, sur une banque à jour.
      if (this.queue.length && !this.rx && !this.state.reading && !this.check && now - this.lastEdit >= this.debounceMs) {
        if (this.state.changed) this.wantRefresh = true;
        else await this.upload();
      }
      const raw = await this.t.receive(31);
      await this.idle();
      if (!raw) continue;
      let f;
      try { f = decodeFrame(raw); } catch { continue; }
      await this.handle(f);
    }
  }

  /** Diagnostic : chaque type de message reçu, son nombre, sa longueur et ses premiers octets (le dernier reçu). */
  readonly seen = new Map<number, { n: number; len: number; hex: string; at: number }>();

  private async handle(f: { messageId: number; payload: Uint8Array }) {
    {
      noteOpzFrame(f.messageId, f.payload);
      const was = this.seen.get(f.messageId);
      this.seen.set(f.messageId, { n: (was?.n ?? 0) + 1, len: f.payload.length, at: Date.now(),
        hex: Array.from(f.payload.subarray(0, 24), (b) => b.toString(16).padStart(2, '0')).join(' ') });
      switch (f.messageId) {
        case 0x01:
          this.lastAck = this.clock();
          if (!this.state.connected) this.emit({ connected: true });
          // La banque ne vient d'elle-même qu'au début d'une session : si une autre (le service de fichiers) l'a
          // déjà ouverte, on la demande (lecture seule).
          if (!this.state.bank && !this.rx && !this.asked) { this.asked = true; this.wantRefresh = true; }
          break;
        case 0x02: {
          const ds = decodeDeltas(f.payload);
          if (!ds) { this.outOfStep(); break; }
          if (this.rx || !this.device) { this.pending.push(...ds); if (this.pending.length > 4096) this.pending.splice(0, this.pending.length - 4096); break; }
          this.applyDeltas(ds);
          break;
        }
        case 0x03:
          if (f.payload.length === 2) {
            const prev = this.playRaw;
            // + ou − sur l'OP-Z : l'octave change, la piste et la lecture non. Si le tape s'en sert, on remet l'octave.
            if (prev && (prev[1]! & 0x1f) === (f.payload[1]! & 0x1f) && prev[0] !== f.payload[0]) {
              const d = ((f.payload[0]! << 24) >> 24) - ((prev[0]! << 24) >> 24);
              if (noteOpzNudge(Math.sign(d))) {
                const back = Uint8Array.of(prev[0]!, f.payload[1]!);
                this.playRaw = back;
                void this.t.send(frame(0x03, back));
                break;
              }
            }
            this.playRaw = f.payload.slice();
            const play = { playing: (f.payload[1]! & 0x10) !== 0, track: f.payload[1]! & 0x0f };
            if (!play.playing && (!prev || (prev[1]! & 0x0f) === play.track)) noteOpzStopFrame(this.playing);
            if (play.playing !== this.state.play?.playing || play.track !== this.state.play?.track) {
              if (play.playing !== this.playing) noteOpzPlay(play.playing);
              this.playing = play.playing;
              this.emit({ play });
            }
          }
          break;
        case 0x0c: {
          // le bloc global du projet actif, compressé : son tempo (u16 à l'octet 516)
          try {
            const g = decompress(f.payload, proj.GLOBAL_SIZE);
            if (g.length >= 518) {
              const bpm = g[516]! | (g[517]! << 8);
              if (bpm >= 20 && bpm <= 300 && bpm !== this.state.tempo) this.emit({ tempo: bpm });
            }
          } catch { /* un bloc illisible : on garde le tempo d'avant */ }
          break;
        }
        case 0x05:
          if (f.payload.length === 17) this.emit({ positions: { steps: Array.from(f.payload.subarray(0, 16), (b) => b >> 4), at: performance.now() } });
          break;
        case 0x06:
          if (f.payload.length === 4) {
            const page = (readU16le(f.payload, 0) >> 6) & 3;
            if (page !== this.state.page) this.emit({ page });
          }
          break;
        case 0x0e:
          // Une molette a tourné sur l'OP-Z : le son de la piste dans le pattern en cours.
          if (f.payload.length === 19 && this.device && this.state.pattern != null && f.payload[0]! === opzJogTrack()) {
            this.jog(f.payload[0]!, f.payload.subarray(1), this.state.pattern * proj.PATTERN_SIZE + SOUND_AT + 18 * f.payload[0]!);
            break;
          }
          if (f.payload.length === 19 && this.device && this.state.pattern != null && f.payload[0]! < 16) {
            const at = this.state.pattern * proj.PATTERN_SIZE + SOUND_AT + 18 * f.payload[0]!;
            this.device = this.device.slice();
            this.device.set(f.payload.subarray(1), at);
            this.emit({ bank: this.withQueue(this.device) });
          }
          break;
        case 0x07:
          if (f.payload.length === 20) {
            // Octet 17 : l'adresse du pattern en cours (projet × 16 + pattern), pas le pattern seul (patterns.md §5).
            const pattern = f.payload[17]! & 0x0f, project = f.payload[19]!;
            if (project > 9) break;
            if (pattern !== this.state.pattern || project !== this.state.project) this.emit({ pattern, project });
          }
          break;
        case 0x09:
        case 0x0a:
          await this.part(f.messageId === 0x0a, f.payload);
          break;
      }
    }
  }

  /** Applique les `$02` à la banque, dans l'ordre de leurs numéros. Un trou ou une opération qu'on ne rejoue pas :
   *  la copie n'est plus sûre, on la relira (à l'arrêt). */
  private applyDeltas(ds: Delta[]) {
    if (!this.device || this.stamp === null) return;
    let bank: Uint8Array | null = null, n = 0;
    for (const d of ds) {
      if (((this.stamp - d.stamp) & 0xffff) < 0x8000) continue; // déjà dans la banque
      if (d.stamp !== ((this.stamp + 1) & 0xffff) || d.type !== 0 || d.offset + d.data.length > proj.PATTERN_SIZE) { this.outOfStep(); break; }
      this.stamp = d.stamp;
      if (d.address >> 4 !== this.bankProject) continue; // un autre projet
      bank ??= this.device.slice();
      bank.set(d.data, (d.address & 0x0f) * proj.PATTERN_SIZE + d.offset);
      n++;
    }
    if (bank) {
      this.device = bank;
      this.emit({ bank: this.withQueue(bank), deltas: this.state.deltas + n, readAt: Date.now() });
    }
  }

  /** Notre copie a manqué quelque chose : relecture, comme avant (pas pendant la lecture). */
  private outOfStep() {
    this.lastChange = this.clock();
    if (!this.state.changed) this.emit({ changed: true });
  }

  private async part(final: boolean, p: Uint8Array) {
    if (p.length < 7 || p.length - 6 > BANK_CHUNK) { this.rx = null; await this.t.send(bankRequestFrame()); return; }
    const address = readU16le(p, 0), transfer = readU16le(p, 2), index = readU16le(p, 4);
    if (index === 0) this.rx = { address, transfer, chunks: [] };
    else if (!this.rx || this.rx.transfer !== transfer || this.rx.chunks.length !== index) {
      this.rx = null;
      await this.t.send(bankRequestFrame());
      return;
    }
    this.rx!.chunks.push(p.slice(6));
    if (!final) { await this.t.send(bankAckFrame(transfer, index)); return; }
    const rx = this.rx!;
    this.rx = null;
    const z = new Uint8Array(rx.chunks.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of rx.chunks) { z.set(c, o); o += c.length; }
    let bank: Uint8Array;
    try { bank = decompress(z, proj.BANK_SIZE); } catch { bank = new Uint8Array(0); }
    if (bank.length !== proj.BANK_SIZE) { this.log('banque illisible : on la redemande'); await this.t.send(bankRequestFrame()); return; }
    this.device = bank;
    this.stamp = rx.transfer;
    this.bankProject = rx.address >> 4;
    const later = this.pending;
    this.pending = [];
    if (later.length) {
      // Les modifications arrivées pendant le transfert, par-dessus (applyDeltas émet ; on refait l'état plus bas).
      this.applyDeltas(later);
      bank = this.device;
    }
    let writing = this.state.writing, writeError = this.state.writeError;
    if (this.check) {
      const p = new proj.Project(undefined, bank);
      if (this.check.expect.every((x) => signature(p, x.pattern, x.track) === x.sig)) { this.check = null; writing = 'idle'; }
      else if (this.check.tries === 0) { this.check.tries = 1; this.check.at = this.clock(); }
      else {
        this.check = null;
        writing = 'idle';
        writeError = L('L’OP-Z ne montre pas la modification : l’écran affiche ce qu’il a vraiment.', 'The OP-Z doesn’t show the change: the screen shows what it really has.');
      }
    }
    if (!this.check && this.queue.length) writing = 'pending';
    this.emit({ bank: this.withQueue(bank), address: rx.address, readAt: Date.now(), reading: false, changed: false,
      pattern: this.state.pattern ?? (rx.address & 0x0f), project: this.state.project ?? (rx.address >> 4), writing, writeError });
  }

  // -- envoi des notes -----------------------------------------------------------------------------------------------

  private async upload() {
    const base = this.device!, address = this.state.address;
    if (address == null) return;
    const edits = this.queue;
    this.queue = [];
    const p = new proj.Project(undefined, base);
    const touched = new Set<number>();
    const tracks: [number, number][] = [];
    for (const e of edits) {
      try { e.apply(p); } catch (err) { this.log(`modification ignorée : ${(err as Error).message}`); continue; }
      touched.add(e.pattern);
      const extra = (e as NoteEdit & { tracks?: [number, number][] }).tracks;
      for (const tr of extra ?? [[e.pattern, e.track] as [number, number]]) {
        touched.add(tr[0]);
        if (!tracks.some(([a, b]) => a === tr[0] && b === tr[1])) tracks.push(tr);
      }
    }
    if (!touched.size) { this.emit({ bank: base, writing: 'idle' }); return; }
    const n = Math.max(...touched) + 1;
    const project = address >> 4;
    const snap: Snapshot = { patterns: new Map([...touched].map((i) => [i, base.slice(i * proj.PATTERN_SIZE, (i + 1) * proj.PATTERN_SIZE)])), tracks };
    this.emit({ bank: p.bank, writing: 'sending', writeError: null });
    this.partsSent = 0;
    try {
      await this.sendBank(p.bank.subarray(0, n * proj.PATTERN_SIZE), project);
    } catch (err) {
      this.log(`envoi refusé : ${(err as Error).message}`);
      // Une banque à moitié reçue est à moitié écrite : on remet celle d'avant.
      if (this.partsSent) { try { await this.sendBank(base.subarray(0, n * proj.PATTERN_SIZE), project); } catch { /* relu juste après */ } }
      this.wantRefresh = true;
      this.emit({ bank: base, writing: 'idle', writeError: L(`L’OP-Z a refusé l’envoi (${(err as Error).message}). Rien n’a changé.`, `The OP-Z refused the send (${(err as Error).message}). Nothing changed.`) });
      return;
    }
    this.device = p.bank;
    if (!edits.every((e) => e.undo)) this.undos.push(snap);
    if (this.undos.length > 40) this.undos.shift();
    // L'envoi ne marque pas le projet à enregistrer ; un `$0E` le fait (son inchangé : le même réglage).
    const active = address & 0x0f;
    await this.t.send(soundFrame(0, p.sound(active, 0)));
    this.check = { expect: tracks.map(([pattern, track]) => ({ pattern, track, sig: signature(p, pattern, track) })), tries: 0, at: this.clock() };
    this.wantRefresh = true;
    this.emit({ writing: 'checking', canUndo: this.undos.length > 0 });
  }

  private async sendBank(prefix: Uint8Array, project: number) {
    const transfer = 1 + Math.floor(Math.random() * 0xfffe);
    const frames = bankUploadFrames(prefix, project, transfer);
    for (let i = 0; i < frames.length; i++) {
      await this.t.send(frames[i]!);
      this.partsSent++;
      if (i < frames.length - 1) await this.waitAck(transfer, i);
    }
  }

  /** Attendre l'accusé `$0B` d'une partie, en gardant la session vivante. Si l'OP-Z n'en envoie pas, on espace. */
  private async waitAck(transfer: number, index: number) {
    const wait = this.acks === false ? 15 : 500;
    const until = this.clock() + wait;
    while (this.clock() < until) {
      if (this.clock() - this.lastHello >= 1000) { await this.t.send(stateSyncClientHello(CLIENT_ID)); this.lastHello = this.clock(); }
      const raw = await this.t.receive(Math.min(31, Math.max(1, until - this.clock())));
      await this.idle();
      if (!raw) continue;
      let f;
      try { f = decodeFrame(raw); } catch { continue; }
      if (f.messageId === 0x0b && f.payload.length === 8 && readU16le(f.payload, 4) === transfer && readU16le(f.payload, 6) === index) {
        this.acks = true;
        return;
      }
      if (f.messageId === 0x08 && f.payload.length === 4 && f.payload.every((b) => b === 0xff)) throw new Error(L('partie refusée', 'part refused'));
      if (f.messageId === 0x09 || f.messageId === 0x0a) continue; // pas de lecture pendant un envoi
      await this.handle(f);
    }
    if (this.acks === true) throw new Error(L('pas de réponse de l’OP-Z', 'no answer from the OP-Z'));
    this.acks = false;
  }
}

// -- MIDI en direct : notes, molettes, horloge -----------------------------------------------------------------------

/** Les molettes de l'OP-Z envoient CC 1 à 16 sur le canal de la piste, dans l'ordre des pages (prouvé sur l'appareil,
 *  OP-FREE Q-37 : lead canal 6, kick canal 1, fx1 canal 9). */
export const CC_PARAMS = ['p1', 'p2', 'filter', 'resonance', 'attack', 'decay', 'sustain', 'release',
  'lfo_depth', 'lfo_speed', 'lfo_value', 'lfo_shape', 'fx1', 'fx2', 'pan', 'level'] as const;

/** Valeur d'une molette (0-127) en octet du son (0-255). */
export const ccToByte = (v: number) => Math.round((v * 255) / 127);

// -- partage du port : le service de fichiers passe toujours en premier ---------------------------------------------

/**
 * Le même port MIDI sert au service de fichiers (push, backup, relecture des réglages) et à l'écran. `files` est le
 * transport à donner au reste de l'app : dès qu'il sert, l'écran se met en pause (sa boucle rend le port), et il
 * reprend 1,5 s après le dernier échange de fichiers.
 */
export class SharedPort {
  private screen: { pause: () => Promise<void>; resume: () => void } | null = null;
  private paused = false;
  private lastFile = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  readonly files: Transport;

  constructor(readonly base: Transport, private now: () => number = () => performance.now()) {
    const claim = async () => {
      this.lastFile = this.now();
      if (this.screen && !this.paused) { this.paused = true; await this.screen.pause(); }
    };
    this.files = {
      send: async (m: Uint8Array) => { await claim(); return this.base.send(m); },
      receive: async (ms: number) => { await claim(); return this.base.receive(ms); },
    };
  }

  /** L'écran s'inscrit ; il est mis en pause pendant les échanges de fichiers. */
  attach(screen: { pause: () => Promise<void>; resume: () => void }) {
    this.screen = screen;
    this.paused = false;
    this.timer ??= setInterval(() => {
      if (this.screen && this.paused && this.now() - this.lastFile > 1500) { this.paused = false; this.screen.resume(); }
    }, 300);
  }

  detach() {
    this.screen = null;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** L'écran doit-il tourner maintenant ? */
  get free() { return !this.paused; }
}
