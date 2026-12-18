// Transport Web MIDI (Chrome / Edge) pour le service de fichiers SysEx de l'OP-Z.
// Chrome demande l'autorisation « contrôler entièrement les appareils MIDI » (SysEx) à la première connexion.

import { MIDIStreamParser, type Transport } from '../vendor/opz-core/index.ts';

export class WebMidiTransport implements Transport {
  private queue: Uint8Array[] = [];
  private waiter: ((m: Uint8Array | null) => void) | null = null;
  private parser = new MIDIStreamParser();

  private constructor(private input: MIDIInput, private output: MIDIOutput) {
    input.onmidimessage = (e) => {
      if (!e.data) return;
      for (const ev of this.parser.feed(e.data)) if (ev.type === 'sysex') this.push(ev.data);
    };
  }

  /** Ouvre le port MIDI dont le nom contient `name` (« OP-Z » par défaut). */
  static async connect(name = 'OP-Z'): Promise<WebMidiTransport> {
    if (!('requestMIDIAccess' in navigator)) throw new Error('Web MIDI indisponible : ouvre l’outil dans Chrome ou Edge.');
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
