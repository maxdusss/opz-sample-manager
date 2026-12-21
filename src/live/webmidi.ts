// Transport Web MIDI (Chrome / Edge) pour le service de fichiers SysEx de l'OP-Z.
// Chrome demande l'autorisation « contrôler entièrement les appareils MIDI » (SysEx) à la première connexion.

import { MIDIStreamParser, type Transport } from '../vendor/opz-core/index.ts';
import { L } from '../i18n';

/** Notes, molettes et horloge de l'OP-Z, pour l'écran. */
export type LiveMidi =
  | { kind: 'note'; channel: number; note: number; velocity: number }
  | { kind: 'cc'; channel: number; cc: number; value: number }
  | { kind: 'clock' | 'start' | 'stop' | 'continue' };

export const liveMidi = new EventTarget();
const emit = (m: LiveMidi) => liveMidi.dispatchEvent(new CustomEvent<LiveMidi>('midi', { detail: m }));

export class WebMidiTransport implements Transport {
  private queue: Uint8Array[] = [];
  private waiter: ((m: Uint8Array | null) => void) | null = null;
  private parser = new MIDIStreamParser();

  private constructor(private input: MIDIInput, private output: MIDIOutput) {
    input.onmidimessage = (e) => {
      if (!e.data) return;
      const d = e.data;
      // Messages de canal (Web MIDI les livre entiers) : notes et molettes, pour l'écran.
      if (d[0]! >= 0x80 && d[0]! < 0xf0) {
        const kind = d[0]! & 0xf0, channel = (d[0]! & 0x0f) + 1;
        if (kind === 0x90 && d[2]! > 0) emit({ kind: 'note', channel, note: d[1]!, velocity: d[2]! });
        else if (kind === 0xb0) emit({ kind: 'cc', channel, cc: d[1]!, value: d[2]! });
        return;
      }
      for (const ev of this.parser.feed(d)) {
        if (ev.type === 'sysex') this.push(ev.data);
        else if (ev.byte === 0xf8) emit({ kind: 'clock' });
        else if (ev.byte === 0xfa) emit({ kind: 'start' });
        else if (ev.byte === 0xfb) emit({ kind: 'continue' });
        else if (ev.byte === 0xfc) emit({ kind: 'stop' });
      }
    };
  }

  /** Ouvre le port MIDI dont le nom contient `name` (« OP-Z » par défaut). */
  static async connect(name = 'OP-Z'): Promise<WebMidiTransport> {
    if (!('requestMIDIAccess' in navigator)) throw new Error(L('Web MIDI indisponible : ouvre l’outil dans Chrome ou Edge.', 'Web MIDI unavailable: open the tool in Chrome or Edge.'));
    const access = await navigator.requestMIDIAccess({ sysex: true });
    const pick = <T extends MIDIPort>(ports: Iterable<T>) => [...ports].find((p) => (p.name ?? '').includes(name));
    const input = pick(access.inputs.values());
    const output = pick(access.outputs.values());
    if (!input || !output) throw new Error('OP-Z introuvable : branche-le en USB, en mode normal (pas en content mode).');
    await input.open();
    await output.open();
    return new WebMidiTransport(input, output);
  }

  private push(m: Uint8Array) {
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(m); } else this.queue.push(m);
  }

  send(sysex: Uint8Array): void {
    this.output.send(sysex);
  }

  receive(timeoutMs: number): Promise<Uint8Array | null> {
    const next = this.queue.shift();
    if (next) return Promise.resolve(next);
    return new Promise((resolve) => {
      const t = setTimeout(() => { if (this.waiter === done) this.waiter = null; resolve(null); }, timeoutMs);
      const done = (m: Uint8Array | null) => { clearTimeout(t); resolve(m); };
      this.waiter = done;
    });
  }

  close() {
    this.input.onmidimessage = null;
    void this.input.close();
    void this.output.close();
  }
}
