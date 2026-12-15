<p align="center">
  <img src="assets/logo.svg" alt="YT-HyperOpt logo" width="112" height="112">
</p>

<h1 align="center">YT-HyperOpt</h1>

<p align="center">
  <a href="https://github.com/RNK123/yt-hyperopt/actions/workflows/ci.yml"><img src="https://github.com/RNK123/yt-hyperopt/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/RNK123/yt-hyperopt/releases/latest"><img src="https://img.shields.io/github/v/release/RNK123/yt-hyperopt" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
</p>

Extension Manifest V3 légère pour **Firefox (140+)** et **Chromium / Brave / Helium (111+)** qui accélère YouTube (`www` et `m.youtube.com`) et réduit la charge CPU/RAM, avec **SponsorBlock natif** et **Flash Bang Defender**.

## Fonctionnalités

- **Chargement & lecture accélérés** : préchargement à l'intention (vidéos, Shorts, recherche, navigation) et seek rapide sans transitions superflues.
- **Économie CPU & RAM** : blocage de la télémétrie via `declarativeNetRequest`, déchargement des miniatures hors écran, purge RAM et mise en veille optionnelle des onglets inactifs.
- **SponsorBlock natif** : 8 catégories configurables, compatible Watch / Shorts / Live avec marqueurs sur la barre de lecture et bouton *Annuler*.
- **Flash Bang Defender** : gradateur de luminosité/contraste en CSS pur intégré au lecteur (clic gauche pour basculer, clic droit pour régler).
- **Interface épurée & codecs** : menus allégés, politique codec (`auto` / `blockAV1` / `forceH264`) et raccourcis (`Alt+Shift+Y` pause, `Alt+Shift+F` Flash Bang Defender).

## Installation

Téléchargez les paquets depuis [GitHub Releases](https://github.com/RNK123/yt-hyperopt/releases/latest) ou compilez dans `dist/` avec `node scripts/build.mjs`.

- **Firefox (140+)** : installer `dist/yt-hyperopt-firefox.xpi`, ou charger temporairement `dist/firefox-extension/manifest.json` via `about:debugging#/runtime/this-firefox`.
- **Chromium / Brave / Helium (111+)** : ouvrir `chrome://extensions` → *Mode développeur* → *Charger l'extension non empaquetée* → `dist/chromium-extension`.

### Mises à jour automatiques

- **Firefox** : automatiques avec le `.xpi` (via `updates.json`).
- **Chromium / dossier non empaqueté** : `node scripts/auto-update.mjs --setup-chromium` (CRX3) ou `node scripts/auto-update.mjs --install-timer` (timer `systemd --user`).

## Développement

```bash
node scripts/lint.mjs               # Syntaxe et invariants MV3
node scripts/build.mjs              # Compile Firefox & Chromium (.xpi / .zip)
node --test tests/*.test.mjs        # Tests unitaires
```

## Licence

[MIT](LICENSE)
