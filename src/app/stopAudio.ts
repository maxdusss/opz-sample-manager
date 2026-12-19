// Un seul signal pour couper tout son en cours (changement d'onglet, passage d'un écran à l'autre).
const EVENT = 'samplez-stop-audio';

export const stopAllAudio = () => window.dispatchEvent(new Event(EVENT));

/** Écoute le signal ; renvoie de quoi se désabonner (pour un useEffect). */
export function onStopAudio(fn: () => void): () => void {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}
