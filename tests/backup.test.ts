import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { backupName, makeZip, usbBackup } from '../src/live/backup';
import {
  FakeOpz, MemoryBackupStore, Opz, PLUGS, SLOTS, VirtualTransport, defaultFiles, project as proj, utf8,
} from '../src/vendor/opz-core/index.ts';

describe('backups datés', () => {
  it('nom avec la date et l’heure locales', () => {
    expect(backupName('usb', new Date(2026, 11, 18, 19, 5))).toBe('opz-backup-usb-2026-12-18-19h05');
    expect(backupName('disque', new Date(2026, 0, 2, 7, 30))).toBe('opz-backup-disque-2026-01-02-07h30');
  });

  it('zip avec un manifeste', () => {
    const r = makeZip('b', [{ path: 'a/x.bin', data: Uint8Array.of(1, 2, 3) }], { kind: 'test' });
    const z = unzipSync(r.zip);
    expect([...z['b/a/x.bin']!]).toEqual([1, 2, 3]);
    const m = JSON.parse(new TextDecoder().decode(z['b/backup.json']!));
    expect(m.kind).toBe('test');
    expect(m.files).toEqual([{ path: 'a/x.bin', bytes: 3 }]);
  });

  it('backup USB : réglages et 10 projets, identiques à ce que tient l’OP-Z', async () => {
    const files = defaultFiles();
    const p9 = utf8('projet neuf'.repeat(50));
    files.set(proj.projectPath(9), p9);
    const dev = new FakeOpz(files);
    const t = new VirtualTransport(dev);
    const opz = new Opz(t, { log: () => {}, backups: new MemoryBackupStore(), confirm: () => true, clock: t.clock });
    const seen: string[] = [];
    const r = await usbBackup(opz, (d, _t, path) => { if (d) seen.push(path); });
    expect(r.files).toBe(12);
    expect(seen[0]).toBe(PLUGS);
    const z = unzipSync(r.zip);
    const root = r.name + '/';
    expect(z[root + SLOTS]).toEqual(dev.files.get(SLOTS));
    expect(z[root + 'projects/project09.opz']).toEqual(p9);
    expect(Object.keys(z).filter((k) => k.includes('/projects/')).length).toBe(10);
  });
});
