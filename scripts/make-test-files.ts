// Génère les fichiers de la porte J0 :
//  - test-kit.aif   : 24 bips, de La 220 Hz en montant d'un demi-ton par touche.
//                     La touche n joue aussi n clics courts après le bip, pour vérifier l'ordre.
//  - test-synth.aif : un son en dent de scie à Do 4 (261,63 Hz) avec base_freq = Do 4.
// Usage : npm run make-test-files -- <dossier de sortie>

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAif } from '../src/core/aif';
import { buildDrumKit, buildSynthSample } from '../src/core/kit';
import { SAMPLE_RATE } from '../src/core/op1meta';

const out = process.argv[2] ?? 'out';
mkdirSync(out, { recursive: true });

const toInt16 = (f: Float32Array) => Int16Array.from(f, (x) => Math.round(Math.max(-1, Math.min(1, x)) * 32767 * 0.8));

function slice(i: number): Int16Array {
  const dur = 0.26 + i * 0.006; // ~7,9 s au total, sous la limite de 12 s
  const n = Math.round(dur * SAMPLE_RATE);
  const f = 220 * 2 ** (i / 12);
  const buf = new Float32Array(n);
  const tone = Math.round(0.14 * SAMPLE_RATE);
  for (let k = 0; k < tone; k++) {
    const t = k / SAMPLE_RATE;
    const env = Math.min(1, k / 80) * Math.exp(-t * 18);
    buf[k] = Math.sin(2 * Math.PI * f * t) * env;
  }
  // i + 1 clics très courts : on compte la position de la touche à l'oreille
  const clicks = i + 1, room = n - tone - 200, gap = Math.max(60, Math.floor(room / clicks));
  for (let c = 0; c < clicks; c++) {
    const at = tone + 100 + c * gap;
    for (let k = 0; k < 40 && at + k < n; k++) buf[at + k] = (k % 2 ? -0.5 : 0.5) * (1 - k / 40);
  }
  return toInt16(buf);
}

const kit = buildDrumKit(Array.from({ length: 24 }, (_, i) => slice(i)), 'j0 test kit');
writeFileSync(join(out, 'test-kit.aif'), writeAif(kit));

const C4 = 261.625575;
const n = Math.round(2 * SAMPLE_RATE);
const saw = new Float32Array(n);
for (let k = 0; k < n; k++) {
  const t = k / SAMPLE_RATE;
  const ph = (t * C4) % 1;
  const env = Math.min(1, k / 200) * Math.min(1, (n - k) / 2000);
  saw[k] = (2 * ph - 1) * 0.6 * env;
}
const synth = buildSynthSample(toInt16(saw), 'j0 test c4', C4);
writeFileSync(join(out, 'test-synth.aif'), writeAif(synth));

console.log(`Écrit dans ${out}/ : test-kit.aif (${(kit.samples.length / SAMPLE_RATE).toFixed(2)} s), test-synth.aif (2 s)`);
