// Le mouvement de la bande : où elle est à chaque instant du contexte audio, à une vitesse quelconque (négative :
// à l'envers), avec ou sans boucle. Le lecteur s'en sert pour poser ses blocs, l'enregistreur pour poser l'entrée.

export interface Motion {
  /** Position de la bande (secondes) au temps t0 du contexte. */
  pos0: number;
  t0: number;
  /** Vitesse : 1 normal, 2 une octave plus haut, négatif à l'envers. */
  rate: number;
  /** La boucle [début, fin] en secondes de bande, ou null. La position de départ doit y être. */
  loop: [number, number] | null;
  /** Longueur de la bande (secondes). */
  length: number;
}

/** La position « dépliée » (sans boucle ni bornes). */
export const unwrapped = (m: Motion, t: number) => m.pos0 + m.rate * (Math.max(t, m.t0) - m.t0);

/** La position de la bande au temps t (secondes de contexte). */
export function tapeAt(m: Motion, t: number): number {
  const u = unwrapped(m, t);
  if (!m.loop) return Math.max(0, Math.min(m.length, u));
  const [a, b] = m.loop, L = b - a;
  if (L <= 0) return a;
  return m.rate >= 0 ? a + mod(u - a, L) : b - mod(b - u, L);
}

/** Le tour de boucle en cours au temps t (0 sans boucle) : sert à nommer les blocs posés. */
export function cycle(m: Motion, t: number): number {
  if (!m.loop) return 0;
  const [a, b] = m.loop, L = b - a, u = unwrapped(m, t);
  return m.rate >= 0 ? Math.floor((u - a) / L) : Math.floor((b - u) / L);
}

/** Le temps où la bande sans boucle atteint une de ses bornes (Infinity si jamais). */
export function endTime(m: Motion): number {
  if (m.loop || m.rate === 0) return Infinity;
  return m.t0 + (m.rate > 0 ? m.length - m.pos0 : -m.pos0) / m.rate;
}

export interface Segment { t: number; dur: number; a: number; b: number; cycle: number }

/** Les morceaux linéaires (sans saut de boucle) parcourus entre les temps `from` et `to`. */
export function segments(m: Motion, from: number, to: number): Segment[] {
  const out: Segment[] = [];
  if (m.rate === 0) return out;
  let t = Math.max(from, m.t0);
  const stop = Math.min(to, endTime(m));
  for (let guard = 0; t < stop - 1e-9 && guard < 64; guard++) {
    const a = tapeAt(m, t), k = cycle(m, t + 1e-7);
    let end = stop;
    if (m.loop) {
      const edge = m.rate > 0 ? m.loop[1] : m.loop[0];
      end = Math.min(stop, t + (edge - a) / m.rate);
      if (end <= t + 1e-9) end = Math.min(stop, t + (m.loop[1] - m.loop[0]) / Math.abs(m.rate));
    }
    out.push({ t, dur: end - t, a, b: a + m.rate * (end - t), cycle: k });
    t = end;
  }
  return out;
}

function mod(x: number, n: number) { const r = x % n; return r < 0 ? r + n : r; }
