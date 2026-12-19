// L'écran de l'OP-Z : la session « app » (StateSync) que l'app de TE utilise, en lecture, plus l'écriture du son d'une
// piste. Recherche : OP-FREE research/patterns.md §5, presets.md.
//
//   hello `$00` chaque seconde  ->  `$01` ; au premier : `$07` (pattern et projet en cours) et la partie 0 de la banque
//   du projet actif (16 patterns, 342 272 octets compressés) ; chaque partie suivante arrive après notre `$0B`.
//   `$08` : l'OP-Z renvoie toute la banque (lecture seule).
//   `$02` : l'OP-Z prévient à chaque modification (format non décodé) ; on relit alors la banque, une fois que ça se calme.
//   `$0E` (piste + 18 octets) : change le son de la piste dans le pattern actif (prouvé sur l'appareil, notes d'OP-FREE).
//
// La session partage le port MIDI avec le service de fichiers : elle doit être arrêtée pendant un push ou un backup.

import {
  BANK_CHUNK, type Transport, project as proj, bankAckFrame, bankRequestFrame, decodeFrame, decompress, readU16le, soundFrame,
  stateSyncClientHello,
} from '../vendor/opz-core/index.ts';

export const CLIENT_ID = 0x4242;

export interface ScreenState {
  connected: boolean;
  /** Banque du projet actif (16 patterns) et son adresse : projet × 16 + pattern. */
  bank: Uint8Array | null;
  address: number | null;
  /** Dernière `$07` : pattern et projet en cours. */
  pattern: number | null;
  project: number | null;
  /** Heure (ms) de la dernière banque reçue. */
  readAt: number | null;
  /** Une relecture est en cours. */
  reading: boolean;
  /** L'OP-Z a signalé des modifications depuis la dernière lecture. */
  changed: boolean;
}

export class ScreenSession {
  state: ScreenState = { connected: false, bank: null, address: null, pattern: null, project: null, readAt: null, reading: false, changed: false };
  private running = false;
  private loopDone: Promise<void> | null = null;
  private lastHello = 0;
  private lastAck = 0;
  private rx: { address: number; transfer: number; chunks: Uint8Array[] } | null = null;
  private lastChange = 0;
  private wantRefresh = false;
  private asked = false;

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

  /** Change le son d'une piste dans le pattern actif. */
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
      // Des modifications signalées, puis 700 ms de calme : on relit la banque.
      if (!this.rx && ((this.wantRefresh) || (this.state.changed && now - this.lastChange > 700))) {
        this.wantRefresh = false;
        await this.t.send(bankRequestFrame());
        this.emit({ reading: true });
      }
      const raw = await this.t.receive(31);
      await this.idle();
      if (!raw) continue;
      let f;
      try { f = decodeFrame(raw); } catch { continue; }
      switch (f.messageId) {
        case 0x01:
          this.lastAck = this.clock();
          if (!this.state.connected) this.emit({ connected: true });
          // La banque ne vient d'elle-même qu'au début d'une session : si une autre (le service de fichiers) l'a
          // déjà ouverte, on la demande (lecture seule).
          if (!this.state.bank && !this.rx && !this.asked) { this.asked = true; this.wantRefresh = true; }
          break;
        case 0x02:
          this.lastChange = this.clock();
          if (!this.state.changed) this.emit({ changed: true });
          break;
        case 0x07:
          if (f.payload.length === 20) {
            const pattern = f.payload[17]!, project = f.payload[19]!;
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
    this.emit({ bank, address: rx.address, readAt: Date.now(), reading: false, changed: false,
      pattern: this.state.pattern ?? (rx.address & 0x0f), project: this.state.project ?? (rx.address >> 4) });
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
