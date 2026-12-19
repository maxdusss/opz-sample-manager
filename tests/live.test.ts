// Envoi direct contre l'OP-Z simulé d'OP-FREE (FakeOpz), qui modélise le service de fichiers,
// la règle « un seul niveau de dossier », le saut des fichiers identiques et le nettoyage du content mode.
import { beforeEach, describe, expect, it } from 'vitest';
import { writeAif } from '../src/core/aif';
import { buildDrumKit, buildSynthSample } from '../src/core/kit';
import { buildSamplesPatch, clearSlot, installSample, packPath, planSampleInstall, removeOurSample } from '../src/live/samples';
import {
  type Doc, FakeOpz, MemoryBackupStore, Opz, PLUGS, SLOTS, VirtualTransport, assignedTracks, crc32, defaultFiles,
  dumps, loads, slotEntries, utf8,
} from '../src/vendor/opz-core/index.ts';

const USER = 'samplepacks/user/kick_modular.aif';
const USER_ID = crc32(utf8(USER)) >>> 0;

function files() {
  const f = defaultFiles();
  const plugs = loads(f.get(PLUGS)!);
  const slots = loads(f.get(SLOTS)!);
  plugs.plugs.push({ engine: 'engines/sampleplayergain.engine', flags: 2, id: USER_ID, samples: USER, version: 1 });
  slots.tracks[0].packs.push({ id: USER_ID, slot: 6 });
  f.set(USER, utf8('FORM-user'));
  plugs.engines.push({ memoryslot: 70, path: 'engines/otoh.engine', version: 16 });
  plugs.plugs.push({ engine: 'engines/otoh.engine', flags: 1, id: 62909, samples: '', version: 16 });
  slots.tracks[0].packs.push({ id: 62909, slot: 8 });
  f.set(PLUGS, utf8(dumps(plugs)));
  f.set(SLOTS, utf8(dumps(slots)));
  return f;
}

const kit = () => {
  const k = buildDrumKit(Array.from({ length: 24 }, (_, i) => new Int16Array(800).fill(i * 100)), 'live kit');
  return writeAif(k);
};

let dev: FakeOpz;
let opz: Opz;
const plugs = (): Doc => loads(dev.files.get(PLUGS)!);
const slots = (): Doc => loads(dev.files.get(SLOTS)!);

beforeEach(() => {
  dev = new FakeOpz(files());
  const t = new VirtualTransport(dev);
  opz = new Opz(t, { log: () => {}, backups: new MemoryBackupStore(), confirm: () => true, clock: t.clock });
});

describe('envoi direct', () => {
  it('chemin à un niveau, comme le correctif Q-49', () => {
    expect(packPath('Live Kit!')).toBe('samplepacks/opzk_live-kit.aif');
  });

  it('patch.json identique au format de l’outil Python', () => {
    const { plan } = planSampleInstall(plugs(), slots(), kit(), 'testkit', 1, 10);
    expect(new TextDecoder().decode(buildSamplesPatch(plan!))).toBe(
      '{"auto_import":[{"engine":{"memoryslot":10,"path":"engines/sampleplayergain.engine","version":2},'
      + '"plug":{"engine":"engines/sampleplayergain.engine","flags":0,"id":61400,"name":"testkit","parameter_names":[],'
      + '"presets":[],"samples":"samplepacks/opzk_testkit.aif","trackmask":15,"version":1},"tracks":[]}]}');
  });

  it('installe, assigne et vérifie un kit dans snare 10', async () => {
    const steps: string[] = [];
    const r = await installSample(opz, kit(), 'live kit', 1, 10, { onStep: (s) => steps.push(s) });
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(steps).toEqual(['backup', 'pack', 'probe', 'assign', 'verify', 'done']);
    expect(dev.files.has('samplepacks/opzk_live-kit.aif')).toBe(true);
    expect(assignedTracks(slots(), 61400)).toEqual([[1, 10]]);
    expect(assignedTracks(slots(), USER_ID)).toEqual([[0, 6]]); // le sample perso n'a pas bougé
  });

  it('survit au content mode (nos packs sont hors de samplepacks/user/)', async () => {
    await installSample(opz, kit(), 'live kit', 1, 10);
    dev.contentMode();
    expect(dev.files.has('samplepacks/opzk_live-kit.aif')).toBe(true);
    expect(dev.files.has(USER)).toBe(true);
  });

  it('refuse d’écraser un sample perso, sans rien écrire', async () => {
    const before = new Map(dev.files);
    const r = await installSample(opz, kit(), 'live kit', 0, 6, { replace: true });
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/samples perso/);
    expect(dev.files.get(SLOTS)).toEqual(before.get(SLOTS));
    expect(dev.files.has('samplepacks/opzk_live-kit.aif')).toBe(false);
  });

  it('refuse un kit drum sur une piste synth et un sample synth sur une piste drum', () => {
    expect(planSampleInstall(plugs(), slots(), kit(), 'k', 4, 2).errors.join()).toMatch(/kit drum/);
    const syn = writeAif(buildSynthSample(new Int16Array(4410), 'c4', 261.63));
    expect(planSampleInstall(plugs(), slots(), syn, 's', 0, 3).errors.join()).toMatch(/sample synth/);
  });

  it('annulé à la confirmation : rien n’est écrit', async () => {
    const r = await installSample(opz, kit(), 'live kit', 1, 10, { confirm: () => false });
    expect(r.ok).toBe(false);
    expect(dev.files.has('samplepacks/opzk_live-kit.aif')).toBe(false);
  });

  it('retire notre plug (le fichier part avec) mais jamais un sample perso', async () => {
    await installSample(opz, kit(), 'live kit', 1, 10);
    expect(await removeOurSample(opz, USER_ID)).toBe(false);
    expect(await removeOurSample(opz, 61400)).toBe(true);
    expect(plugs().plugs.some((p: Doc) => p.id === 61400)).toBe(false);
    expect(dev.files.has('samplepacks/opzk_live-kit.aif')).toBe(false);
    expect(dev.files.has(USER)).toBe(true);
  });
});

