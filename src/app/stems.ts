// Séparation d'un son en 4 pistes (batterie, basse, voix, le reste) avec HTDemucs, dans le navigateur.
// demucs-web (MIT) + onnxruntime-web, WebGPU si disponible, sinon WebAssembly. Rien ne quitte l'ordinateur :
// seul le modèle (~172 Mo) est téléchargé une fois depuis Hugging Face, puis gardé dans le cache du navigateur.

import { SAMPLE_RATE } from '../core/op1meta';
import { L } from '../i18n';


export const STEMS = ['drums', 'bass', 'vocals', 'other'] as const;
export type StemName = (typeof STEMS)[number];
export const STEM_LABEL: Record<StemName, string> = {
  get drums() { return L('batterie', 'drums'); }, get bass() { return L('basse', 'bass'); },
  get vocals() { return L('voix', 'vocals'); }, get other() { return L('le reste', 'other'); },
};

const MODEL_URL = 'https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx';
const ORT_VERSION = '1.31.1';
const CACHE = 'opz-stem-model-v1';
/** Au-delà, la séparation devient longue ; un kit tient de toute façon en 12 s. */
export const MAX_SECONDS = 60;

export type StemProgress =
  | { phase: 'download'; loaded: number; total: number }
  | { phase: 'load' }
  | { phase: 'separate'; progress: number };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let processor: any = null;

async function modelBuffer(onProgress: (p: StemProgress) => void): Promise<ArrayBuffer> {
  const cache = 'caches' in self ? await caches.open(CACHE) : null;
  const hit = await cache?.match(MODEL_URL);
  if (hit) return hit.arrayBuffer();
  let res: Response;
  try { res = await fetch(MODEL_URL); } catch {
    throw new Error(L('téléchargement du modèle impossible (connexion Internet, ou huggingface.co bloqué ?)', 'couldn’t download the model (Internet connection, or huggingface.co blocked?)'));
  }
  if (!res.ok || !res.body) throw new Error(L(`modèle introuvable (${res.status})`, `model not found (${res.status})`));
  const total = Number(res.headers.get('Content-Length') ?? 0) || 172_000_000;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress({ phase: 'download', loaded, total });
  }
  const buf = new Uint8Array(loaded);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.length; }
  await cache?.put(MODEL_URL, new Response(buf, { headers: { 'Content-Type': 'application/octet-stream' } }));
  return buf.buffer;
}

async function ensureProcessor(onProgress: (p: StemProgress) => void) {
  if (processor) return processor;
  const [ort, { DemucsProcessor }] = await Promise.all([import('onnxruntime-web'), import('demucs-web')]);
  ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1;
  const p = new DemucsProcessor({
    ort,
    onProgress: (info: { progress: number }) => onProgress({ phase: 'separate', progress: info.progress }),
  });
  const buf = await modelBuffer(onProgress);
  onProgress({ phase: 'load' });
  await p.loadModel(buf);
  processor = p;
  return p;
}

/** Décode en stéréo 44,1 kHz (le modèle attend deux canaux). */
async function decodeStereo44k(file: File): Promise<[Float32Array, Float32Array, boolean]> {
  const ctx = new AudioContext();
  let audio: AudioBuffer;
  try { audio = await ctx.decodeAudioData(await file.arrayBuffer()); } finally { void ctx.close(); }
  const frames = Math.min(Math.ceil(audio.duration * SAMPLE_RATE), MAX_SECONDS * SAMPLE_RATE);
  const off = new OfflineAudioContext(2, frames, SAMPLE_RATE);
  const src = off.createBufferSource();
  src.buffer = audio;
  src.connect(off.destination);
  src.start();
  const out = await off.startRendering();
  return [out.getChannelData(0), out.getChannelData(1), audio.duration > MAX_SECONDS];
}

const toMonoInt16 = (l: Float32Array, r: Float32Array) =>
  Int16Array.from(l, (v, i) => Math.round(Math.max(-1, Math.min(1, (v + r[i]!) / 2)) * 32767));

export interface Stems {
  stems: Record<StemName, Int16Array>;
  cut: boolean;
  backend: string;
}

export async function separate(file: File, onProgress: (p: StemProgress) => void): Promise<Stems> {
  const [left, right, cut] = await decodeStereo44k(file);
  const p = await ensureProcessor(onProgress);
  const r = await p.separate(left, right);
  const stems = Object.fromEntries(STEMS.map((s) => [s, toMonoInt16(r[s].left, r[s].right)])) as Record<StemName, Int16Array>;
  const backend = 'gpu' in navigator ? 'WebGPU' : 'WebAssembly';
  return { stems, cut, backend };
}
