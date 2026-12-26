// Le FLAC de la bande, hors du fil principal : chaque seconde enregistrée est compressée ici, sans faire craquer
// l'enregistrement ni l'interface.
import { encodeFlac } from '../../core/flac';

self.onmessage = (e: MessageEvent<{ id: number; pcm: Int16Array; rate: number }>) => {
  const { id, pcm, rate } = e.data;
  const flac = encodeFlac(pcm, 2, rate);
  (self as unknown as Worker).postMessage({ id, flac }, [flac.buffer]);
};
