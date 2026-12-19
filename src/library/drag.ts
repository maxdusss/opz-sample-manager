// Glisser un son de la bibliothèque vers une touche du kit ou un slot. Un glisser-déposer ne peut pas porter des
// fichiers créés par la page : on marque le glisser d'un type à nous et on garde les fichiers (lus pendant le
// glisser) ici.

export const LIBRARY_DRAG = 'application/x-samplez-library';

let pending: Promise<File[]> | null = null;

export function startLibraryDrag(dt: DataTransfer, labels: string[], files: () => Promise<File[]>) {
  pending = files();
  pending.catch(() => {});
  dt.effectAllowed = 'copy';
  dt.setData(LIBRARY_DRAG, String(labels.length));
  dt.setData('text/plain', labels.join('\n'));
}

export const endLibraryDrag = () => { setTimeout(() => { pending = null; }, 2000); };

/** Les fichiers d'un dépôt : venus du Finder, ou de la bibliothèque. */
export async function droppedFiles(dt: DataTransfer): Promise<File[]> {
  if (dt.types.includes(LIBRARY_DRAG) && pending) return pending;
  return [...dt.files];
}