describe('remplacer et supprimer', () => {
  const factory = () => slotEntries(slots(), 0).find((p: Doc) => p.slot === 1)!.id as number;

  it('remplace un sample perso seulement sur confirmation explicite', async () => {
    expect((await installSample(opz, kit(), 'neuf', 0, 6, { replace: true })).ok).toBe(false);
    const r = await installSample(opz, kit(), 'neuf', 0, 6, { replace: true, replaceUserSample: true });
    expect(r.errors).toEqual([]);
    expect(assignedTracks(slots(), 61400)).toEqual([[0, 6]]);
    expect(assignedTracks(slots(), USER_ID)).toEqual([]);
    dev.contentMode(); // l'OP-Z efface le sample perso sans slot
    expect(dev.files.has(USER)).toBe(false);
  });

  it('remplacer un de nos packs par un autre nom retire l’ancien', async () => {
    await installSample(opz, kit(), 'premier', 1, 10);
    const r = await installSample(opz, kit(), 'second', 1, 10, { replace: true });
    expect(r.ok).toBe(true);
    expect(plugs().plugs.some((p: Doc) => p.samples === 'samplepacks/opzk_premier.aif')).toBe(false);
    expect(dev.files.has('samplepacks/opzk_premier.aif')).toBe(false);
    expect(dev.files.has('samplepacks/opzk_second.aif')).toBe(true);
  });

  it('vide un slot d’usine : le son reste installé, annulable', async () => {
    const id = factory();
    const r = await clearSlot(opz, 0, 1);
    expect(r.ok && r.undoable).toBe(true);
    expect(slotEntries(slots(), 0).some((p: Doc) => p.slot === 1)).toBe(false);
    expect(plugs().plugs.some((p: Doc) => p.id === id)).toBe(true);
    expect(await opz.restore(r.backupId!, { yes: true })).toBe(true);
    expect(slotEntries(slots(), 0).find((p: Doc) => p.slot === 1)?.id).toBe(id);
  });

  it('supprime un sample perso : effacé au content mode, sauf si on annule avant', async () => {
    const r = await clearSlot(opz, 0, 6);
    expect(r.ok && r.undoable).toBe(true);
    expect(assignedTracks(slots(), USER_ID)).toEqual([]);
    await opz.restore(r.backupId!, { yes: true });
    dev.contentMode();
    expect(dev.files.has(USER)).toBe(true); // annulé à temps
    await clearSlot(opz, 0, 6);
    dev.contentMode();
    expect(dev.files.has(USER)).toBe(false);
  });

  it('retire un son envoyé par l’app (fichier effacé, pas d’annulation)', async () => {
    await installSample(opz, kit(), 'live kit', 1, 10);
    const r = await clearSlot(opz, 1, 10);
    expect(r.ok).toBe(true);
    expect(r.undoable).toBe(false);
    expect(plugs().plugs.some((p: Doc) => p.id === 61400)).toBe(false);
    expect(dev.files.has('samplepacks/opzk_live-kit.aif')).toBe(false);
  });

  it('refuse de toucher à un moteur zoon', async () => {
    const r = await clearSlot(opz, 0, 8);
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/zoon/);
    expect(assignedTracks(slots(), 62909)).toEqual([[0, 8]]);
    expect((await installSample(opz, kit(), 'x', 0, 8, { replace: true })).errors.join()).toMatch(/zoon/);
  });

  it('annulé à la confirmation : rien ne change', async () => {
    const before = dev.files.get(SLOTS);
    const r = await clearSlot(opz, 0, 6, { confirm: () => false });
    expect(r.ok).toBe(false);
    expect(dev.files.get(SLOTS)).toEqual(before);
  });
});
