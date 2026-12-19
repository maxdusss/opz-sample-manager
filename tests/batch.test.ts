// Push groupé contre l'OP-Z simulé.
import { beforeEach, describe, expect, it } from 'vitest';
import { writeAif } from '../src/core/aif';
import { buildDrumKit } from '../src/core/kit';
import { type Change, planBatch, pushBatch } from '../src/live/batch';
import { installSample, packPath } from '../src/live/samples';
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

const kit = (seed: number) => writeAif(buildDrumKit(Array.from({ length: 8 }, (_, i) => new Int16Array(600).fill(seed * 50 + i)), `k${seed}`));
const put = (track: number, slot: number, name: string, seed = slot): Change => ({ kind: 'put', track, slot, name, data: kit(seed) });

let dev: FakeOpz;
let opz: Opz;
const plugs = (): Doc => loads(dev.files.get(PLUGS)!);
const slots = (): Doc => loads(dev.files.get(SLOTS)!);
const at = (t: number, s: number) => slotEntries(slots(), t).find((p: Doc) => p.slot === s)?.id;

beforeEach(() => {
  dev = new FakeOpz(files());
  const t = new VirtualTransport(dev);
  opz = new Opz(t, { log: () => {}, backups: new MemoryBackupStore(), confirm: () => true, clock: t.clock });
});

describe('push groupé', () => {
  it('trois sons et un slot vidé en un push : carte des slots écrite une fois', async () => {
    const writes: string[] = [];
    const push = opz.push.bind(opz);
    opz.push = async (f, r) => { writes.push(...f.map(([p]) => p)); return push(f, r); };
    const r = await pushBatch(opz, [put(1, 9, 'alpha'), put(2, 9, 'beta'), put(3, 10, 'gamma'), { kind: 'clear', track: 0, slot: 1 }]);
    expect(r.errors).toEqual([]);
    expect(r).toMatchObject({ ok: true, failed: [] });
    expect(r.applied).toHaveLength(4);
    expect(writes.filter((p) => p === SLOTS)).toHaveLength(1);
    const ids = plugs().plugs.filter((p: Doc) => p.samples?.startsWith('samplepacks/opzk_')).map((p: Doc) => p.id);
    expect(ids).toHaveLength(3);
    expect(at(1, 9)).toBe(ids.find((id: number) => assignedTracks(slots(), id).some(([t]) => t === 1)));
    expect(at(0, 1)).toBeUndefined();
  });

  it('un son qui échoue n’empêche pas les autres ; son slot reste comme avant', async () => {
    const push = opz.push.bind(opz);
    const bad = packPath('beta');
    opz.push = async (f, r) => (f.some(([p]) => p === bad) ? Promise.reject(new Error('câble débranché')) : push(f, r));
    const before = at(2, 9);
    const r = await pushBatch(opz, [put(1, 9, 'alpha'), put(2, 9, 'beta')]);
    expect(r.ok).toBe(false);
    expect(r.failed).toEqual([{ key: '2:9', error: 'câble débranché' }]);
    expect(r.applied).toEqual(['1:9']);
    expect(at(2, 9)).toBe(before);
    expect(dev.files.has(packPath('alpha'))).toBe(true);
  });

  it('remplacer un sample perso : voulu, donc permis ; moteur zoon : refusé', async () => {
    const r = await pushBatch(opz, [put(0, 6, 'neuf'), put(0, 8, 'zoon')]);
    expect(r.failed.map((f) => f.key)).toEqual(['0:8']);
    expect(r.applied).toEqual(['0:6']);
    expect(at(0, 8)).toBe(62909);
    expect(assignedTracks(slots(), USER_ID)).toEqual([]);
  });

  it('nom déjà utilisé ailleurs : renommé, l’autre slot garde son son', async () => {
    await installSample(opz, kit(1), 'kit', 1, 9, { replace: true });
    const first = at(1, 9);
    const p = planBatch(plugs(), slots(), [put(2, 9, 'kit', 2)]);
    expect(p.items[0]!.name).toBe('kit-2');
    await pushBatch(opz, [put(2, 9, 'kit', 2)]);
    expect(at(1, 9)).toBe(first);
    expect(at(2, 9)).not.toBe(first);
  });

  it('remplacer un de nos sons : l’ancien, qui ne joue plus nulle part, est retiré', async () => {
    await installSample(opz, kit(1), 'vieux', 1, 9, { replace: true });
    const old = at(1, 9);
    const r = await pushBatch(opz, [put(1, 9, 'nouveau')]);
    expect(r.ok).toBe(true);
    expect(plugs().plugs.some((p: Doc) => p.id === old)).toBe(false);
    expect(dev.files.has(packPath('vieux'))).toBe(false);
  });

  it('annulé à la confirmation : rien n’est écrit', async () => {
    const before = dev.files.get(SLOTS);
    const r = await pushBatch(opz, [put(1, 9, 'alpha')], { confirm: () => false });
    expect(r.errors).toEqual(['annulé']);
    expect(dev.files.get(SLOTS)).toBe(before);
    expect(dev.files.has(packPath('alpha'))).toBe(false);
  });
});

