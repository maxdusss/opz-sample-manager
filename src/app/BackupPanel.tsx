import { useEffect, useState } from 'react';
import { type Opz } from '../vendor/opz-core/index.ts';
import { type BackupResult, diskBackup, usbBackup } from '../live/backup';
import { type ArchiveInfo, deleteArchive, download, getArchive, listArchives, saveArchive } from './backups';

interface Props {
  opz: Opz | null;
  busy: boolean;
  setBusy: (b: string | null) => void;
  onClose: () => void;
}

const mo = (n: number) => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} Ko`
  : `${(n / 1024 / 1024).toFixed(n > 10 * 1024 * 1024 ? 0 : 1).replace('.', ',')} Mo`;
const when = (iso: string) => new Date(iso).toLocaleString('fr-CA', { dateStyle: 'medium', timeStyle: 'short' });

export function BackupPanel({ opz, busy, setBusy, onClose }: Props) {
  const [archives, setArchives] = useState<ArchiveInfo[]>([]);
  const [progress, setProgress] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const canPickDir = 'showDirectoryPicker' in window;

  const reload = () => listArchives().then(setArchives).catch(() => setArchives([]));
  useEffect(() => { void reload(); }, []);

  const keep = async (r: BackupResult, kind: 'usb' | 'disque') => {
    download(`${r.name}.zip`, r.zip);
    await saveArchive({ name: r.name, at: new Date().toISOString(), kind, bytes: r.zip.length, files: r.files, zip: r.zip })
      .catch(() => setMessage({ kind: 'error', text: 'Backup téléchargé, mais pas gardé dans le navigateur (espace plein ?).' }));
    await reload();
  };

  const runUsb = async () => {
    if (!opz || busy) return;
    setMessage(null);
    setBusy('backup');
    try {
      const r = await usbBackup(opz, (d, t, path) => setProgress(`lecture ${d} / ${t} : ${path}`));
      await keep(r, 'usb');
      setMessage({ kind: 'ok', text: `${r.name}.zip : réglages et 10 projets (${mo(r.zip.length)}).` });
    } catch (e) {
      setMessage({ kind: 'error', text: `backup impossible : ${(e as Error).message}` });
    } finally {
      setProgress(null);
      setBusy(null);
    }
  };

  const runDisk = async () => {
    if (busy) return;
    setMessage(null);
    let dir: FileSystemDirectoryHandle;
    try {
      // @ts-expect-error : showDirectoryPicker existe dans Chrome et Edge.
      dir = await window.showDirectoryPicker({ id: 'opz-disk', mode: 'read' });
    } catch { return; } // fenêtre fermée
    setBusy('backup');
    try {
      const r = await diskBackup(dir, (n, path) => setProgress(`copie de ${n} fichiers : ${path}`));
      await keep(r, 'disque');
      setMessage({ kind: 'ok', text: `${r.name}.zip : ${r.files} fichiers, samples compris (${mo(r.zip.length)}).` });
    } catch (e) {
      setMessage({ kind: 'error', text: `backup impossible : ${(e as Error).message}` });
    } finally {
      setProgress(null);
      setBusy(null);
    }
  };

  return (
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="backup-title">
      <div className="sheet wide">
        <div className="row">
          <h2 id="backup-title" style={{ marginRight: "auto" }}>backup</h2>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>fermer</button>
        </div>

        <div className="backup-options">
          <section className="option">
            <h3>rapide, par USB</h3>
            <p>Réglages des slots, liste des plugs et tes 10 projets, sans redémarrer l’OP-Z. <strong>Sans les samples</strong> : le protocole USB ne permet pas de les relire.</p>
            <button type="button" className="btn primary" disabled={!opz || busy} onClick={runUsb}>faire un backup USB</button>
            {!opz && <p className="label">Connecte l’OP-Z en mode normal (bouton connecter).</p>}
          </section>
          <section className="option">
            <h3>complet, par le disque</h3>
            <p>Tout le disque, <strong>samples compris</strong>. Éteins l’OP-Z, rallume-le en tenant <em>track</em> (content mode), puis choisis son disque.</p>
            <button type="button" className="btn primary" disabled={busy || !canPickDir} onClick={runDisk}>choisir le disque de l’OP-Z</button>
            <p className="label">Rien n’est écrit sur le disque. Éjecte-le ensuite dans le Finder.</p>
          </section>
        </div>

        {progress && <p className="label" aria-live="polite">{progress}</p>}
        {message && <p className={`msg ${message.kind}`} role="status">{message.text}</p>}

        <section aria-labelledby="hist-title" className="stack-sm">
          <h3 id="hist-title">historique (gardé dans ce navigateur)</h3>
          {archives.length === 0 ? <p className="label">Aucun backup pour l’instant.</p> : (
            <ul className="archives">
              {archives.map((a) => (
                <li key={a.name}>
                  <span><strong>{when(a.at)}</strong> · {a.kind === 'usb' ? 'USB, sans samples' : 'disque complet'} · {a.files} fichiers · {mo(a.bytes)}</span>
                  <span className="row">
                    <button type="button" className="btn small" onClick={async () => { const z = await getArchive(a.name); if (z) download(`${a.name}.zip`, z); }}>télécharger</button>
                    <button type="button" className="btn small dashed" onClick={async () => { await deleteArchive(a.name); await reload(); }}>oublier</button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="label">Chaque backup est aussi téléchargé en .zip : garde-les ailleurs que dans le navigateur.</p>
        </section>
      </div>
    </div>
  );
}
