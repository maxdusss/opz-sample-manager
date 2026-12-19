# opz-core (vendored)

Copie de `core/src` d'[OP-FREE](https://github.com/mutlisensor/op-free), commit 3f0cc55, licence MIT (voir LICENSE).
Copyright (c) 2026 Lourens Smit and the op-z-engines contributors.

Deux modifications :

- `FileSession.pull` accepte un `fileId` optionnel, comme `pull(path, file_id=…)` en Python, pour lire les projets (ids 3 à 12).
- `OUR_SAMPLE_PREFIX` dans plan.ts vaut `samplepacks/opzk_` (le chemin à un niveau que
l'outil Python d'OP-FREE utilise depuis le correctif Q-49, prouvé sur un OP-Z le 2026-12-18) au lieu de
`samplepacks/user/opzk_`, que le service de fichiers de l'OP-Z ne sait pas écrire.
