# chumz — gestionnaire de samples OP-Z

English: [README.md](README.md) · Licence : [MIT](LICENSE) · [Soutenir sur Ko-fi ☕](https://ko-fi.com/Q8R82CURR2)

Web app (Chrome ou Edge) qui envoie des samples sur l'OP-Z **en direct par USB, sans content mode ni redémarrage**,
et codec .aif OP-1 en TypeScript.

```
npm install
npm run dev                       # ouvre http://localhost:5180 dans le navigateur
npm test                          # tests ; OPZ_DISK=<copie du disque> pour les tests sur tes fichiers
npm run make-test-files -- out    # génère test-kit.aif et test-synth.aif
```

## Utilisation

1. Ferme l'app OP-Z de TE, zoon et tout autre outil connecté à l'OP-Z.
2. Branche l'OP-Z en USB, en **mode normal**. Ouvre l'app dans Chrome, clique sur **connecter** et accepte l'accès MIDI.
3. Choisis une piste et un slot **vide**, puis glisse un ou plusieurs sons dessus (ou « choisir des fichiers »).
   Piste drum : un fichier par touche, 24 au plus, 12 s en tout. Piste synth : un son de 6 s au plus. Un .aif OP-1
   tout prêt est envoyé tel quel.
4. Confirme. L'outil fait un backup, envoie le fichier, vérifie que l'OP-Z l'a gardé, assigne le slot et relit tout.
   Le son joue tout de suite.

Le bouton **démo** fait tout cela contre un OP-Z simulé, sans appareil.

### Kit builder (onglet kits)

- 24 touches : glisse des sons sur une touche, ils se placent à partir d'elle. Silences coupés automatiquement.
- « découper un long fichier » : une boucle ou une prise est coupée sur ses attaques (ou en 8, 16, 24 parts égales).
  Un .aif OP-1 existant s'ouvre avec ses 24 touches.
- Découpe manuelle : après « découper un long fichier » (ou une piste séparée), les repères automatiques s'ajustent
  sur la forme d'onde. Clic : ajouter · glisser : déplacer · Suppr : retirer · flèches : ajuster (Maj : 1 ms) ;
  zoom jusqu'à ×32 ; chaque clic fait entendre la tranche ; « appliquer aux touches » pose les tranches.
- Par touche : écoute, gain, à l'envers ; normalisation −1 dBFS ; budget de 12 s toujours visible.
- « exporter le .aif » (pour le content mode) ou « envoyer sur l'OP-Z » directement, sur un slot libre.
- « séparer (IA) » : sépare un son en batterie, basse, voix et le reste (HTDemucs via
  [demucs-web](https://github.com/timcsy/demucs-web), MIT), dans le navigateur, avec WebGPU si possible. Le modèle
  (~172 Mo) est téléchargé une fois depuis Hugging Face puis gardé en cache ; l'audio ne quitte pas l'ordinateur.
  Chaque piste se découpe en touches ou se pose sur une touche. 60 s au plus par séparation.
- Vitesse ×2 (truc MPC60 / SP-1200) : par touche, ou pour un sample synth (jusqu'à 12 s). L'OP-Z rejoue le son une
  octave plus bas, à sa hauteur d'origine, avec le grain lo-fi.

## Règles de sécurité appliquées

- Remplacer ou vider un slot, selon ce qu'il contient :
  - son envoyé par l'app (plugs 61400-61499) : remplacé ou retiré, son fichier est effacé tout de suite ;
  - son d'usine ou moteur TE : seul le slot change, le son reste installé sur l'OP-Z ;
  - sample perso (créé sur l'OP-Z ou importé par le disque) : sur confirmation explicite, il perd son slot et
    l'OP-Z efface son fichier au **prochain content mode** — « annuler » remet le slot jusque-là. Un sample ne peut
    pas être relu par USB : garde une copie si tu y tiens ;
  - moteur tiers (zoon) : verrouillé, il se gère depuis zoon.
- Aucun autre sample perso ne perd jamais son slot (vérifié avant l'écriture et à la relecture).
- Nos packs vont dans `samplepacks/opzk_<nom>.aif`, hors du nettoyage du content mode et du budget de 24 Mo.
- Backup des réglages (IndexedDB) avant chaque écriture ; carte des slots restaurée si la relecture diffère.

## Langue

L’interface existe en français et en anglais : boutons **FR / EN** dans l’en-tête. Le choix est gardé dans le navigateur ; au premier lancement, chumz prend la langue du navigateur. Chaque texte est écrit dans les deux langues là où il sert (`L('vide', 'empty')`, module `src/i18n.ts`). Les tests tournent en français.

## Noms des moteurs à l’écran

L’onglet écran nomme le plug de chaque piste et les molettes P1 et P2 des moteurs tiers : ceux de zoon, de zoon community et d’opz-synths (`src/core/engines.json`), sinon les `parameter_names` que l’installateur a laissés dans `plugs.json`. Une molette à repère au centre s’affiche de −128 à +127. Pour refaire le catalogue après un nouveau moteur :

```bash
node scripts/engines-catalog.mjs ../zoon/engines ../zoon-community/engines
```

(les moteurs d’opz-synths sont liés dans `zoon/engines` par `npm run community`). Seuls les noms et les métadonnées sont copiés, jamais le code d’un moteur.

## Code

- `src/core/` : codec .aif OP-1, kits, lecture des slots du content mode
- `src/live/samples.ts` : envoi direct (port de `samples_install` d'OP-FREE), `webmidi.ts` : transport Web MIDI
- `src/app/` : l'interface (React)
- `src/vendor/opz-core/` : le cœur TypeScript d'[OP-FREE](https://github.com/mutlisensor/op-free), licence MIT

## Contenu

- `src/core/aif.ts` : lecture AIFF et AIFF-C `sowt`, écriture AIFF comme l'OP-Z
- `src/core/op1meta.ts` : JSON op-1 (drum et synth), valeurs par défaut, échelle des marqueurs
- `src/core/kit.ts` : construction de kits (24 tranches, 12 s) et de samples synth (6 s), vérification avant écriture
- `src/core/slots.ts` : grille 8 × 10 à partir de `samplepacks/`, types de slots, verrouillage des moteurs zoon

## Format confirmé sur l'OP-Z (OS 1.2.45)

- Mono, 16 bits, 44 100 Hz. AIFF big-endian (écrit par l'appareil) et AIFF-C `sowt` (Drum Utility) sont acceptés tous les deux.
- Chunk `APPL` = `op-1` + JSON. L'appareil trie les clés et écrit `{ "k" : v, ... } `.
- Marqueurs `start` / `end` = frame × (2³¹ − 1) / 529 200. La pleine durée de 12 s vaut 2³¹ − 1.
- Kits enregistrés sur l'appareil : `drum_version` 3, `editable: true`, `playmode` 16384. Ceux du Drum Utility : `drum_version` 2, `playmode` 4096.
- Sample synth : `type: "sampler"`, `synth_version` 2, `base_freq` en Hz.

## Règles du disque

- Un slot = un dossier `samplepacks/<piste>/<01-10>/`, avec un seul pack. Les fichiers en trop vont dans `rejected/`.
- `~nom.aif` de 0 octet = pack déjà stocké dans l'appareil (usine ou doublon). Ces fichiers ne comptent pas dans le budget.
- `~id.engine` = moteur de TE. `~id.engi` = moteur tiers. Les ID 629xx sont ceux de zoon : 62909 = otoh, 62905 = nioh.
- Budget total : 24 Mo de samples. Le journal `import.log` donne l'espace utilisé et les refus (ex. « invalid synth sample »).

## Backup

Bouton **backup** dans l’en-tête. Chaque backup est téléchargé en `.zip` daté (`opz-backup-usb-2026-12-18-19h12.zip`) et gardé dans l’historique du navigateur.

- **USB, sans redémarrer** : `settings/plugs.json`, `settings/slotConfiguration.json` et les 10 projets. Les samples ne sont pas inclus : le protocole USB ne permet pas de les relire.
- **Disque complet (content mode)** : tout le disque de l’OP-Z, en lecture seule. Contient les projets, les réglages et les samples enregistrés sur l’OP-Z (`user….aif`) ou posés à la main. Les packs déjà stockés (`~nom.aif`) sont vides en content mode : leur son n’est pas copié. Éjecter ensuite dans le Finder.

### Restaurer

« ouvrir un .zip » ou « restaurer » dans l’historique, OP-Z connecté en mode normal.

1. **Comparer** : backup de sécurité USB (gardé dans l’historique), puis comparaison avec l’OP-Z. Rien n’est écrit.
2. **Projets** : coche ceux à remplacer. Ouvre d’abord sur l’OP-Z un projet que tu ne restaures pas (le projet ouvert perdrait ses changements non sauvegardés). Chaque projet est relu ; si une relecture diffère, tous reviennent comme avant.
3. **Carte des slots** (backup USB) : restaurée seulement si chaque son qu’elle cite est encore sur l’OP-Z ; relue et remise comme avant si besoin.
4. **Samples** (backup disque) : chaque sample avec son son peut être renvoyé dans son slot d’origine par l’envoi habituel.

`plugs.json` n’est jamais réécrit.

## Bibliothèque

Onglet **bibliothèque**, ou bouton **navigateur** pour l’avoir à gauche du kit builder et des slots (comme le navigateur d’Ableton).

- **Dossiers** : « + ajouter » un dossier de ton disque. Chrome garde l’accès (un clic « autoriser » peut être demandé à une nouvelle session). chumz ne fait que lire : rien n’est modifié, déplacé ni copié.
- **Navigation au clavier** : flèches haut/bas, droite pour ouvrir un dossier, gauche pour le fermer ou remonter, espace ou entrée pour écouter, Cmd+F pour chercher. Shift ou Cmd + clic : plusieurs sons.
- **Préécoute** automatique à la sélection (désactivable), forme d’onde.
- **Recherche** sur tous les dossiers (tous les mots, accents ignorés) ; **filtres** de format et de durée (≤ 12 s pour un kit, ≤ 6 s pour un sample synth). Les durées wav/aif sont lues dans l’en-tête, les autres à la première écoute.
- **Collections** 1 à 5 (touches 1 à 5, double-clic pour renommer).
- **Glisser** un ou plusieurs sons sur une touche du kit ou un slot de l’OP-Z, **→ kit** pour remplir les touches libres, ou **→ synth** pour ouvrir le son dans l’onglet synth.

## Raccourcir un son

Dans le kit builder, la forme d'onde de la touche choisie a deux repères, **début** et **fin** : glisse-les pour garder seulement une partie du son (un clic les amène au plus proche, un double-clic remet tout). Ils s'aimantent au passage par zéro le plus proche pour couper sans clic (⌥ : au sample près), avec un fondu de 1,5 ms aux bords coupés. Le son d'origine reste entier : « tout le son » le remet. La durée de la touche et le budget de 12 s suivent ; les kits sauvegardés gardent les repères.

## Découper une touche

Dans le kit builder, sélectionne une touche puis « découper cette touche » : les repères se posent sur ses attaques, ajustables à la main. « appliquer aux touches » met les tranches sur cette touche puis sur les touches libres qui suivent ; les autres touches ne bougent pas. Les tranches gardent le gain et le ×2 de la touche.

Pendant la découpe, les touches **1 à 9 et 0** jouent les tranches 1 à 10, puis **Q à P** les tranches 11 à 20 et **A à F** les tranches 21 à 24 (par position sur le clavier, même en AZERTY). Chaque repère montre sa touche à partir de la 10e.

### Réglages des repères auto

Dans le panneau de découpe (mode « sur les attaques ») : **seuil** (vers la gauche : attaques franches seulement ; vers la droite : la moindre montée), **écart minimum** entre deux repères (10 à 500 ms) et **nombre voulu** (garde exactement les N attaques qui montent le plus fort). Les repères se recalculent en direct ; les réglages sont gardés pour la prochaine fois.

## Push to OP-Z

Les envois, remplacements et suppressions ne s’écrivent plus tout de suite : ils s’ajoutent aux **modifications en attente** (slots hachurés, barre en bas de l’écran). « push to OP-Z » les applique d’un coup après confirmation : backup, chaque son envoyé et vérifié, carte des slots écrite une seule fois, relecture. Un son qui échoue reste en attente sans bloquer les autres ; si la relecture diffère, la carte des slots revient comme avant. Fermer l’onglet avec des modifications en attente demande confirmation.

**Même son sur plusieurs pistes** : un son du même nom et du même contenu qu’un son déjà envoyé (ou prévu dans le même push) n’est pas renvoyé : il est assigné au nouveau slot, comme l’OP-Z le fait pour ses sons d’usine. L’app retient une empreinte (crc32) de chaque son qu’elle envoie, car l’OP-Z ne permet pas de relire un sample. Même nom mais contenu différent ou inconnu : renommé « -2 », pour ne pas changer le son de l’autre slot.

## Sampler

Onglet **sampler** : enregistrer ce qui joue, comme sur une platine.

- **Sources** : « capturer un onglet » (choisis l’onglet dans la fenêtre de Chrome et coche « Partager aussi l’audio de l’onglet »), « entrée audio » (carte son, micro, platine), ou un fichier (aussi en glissant un son de la bibliothèque sur le disque). L’app ne télécharge rien depuis YouTube ou Spotify : elle enregistre seulement ce que tu fais jouer. Spotify protège son audio, la capture d’un onglet Spotify peut donner du silence.
- **Disque** qui tourne à l’enregistrement et à la lecture, à la vitesse du pitch ; vumètre d’entrée ; 120 s au plus ; silence coupé au début et à la fin.
- **Pitch façon platine** (vitesse et hauteur ensemble) : −12 à +12 demi-tons, raccourcis 33 → 45 (+5,2), 45 → 33, ×½, ×2, réglage fin.
- **Sélection** à la souris sur la forme d’onde (double-clic : tout), lecture en boucle.
- **Garder** : → découper dans le kit (première touche libre, éditeur de découpe ouvert), → synth (piste et slot, ×2 possible, ajouté au push), ou .wav.

Les samples de morceaux commerciaux doivent être libérés pour une sortie officielle.

## Synth

Onglet **synth** : préparer un sample synth (bass, lead, arp, chord).

- **Ouvrir** un son (fichier, glisser depuis le Finder ou la bibliothèque, « → ouvrir dans synth » du sampler) ou un sample synth OP-1 pour le modifier (ses réglages sont relus).
- **Début, fin et boucle** : poignées sur la forme d’onde, zoom, limite de 6 s (12 s en ×2). La boucle tourne tant que la note est tenue ; fondu de boucle cuit dans le son, calage sur les passages par zéro.
- **Note de base** détectée automatiquement (note + cents), modifiable ; « Do 4 » garde la hauteur d’origine sur Do.
- **Son** : volume (réglage du fichier), normalisation, ×2, inversion.
- **Jouer** : clavier à l’écran ou de l’ordinateur (A W S E D F T G Y H U J K…, Z / X pour l’octave), comme sur l’OP-Z : relâcher la note arrête la boucle.
- **Garder** : ajouter au push (piste et slot) ou exporter le .aif.

Correctif : les samples synth envoyés avant gardaient les réglages par défaut d’un son enregistré sur l’OP-Z, qui font commencer la lecture à 0,12 s. Ils jouent maintenant depuis le début.

## Réserve

Dans l’onglet appareil, sous les slots : les sons installés sur l’OP-Z qui ne sont dans aucun slot (sons d’usine remplacés ou vidés, samples perso sortis d’un slot), filtrés selon la piste (sons de kit pour kick à sample, sons synth pour bass à chord). Clique sur un son pour le mettre dans le slot sélectionné, ou glisse-le sur un slot : il s’ajoute aux modifications en attente et revient au prochain push, sans rien renvoyer. Un sample perso hors slot est effacé par l’OP-Z au prochain content mode : la réserve le signale. Les moteurs sans fichier de son (TE, zoon) n’y figurent pas.

## Sets

Bouton **sets** dans l’en-tête : sauvegarder la configuration actuelle des 80 slots sous un nom, puis la recharger plus tard. Charger un set prépare seulement ce qui diffère, dans les modifications en attente (rien n’est écrit avant « push to OP-Z ») :

- un son encore installé (usine, perso, le nôtre) est remis en place sans envoi ;
- un de nos sons retiré de l’OP-Z est renvoyé depuis la copie que l’app garde de chaque son envoyé ;
- un son absent sans copie (envoyé avant cette version, son d’usine ou perso effacé) est signalé et son slot ne change pas ;
- un slot zoon n’est jamais changé.

Nos sons cités par un set restent installés quand on les remplace : ils passent dans la réserve, et recharger le set les remet sans renvoi.

## Kits sauvegardés

Dans le kit builder, barre sous l’en-tête : **sauvegarder** (ou sauvegarder comme nouveau), **nouveau kit**, **mes kits** (ouvrir, renommer, supprimer). Chaque kit garde le son de chaque touche et ses réglages (gain, à l’envers, ×2), dans ce navigateur. L’app prévient avant d’abandonner des changements non sauvegardés.

## Écran

Onglet **écran** : ce que montrait l’app OP-Z de TE, par la même session (StateSync). Ferme l’app de TE avant : l’OP-Z ne parle qu’à une app à la fois.

- **En haut** : connexion, projet et pattern en cours, tempo et lecture (horloge MIDI de l’OP-Z), « relire ».
- **Pistes** : les 16, avec le son utilisé, les mutes et une lumière à chaque note jouée. « Suivre la piste de l’OP-Z » sélectionne la piste dont tu tournes les molettes.
- **Séquence** : les 16 pas de la piste choisie (notes, vélocité, verrous de paramètres) avec la position de lecture ; la vue d’ensemble du pattern ; les 16 patterns du projet.
- **Son** : les 18 réglages de la piste (P1, P2, filtre, enveloppe, LFO, envois FX, pan, niveau, portamento, style de note). Ils bougent avec les molettes et se modifient depuis l’écran : le changement part tout de suite vers l’OP-Z, dans le pattern en cours.

**Piano roll** (bouton « piano roll » au-dessus des pas ; « fermer le piano roll » pour revenir aux pas) : les notes de la piste choisie dans le pattern en cours, en hauteur, en durée et en vélocité, avec la tête de lecture. Les pistes de batterie montrent les 24 touches du kit. Avec « modifier les notes » :

- **outils, comme dans Ableton Live** : **flèche** (V) : glisser dans le vide = lasso, glisser une note = la déplacer (⌥ : copier, ⌘ : sans grille), bord droit = durée, double-clic = ajouter ou effacer, ⌘D = dupliquer, Maj+clic = ajouter à la sélection ; **crayon** (B, comme le Draw Mode, B rebascule sur la flèche) : clic = une note d’un pas, clic sur une note = l’effacer, glisser = dessiner une note par pas sur la même hauteur (ou effacer, si on part d’une note) ; **pinceau** (P) : comme le crayon, mais la hauteur suit le pointeur ;
- **pas et longueur de pas** de la piste : menus « pas » (1 à 16) et « longueur » (×1 à ×8, ×16, sur trig), ou glisser la fin de la boucle sur la règle ; la tête de lecture suit la longueur ;
- clavier : ⌘A tout, ⌫ effacer, ↑↓ transposer (Maj : à l’octave), ←→ un pas (⌘ ou ⌥ : un tic), Échap : rien de sélectionné ;
- **gamme** : tonique et gamme (majeure, mineure, modes, mineure harmonique, pentatoniques, blues), ou « deviner » d’après les notes du pattern ; les rangées hors gamme sont hachurées, la tonique grisée ; « replier sur la gamme » ne garde que ses notes (plus celles déjà jouées hors gamme), et ↑↓ ou glisser montent alors d’un degré ;
- la bande « vélocité » se dessine à la souris ; « écouter » joue la note sur l’OP-Z pendant l’édition ;
- « annuler » (⌘Z) remet le pattern d’avant le dernier envoi.

Chaque modification part 250 ms après la dernière, comme l’app de TE : le pattern est renvoyé à l’OP-Z (`$09`/`$0A`, en mémoire), puis relu pour vérifier. Si l’OP-Z a changé quelque chose entre-temps, l’écran relit d’abord et réapplique la modification par-dessus. Limites de l’OP-Z respectées : 2 notes par pas en batterie, 4 en basse, lead et accords, 8 en arp.

Les modifications faites sur l’OP-Z (notes, pas, verrous, réglages des pistes, molettes) arrivent en direct : l’OP-Z envoie chaque changement en petits morceaux numérotés, que l’écran applique à sa copie **sans relire le projet**. L’écran ne relit tout le projet qu’au début, avec « relire », ou quand il a manqué un morceau ou reçu une opération qu’il ne rejoue pas (effacer une piste, copier un pattern…) ; cette relecture n’a jamais lieu pendant la lecture (elle attend l’arrêt et 2 s de calme). La lecture, la piste active, le pas de chaque piste et la page des molettes (encadrée dans le panneau son) viennent aussi de l’OP-Z, sans besoin de l’horloge MIDI ; l’horloge, si elle est active, fait avancer la tête entre deux corrections. Décodage de ces messages : notes de [zoon](https://github.com/sinedied/zoon) (`dev/docs/protocol.md`). L’écran se met en pause pendant un push, un backup ou une relecture des réglages, et reprend tout seul.
