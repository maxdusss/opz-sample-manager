// La langue de l'interface : français ou anglais. Choisie dans l'en-tête, gardée dans ce navigateur ; au premier
// lancement, celle du navigateur. Chaque texte est écrit dans les deux langues là où il sert : L('vide', 'empty').
// Pas de DOM ni de React ici : les messages de src/live et src/core s'en servent aussi.

export type Lang = 'fr' | 'en';

const KEY = 'samplez-lang';

function initial(): Lang {
  try {
    const saved = globalThis.localStorage?.getItem(KEY);
    if (saved === 'fr' || saved === 'en') return saved;
  } catch { /* stockage fermé */ }
  const nav = globalThis.navigator?.language ?? 'fr';
  return nav.toLowerCase().startsWith('fr') ? 'fr' : 'en';
}

let lang: Lang = initial();
const subs = new Set<() => void>();

export const getLang = (): Lang => lang;

export function setLang(next: Lang) {
  if (next === lang) return;
  lang = next;
  try { globalThis.localStorage?.setItem(KEY, next); } catch { /* stockage fermé */ }
  if (globalThis.document) globalThis.document.documentElement.lang = next;
  for (const f of subs) f();
}

export function subscribeLang(f: () => void) {
  subs.add(f);
  return () => { subs.delete(f); };
}

/** Le texte dans la langue choisie. */
export const L = (fr: string, en: string): string => (lang === 'en' ? en : fr);

/** Pour les dates et les nombres. */
export const locale = () => (lang === 'en' ? 'en-CA' : 'fr-CA');

/** « 1 son », « 2 sons » / « 1 sound », « 2 sounds » : s ajouté au pluriel dans les deux langues. */
export const plural = (n: number, fr: string, en: string) => `${n} ${L(fr, en)}${n > 1 ? 's' : ''}`;

/** Pour les tests : force une langue sans toucher au stockage. */
export function setLangForTests(next: Lang) { lang = next; }
