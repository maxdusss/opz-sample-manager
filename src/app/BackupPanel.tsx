import { L, locale } from '../i18n';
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
import { type DiskPresetPlan, planCounts, planDiskPresets, presetEngines, writeDiskPresets } from '../live/presets';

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

const size = (n: number) => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} ${L('Ko', 'KB')}`
  : `${(n / 1024 / 1024).toFixed(n > 10 * 1024 * 1024 ? 0 : 1).replace('.', L(',', '.'))} ${L('Mo', 'MB')}`;
const when = (iso: string) => new Date(iso).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' });
const trackLabel = (t: number) => TRACKS[t]?.label ?? `${L('piste', 'track')} ${t + 1}`;
const plural = (n: number, word: string) => `${word}${n > 1 ? 's' : ''}`;

export function BackupPanel({ opz, busy, setBusy, onClose, onChanged, onResend }: Props) {
  const [archives, setArchives] = useState<ArchiveInfo[]>([]);
  const [progress, setProgress] = useState<string | null>(null);
  /** La part faite (0..1) pour la barre de progression ; null : en cours, sans total connu. */
  const [frac, setFrac] = useState<number | null>(null);
  const [message, setMessage] = useState<Msg>(null);
  const [source, setSource] = useState<{ label: string; backup: ParsedBackup } | null>(null);
  const [prep, setPrep] = useState<Prepared | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [ask, setAsk] = useState<'projets' | 'slots' | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const canPickDir = 'showDirectoryPicker' in window;

  const [presetPlan, setPresetPlan] = useState<DiskPresetPlan | null>(null);
  const reload = () => listArchives().then(setArchives).catch(() => setArchives([]));
  useEffect(() => { void reload(); }, []);

  const store = (r: BackupResult, kind: 'usb' | 'disque') =>
    saveArchive({ name: r.name, at: new Date().toISOString(), kind, bytes: r.zip.length, files: r.files, zip: r.zip })
      .then(() => true, () => false);

  const keep = async (r: BackupResult, kind: 'usb' | 'disque') => {
    download(`${r.name}.zip`, r.zip);
    if (!(await store(r, kind))) setMessage({ kind: 'error', text: L('Backup téléchargé, mais pas gardé dans le navigateur (espace plein ?).', 'Backup downloaded, but not kept in the browser (storage full?).') });
    await reload();
  };

  const guard = async (label: string, body: () => Promise<void>) => {
    if (busy) return;
    setMessage(null);
    setBusy(label);
    try { await body(); } catch (e) { setMessage({ kind: 'error', text: L(`${label} impossible : ${(e as Error).message}`, `${label} failed: ${(e as Error).message}`) }); } finally {
      setProgress(null);
      setFrac(null);
      setBusy(null);
    }
  };

  // -- backup ----------------------------------------------------------------------------------------------------

  /** Le backup USB en cours : « arrêter » ou « fermer » le libère tout de suite (la lecture s'arrête au fichier suivant). */
  const abort = useRef<AbortController | null>(null);
  const stop = () => abort.current?.abort(new Error(L('arrêté', 'stopped')));

  const runUsb = () => guard('backup', async () => {
    if (!opz) return;
    const ac = new AbortController();
    abort.current = ac;
    // l'interface est libérée dès l'arrêt demandé, sans attendre la fin de la lecture en cours
    const stopped = new Promise<never>((_, reject) => ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true }));
    // sans nouvelle de l'OP-Z pendant 60 s : on arrête plutôt que d'attendre sans fin
    let watchdog = 0;
    const kick = () => {
      clearTimeout(watchdog);
      watchdog = window.setTimeout(() => ac.abort(new Error(L('l’OP-Z ne répond plus depuis 60 s (débranche-le et rebranche-le, ferme l’app de TE et zoon, puis réessaie)',
        'the OP-Z hasn’t answered for 60 s (unplug and replug it, close the TE app and zoon, then try again)'))), 60_000);
    };
    kick();
    const r = await Promise.race([
      usbBackup(opz, (d, t, path) => { kick(); setFrac(d ? d / t : null); setProgress(L(`lecture ${d} / ${t} : ${path}`, `reading ${d} / ${t}: ${path}`)); }, ac.signal),
      stopped,
    ]).finally(() => { clearTimeout(watchdog); abort.current = null; });
    await keep(r, 'usb');
    setMessage({ kind: 'ok', text: L(`${r.name}.zip : réglages et 10 projets (${size(r.zip.length)}).`, `${r.name}.zip: settings and 10 projects (${size(r.zip.length)}).`) });
  });

  const runDisk = async () => {
    if (busy) return;
    let dir: FileSystemDirectoryHandle;
    try {
      // @ts-expect-error : showDirectoryPicker existe dans Chrome et Edge.
      dir = await window.showDirectoryPicker({ id: 'opz-disk', mode: 'read' });
    } catch { return; }
    await guard('backup', async () => {
      const r = await diskBackup(dir, (n, path) => setProgress(L(`copie de ${n} fichiers : ${path}`, `copying ${n} files: ${path}`)));
      await keep(r, 'disque');
      const b = parseBackupZip(r.zip);
      const s = b.samples.length;
      const p = b.placeholders.length;
      setMessage({
        kind: 'ok',
        text: L(`${r.name}.zip : ${b.projects.size} projets, ${s} ${plural(s, 'sample')} avec leur son`
          + (p ? `, ${p} ${plural(p, 'pack')} ${plural(p, 'stocké')} sans son (vides en content mode)` : '')
          + ` (${size(r.zip.length)}).`,
        `${r.name}.zip: ${b.projects.size} projects, ${s} ${plural(s, 'sample')} with their sound`
          + (p ? `, ${p} stored ${plural(p, 'pack')} without sound (empty in content mode)` : '')
          + ` (${size(r.zip.length)}).`),
      });
    });
  };

  // -- presets des moteurs : userPresets.dat --------------------------------------------------------------------------

  const planPresets = async () => {
    if (busy) return;
    let dir: FileSystemDirectoryHandle;
    try {
      // @ts-expect-error : showDirectoryPicker existe dans Chrome et Edge.
      dir = await window.showDirectoryPicker({ id: 'opz-disk', mode: 'readwrite' });
    } catch { return; }
    setPresetPlan(null);
    await guard(L('presets', 'presets'), async () => {
      const p = await planDiskPresets(dir);
      if (!p.plan.ok) throw new Error(p.plan.lines.join(' '));
      if (!p.plan.data) { setMessage({ kind: 'ok', text: L('Les presets sont déjà tous sur l’OP-Z : rien à changer.', 'The presets are all on the OP-Z already: nothing to change.') }); return; }
      setPresetPlan(p);
    });
  };

  const writePresets = () => guard(L('presets', 'presets'), async () => {
    if (!presetPlan?.plan.data) return;
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    if (presetPlan.before) download(`opz-userPresets-avant-${stamp}.dat`, presetPlan.before, 'application/octet-stream');
    await writeDiskPresets(presetPlan.config, presetPlan.plan.data);
    const c = planCounts(presetPlan.plan);
    setPresetPlan(null);
    setMessage({ kind: 'ok', text: L(
      `${c.added + c.updated} presets écrits pour ${c.engines} moteurs${presetPlan.before ? ' (l’ancien fichier est téléchargé)' : ''}. Éjecte le disque et redémarre l’OP-Z : sur une piste qui a un de ces moteurs, piste + touche blanche choisit le preset.`,
      `${c.added + c.updated} presets written for ${c.engines} engines${presetPlan.before ? ' (the old file was downloaded)' : ''}. Eject the disk and restart the OP-Z: on a track with one of these engines, track + a white key picks the preset.`) });
  });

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

  const prepare = () => guard(L('préparation', 'preparing'), async () => {
    if (!opz || !source) return;
    const safety = await usbBackup(opz, (d, t) => { setFrac(d ? d / t : null); setProgress(L(`backup de sécurité : ${d} / ${t}`, `safety backup: ${d} / ${t}`)); });
    const name = safety.name.replace('opz-backup-usb', 'opz-backup-usb-avant-restauration');
    const saved = await store({ ...safety, name }, 'usb');
    await reload();
    if (!saved) throw new Error(L('le backup de sécurité n’a pas pu être gardé dans le navigateur, rien n’est écrit', 'the safety backup couldn’t be kept in the browser, nothing is written'));
    const current = parseBackupZip(safety.zip);
    const changed = changedProjects(source.backup.projects, current.projects);
    const slotsDiffer = !!source.backup.slots && !!current.slots
      && !sameSlots(loads(source.backup.slots), loads(current.slots));
    setPrep({ safety: name, before: current.projects, changed, slotsDiffer });
    setPicked(new Set(changed));
  });

  const doProjects = () => guard(L('restauration', 'restore'), async () => {
    if (!opz || !source || !prep) return;
    setAsk(null);
    const wanted = new Map([...picked].map((n) => [n, source.backup.projects.get(n)!]));
    const r = await restoreProjects(opz, wanted, prep.before, setProgress);
    await onChanged();
    if (r.ok) {
      const n = r.written.length;
      setMessage({ kind: 'ok', text: L(`${plural(n, 'Projet')} ${r.written.join(', ')} ${plural(n, 'restauré')} et ${plural(n, 'vérifié')}. L’OP-Z ${n > 1 ? 'les a rechargés' : 'l’a rechargé'}.`, `${plural(n, 'Project')} ${r.written.join(', ')} restored and checked. The OP-Z reloaded ${n > 1 ? 'them' : 'it'}.`) });
      setPrep({ ...prep, changed: prep.changed.filter((x) => !picked.has(x)) });
      setPicked(new Set());
    } else {
      setMessage({ kind: 'error', text: r.errors.join(' ') });
    }
  });

  const doSlots = () => guard(L('restauration', 'restore'), async () => {
    if (!opz || !source?.backup.slots || !prep) return;
    setAsk(null);
    setProgress('carte des slots…');
    const r = await restoreSlotMap(opz, source.backup.slots);
    await onChanged();
    if (r.ok) {
      setMessage({ kind: 'ok', text: L('Carte des slots restaurée et vérifiée.', 'Slot map restored and checked.') });
      setPrep({ ...prep, slotsDiffer: false });
    } else {
      const why = r.lines.filter((l) => l.startsWith('error:')).map((l) => l.replace(/^error:\s*/, '')).join(' ; ');
      setMessage({ kind: 'error', text: L(`Carte des slots non restaurée, rien n’a changé${why ? ` (${why})` : ''}. Un son qu’elle cite n’est peut-être plus sur l’OP-Z.`, `Slot map not restored, nothing changed${why ? ` (${why})` : ''}. A sound it names may no longer be on the OP-Z.`) });
    }
  });

  const resend = (s: SampleInBackup) => {
    let problems: string[];
    try {
      problems = checkForOpz(parseAif(s.data), s.track < 4 ? 'drum' : 'synth').filter((p) => p.level === 'error').map((p) => p.message);
    } catch (e) { problems = [(e as Error).message]; }
    if (problems.length) { setMessage({ kind: 'error', text: L(`« ${s.name} » ne peut pas être renvoyé : ${problems.join(' ; ')}`, `“${s.name}” can’t be sent again: ${problems.join('; ')}`) }); return; }
    onClose();
    onResend({ data: s.data, name: s.name, notes: [`depuis le backup ${source?.label ?? ''}`.trim()] }, s.track, s.slot);
  };

  const b = source?.backup;

  return (
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="backup-title">
      <div className="sheet wide">
        <div className="row">
          <h2 id="backup-title" style={{ marginRight: 'auto' }}>backup</h2>
          {busy && abort.current && <button type="button" className="btn" onClick={stop}>{L('arrêter', 'stop')}</button>}
          <button type="button" className="btn" onClick={() => { stop(); onClose(); }} disabled={busy && !abort.current}>{L('fermer', 'close')}</button>
        </div>

        <div className="backup-options">
          <section className="option">
            <h3>{L('rapide, par USB', 'quick, over USB')}</h3>
            {L('fr', 'en') === 'en'
              ? <p>Slot settings, the plug list and your 10 projects, without restarting the OP-Z. <strong>Without the samples</strong>: the USB protocol can’t read them back.</p>
              : <p>Réglages des slots, liste des plugs et tes 10 projets, sans redémarrer l’OP-Z. <strong>Sans les samples</strong> : le protocole USB ne permet pas de les relire.</p>}
            <button type="button" className="btn primary" disabled={!opz || busy} onClick={runUsb}>{L('faire un backup USB', 'back up over USB')}</button>
            {!opz && <p className="label">{L('Connecte l’OP-Z en mode normal (bouton connecter).', 'Connect the OP-Z in normal mode (connect button).')}</p>}
          </section>
          <section className="option">
            <h3>{L('complet, par le disque', 'full, from the disk')}</h3>
            {L('fr', 'en') === 'en'
              ? <p>Projects, settings and <strong>the samples recorded on the OP-Z</strong>. Turn the OP-Z back on holding <em>track</em> (content mode), then pick its disk.</p>
              : <p>Projets, réglages et <strong>les samples enregistrés sur l’OP-Z</strong>. Rallume l’OP-Z en tenant <em>track</em> (content mode), puis choisis son disque.</p>}
            <p className="label">{L('Les packs déjà stockés (« ~nom ») sont vides sur le disque : leur son n’est pas copié. Rien n’est écrit sur le disque.', 'Already stored packs (“~name”) are empty on the disk: their sound isn’t copied. Nothing is written to the disk.')}</p>
            <button type="button" className="btn primary" disabled={busy || !canPickDir} onClick={runDisk}>{L('choisir le disque de l’OP-Z', 'pick the OP-Z’s disk')}</button>
          </section>
          <section className="option">
            <h3>{L('presets des moteurs', 'engine presets')}</h3>
            {L('fr', 'en') === 'en'
              ? <p>The OP-Z forgets an engine’s presets when it restarts. This writes the presets of {presetEngines().length} opz-synths engines into its own store of user presets, so they <strong>stay</strong>. Content mode, as for the full backup.</p>
              : <p>L’OP-Z oublie les presets d’un moteur à chaque redémarrage. Ceci écrit les presets de {presetEngines().length} moteurs d’opz-synths dans sa propre réserve de presets d’utilisateur : ils <strong>restent</strong>. En content mode, comme le backup complet.</p>}
            <p className="label">{L('Tes presets rangés à la main sont gardés ; l’ancien fichier est téléchargé avant l’écriture.', 'Presets you stored by hand are kept; the old file is downloaded before writing.')}</p>
            <button type="button" className="btn primary" disabled={busy || !canPickDir} onClick={planPresets}>{L('choisir le disque de l’OP-Z', 'pick the OP-Z’s disk')}</button>
          </section>
        </div>

        {presetPlan && (() => {
          const c = planCounts(presetPlan.plan);
          return (
            <div className="msg" role="dialog" aria-label={L('Écrire les presets', 'Write the presets')}>
              <p>{L(`Prêt : ${c.added} presets ajoutés, ${c.updated} mis à jour, pour ${c.engines} moteurs, dans config/userPresets.dat${presetPlan.before ? '' : ' (nouveau fichier)'}.`,
                `Ready: ${c.added} presets added, ${c.updated} updated, for ${c.engines} engines, in config/userPresets.dat${presetPlan.before ? '' : ' (new file)'}.`)}
                {c.kept > 0 && L(` ${c.kept} de tes presets rangés à la main restent à leur place.`, ` ${c.kept} of your hand-stored presets stay in place.`)}</p>
              <span className="row">
                <button type="button" className="btn primary small" disabled={busy} onClick={writePresets}>{L('écrire sur l’OP-Z', 'write to the OP-Z')}</button>
                <button type="button" className="btn small ghost" disabled={busy} onClick={() => setPresetPlan(null)}>{L('annuler', 'cancel')}</button>
              </span>
            </div>
          );
        })()}

        {busy && (
          <div className={`bar backup-bar ${frac == null ? 'busy' : ''}`} role="progressbar" aria-label={L('Progression', 'Progress')}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={frac == null ? undefined : Math.round(frac * 100)}>
            <div style={{ width: `${Math.round((frac ?? 0) * 100)}%` }} />
          </div>
        )}
        {progress && <p className="label" aria-live="polite">{progress}</p>}
        {message && <p className={`msg ${message.kind}`} role="status">{message.text}</p>}

        <section aria-labelledby="restore-title" className="stack-sm">
          <div className="row">
            <h3 id="restore-title" style={{ marginRight: 'auto' }}>{L('restaurer', 'restore')}</h3>
            <input ref={fileInput} type="file" accept=".zip,application/zip" hidden onChange={(e) => void openFile(e.target.files?.[0])} />
            <button type="button" className="btn small" disabled={busy} onClick={() => fileInput.current?.click()}>{L('ouvrir un .zip', 'open a .zip')}</button>
          </div>
          {!b && <p className="label">{L('Ouvre un .zip de backup, ou choisis « restaurer » dans l’historique.', 'Open a backup .zip, or pick “restore” in the history.')}</p>}
          {b && (
            <div className="option">
              <p><strong>{source!.label}</strong>{b.created ? ` · ${L('fait le', 'made on')} ${when(b.created)}` : ''} · {b.kind === 'usb' ? 'USB' : b.kind === 'disque' ? L('disque complet', 'full disk') : L('contenu inconnu', 'unknown contents')}</p>
              <p className="label">
                {b.projects.size} {plural(b.projects.size, L('projet', 'project'))}
                {b.slots ? ` · ${L('carte des slots', 'slot map')}` : ''}
                {b.kind === 'disque' ? ` · ${b.samples.length} ${plural(b.samples.length, 'sample')} ${L('avec leur son', 'with their sound')}` : ''}
              </p>
              {b.problems.map((p) => <p key={p} className="label">⚠ {p}</p>)}

              {!prep && (b.projects.size > 0 || b.slots) && (
                <>
                  <p>{L('On commence par un backup de sécurité de l’OP-Z, puis on compare. Rien n’est écrit à cette étape.', 'First a safety backup of the OP-Z, then a comparison. Nothing is written at this step.')}</p>
                  <button type="button" className="btn primary" disabled={!opz || busy} onClick={prepare}>{L('comparer avec l’OP-Z', 'compare with the OP-Z')}</button>
                  {!opz && <p className="label">{L('Connecte l’OP-Z en mode normal.', 'Connect the OP-Z in normal mode.')}</p>}
                </>
              )}

              {prep && (
                <div className="stack-sm" style={{ alignSelf: 'stretch' }}>
                  <p className="label">{L('Backup de sécurité gardé dans l’historique : ', 'Safety backup kept in the history: ')}{prep.safety}</p>
                  {b.projects.size > 0 && (prep.changed.length === 0 ? <p>{L('Projets : identiques à ceux de l’OP-Z, rien à restaurer.', 'Projects: the same as the OP-Z’s, nothing to restore.')}</p> : (
                    <fieldset className="projects">
                      <legend>{L('projets différents de l’OP-Z', 'projects that differ from the OP-Z')}</legend>
                      {prep.changed.map((n) => (
                        <label key={n} className="check">
                          <input type="checkbox" checked={picked.has(n)} disabled={busy}
                            onChange={(e) => setPicked((x) => { const y = new Set(x); if (e.target.checked) y.add(n); else y.delete(n); return y; })} />
                          {L('projet', 'project')} {n}
                        </label>
                      ))}
                      {ask !== 'projets' ? (
                        <button type="button" className="btn primary" disabled={busy || picked.size === 0} onClick={() => setAsk('projets')}>
                          {L('restaurer', 'restore')} {picked.size} {plural(picked.size, L('projet', 'project'))}
                        </button>
                      ) : (
                        <div className="confirm-inline">
                          {L('fr', 'en') === 'en'
                            ? <p><strong>Before going on, open a project on the OP-Z that you aren’t restoring.</strong> The open project would lose its unsaved changes.</p>
                            : <p><strong>Avant de continuer, ouvre sur l’OP-Z un projet que tu ne restaures pas.</strong> Le projet ouvert perdrait ses changements non sauvegardés.</p>}
                          <p>{L(`${plural(picked.size, 'Projet')} ${[...picked].sort((x, y) => x - y).join(', ')} : ${plural(picked.size, 'remplacé')} par la version du backup. Chacun est relu ; si une relecture diffère, tout revient comme avant.`, `${plural(picked.size, 'Project')} ${[...picked].sort((x, y) => x - y).join(', ')}: replaced by the backup’s version. Each is read back; if a read-back differs, everything goes back to how it was.`)}</p>
                          <div className="row">
                            <button type="button" className="btn primary" disabled={busy} onClick={doProjects}>{L('remplacer', 'replace')}</button>
                            <button type="button" className="btn" disabled={busy} onClick={() => setAsk(null)}>{L('annuler', 'cancel')}</button>
                          </div>
                        </div>
                      )}
                    </fieldset>
                  ))}
                  {b.slots && (!prep.slotsDiffer ? <p>{L('Carte des slots : identique à celle de l’OP-Z.', 'Slot map: the same as the OP-Z’s.')}</p> : ask !== 'slots' ? (
                    <div className="row">
                      <p style={{ marginRight: 'auto' }}>{L('Carte des slots : différente de celle de l’OP-Z.', 'Slot map: different from the OP-Z’s.')}</p>
                      <button type="button" className="btn" disabled={busy} onClick={() => setAsk('slots')}>{L('restaurer la carte des slots', 'restore the slot map')}</button>
                    </div>
                  ) : (
                    <div className="confirm-inline">
                      <p>{L('Les sons reprennent leurs slots du backup. Refusé si un son qu’elle cite n’est plus sur l’OP-Z. Relu, et remis comme avant si la relecture diffère.', 'The sounds go back to their slots from the backup. Refused if a sound it names is no longer on the OP-Z. Read back, and put back as before if the read-back differs.')}</p>
                      <div className="row">
                        <button type="button" className="btn primary" disabled={busy} onClick={doSlots}>{L('restaurer', 'restore')}</button>
                        <button type="button" className="btn" disabled={busy} onClick={() => setAsk(null)}>{L('annuler', 'cancel')}</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {b.samples.length > 0 && (
                <div className="stack-sm" style={{ alignSelf: 'stretch' }}>
                  <h4>samples</h4>
                  <p className="label">{L('Ajouté aux modifications en attente, dans son slot d’origine ; envoyé au prochain « push to OP-Z ». Environ 1 minute par Mo.', 'Added to the pending changes, in its original slot; sent at the next “push to OP-Z”. About 1 minute per MB.')}</p>
                  <ul className="archives">
                    {b.samples.map((s) => (
                      <li key={s.path}>
                        <span><strong>{s.name}</strong> · {trackLabel(s.track)} {s.slot} · {size(s.data.length)}</span>
                        <button type="button" className="btn small" disabled={!opz || busy} onClick={() => resend(s)}>{L('renvoyer', 'send again')}</button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {b.placeholders.length > 0 && (
                <p className="label">{L('Sans son dans ce backup (packs stockés sur l’OP-Z) : ', 'Without sound in this backup (packs stored on the OP-Z): ')}{b.placeholders.join(', ')}.</p>
              )}
            </div>
          )}
        </section>

        <section aria-labelledby="hist-title" className="stack-sm">
          <h3 id="hist-title">{L('historique (gardé dans ce navigateur)', 'history (kept in this browser)')}</h3>
          {archives.length === 0 ? <p className="label">{L('Aucun backup pour l’instant.', 'No backups yet.')}</p> : (
            <ul className="archives">
              {archives.map((a) => (
                <li key={a.name}>
                  <span><strong>{when(a.at)}</strong> · {a.name.includes('avant-restauration') ? L('sécurité avant restauration', 'safety, before a restore') : a.kind === 'usb' ? L('USB, sans samples', 'USB, no samples') : L('disque complet', 'full disk')} · {a.files} {L('fichiers', 'files')} · {size(a.bytes)}</span>
                  <span className="row">
                    <button type="button" className="btn small" disabled={busy} onClick={async () => { const z = await getArchive(a.name); if (z) open(a.name, z); }}>{L('restaurer', 'restore')}</button>
                    <button type="button" className="btn small" onClick={async () => { const z = await getArchive(a.name); if (z) download(`${a.name}.zip`, z); }}>{L('télécharger', 'download')}</button>
                    <button type="button" className="btn small dashed" disabled={busy} onClick={async () => { await deleteArchive(a.name); await reload(); }}>{L('oublier', 'forget')}</button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="label">{L('Chaque backup est aussi téléchargé en .zip : garde-les ailleurs que dans le navigateur.', 'Each backup is also downloaded as a .zip: keep them somewhere other than the browser.')}</p>
        </section>
      </div>
    </div>
  );
}
