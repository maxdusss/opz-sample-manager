import { it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { writeFileSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { encodeFlac, decodeFlac } from '../src/core/flac';
it('le FLAC revient octet pour octet (et ffmpeg le lit pareil, s’il est là)', () => {
  const rate = 44100, n = rate * 3 + 123, pcm = new Int16Array(n * 2);
  let seed = 1; const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const v = 0.4 * Math.sin(2 * Math.PI * 110 * t) + 0.2 * Math.sin(2 * Math.PI * 330.5 * t) * (i % 22050 < 11025 ? 1 : 0) + 0.02 * rnd();
    pcm[2 * i] = Math.round(v * 30000); pcm[2 * i + 1] = Math.round((v * 0.7 + 0.05 * rnd()) * 30000);
  }
  for (let i = rate; i < rate + 5000; i++) { pcm[2 * i] = 0; pcm[2 * i + 1] = 0; }
  pcm[2 * 500] = 32767; pcm[2 * 501] = -32768; pcm[2 * 502 + 1] = -32768;
  const f = encodeFlac(pcm, 2, rate);
  expect(f.length).toBeLessThan(pcm.length * 2 * 0.8);
  const d = decodeFlac(f);
  expect(d.pcm).toEqual(pcm);
  const ff = ['/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'].some(existsSync);
  if (ff) {
  writeFileSync('/tmp/chumz-a.flac', f);
  execSync('ffmpeg -v error -y -i /tmp/chumz-a.flac -f s16le -acodec pcm_s16le /tmp/chumz-a.raw');
  const raw = new Int16Array(readFileSync('/tmp/chumz-a.raw').buffer.slice(0));
  expect(raw.length).toBe(pcm.length);
  expect(Array.from(raw).every((v, i) => v === pcm[i])).toBe(true);
  }
  const mono = pcm.filter((_, i) => i % 2 === 0);
  expect(decodeFlac(encodeFlac(mono, 1, 48000)).pcm).toEqual(mono);
  const silent = new Int16Array(88200);
  expect(encodeFlac(silent, 2, 44100).length).toBeLessThan(400);
});
