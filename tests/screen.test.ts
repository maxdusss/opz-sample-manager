// L'écran contre l'OP-Z simulé : la banque du projet actif arrive, se relit sur demande, et un son s'écrit.
import { describe, expect, it } from 'vitest';
import { frame } from '../src/vendor/opz-core/index.ts';
import { MAX_UPLOAD, ScreenSession, bankUploadFrames } from '../src/live/screen';
import { FakeOpz, VirtualTransport, defaultFiles, project as proj } from '../src/vendor/opz-core/index.ts';

/** Fait tourner la session sur l'horloge virtuelle du simulateur jusqu'à ce que `until` soit vrai. */
async function runUntil(s: ScreenSession, until: () => boolean, max = 400) {
  for (let i = 0; i < max && !until(); i++) await new Promise((r) => setTimeout(r, 0));
}

describe('écran OP-Z', () => {
  it('lit la banque du projet actif, puis change un son', async () => {
    const dev = new FakeOpz(defaultFiles());
    const t = new VirtualTransport(dev);
    const s = new ScreenSession(t, () => {}, () => {}, () => t.clock() * 1000, () => new Promise((r) => setTimeout(r, 0)));
    s.start();
    await runUntil(s, () => s.state.bank !== null, 4000);
    expect(s.state.connected).toBe(true);
    expect(s.state.bank!.length).toBe(proj.BANK_SIZE);
    const p = new proj.Project(undefined, s.state.bank!);
    const pat = s.state.address! & 0x0f;
    const before = p.sound(pat, 5);
    const next = before.slice(); next[0] = (next[0]! + 40) % 256;
    await s.setSound(5, next);
    s.refresh();
    const first = s.state.readAt;
    await runUntil(s, () => s.state.readAt !== first, 4000);
    expect(new proj.Project(undefined, s.state.bank!).sound(pat, 5)).toEqual(next);
    await s.stop();
  });

  it('écrit des notes dans le pattern en cours, vérifie, puis annule', async () => {
    const dev = new FakeOpz(defaultFiles());
    const t = new VirtualTransport(dev);
    const s = new ScreenSession(t, () => {}, () => {}, () => t.clock() * 1000, () => new Promise((r) => setTimeout(r, 0)));
    s.start();
    await runUntil(s, () => s.state.bank !== null, 4000);
    const pat = s.state.address! & 0x0f;
    const melody = [[0, 60], [2, 63], [4, 67], [7, 70]] as const;
    s.edit({ pattern: pat, track: 5, apply: (p) => { for (const [st, n] of melody) p.setNotes(pat, 5, st, [{ note: n, velocity: 90, duration: 3100 }]); } });
    // affiché tout de suite
    expect(new proj.Project(undefined, s.state.bank!).notes(pat, 5, 2)[0]!.note).toBe(63);
    await runUntil(s, () => s.state.writing === 'idle' && dev.banksReceived === 1, 8000);
    expect(s.state.writeError).toBeNull();
    expect(dev.log).toContain(`bank upload: project 9, ${pat + 1} patterns`);
    const onDevice = dev.activeProject();
    expect(onDevice.notes(pat, 5, 4)).toEqual([{ note: 67, velocity: 90, duration: 3100, micro: 0, age: 0 }]);
    expect(onDevice.patternInUse(pat)).toBe(true);
    expect(dev.log).toContain('sound track 0 set'); // le `$0E` qui fait enregistrer le projet
    expect(s.state.canUndo).toBe(true);
    s.undo();
    await runUntil(s, () => s.state.writing === 'idle' && dev.banksReceived === 2, 8000);
    expect(dev.activeProject().notes(pat, 5, 4)).toEqual([]);
    expect(s.state.canUndo).toBe(false);
    await s.stop();
  });

  it('refuse un envoi hors règles', () => {
    expect(() => bankUploadFrames(new Uint8Array(100), 0, 1)).toThrow();
    expect(() => bankUploadFrames(new Uint8Array(proj.PATTERN_SIZE), 10, 1)).toThrow();
    const noise = new Uint8Array(proj.PATTERN_SIZE * 4).map(() => Math.floor(Math.random() * 256));
    expect(() => bankUploadFrames(noise, 0, 1)).toThrow(/trop chargé/);
    const frames = bankUploadFrames(new proj.Project().bank.subarray(0, proj.PATTERN_SIZE * 3), 8, 0x1234);
    expect(frames.length).toBeGreaterThan(0);
    expect(MAX_UPLOAD).toBe(65504);
  });

  it('lit le pattern en cours dans l’adresse de `$07` (projet × 16 + pattern)', async () => {
    const dev = new FakeOpz(defaultFiles());
    const t = new VirtualTransport(dev);
    // une session neuve : l'OP-Z envoie `$07` au premier hello, comme sur l'appareil quand l'écran ouvre la session
    const s = new ScreenSession(t, () => {}, () => {}, () => t.clock() * 1000, () => new Promise((r) => setTimeout(r, 0)));
    s.start();
    await runUntil(s, () => s.state.bank !== null && s.state.pattern !== null, 4000);
    expect(s.state.pattern).toBe(2);
    expect(s.state.project).toBe(8);
    await s.stop();
  });

  it('change le nombre de pas et la longueur de pas d’une piste', async () => {
    const dev = new FakeOpz(defaultFiles());
    const t = new VirtualTransport(dev);
    const s = new ScreenSession(t, () => {}, () => {}, () => t.clock() * 1000, () => new Promise((r) => setTimeout(r, 0)));
    s.start();
    await runUntil(s, () => s.state.bank !== null, 4000);
    const pat = s.state.address! & 0x0f;
    s.edit({ pattern: pat, track: 4, apply: (p) => p.setTrack(pat, 4, { step_count: 12, step_length: 2 }) });
    await runUntil(s, () => s.state.writing === 'idle' && dev.banksReceived === 1, 8000);
    expect(s.state.writeError).toBeNull();
    const tr = dev.activeProject().track(pat, 4);
    expect([tr.step_count, tr.step_length]).toEqual([12, 2]);
    await s.stop();
  });

  it('ne relit pas le projet pendant la lecture, seulement à l’arrêt', async () => {
    const dev = new FakeOpz(defaultFiles());
    const t = new VirtualTransport(dev);
    const s = new ScreenSession(t, () => {}, () => {}, () => t.clock() * 1000, () => new Promise((r) => setTimeout(r, 0)));
    s.start();
    await runUntil(s, () => s.state.bank !== null, 4000);
    const reads = dev.banksSent;
    s.setPlaying(true);
    (dev as unknown as { out: Uint8Array[] }).out.push(frame(0x02, Uint8Array.of(0, 0, 0, 0)));
    await runUntil(s, () => s.state.changed, 2000);
    const t0 = t.clock();
    await runUntil(s, () => t.clock() - t0 > 6, 20000);
    expect(dev.banksSent).toBe(reads); // 6 s de lecture : aucune relecture
    s.setPlaying(false);
    await runUntil(s, () => dev.banksSent > reads && !s.state.changed, 8000);
    expect(s.state.changed).toBe(false);
    await s.stop();
  });

  it('applique les modifications faites sur l’OP-Z (`$02`) sans relire le projet', async () => {
    const dev = new FakeOpz(defaultFiles());
    const t = new VirtualTransport(dev);
    const s = new ScreenSession(t, () => {}, () => {}, () => t.clock() * 1000, () => new Promise((r) => setTimeout(r, 0)));
    s.start();
    await runUntil(s, () => s.state.bank !== null, 4000);
    const pat = s.state.address! & 0x0f, reads = dev.banksSent;
    dev.deviceEdit(pat, (p) => { p.setNotes(pat, 4, 3, [{ note: 41, velocity: 99, duration: 3100 }]); p.setTrack(pat, 4, { step_count: 9 }); });
    await runUntil(s, () => s.state.deltas > 0, 3000);
    const seen = new proj.Project(undefined, s.state.bank!);
    expect(seen.notes(pat, 4, 3)[0]?.note).toBe(41);
    expect(seen.track(pat, 4).step_count).toBe(9);
    expect(dev.banksSent).toBe(reads); // rien relu
    expect(s.state.changed).toBe(false);
    // une opération qu'on ne rejoue pas (effacer une piste) : relecture
    dev.deviceOperation(1);
    await runUntil(s, () => dev.banksSent > reads, 8000);
    expect(new proj.Project(undefined, s.state.bank!).notes(pat, 4, 3)[0]?.note).toBe(41);
    // les modifications qui suivent la relecture continuent depuis son numéro
    dev.deviceEdit(pat, (p) => p.setNotes(pat, 4, 5, [{ note: 43, velocity: 99, duration: 3100 }]));
    await runUntil(s, () => new proj.Project(undefined, s.state.bank!).notes(pat, 4, 5).length === 1, 3000);
    await s.stop();
  });

  it('lit la lecture, la piste active, les pas et la page de l’OP-Z', async () => {
    const dev = new FakeOpz(defaultFiles());
    const t = new VirtualTransport(dev);
    const s = new ScreenSession(t, () => {}, () => {}, () => t.clock() * 1000, () => new Promise((r) => setTimeout(r, 0)));
    s.start();
    await runUntil(s, () => s.state.bank !== null, 4000);
    dev.devicePlay(true, 5);
    dev.devicePosition(Array.from({ length: 16 }, (_, i) => (i === 4 ? 2 : 7)));
    dev.devicePage(2);
    await runUntil(s, () => s.state.page === 2 && s.state.positions !== null && s.state.play !== null, 3000);
    expect(s.state.play).toEqual({ playing: true, track: 5 });
    expect(s.state.positions!.steps[4]).toBe(2);
    expect(s.state.positions!.steps[0]).toBe(7);
    expect(s.playing).toBe(true);
    await s.stop();
  });
});
