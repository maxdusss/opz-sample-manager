import { useEffect, useRef, useState } from 'react';
import { type Opz, loads, sameSlots } from '../vendor/opz-core/index.ts';
import { type BackupResult, diskBackup, usbBackup } from '../live/backup';
import {
  type ParsedBackup, type SampleInBackup, changedProjects, parseBackupZip, restoreProjects, restoreSlotMap,
} from '../live/restore';
import { parseAif } from '../core/aif';
import { checkForOpz } from '../core/kit';
import { type ArchiveInfo, deleteArchive, download, getArchive, listArchives, saveArchive } from './backups';
import { TRACKS } from './model';

interface Props {
  opz: Opz | null;
  busy: boolean;
  setBusy: (b: string | null) => void;
  onClose: () => void;
  /** Après une écriture : relire l'état de l'OP-Z. */
  onChanged: () => Promise<void>;
  /** Renvoyer un sample du backup par l'envoi habituel (avec sa confirmation). */
  onResend: (prepared: { data: Uint8Array; name: string; notes: string[] }, track: number, slot: number) => void;
}

type Msg = { kind: 'ok' | 'error'; text: string } | null;

interface Prepared {
  safety: string;
  before: Map<number, Uint8Array>;
  changed: number[];
  slotsDiffer: boolean;
}

