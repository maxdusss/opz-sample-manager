// Le dernier tempo connu de l'OP-Z (lu par l'onglet écran : horloge MIDI ou bloc global du projet), pour que les
// autres onglets (tape) puissent s'y caler.
let tempo = 0;
const listeners = new Set<() => void>();
export const getOpzTempo = () => tempo;
export function setOpzTempo(bpm: number) {
  const v = Math.round(bpm * 10) / 10;
  if (!(v > 0) || v === tempo) return;
  tempo = v;
  for (const f of listeners) f();
}
export function subscribeOpzTempo(f: () => void) { listeners.add(f); return () => { listeners.delete(f); }; }
