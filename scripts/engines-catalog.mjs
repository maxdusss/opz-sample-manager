// Le catalogue des moteurs tiers que l'écran sait nommer : ceux de zoon, de zoon-community et d'opz-synths.
// Lit le plug.json de chaque moteur (dossiers donnés en arguments, chacun contenant des sous-dossiers <moteur>/plug.json)
// et écrit src/core/engines.json : id du plug, nom, type, résumé, noms de P1 et P2, repère au centre.
// Seuls le nom et les métadonnées sont copiés, jamais le code d'un moteur.
//
//   node scripts/engines-catalog.mjs ../zoon/engines ../zoon-community/engines ../opz-synths/engines
import { readdirSync, readFileSync, existsSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const byId = new Map();
for (const dir of process.argv.slice(2)) {
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name, 'plug.json');
    if (!existsSync(file)) continue;
    const real = realpathSync(file);
    const source = real.includes('/opz-synths/') || real.includes('/zoon/community/') ? 'opz-synths'
      : real.includes('/zoon-community/') ? 'zoon community' : 'zoon';
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const p = j.plug ?? {};
    if (!p.id) continue;
    const flags = p.flags ?? 0;
    byId.set(p.id, {
      id: p.id, name: p.name || j.name, kind: j.kind ?? null, summary: j.summary ?? null, source,
      labels: Array.isArray(p.parameter_names) && p.parameter_names.length === 2 ? p.parameter_names : null,
      p1Bipolar: (flags & 0x08) !== 0, p2Bipolar: (flags & 0x10) !== 0,
    });
  }
}
const list = [...byId.values()].sort((a, b) => a.id - b.id);
writeFileSync(new URL('../src/core/engines.json', import.meta.url), `${JSON.stringify(list, null, 1)}\n`);
console.log(`${list.length} moteurs : ${list.map((e) => e.name).join(', ')}`);
