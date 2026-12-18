// Compte les morceaux de fichier envoyés à l'OP-Z ($53, 200 octets chacun) pour afficher une progression.
import { type Transport } from '../vendor/opz-core/index.ts';

export const PART_SIZE = 200;
/** Le protocole espace les morceaux d'au moins 10 ms ; mesuré en pratique un peu plus. */
export const SECONDS_PER_PART = 0.012;

export const estimateSeconds = (bytes: number) => Math.ceil(Math.ceil(bytes / PART_SIZE) * SECONDS_PER_PART);

export class ProgressTransport implements Transport {
  onPart: (() => void) | null = null;
  constructor(private inner: Transport) {}

  send(frame: Uint8Array): void | Promise<void> {
    if (frame[5] === 0x53) this.onPart?.();
    return this.inner.send(frame);
  }

  receive(timeoutMs: number): Promise<Uint8Array | null> {
    return this.inner.receive(timeoutMs);
  }
}