const size = (n: number) => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} Ko`
  : `${(n / 1024 / 1024).toFixed(n > 10 * 1024 * 1024 ? 0 : 1).replace('.', ',')} Mo`;
const when = (iso: string) => new Date(iso).toLocaleString('fr-CA', { dateStyle: 'medium', timeStyle: 'short' });
const trackLabel = (t: number) => TRACKS[t]?.label ?? `piste ${t + 1}`;
const plural = (n: number, word: string) => `${word}${n > 1 ? 's' : ''}`;

export function BackupPanel({ opz, busy, setBusy, onClose, onChanged, onResend }: Props) {
  const [archives, setArchives] = useState<ArchiveInfo[]>([]);
  const [progress, setProgress] = useState<string | null>(null);
  const [message, setMessage] = useState<Msg>(null);
  const [source, setSource] = useState<{ label: string; backup: ParsedBackup } | null>(null);
  const [prep, setPrep] = useState<Prepared | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [ask, setAsk] = useState<'projets' | 'slots' | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const canPickDir = 'showDirectoryPicker' in window;

  const reload = () => listArchives().then(setArchives).catch(() => setArchives([]));
  useEffect(() => { void reload(); }, []);

  const store = (r: BackupResult, kind: 'usb' | 'disque') =>
    saveArchive({ name: r.name, at: new Date().toISOString(), kind, bytes: r.zip.length, files: r.files, zip: r.zip })
      .then(() => true, () => false);

  const keep = async (r: BackupResult, kind: 'usb' | 'disque') => {
    download(`${r.name}.zip`, r.zip);
    if (!(await store(r, kind))) setMessage({ kind: 'error', text: 'Backup téléchargé, mais pas gardé dans le navigateur (espace plein ?).' });
    await reload();
  };

  const guard = async (label: string, body: () => Promise<void>) => {
    if (busy) return;
    setMessage(null);
    setBusy(label);
    try { await body(); } catch (e) { setMessage({ kind: 'error', text: `${label} impossible : ${(e as Error).message}` }); } finally {
      setProgress(null);
      setBusy(null);
    }
  };

  // -- backup ----------------------------------------------------------------------------------------------------

  const runUsb = () => guard('backup', async () => {
    if (!opz) return;
    const r = await usbBackup(opz, (d, t, path) => setProgress(`lecture ${d} / ${t} : ${path}`));
    await keep(r, 'usb');
    setMessage({ kind: 'ok', text: `${r.name}.zip : réglages et 10 projets (${size(r.zip.length)}).` });
  });

  const runDisk = async () => {
    if (busy) return;
    let dir: FileSystemDirectoryHandle;
    try {
      // @ts-expect-error : showDirectoryPicker existe dans Chrome et Edge.
      dir = await window.showDirectoryPicker({ id: 'opz-disk', mode: 'read' });
    } catch { return; }
    await guard('backup', async () => {
      const r = await diskBackup(dir, (n, path) => setProgress(`copie de ${n} fichiers : ${path}`));
      await keep(r, 'disque');
      const b = parseBackupZip(r.zip);
      const s = b.samples.length;
      const p = b.placeholders.length;
      setMessage({
        kind: 'ok',
        text: `${r.name}.zip : ${b.projects.size} projets, ${s} ${plural(s, 'sample')} avec leur son`
          + (p ? `, ${p} ${plural(p, 'pack')} ${plural(p, 'stocké')} sans son (vides en content mode)` : '')
          + ` (${size(r.zip.length)}).`,
      });
    });
  };

  // -- restauration ----------------------------------------------------------------------------------------------

  const open = (label: string, zip: Uint8Array) => {
    setMessage(null);
    setPrep(null);
    setAsk(null);
    try {
      setSource({ label, backup: parseBackupZip(zip) });
    } catch (e) {
      setSource(null);
      setMessage({ kind: 'error', text: (e as Error).message });
    }
  };

  const openFile = async (f: File | undefined) => {
    if (f) open(f.name.replace(/\.zip$/i, ''), new Uint8Array(await f.arrayBuffer()));
    if (fileInput.current) fileInput.current.value = '';
  };

  const prepare = () => guard('préparation', async () => {
    if (!opz || !source) return;
    const safety = await usbBackup(opz, (d, t) => setProgress(`backup de sécurité : ${d} / ${t}`));
    const name = safety.name.replace('opz-backup-usb', 'opz-backup-usb-avant-restauration');
    const saved = await store({ ...safety, name }, 'usb');
    await reload();
    if (!saved) throw new Error('le backup de sécurité n’a pas pu être gardé dans le navigateur, rien n’est écrit');
    const current = parseBackupZip(safety.zip);
    const changed = changedProjects(source.backup.projects, current.projects);
    const slotsDiffer = !!source.backup.slots && !!current.slots
      && !sameSlots(loads(source.backup.slots), loads(current.slots));
    setPrep({ safety: name, before: current.projects, changed, slotsDiffer });
    setPicked(new Set(changed));
  });

  const doProjects = () => guard('restauration', async () => {
    if (!opz || !source || !prep) return;
    setAsk(null);
    const wanted = new Map([...picked].map((n) => [n, source.backup.projects.get(n)!]));
    const r = await restoreProjects(opz, wanted, prep.before, setProgress);
    await onChanged();
    if (r.ok) {
      const n = r.written.length;
      setMessage({ kind: 'ok', text: `${plural(n, 'Projet')} ${r.written.join(', ')} ${plural(n, 'restauré')} et ${plural(n, 'vérifié')}. L’OP-Z ${n > 1 ? 'les a rechargés' : 'l’a rechargé'}.` });
      setPrep({ ...prep, changed: prep.changed.filter((x) => !picked.has(x)) });
      setPicked(new Set());
    } else {
      setMessage({ kind: 'error', text: r.errors.join(' ') });
    }
  });

  const doSlots = () => guard('restauration', async () => {
    if (!opz || !source?.backup.slots || !prep) return;
    setAsk(null);
    setProgress('carte des slots…');
    const r = await restoreSlotMap(opz, source.backup.slots);
    await onChanged();
    if (r.ok) {
      setMessage({ kind: 'ok', text: 'Carte des slots restaurée et vérifiée.' });
      setPrep({ ...prep, slotsDiffer: false });
    } else {
      const why = r.lines.filter((l) => l.startsWith('error:')).map((l) => l.replace(/^error:\s*/, '')).join(' ; ');
      setMessage({ kind: 'error', text: `Carte des slots non restaurée, rien n’a changé${why ? ` (${why})` : ''}. Un son qu’elle cite n’est peut-être plus sur l’OP-Z.` });
    }
  });

  const resend = (s: SampleInBackup) => {
    let problems: string[];
    try {
      problems = checkForOpz(parseAif(s.data), s.track < 4 ? 'drum' : 'synth').filter((p) => p.level === 'error').map((p) => p.message);
    } catch (e) { problems = [(e as Error).message]; }
    if (problems.length) { setMessage({ kind: 'error', text: `« ${s.name} » ne peut pas être renvoyé : ${problems.join(' ; ')}` }); return; }
    onClose();
    onResend({ data: s.data, name: s.name, notes: [`depuis le backup ${source?.label ?? ''}`.trim()] }, s.track, s.slot);
  };

  const b = source?.backup;

  return (
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="backup-title">
      <div className="sheet wide">
        <div className="row">
          <h2 id="backup-title" style={{ marginRight: 'auto' }}>backup</h2>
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
            <p>Projets, réglages et <strong>les samples enregistrés sur l’OP-Z</strong>. Rallume l’OP-Z en tenant <em>track</em> (content mode), puis choisis son disque.</p>
            <p className="label">Les packs déjà stockés (« ~nom ») sont vides sur le disque : leur son n’est pas copié. Rien n’est écrit sur le disque.</p>
            <button type="button" className="btn primary" disabled={busy || !canPickDir} onClick={runDisk}>choisir le disque de l’OP-Z</button>
          </section>
        </div>

        {progress && <p className="label" aria-live="polite">{progress}</p>}
        {message && <p className={`msg ${message.kind}`} role="status">{message.text}</p>}

        <section aria-labelledby="restore-title" className="stack-sm">
          <div className="row">
            <h3 id="restore-title" style={{ marginRight: 'auto' }}>restaurer</h3>
            <input ref={fileInput} type="file" accept=".zip,application/zip" hidden onChange={(e) => void openFile(e.target.files?.[0])} />
            <button type="button" className="btn small" disabled={busy} onClick={() => fileInput.current?.click()}>ouvrir un .zip</button>
          </div>
          {!b && <p className="label">Ouvre un .zip de backup, ou choisis « restaurer » dans l’historique.</p>}
          {b && (
            <div className="option">
              <p><strong>{source!.label}</strong>{b.created ? ` · fait le ${when(b.created)}` : ''} · {b.kind === 'usb' ? 'USB' : b.kind === 'disque' ? 'disque complet' : 'contenu inconnu'}</p>
              <p className="label">
                {b.projects.size} {plural(b.projects.size, 'projet')}
                {b.slots ? ' · carte des slots' : ''}
                {b.kind === 'disque' ? ` · ${b.samples.length} ${plural(b.samples.length, 'sample')} avec leur son` : ''}
              </p>
              {b.problems.map((p) => <p key={p} className="label">⚠ {p}</p>)}

              {!prep && (b.projects.size > 0 || b.slots) && (
                <>
                  <p>On commence par un backup de sécurité de l’OP-Z, puis on compare. Rien n’est écrit à cette étape.</p>
                  <button type="button" className="btn primary" disabled={!opz || busy} onClick={prepare}>comparer avec l’OP-Z</button>
                  {!opz && <p className="label">Connecte l’OP-Z en mode normal.</p>}
                </>
              )}

              {prep && (
                <div className="stack-sm" style={{ alignSelf: 'stretch' }}>
                  <p className="label">Backup de sécurité gardé dans l’historique : {prep.safety}</p>
                  {b.projects.size > 0 && (prep.changed.length === 0 ? <p>Projets : identiques à ceux de l’OP-Z, rien à restaurer.</p> : (
                    <fieldset className="projects">
                      <legend>projets différents de l’OP-Z</legend>
                      {prep.changed.map((n) => (
                        <label key={n} className="check">
                          <input type="checkbox" checked={picked.has(n)} disabled={busy}
                            onChange={(e) => setPicked((x) => { const y = new Set(x); if (e.target.checked) y.add(n); else y.delete(n); return y; })} />
                          projet {n}
                        </label>
                      ))}
                      {ask !== 'projets' ? (
                        <button type="button" className="btn primary" disabled={busy || picked.size === 0} onClick={() => setAsk('projets')}>
                          restaurer {picked.size} {plural(picked.size, 'projet')}
                        </button>
                      ) : (
                        <div className="confirm-inline">
                          <p><strong>Avant de continuer, ouvre sur l’OP-Z un projet que tu ne restaures pas.</strong> Le projet ouvert perdrait ses changements non sauvegardés.</p>
                          <p>{plural(picked.size, 'Projet')} {[...picked].sort((x, y) => x - y).join(', ')} : {plural(picked.size, 'remplacé')} par la version du backup. Chacun est relu ; si une relecture diffère, tout revient comme avant.</p>
                          <div className="row">
                            <button type="button" className="btn primary" disabled={busy} onClick={doProjects}>remplacer</button>
                            <button type="button" className="btn" disabled={busy} onClick={() => setAsk(null)}>annuler</button>
                          </div>
                        </div>
                      )}
                    </fieldset>
                  ))}
                  {b.slots && (!prep.slotsDiffer ? <p>Carte des slots : identique à celle de l’OP-Z.</p> : ask !== 'slots' ? (
                    <div className="row">
                      <p style={{ marginRight: 'auto' }}>Carte des slots : différente de celle de l’OP-Z.</p>
                      <button type="button" className="btn" disabled={busy} onClick={() => setAsk('slots')}>restaurer la carte des slots</button>
                    </div>
                  ) : (
                    <div className="confirm-inline">
                      <p>Les sons reprennent leurs slots du backup. Refusé si un son qu’elle cite n’est plus sur l’OP-Z. Relu, et remis comme avant si la relecture diffère.</p>
                      <div className="row">
                        <button type="button" className="btn primary" disabled={busy} onClick={doSlots}>restaurer</button>
                        <button type="button" className="btn" disabled={busy} onClick={() => setAsk(null)}>annuler</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {b.samples.length > 0 && (
                <div className="stack-sm" style={{ alignSelf: 'stretch' }}>
                  <h4>samples</h4>
                  <p className="label">Ajouté aux modifications en attente, dans son slot d’origine ; envoyé au prochain « push to OP-Z ». Environ 1 minute par Mo.</p>
                  <ul className="archives">
                    {b.samples.map((s) => (
                      <li key={s.path}>
                        <span><strong>{s.name}</strong> · {trackLabel(s.track)} {s.slot} · {size(s.data.length)}</span>
                        <button type="button" className="btn small" disabled={!opz || busy} onClick={() => resend(s)}>renvoyer</button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {b.placeholders.length > 0 && (
                <p className="label">Sans son dans ce backup (packs stockés sur l’OP-Z) : {b.placeholders.join(', ')}.</p>
              )}
            </div>
          )}
        </section>

        <section aria-labelledby="hist-title" className="stack-sm">
          <h3 id="hist-title">historique (gardé dans ce navigateur)</h3>
          {archives.length === 0 ? <p className="label">Aucun backup pour l’instant.</p> : (
            <ul className="archives">
              {archives.map((a) => (
                <li key={a.name}>
                  <span><strong>{when(a.at)}</strong> · {a.name.includes('avant-restauration') ? 'sécurité avant restauration' : a.kind === 'usb' ? 'USB, sans samples' : 'disque complet'} · {a.files} fichiers · {size(a.bytes)}</span>
                  <span className="row">
                    <button type="button" className="btn small" disabled={busy} onClick={async () => { const z = await getArchive(a.name); if (z) open(a.name, z); }}>restaurer</button>
                    <button type="button" className="btn small" onClick={async () => { const z = await getArchive(a.name); if (z) download(`${a.name}.zip`, z); }}>télécharger</button>
                    <button type="button" className="btn small dashed" disabled={busy} onClick={async () => { await deleteArchive(a.name); await reload(); }}>oublier</button>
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