describe('même son sur plusieurs pistes', () => {
  it('même nom, même contenu : assigné à un autre slot sans renvoi', async () => {
    const sent = new Map<string, number>();
    const k = kit(3);
    await pushBatch(opz, [{ kind: 'put', track: 1, slot: 9, name: 'groove', data: k }], { sent });
    const id = at(1, 9);
    const writes: string[] = [];
    const push = opz.push.bind(opz);
    opz.push = async (f, r) => { writes.push(...f.map(([p]) => p)); return push(f, r); };
    const r = await pushBatch(opz, [{ kind: 'put', track: 3, slot: 9, name: 'groove', data: k }], { sent });
    expect(r.ok).toBe(true);
    expect(at(3, 9)).toBe(id);
    expect(at(1, 9)).toBe(id);
    expect(writes).not.toContain(packPath('groove'));
    expect(plugs().plugs.filter((p: Doc) => p.samples === packPath('groove'))).toHaveLength(1);
  });

  it('dans un même push : envoyé une fois, assigné deux fois', async () => {
    const k = kit(4);
    const plan = planBatch(plugs(), slots(), [
      { kind: 'put', track: 1, slot: 9, name: 'duo', data: k }, { kind: 'put', track: 2, slot: 9, name: 'duo', data: k },
    ]);
    expect(plan.items.filter((i) => i.plan)).toHaveLength(1);
    expect(plan.items.filter((i) => i.reuse !== undefined)).toHaveLength(1);
    const r = await pushBatch(opz, [
      { kind: 'put', track: 1, slot: 9, name: 'duo', data: k }, { kind: 'put', track: 2, slot: 9, name: 'duo', data: k },
    ]);
    expect(r.ok).toBe(true);
    expect(at(1, 9)).toBe(at(2, 9));
  });

  it('même nom, contenu différent ou inconnu : renommé, l’autre slot garde son son', async () => {
    const sent = new Map<string, number>();
    await pushBatch(opz, [{ kind: 'put', track: 1, slot: 9, name: 'kit', data: kit(1) }], { sent });
    const p = planBatch(plugs(), slots(), [{ kind: 'put', track: 2, slot: 9, name: 'kit', data: kit(2) }], sent);
    expect(p.items[0]!.name).toBe('kit-2');
  });
});

import { reserve } from '../src/app/model';

describe('réserve', () => {
  it('son d’usine vidé → réserve → remis dans un autre slot, sans renvoi', async () => {
    const id = at(0, 1);
    await pushBatch(opz, [{ kind: 'clear', track: 0, slot: 1 }]);
    const r = reserve(plugs(), slots());
    expect(r.map((x) => x.plugId)).toContain(id);
    const item = r.find((x) => x.plugId === id)!;
    expect(item).toMatchObject({ kind: 'factory', group: 'drums' });
    const writes: string[] = [];
    const push = opz.push.bind(opz);
    opz.push = async (f, rm) => { writes.push(...f.map(([p]) => p)); return push(f, rm); };
    const res = await pushBatch(opz, [{ kind: 'assign', track: 0, slot: 3, plugId: id, name: item.name }]);
    expect(res.ok).toBe(true);
    expect(at(0, 3)).toBe(id);
    expect(writes).toEqual([SLOTS]);
    expect(reserve(plugs(), slots()).map((x) => x.plugId)).not.toContain(id);
  });

  it('un son de kit ne va pas sur une piste synth', () => {
    const id = at(0, 1);
    const p = planBatch(plugs(), slots(), [{ kind: 'assign', track: 5, slot: 9, plugId: id, name: 'kicks' }]);
    expect(p.items[0]!.errors[0]).toMatch(/ne se joue pas sur lead/);
  });
});
