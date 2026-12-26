// Les attaques d'un son (stéréo entrelacé 16 bits) : le début de chaque coup qui dépasse un seuil relatif au plus fort,
// avec un temps mort entre deux coups. Sert à caler la synchro du tape sur un kick joué à chaque temps.

export function onsets(pcm: Int16Array, rate: number, opts: { threshold?: number; gap?: number } = {}): number[] {
  const frames = pcm.length >> 1;
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]!); if (a > peak) peak = a; }
  if (peak < 300) return [];
  const on = peak * (opts.threshold ?? 0.3), off = on * 0.3;
  const gap = Math.round((opts.gap ?? 0.08) * rate);
  // une fenêtre courte (2 ms) : « calme » quand tout y passe sous `off`
  const win = Math.max(1, Math.round(rate * 0.002));
  const out: number[] = [];
  let armed = true, last = -gap, quiet = 0;
  for (let f = 0; f < frames; f++) {
    const a = Math.max(Math.abs(pcm[2 * f]!), Math.abs(pcm[2 * f + 1]!));
    if (armed && a >= on && f - last >= gap) { out.push(f / rate); last = f; armed = false; quiet = 0; continue; }
    if (!armed) { quiet = a < off ? quiet + 1 : 0; if (quiet >= win * 10 && f - last >= gap) armed = true; }
  }
  return out;
}

/** Le décalage médian (secondes, entre −temps/2 et +temps/2) des attaques par rapport à une grille. */
export function gridOffset(times: number[], origin: number, beat: number): number | null {
  if (times.length < 3) return null;
  const r = times.map((t) => { let d = (t - origin) % beat; if (d < 0) d += beat; return d >= beat / 2 ? d - beat : d; }).sort((a, b) => a - b);
  return r[r.length >> 1]!;
}
