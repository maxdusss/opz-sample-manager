import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { usbBackup } from '../src/live/backup';
import { changedProjects, parseBackupZip, restoreProjects, restoreSlotMap } from '../src/live/restore';
import {
  FakeOpz, MemoryBackupStore, Opz, SLOTS, VirtualTransport, defaultFiles, dumps, loads, project as proj, sameSlots, utf8,
} from '../src/vendor/opz-core/index.ts';

function device(files = defaultFiles()) {
  const dev = new FakeOpz(files);
  const t = new VirtualTransport(dev);
  const log: string[] = [];
  const opz = new Opz(t, { log: (l) => log.push(l), backups: new MemoryBackupStore(), confirm: () => true, clock: t.clock });
  return { dev, opz, log };
}

function projectWithKick(pattern: number): Uint8Array {
  const p = new proj.Project();
  proj.writeRhythm(p, pattern, 0, proj.euclid(4));
  return p.toBytes();
}

const projectsOf = (zip: Uint8Array) => parseBackupZip(zip).projects;

describe('lecture d’un backup', () => {
  it('backup disque : samples pleins renvoyables, packs « ~ » signalés vides', () => {
    const aif = new Uint8Array(4000).fill(7);
    const zip = zipSync({
      'b/backup.json': strToU8(JSON.stringify({ kind: 'disque', created: '2026-12-18T00:00:00Z' })),
      'b/projects/project03.opz': new proj.Project().toBytes(),
      'b/projects/project04.opz': Uint8Array.of(1, 2, 3),
      'b/samplepacks/2-snare/05/user625422707.aif': aif,
      'b/samplepacks/2-snare/01/~AlainSnares.aif': new Uint8Array(0),
      'b/samplepacks/6-lead/07/~62910.engi': new Uint8Array(0),
      'b/._junk': Uint8Array.of(1),
    });
    const b = parseBackupZip(zip);
    expect(b.kind).toBe('disque');
    expect([...b.projects.keys()]).toEqual([3]);
    expect(b.problems[0]).toMatch(/projet 4 illisible/);
    expect(b.samples).toHaveLength(1);
    expect(b.samples[0]).toMatchObject({ track: 1, slot: 5, name: 'user625422707' });
    expect(b.placeholders).toEqual(['AlainSnares']);
  });

  it('refuse un fichier qui n’est pas un zip', () => {
    expect(() => parseBackupZip(Uint8Array.of(1, 2, 3))).toThrow(/zip/);
  });
});

describe('restauration par USB', () => {
  it('aller-retour : backup, modification, restauration des projets', async () => {
    const { dev, opz } = device();
    const saved = await usbBackup(opz);
    const original = projectsOf(saved.zip);

    const changed = projectWithKick(2);
    dev.files.set(proj.projectPath(4), changed);
    const now = projectsOf((await usbBackup(opz)).zip);
    const todo = changedProjects(original, now);
    expect(todo).toEqual([4]);

    const r = await restoreProjects(opz, new Map(todo.map((n) => [n, original.get(n)!])), now);
    expect(r).toMatchObject({ ok: true, written: [4], failed: [] });
    expect(dev.files.get(proj.projectPath(4))).toEqual(original.get(4));
  }, 20_000); // 10 projets aller-retour par le faux OP-Z : plus de 5 s quand toute la suite tourne en parallèle

  it('relecture différente : retour en arrière', async () => {
    const { dev, opz } = device();
    const before = projectsOf((await usbBackup(opz)).zip);
    const wanted = new Map([[6, projectWithKick(1)]]);
    // L'OP-Z garde l'ancien fichier (écriture perdue) : on le simule en remettant l'ancien après l'envoi.
    const push = opz.push.bind(opz);
    let first = true;
    opz.push = async (files, remove) => {
      const r = await push(files, remove);
      if (first) { first = false; dev.files.set(proj.projectPath(6), utf8('abîmé')); }
      return r;
    };
    const r = await restoreProjects(opz, wanted, before);
    expect(r.ok).toBe(false);
    expect(r.failed).toEqual([6]);
    expect(r.rolledBack).toBe(true);
    expect(dev.files.get(proj.projectPath(6))).toEqual(before.get(6));
  });

  it('sans copie de sécurité : rien écrit', async () => {
    const { dev, opz } = device();
    const old = dev.files.get(proj.projectPath(2));
    const r = await restoreProjects(opz, new Map([[2, projectWithKick(1)]]), new Map());
    expect(r.ok).toBe(false);
    expect(dev.files.get(proj.projectPath(2))).toBe(old);
  });

  it('carte des slots : restaurée et vérifiée', async () => {
    const { dev, opz } = device();
    const saved = dev.files.get(SLOTS)!;
    const slots = loads(saved);
    const changed = structuredClone(slots);
    changed.tracks[0].packs = [];
    dev.files.set(SLOTS, utf8(dumps(changed)));
    expect(sameSlots(loads(dev.files.get(SLOTS)!), slots)).toBe(false);
    const r = await restoreSlotMap(opz, saved);
    expect(r.ok).toBe(true);
    expect(sameSlots(loads(dev.files.get(SLOTS)!), slots)).toBe(true);
  });

  it('carte des slots : refusée si un plug n’existe plus', async () => {
    const { dev, opz } = device();
    const slots = loads(dev.files.get(SLOTS)!);
    slots.tracks[0].packs[0].id = 61499;
    const before = dev.files.get(SLOTS);
    const r = await restoreSlotMap(opz, utf8(dumps(slots)));
    expect(r.ok).toBe(false);
    expect(r.lines.join('\n')).toMatch(/nothing written/);
    expect(dev.files.get(SLOTS)).toBe(before);
  });
});
