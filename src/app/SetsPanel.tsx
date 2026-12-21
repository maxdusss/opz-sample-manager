import { L, locale } from '../i18n';
import { useEffect, useState } from 'react';
import type { Doc } from '../vendor/opz-core/index.ts';
import type { Change, SentPacks } from '../live/batch';
import { type SavedSet, type SetRestore, captureSet, planSetRestore } from '../live/sets';
import { estimateSeconds } from '../live/progress';
import { type PackCopy, deleteSet, listSets, loadPacks, saveSet } from './store';
import { TRACKS } from './model';

interface Props {
  plugs: Doc | null;
  slots: Doc | null;
  sent: () => SentPacks;
  pendingCount: number;
  busy: boolean;
  onClose: () => void;
  /** Remplace les modifications en attente par celles qui mènent au set. */
  onLoad: (changes: Change[], label: string) => void;
}

const when = (iso: string) => new Date(iso).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' });
const plural = (n: number, w: string) => `${n} ${w}${n > 1 ? 's' : ''}`;
/** Le pluriel dans la langue choisie : le même s dans les deux langues. */
const pl = (n: number, fr: string, en: string) => plural(n, L(fr, en));

export function SetsPanel({ plugs, slots, sent, pendingCount, busy, onClose, onLoad }: Props) {
  const [sets, setSets] = useState<SavedSet[]>([]);
  const [packs, setPacks] = useState<Map<string, PackCopy>>(new Map());
  const [name, setName] = useState('');
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [preview, setPreview] = useState<{ set: SavedSet; plan: SetRestore } | null>(null);
  const [ask, setAsk] = useState<{ id: string; what: 'update' | 'delete' } | null>(null);
  const connected = !!plugs && !!slots;

  const reload = async () => { setSets(await listSets()); setPacks(await loadPacks()); };
  useEffect(() => { void reload(); }, []);

  /** Nos sons du set dont l'app n'a pas de copie (envoyés avant cette version, ou depuis un autre navigateur). */
  const withoutCopy = (s: SavedSet) => s.slots.filter((x) => x.kind === 'ours' && x.samples && !packs.has(x.samples));

  const saveCurrent = async (existing?: SavedSet) => {
    if (!plugs || !slots) return;
    const now = new Date().toISOString();
    const s: SavedSet = existing
      ? { ...existing, slots: captureSet(plugs, slots, sent()), updated: now }
      : { id: crypto.randomUUID(), name: name.trim() || `set ${sets.length + 1}`, created: now, updated: now, slots: captureSet(plugs, slots, sent()) };
    await saveSet(s);
    setName('');
    setAsk(null);
    await reload();
    const missing = withoutCopy(s).length;
    setMessage({
      kind: 'ok',
      text: L(`« ${s.name} » ${existing ? 'mis à jour' : 'sauvegardé'} : ${plural(s.slots.length, 'slot')} occupé${s.slots.length > 1 ? 's' : ''}.`
        + (missing ? ` ${plural(missing, 'de tes sons')} n’${missing > 1 ? 'ont' : 'a'} pas de copie dans l’app : s’${missing > 1 ? 'ils sont retirés' : 'il est retiré'} de l’OP-Z, ce set ne pourra pas ${missing > 1 ? 'les' : 'le'} remettre.` : ''),
      `“${s.name}” ${existing ? 'updated' : 'saved'}: ${plural(s.slots.length, 'slot')} in use.`
        + (missing ? ` ${missing} of your sounds ${missing > 1 ? 'have' : 'has'} no copy in the app: if ${missing > 1 ? 'they’re' : 'it’s'} removed from the OP-Z, this set can’t put ${missing > 1 ? 'them' : 'it'} back.` : '')),
    });
  };

  const open = (s: SavedSet) => {
    if (!plugs || !slots) return;
    setMessage(null);
    setPreview({ set: s, plan: planSetRestore(plugs, slots, s.slots, (p) => packs.get(p)) });
  };

  const load = () => {
    if (!preview) return;
    onLoad(preview.plan.changes, preview.set.name);
    onClose();
  };

  const rename = async (s: SavedSet) => {
    const v = window.prompt(L('Nom du set', 'Set name'), s.name);
    if (!v?.trim()) return;
    await saveSet({ ...s, name: v.trim().slice(0, 40) });
    await reload();
  };

  const p = preview?.plan;
  const puts = p?.changes.filter((c) => c.kind === 'put') ?? [];
  const assigns = p?.changes.filter((c) => c.kind === 'assign') ?? [];
  const clears = p?.changes.filter((c) => c.kind === 'clear') ?? [];

  return (
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="sets-title">
      <div className="sheet wide">
        <div className="row">
          <h2 id="sets-title" style={{ marginRight: 'auto' }}>sets</h2>
          <button type="button" className="btn" onClick={onClose}>{L('fermer', 'close')}</button>
        </div>
        <p className="muted">{L('Un set garde la place de chaque son dans les 80 slots. Le charger prépare seulement ce qui diffère, dans les modifications en attente : rien n’est écrit avant « push to OP-Z ».', 'A set keeps where each sound sits in the 80 slots. Loading it only prepares what differs, in the pending changes: nothing is written before “push to OP-Z”.')}</p>

        <section className="option" aria-labelledby="save-title">
          <h3 id="save-title">{L('sauvegarder la configuration actuelle', 'save the current layout')}</h3>
          <div className="row wrap" style={{ justifyContent: 'flex-start' }}>
            <input className="text" aria-label={L('Nom du set', 'Set name')} placeholder={`set ${sets.length + 1}`} value={name} maxLength={40}
              onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void saveCurrent(); }} />
            <button type="button" className="btn primary" disabled={!connected || busy} onClick={() => void saveCurrent()}>{L('sauvegarder', 'save')}</button>
          </div>
          <p className="label">{connected ? L(`Ce qui est sur l’OP-Z maintenant${pendingCount ? ` (sans les ${plural(pendingCount, 'modification')} en attente)` : ''}.`, `What’s on the OP-Z right now${pendingCount ? ` (without the ${plural(pendingCount, 'pending change')})` : ''}.`) : L('Connecte l’OP-Z (ou la démo) pour sauvegarder.', 'Connect the OP-Z (or the demo) to save.')}</p>
        </section>

        {message && <p className={`msg ${message.kind}`} role="status">{message.text}</p>}

        {preview && p && (
          <section className="option" aria-labelledby="load-title">
            <h3 id="load-title">{L(`charger « ${preview.set.name} »`, `load “${preview.set.name}”`)}</h3>
            {p.changes.length === 0 && !p.unavailable.length
              ? <p>{L('L’OP-Z est déjà dans cette configuration.', 'The OP-Z is already in this layout.')}</p>
              : <ul className="plain">
                {puts.length > 0 && <li>{pl(new Set(puts.map((c) => (c as Extract<Change, { kind: 'put' }>).name)).size, 'son', 'sound')} {L(`à renvoyer depuis la copie de l’app (environ ${estimateSeconds(p.sendBytes)} s)`, `to send again from the app’s copy (about ${estimateSeconds(p.sendBytes)} s)`)}</li>}
                {assigns.length > 0 && <li>{pl(assigns.length, 'son', 'sound')} {L('déjà sur l’OP-Z, remis en place sans envoi', 'already on the OP-Z, put back without sending')}</li>}
                {clears.length > 0 && <li>{L(`${plural(clears.length, 'slot')} vidé${clears.length > 1 ? 's' : ''} (les sons restent installés, dans la réserve)`, `${plural(clears.length, 'slot')} cleared (the sounds stay installed, in the reserve)`)}</li>}
                {p.same > 0 && <li className="label">{L(`${plural(p.same, 'slot')} déjà comme dans le set`, `${plural(p.same, 'slot')} already as in the set`)}</li>}
                {p.locked > 0 && <li className="label">{L(`${plural(p.locked, 'slot')} zoon laissé${p.locked > 1 ? 's' : ''} tel${p.locked > 1 ? 's' : ''} quel${p.locked > 1 ? 's' : ''}`, `${plural(p.locked, 'zoon slot')} left as ${p.locked > 1 ? 'they are' : 'it is'}`)}</li>}
              </ul>}
            {p.unavailable.length > 0 && (
              <p className="msg error">{L('Impossible à remettre (plus sur l’OP-Z, pas de copie) : ', 'Can’t put back (no longer on the OP-Z, no copy): ')}{p.unavailable.map((u) => `${TRACKS[u.track]!.label} ${u.slot} « ${u.name} »`).join(', ')}. {L('Ces slots ne changeront pas.', 'These slots won’t change.')}</p>
            )}
            {pendingCount > 0 && p.changes.length > 0 && <p className="label">{L(`⚠ Les ${plural(pendingCount, 'modification')} en attente seront remplacées.`, `⚠ The ${plural(pendingCount, 'pending change')} will be replaced.`)}</p>}
            <div className="row" style={{ justifyContent: 'flex-start' }}>
              <button type="button" className="btn primary" disabled={!p.changes.length || busy} onClick={load}>{L('mettre en attente', 'add to pending')}</button>
              <button type="button" className="btn" onClick={() => setPreview(null)}>{L('annuler', 'cancel')}</button>
            </div>
          </section>
        )}

        <section aria-labelledby="list-title" className="stack-sm">
          <h3 id="list-title">{L('mes sets', 'my sets')}</h3>
          {sets.length === 0 ? <p className="label">{L('Aucun set pour l’instant.', 'No sets yet.')}</p> : (
            <ul className="archives">
              {sets.map((s) => {
                const missing = withoutCopy(s).length;
                return (
                  <li key={s.id}>
                    <span>
                      <strong>{s.name}</strong> · {plural(s.slots.length, 'slot')} · {when(s.updated)}
                      {missing > 0 && <span className="label"> · {plural(missing, 'son')} sans copie</span>}
                    </span>
                    {ask?.id === s.id ? (
                      <span className="row">
                        <span className="label">{ask.what === 'update' ? L('Remplacer par la configuration actuelle ?', 'Replace with the current layout?') : L('Supprimer ce set ? (rien ne change sur l’OP-Z)', 'Delete this set? (nothing changes on the OP-Z)')}</span>
                        <button type="button" className="btn small" onClick={() => void (ask.what === 'update' ? saveCurrent(s) : deleteSet(s.id).then(() => { setAsk(null); setPreview(null); return reload(); }))}>{L('oui', 'yes')}</button>
                        <button type="button" className="btn small" onClick={() => setAsk(null)}>{L('non', 'no')}</button>
                      </span>
                    ) : (
                      <span className="row">
                        <button type="button" className="btn small primary" disabled={!connected || busy} onClick={() => open(s)}>{L('charger', 'load')}</button>
                        <button type="button" className="btn small" disabled={!connected || busy} onClick={() => setAsk({ id: s.id, what: 'update' })}>{L('mettre à jour', 'update')}</button>
                        <button type="button" className="btn small" onClick={() => void rename(s)}>{L('renommer', 'rename')}</button>
                        <button type="button" className="btn small dashed" onClick={() => setAsk({ id: s.id, what: 'delete' })}>{L('supprimer', 'delete')}</button>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <p className="label">{L('Tes sons cités par un set restent installés sur l’OP-Z quand tu les remplaces (ils passent dans la réserve) : recharger le set les remet sans renvoi.', 'Your sounds named in a set stay installed on the OP-Z when you replace them (they go to the reserve): loading the set again puts them back without sending.')}</p>
        </section>
      </div>
    </div>
  );
}
