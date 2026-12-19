// L'écran contre l'OP-Z simulé : la banque du projet actif arrive, se relit sur demande, et un son s'écrit.
import { describe, expect, it } from 'vitest';
import { ScreenSession } from '../src/live/screen';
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
});
