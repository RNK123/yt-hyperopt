# Diagnostic & Réglages Firefox (140+) + Linux + AMD RX 9060 XT

## 1. Identifier d'où viennent les 3 Go de RAM
1. Ouvre `about:processes` (`Shift + Esc` dans Firefox) pendant qu'un onglet YouTube monte en RAM :
   - Si c'est **l'onglet `youtube.com`** : fuite Polymer / DOM / timers / boucle de reflow (ciblé directement par **YT-HyperOpt**).
   - Si c'est le **processus GPU / RDD** : fuite de surfaces vidéo ou décodage logiciel.
2. Ouvre le **logger de uBlock Origin** (si installé) sur YouTube : vérifie qu'aucune requête (`stats/qoe`, `log_event`) ne tourne en boucle infinie.
3. En cas de pic ponctuel, `about:memory` → **Minimize memory usage** force Gecko à relâcher les segments libérés.

## 2. Vérifier le décodage matériel VA-API sur RX 9060 XT
Ta RX 9060 XT décode nativement **H.264, VP9 et AV1** en matériel.
- Dans le terminal : `vainfo` doit lister `VAProfileAV1Profile0`, `VAProfileVP9Profile2`, `VAProfileH264Main`.
- Dans Firefox `about:support` → section **Graphics** → **Video Decode** : H.264, VP9 et AV1 doivent afficher `Hardware`.
- Dans `about:config`, vérifie :
  - `media.hardware-video-decoding.enabled` = `true`
  - `gfx.webrender.all` = `true`
  - `widget.dmabuf.force-enabled` = `true` (recommandé sous Wayland/Linux)

## 3. Limites mémoire & réseau Firefox recommandées (`about:config`)
- `browser.tabs.unloadOnLowMemory` = `true`
- `browser.cache.memory.capacity` = `524288` (plafonne le cache mémoire global à 512 Mo au lieu de `-1` illimité)
- *(Optionnel si les requêtes `/youtubei/v1/next` semblent attendre sur Linux)* : `network.http.http3.enable` = `false` (évite certains blocages QUIC sur Firefox Linux).
