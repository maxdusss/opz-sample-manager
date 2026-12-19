import { beforeEach, describe, expect, it } from 'vitest';
import { writeAif } from '../src/core/aif';
import { buildDrumKit } from '../src/core/kit';
import { type Change, pushBatch } from '../src/live/batch';
import { captureSet, oursInSets, planSetRestore } from '../src/live/sets';
import { packPath } from '../src/live/samples';
import {
  type Doc, FakeOpz, MemoryBackupStore, Opz, PLUGS, SLOTS, VirtualTransport, defaultFiles, loads, slotEntries,
} from '../src/vendor/opz-core/index.ts';

const kit = (seed: number) => writeAif(buildDrumKit(Array.from({ length: 6 }, (_, i) => new Int16Array(500).fill(seed * 40 + i)), `k${seed}`));

let dev: FakeOpz;
let opz: Opz;
const plugs = (): Doc => loads(dev.files.get(PLUGS)!);
const slots = (): Doc => loads(dev.files.get(SLOTS)!);
const at = (t: number, s: number) => slotEntries(slots(), t).find((p: Doc) => p.slot === s)?.id;
const sent = new Map<string, number>();
const copies = new Map<string, { crc: number; data: Uint8Array }>();
const push = (changes: Change[], keep?: Set<string>) => pushBatch(opz, changes, {
  sent, keep, onLanded: (path, crc, data) => copies.set(path, { crc, data }),
});

beforeEach(() => {
  dev = new FakeOpz(defaultFiles());
  const t = new VirtualTransport(dev);
  opz = new Opz(t, { log: () => {}, backups: new MemoryBackupStore(), confirm: () => true, clock: t.clock });
  sent.clear(); copies.clear();
});

describe('sets', () => {
  it('capturer, tout changer, recharger : l’OP-Z revient au set', async () => {
    await push([{ kind: 'put', track: 1, slot: 9, name: 'live', data: kit(1) }]);
    const live = captureSet(plugs(), slots(), sent);
    const factory = at(0, 1);
    expect(live.find((s) => s.track === 1 && s.slot === 9)).toMatchObject({ kind: 'ours', name: 'live' });

    // Autre configuration : le kit « live » est remplacé (donc retiré de l'OP-Z), un son d'usine est vidé.
    await push([{ kind: 'put', track: 1, slot: 9, name: 'studio', data: kit(2) }, { kind: 'clear', track: 0, slot: 1 }]);
    expect(dev.files.has(packPath('live'))).toBe(false);

    const r = planSetRestore(plugs(), slots(), live, (p) => copies.get(p));
    expect(r.unavailable).toEqual([]);
    expect(r.changes.map((c) => c.kind).sort()).toEqual(['assign', 'put']);
    const res = await push(r.changes);
    expect(res.ok).toBe(true);
    expect(at(0, 1)).toBe(factory);
    expect(captureSet(plugs(), slots(), sent).map(({ track, slot, name }) => `${track}:${slot}:${name}`))
      .toEqual(live.map(({ track, slot, name }) => `${track}:${slot}:${name}`));
  });

  it('un de nos sons cité par un set reste installé (réserve) : rechargé sans renvoi', async () => {
    await push([{ kind: 'put', track: 1, slot: 9, name: 'live', data: kit(1) }]);
    const live = captureSet(plugs(), slots(), sent);
    const keep = oursInSets([{ id: 'a', name: 'live', created: '', updated: '', slots: live }]);
    await push([{ kind: 'put', track: 1, slot: 9, name: 'studio', data: kit(2) }], keep);
    expect(dev.files.has(packPath('live'))).toBe(true);
    const r = planSetRestore(plugs(), slots(), live, (p) => copies.get(p));
    expect(r.changes).toEqual([expect.objectContaining({ kind: 'assign', track: 1, slot: 9 })]);
    expect(r.sendBytes).toBe(0);
  });

  it('son absent et sans copie : signalé indisponible, le slot n’est pas touché', async () => {
    const set = captureSet(plugs(), slots(), sent);
    set.push({ track: 2, slot: 9, plugId: 61499, kind: 'ours', name: 'perdu', samples: packPath('perdu'), crc: 1 });
    const r = planSetRestore(plugs(), slots(), set, () => undefined);
    expect(r.unavailable.map((s) => s.name)).toEqual(['perdu']);
    expect(r.changes).toEqual([]);
  });
});
